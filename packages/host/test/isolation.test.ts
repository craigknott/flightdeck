import type * as NodeChildProcess from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import type * as NodeFs from 'node:fs';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Socket as NetSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { AlreadyRunningError, lockFolder, ticketKeyText } from '@flightdeck/server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { run } from '../src/cli.ts';
import { openDirectory } from '../src/directory.ts';
import { acquireHostLock, startHost } from '../src/host.ts';
import { verifySystemdProcessIdentity } from '../src/home-entry.ts';
import {
  assertValidSandboxPaths,
  buildHomeCtlInvocation,
  buildHomeServerArgs,
  buildSystemdRunArgs,
  createHomeCtlClient,
  defaultHomeEntryPath,
  type HomeCtlConfig,
  isolatedLauncher,
  loadHomeCtlConfig,
  parseProcStatusGids,
  parseProcStatusGroups,
  parseProcStatusUids,
  validateHomeUidInRange,
  verifyUnheldHomeLock,
} from '../src/isolation.ts';
import { createSupervisor } from '../src/supervisor.ts';
import type { Launcher } from '../src/types.ts';

const serverCliPath = resolve(process.cwd(), 'packages', 'server', 'src', 'cli.ts');

function makeTempConfigDir(): {
  readonly base: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly cfgPath: string;
  readonly baseConfig: HomeCtlConfig;
} {
  const base = mkdtempSync('/tmp/fds-iso-');
  const cfgDir = join(base, 'etc');
  const dataDir = join(base, 'data');
  const socketDir = join(base, 'sock');
  mkdirSync(cfgDir, { recursive: true, mode: 0o755 });
  chmodSync(cfgDir, 0o755);
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const cfgPath = join(cfgDir, 'home-ctl.json');
  const baseConfig: HomeCtlConfig = {
    hostUid: 60_000,
    hostGid: 60_000,
    uidFirst: 61_000,
    uidCount: 4,
    dataDir,
    socketDir,
    nodeBin: process.execPath,
    serverCli: serverCliPath,
    domain: 'example.com',
    frontDoor: 'https://app.example.com',
    sandbox: 'auto',
    memoryMax: '512M',
    tasksMax: 128,
    denyPrivateNet: true,
    allowDnsIps: ['1.1.1.1'],
  };
  return { base, dataDir, socketDir, cfgPath, baseConfig };
}

function writeCfg(cfgPath: string, data: Record<string, unknown>, mode = 0o644): void {
  writeFileSync(cfgPath, `${JSON.stringify(data)}\n`, { mode });
  chmodSync(cfgPath, mode);
}

describe('isolation config and argument builders', () => {
  it('validates home-ctl.json strictly and rejects unsafe permissions, links, overlaps, and bad fields', () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
    const loaded = loadHomeCtlConfig(cfgPath);
    expect(loaded).toEqual(baseConfig);

    expect(() => validateHomeUidInRange(61_000, loaded)).not.toThrow();
    expect(() => validateHomeUidInRange(61_003, loaded)).not.toThrow();
    expect(() => validateHomeUidInRange(61_004, loaded)).toThrow(/Invalid home UID/i);
    expect(() => validateHomeUidInRange(999, loaded)).toThrow(/Invalid home UID/i);
    expect(() => validateHomeUidInRange(loaded.hostUid, loaded)).toThrow(/Invalid home UID/i);

    if (process.geteuid?.() !== 0) {
      expect(() => loadHomeCtlConfig(cfgPath, { requireRootOwner: true })).toThrow(/owned by root/i);
    }

    chmodSync(cfgPath, 0o664);
    expect(() => loadHomeCtlConfig(cfgPath)).toThrow(/writable by group or others/i);
    chmodSync(cfgPath, 0o644);

    const parentDir = join(base, 'etc');
    chmodSync(parentDir, 0o775);
    expect(() => loadHomeCtlConfig(cfgPath)).toThrow(/config directory must not be writable/i);
    chmodSync(parentDir, 0o755);

    const linkPath = join(parentDir, 'link.json');
    symlinkSync(cfgPath, linkPath);
    expect(() => loadHomeCtlConfig(linkPath)).toThrow(/plain file/i);
    rmSync(linkPath);

    const hardLink = join(parentDir, 'hard.json');
    linkSync(cfgPath, hardLink);
    expect(() => loadHomeCtlConfig(cfgPath)).toThrow(/one name/i);
    rmSync(hardLink);

    const badCases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['unknown key', { ...baseConfig, extra: true }, /unknown/i],
      ['hostUid in range', { ...baseConfig, hostUid: 61_001, uidFirst: 61_000 }, /hostUid/i],
      ['hostGid in range', { ...baseConfig, hostGid: 61_002, uidFirst: 61_000 }, /hostGid/i],
      ['overlapping dirs', { ...baseConfig, socketDir: join(dataDir, 'homes') }, /overlap/i],
      ['long socket dir', { ...baseConfig, socketDir: `/${'s'.repeat(90)}` }, /too long/i],
      ['bad domain', { ...baseConfig, domain: '127.0.0.1' }, /domain/i],
      ['mismatched frontDoor', { ...baseConfig, frontDoor: 'https://other.example.com' }, /frontDoor/i],
      ['bad memoryMax', { ...baseConfig, memoryMax: 'lots' }, /memoryMax/i],
      ['bad tasksMax', { ...baseConfig, tasksMax: 4 }, /tasksMax/i],
      ['bad dns ip', { ...baseConfig, allowDnsIps: ['not-an-ip'] }, /allowDnsIps/i],
      ['bad sandbox', { ...baseConfig, sandbox: 'magic' }, /sandbox/i],
    ];
    for (const [label, payload, pattern] of badCases) {
      writeCfg(cfgPath, payload);
      expect(() => loadHomeCtlConfig(cfgPath), label).toThrow(pattern);
    }

    writeCfg(cfgPath, { ...baseConfig, socketDir });
    expect(loadHomeCtlConfig(cfgPath).socketDir).toBe(socketDir);

    for (const reserved of ['/tmp', '/var/tmp', '/', '/run', '/var']) {
      writeCfg(cfgPath, { ...baseConfig, dataDir: reserved });
      expect(() => loadHomeCtlConfig(cfgPath), `dataDir=${reserved}`).toThrow(/reserved system/i);
      writeCfg(cfgPath, { ...baseConfig, socketDir: reserved });
      expect(() => loadHomeCtlConfig(cfgPath), `socketDir=${reserved}`).toThrow(/reserved system/i);
    }

    writeCfg(cfgPath, { ...baseConfig, sandbox: 'systemd', dataDir: '/tmp/fd-sub' });
    expect(() => loadHomeCtlConfig(cfgPath)).toThrow(/PrivateTmp/i);
    writeCfg(cfgPath, { ...baseConfig, sandbox: 'systemd', socketDir: '/var/tmp/fd-sock' });
    expect(() => loadHomeCtlConfig(cfgPath)).toThrow(/PrivateTmp/i);

    expect(() =>
      assertValidSandboxPaths({ dataDir: '/tmp/sub', socketDir: '/run/fd-sock' }, 'systemd'),
    ).toThrow(/PrivateTmp/i);
    expect(() =>
      assertValidSandboxPaths({ dataDir: '/run/fd-data', socketDir: '/var/tmp/sub' }, 'systemd'),
    ).toThrow(/PrivateTmp/i);
    expect(() =>
      assertValidSandboxPaths({ dataDir: '/tmp/sub', socketDir: '/var/tmp/sub' }, 'uid'),
    ).not.toThrow();
    expect(() => assertValidSandboxPaths({ dataDir: '/tmp', socketDir: '/run/fd-sock' }, 'uid')).toThrow(
      /reserved system/i,
    );
    expect(() => assertValidSandboxPaths({ dataDir: '/run/fd-data', socketDir: '/var/tmp' }, 'uid')).toThrow(
      /reserved system/i,
    );

    const symBase = mkdtempSync(join(tmpdir(), 'fds-sym-'));
    onTestFinished(() => rmSync(symBase, { recursive: true, force: true }));
    const tmpAlias = join(symBase, 'tmp-alias');
    symlinkSync('/tmp', tmpAlias);
    expect(() =>
      assertValidSandboxPaths(
        { dataDir: join(tmpAlias, 'missing-leaf'), socketDir: '/run/fd-sock' },
        'systemd',
      ),
    ).toThrow(/PrivateTmp/i);
    expect(() =>
      assertValidSandboxPaths(
        { dataDir: '/run/fd-data', socketDir: join(tmpAlias, 'missing-leaf') },
        'systemd',
      ),
    ).toThrow(/PrivateTmp/i);
    expect(() => assertValidSandboxPaths({ dataDir: tmpAlias, socketDir: '/run/fd-sock' }, 'uid')).toThrow(
      /reserved system/i,
    );
    expect(() => assertValidSandboxPaths({ dataDir: '/run/fd-data', socketDir: tmpAlias }, 'uid')).toThrow(
      /reserved system/i,
    );
  });

  it('rejects reserved and PrivateTmp paths before prepare-roots mutates directories', async () => {
    const runMockedPrepareRoots = async (
      configOverrides: Partial<HomeCtlConfig>,
      systemdAvailable: boolean,
    ): Promise<{
      readonly exitCode: number | string | null | undefined;
      readonly stderr: string;
      readonly mkdirCalls: number;
      readonly chownCalls: number;
      readonly chmodCalls: number;
    }> => {
      const cfgPath = '/etc/fd/home-ctl.json';
      const configText = JSON.stringify({
        hostUid: 60_000,
        hostGid: 60_000,
        uidFirst: 61_000,
        uidCount: 4,
        dataDir: '/run/fd-data',
        socketDir: '/run/fd-sock',
        nodeBin: '/usr/bin/node',
        serverCli: '/opt/fd/cli.ts',
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        sandbox: 'auto',
        ...configOverrides,
      });
      const mkdirSync = vi.fn();
      const chownSync = vi.fn();
      const chmodSync = vi.fn();
      const dirStat = {
        isSymbolicLink: () => false,
        isDirectory: () => true,
        isFile: () => false,
        uid: 0,
        mode: 0o755,
      };
      const fileStat = {
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
        nlink: 1,
        dev: 1,
        ino: 2,
        uid: 0,
        mode: 0o600,
        size: Buffer.byteLength(configText, 'utf8'),
      };
      const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      const savedGeteuid = process.geteuid;
      const savedArgv = process.argv;
      const savedExitCode = process.exitCode;
      const savedStderrWrite = process.stderr.write.bind(process.stderr);
      let stderr = '';
      vi.resetModules();
      vi.doMock('node:fs', async () => {
        const actual = await vi.importActual<typeof NodeFs>('node:fs');
        return {
          ...actual,
          existsSync: (target: unknown) =>
            target === '/run/systemd/system' || target === '/usr/bin/setpriv'
              ? systemdAvailable
              : actual.existsSync(target as string),
          lstatSync: (target: unknown) => {
            if (target === '/etc/fd') return dirStat;
            if (target === cfgPath) return fileStat;
            return actual.lstatSync(target as string);
          },
          statSync: (target: unknown) => {
            if (target === '/usr/bin/node' || target === '/opt/fd/cli.ts') return fileStat;
            return actual.statSync(target as string);
          },
          openSync: (target: unknown, ...rest: unknown[]) =>
            target === cfgPath ? 42 : (actual.openSync as (...args: unknown[]) => number)(target, ...rest),
          fstatSync: (fd: unknown) => (fd === 42 ? fileStat : actual.fstatSync(fd as number)),
          readFileSync: (target: unknown, ...rest: unknown[]) =>
            target === 42
              ? configText
              : (actual.readFileSync as (...args: unknown[]) => string)(target, ...rest),
          realpathSync: (target: unknown) => {
            if (target === '/opt/alias-tmp') return '/tmp';
            if (target === '/opt/alias-vartmp') return '/var/tmp';
            if (target === '/run') return '/run';
            if (
              target === '/opt/alias-tmp/fd-data' ||
              target === '/opt/alias-tmp/fd-data/homes' ||
              target === '/opt/alias-tmp/homes' ||
              target === '/opt/alias-vartmp/fd-sock' ||
              target === '/run/fd-data' ||
              target === '/run/fd-data/homes' ||
              target === '/run/fd-sock'
            ) {
              throw Object.assign(new Error(`ENOENT: ${String(target)}`), { code: 'ENOENT' });
            }
            return actual.realpathSync(target as string);
          },
          closeSync: (fd: unknown) => {
            if (fd !== 42) actual.closeSync(fd as number);
          },
          mkdirSync,
          chownSync,
          chmodSync,
        };
      });
      vi.doMock('node:child_process', async () => {
        const actual = await vi.importActual<typeof NodeChildProcess>('node:child_process');
        return {
          ...actual,
          spawnSync: (cmd: unknown, ...rest: unknown[]) =>
            cmd === 'systemd-run'
              ? { status: systemdAvailable ? 0 : 1 }
              : (actual.spawnSync as (...args: unknown[]) => unknown)(cmd, ...rest),
        };
      });
      try {
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        process.geteuid = () => 0;
        process.argv = ['node', 'home-ctl.ts', '--config', cfgPath, 'prepare-roots'];
        process.exitCode = undefined;
        process.stderr.write = (chunk: string | Uint8Array) => {
          stderr += String(chunk);
          return true;
        };
        await import('../src/home-ctl.ts');
        await vi.waitFor(() => expect(process.exitCode).toBe(1), { timeout: 2_000 });
        return {
          exitCode: process.exitCode,
          stderr,
          mkdirCalls: mkdirSync.mock.calls.length,
          chownCalls: chownSync.mock.calls.length,
          chmodCalls: chmodSync.mock.calls.length,
        };
      } finally {
        vi.doUnmock('node:fs');
        vi.doUnmock('node:child_process');
        vi.resetModules();
        if (savedPlatform) {
          Object.defineProperty(process, 'platform', savedPlatform);
        }
        process.geteuid = savedGeteuid;
        process.argv = savedArgv;
        process.exitCode = savedExitCode;
        process.stderr.write = savedStderrWrite;
      }
    };

    const tmpSystemd = await runMockedPrepareRoots({ sandbox: 'auto', dataDir: '/tmp/fd-sub' }, true);
    expect(tmpSystemd.exitCode).toBe(1);
    expect(tmpSystemd.stderr).toMatch(/PrivateTmp/i);
    expect(tmpSystemd.mkdirCalls).toBe(0);
    expect(tmpSystemd.chownCalls).toBe(0);
    expect(tmpSystemd.chmodCalls).toBe(0);

    const reservedUid = await runMockedPrepareRoots({ sandbox: 'uid', dataDir: '/tmp' }, false);
    expect(reservedUid.exitCode).toBe(1);
    expect(reservedUid.stderr).toMatch(/reserved system/i);
    expect(reservedUid.mkdirCalls).toBe(0);
    expect(reservedUid.chownCalls).toBe(0);
    expect(reservedUid.chmodCalls).toBe(0);

    const aliasDataSystemd = await runMockedPrepareRoots(
      { sandbox: 'auto', dataDir: '/opt/alias-tmp/fd-data' },
      true,
    );
    expect(aliasDataSystemd.exitCode).toBe(1);
    expect(aliasDataSystemd.stderr).toMatch(/PrivateTmp/i);
    expect(aliasDataSystemd.mkdirCalls).toBe(0);
    expect(aliasDataSystemd.chownCalls).toBe(0);
    expect(aliasDataSystemd.chmodCalls).toBe(0);

    const aliasSockSystemd = await runMockedPrepareRoots(
      { sandbox: 'auto', socketDir: '/opt/alias-vartmp/fd-sock' },
      true,
    );
    expect(aliasSockSystemd.exitCode).toBe(1);
    expect(aliasSockSystemd.stderr).toMatch(/PrivateTmp/i);
    expect(aliasSockSystemd.mkdirCalls).toBe(0);
    expect(aliasSockSystemd.chownCalls).toBe(0);
    expect(aliasSockSystemd.chmodCalls).toBe(0);

    const aliasReservedUid = await runMockedPrepareRoots(
      { sandbox: 'uid', socketDir: '/opt/alias-tmp' },
      false,
    );
    expect(aliasReservedUid.exitCode).toBe(1);
    expect(aliasReservedUid.stderr).toMatch(/reserved system/i);
    expect(aliasReservedUid.mkdirCalls).toBe(0);
    expect(aliasReservedUid.chownCalls).toBe(0);
    expect(aliasReservedUid.chmodCalls).toBe(0);
  });

  it('parses /proc status UIDs and builds server, systemd-run, and home-ctl invocations', () => {
    expect(parseProcStatusUids('Name:\tnode\nUid:\t61000\t61000\t61000\t61000\n')).toEqual([
      61_000, 61_000, 61_000, 61_000,
    ]);
    expect(parseProcStatusUids('Name:\tnode\n')).toEqual([]);
    expect(parseProcStatusGids('Name:\tnode\nGid:\t61000\t61000\t61000\t61000\n')).toEqual([
      61_000, 61_000, 61_000, 61_000,
    ]);
    expect(parseProcStatusGids('Name:\tnode\nGid:\t61000\t61000\n')).toEqual([]);
    expect(parseProcStatusGids('Name:\tnode\n')).toEqual([]);
    expect(parseProcStatusGroups('Name:\tnode\nGroups:\t\n')).toEqual([]);
    expect(parseProcStatusGroups('Name:\tnode\nGroups:\t60000\n')).toEqual([60_000]);
    expect(parseProcStatusGroups('Name:\tnode\nGroups:\t0 60000\n')).toEqual([0, 60_000]);
    expect(parseProcStatusGroups('Name:\tnode\nGroups:\tabc\n')).toBeNull();
    expect(parseProcStatusGroups('Name:\tnode\n')).toBeNull();

    const { baseConfig, cfgPath } = makeTempConfigDir();
    const { publicKey } = generateKeyPairSync('ed25519');
    const ticketKey = ticketKeyText(publicKey);
    const serverArgs = buildHomeServerArgs(baseConfig, 'k7m2q9xw4d', ticketKey);
    expect(serverArgs).toContain('--hosted');
    expect(serverArgs).toContain('--stop-with-stdin');
    expect(serverArgs).toContain(`--socket=${join(baseConfig.socketDir, 'k7m2q9xw4d', 'dashboard.sock')}`);
    expect(serverArgs).toContain(`--wall-socket=${join(baseConfig.socketDir, 'k7m2q9xw4d', 'wall.sock')}`);

    const optHomeEntry = '/opt/flightdeck/packages/host/src/home-entry.ts';
    const optPathCfg: HomeCtlConfig = {
      ...baseConfig,
      nodeBin: '/usr/bin/node',
      serverCli: '/opt/flightdeck/packages/server/src/cli.ts',
    };
    const sdArgs = buildSystemdRunArgs(
      optPathCfg,
      'k7m2q9xw4d',
      61_000,
      ticketKey,
      {
        PATH: '/usr/bin',
        TZ: 'UTC',
      },
      optHomeEntry,
    );
    expect(sdArgs).toContain('--pipe');
    expect(sdArgs).toContain('/usr/bin/setpriv');
    expect(sdArgs).toContain('--reuid=61000');
    expect(sdArgs).toContain('--regid=61000');
    expect(sdArgs).toContain('--clear-groups');
    expect(sdArgs).toContain('--inh-caps=-all');
    expect(sdArgs).toContain('--no-new-privs');
    expect(sdArgs).toContain(`ReadWritePaths=${join(optPathCfg.dataDir, 'homes', 'k7m2q9xw4d')}`);
    expect(sdArgs).toContain(`ReadWritePaths=${join(optPathCfg.socketDir, 'k7m2q9xw4d')}`);
    expect(sdArgs).toContain('ProtectHome=yes');
    expect(sdArgs).toContain('ProtectProc=invisible');
    expect(sdArgs).toContain('IPAddressDeny=127.0.0.0/8');
    expect(sdArgs).toContain('IPAddressAllow=1.1.1.1');
    expect(sdArgs).not.toContain('--input-type=module');
    expect(sdArgs).not.toContain('-e');
    const nodeIdx = sdArgs.indexOf(optPathCfg.nodeBin);
    expect(nodeIdx).toBeGreaterThan(-1);
    expect(sdArgs.slice(nodeIdx, nodeIdx + 5)).toEqual([
      optPathCfg.nodeBin,
      optHomeEntry,
      '61000',
      optPathCfg.serverCli,
      'start',
    ]);

    const percentCliCfg: HomeCtlConfig = { ...optPathCfg, serverCli: '/opt/app%foo/cli.ts' };
    const sdPercentArgs = buildSystemdRunArgs(
      percentCliCfg,
      'k7m2q9xw4d',
      61_000,
      ticketKey,
      { PATH: '/usr/bin' },
      optHomeEntry,
    );
    expect(sdPercentArgs).not.toContain('-e');
    expect(sdPercentArgs).not.toContain('--input-type=module');
    const pctNodeIdx = sdPercentArgs.indexOf(percentCliCfg.nodeBin);
    expect(sdPercentArgs.slice(pctNodeIdx, pctNodeIdx + 5)).toEqual([
      percentCliCfg.nodeBin,
      optHomeEntry,
      '61000',
      '/opt/app%foo/cli.ts',
      'start',
    ]);

    const homePathCfg: HomeCtlConfig = { ...optPathCfg, serverCli: '/home/runner/app/cli.ts' };
    const sdNoProtectHome = buildSystemdRunArgs(
      homePathCfg,
      'k7m2q9xw4d',
      61_000,
      ticketKey,
      { PATH: '/usr/bin' },
      optHomeEntry,
    );
    expect(sdNoProtectHome).not.toContain('ProtectHome=yes');

    const sdHomeEntryNoProtectHome = buildSystemdRunArgs(
      optPathCfg,
      'k7m2q9xw4d',
      61_000,
      ticketKey,
      { PATH: '/usr/bin' },
      '/home/runner/app/home-entry.ts',
    );
    expect(sdHomeEntryNoProtectHome).not.toContain('ProtectHome=yes');

    expect(
      buildHomeCtlInvocation(
        { configPath: cfgPath, homeCtlPath: '/opt/fd/home-ctl.ts', nodeBin: '/usr/bin/node', useSudo: true },
        ['prepare-roots'],
      ),
    ).toEqual({
      file: 'sudo',
      args: ['-n', '/usr/bin/node', '/opt/fd/home-ctl.ts', '--config', cfgPath, 'prepare-roots'],
    });
    expect(
      buildHomeCtlInvocation(
        { configPath: cfgPath, homeCtlPath: '/usr/local/bin/flightdeck-home-ctl', nodeBin: '/usr/bin/node' },
        ['stop', 'k7m2q9xw4d', '61000'],
      ),
    ).toEqual({
      file: '/usr/local/bin/flightdeck-home-ctl',
      args: ['--config', cfgPath, 'stop', 'k7m2q9xw4d', '61000'],
    });
  });
});

describe('isolated host lifecycle with stub home-ctl', () => {
  it('routes prepare-roots, run, stop, check-stopped, remove, UID lock/release, and CLI refusals cleanly', async () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, { ...baseConfig, hostUid: 50_000, hostGid: 50_000 });
    const loaded = loadHomeCtlConfig(cfgPath);

    const logFile = join(base, 'ctl.log');
    const stateFile = join(base, 'ctl-state.json');
    writeFileSync(stateFile, JSON.stringify({ allowRemove: false, checkStoppedOk: true }));
    const stubPath = join(base, 'stub-home-ctl.mjs');
    const stubScript = `
import { appendFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(argv[1], 'utf8'));
const cmd = argv[2];
const args = argv.slice(3);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd, args }) + '\\n');
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
if (cmd === 'prepare-roots') {
  mkdirSync(join(cfg.dataDir, 'homes'), { recursive: true, mode: 0o700 });
  mkdirSync(cfg.socketDir, { recursive: true, mode: 0o700 });
  process.exit(0);
}
if (cmd === 'run') {
  process.stdout.write('Flightdeck is running.\\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
  setTimeout(() => process.exit(0), 60000);
} else if (cmd === 'stop' || cmd === 'kill') {
  process.exit(0);
} else if (cmd === 'check-stopped') {
  if (!state.checkStoppedOk) {
    process.stderr.write('Home still runs.\\n');
    process.exit(1);
  }
  process.exit(0);
} else if (cmd === 'remove') {
  if (!state.allowRemove) {
    process.stdout.write(JSON.stringify({ folderRemoved: false, socketRemoved: false, note: 'held lock' }) + '\\n');
    process.exit(0);
  }
  rmSync(join(cfg.dataDir, 'homes', args[0]), { recursive: true, force: true });
  rmSync(join(cfg.socketDir, args[0]), { recursive: true, force: true });
  process.stdout.write(JSON.stringify({ folderRemoved: true, socketRemoved: true }) + '\\n');
  process.exit(0);
}
`;
    writeFileSync(stubPath, stubScript, { mode: 0o755 });
    chmodSync(stubPath, 0o755);

    const client = createHomeCtlClient({ config: loaded, configPath: cfgPath, homeCtlPath: stubPath });
    await client.prepareRoots();
    expect(existsSync(join(dataDir, 'homes'))).toBe(true);
    expect(existsSync(socketDir)).toBe(true);

    const { publicKey } = generateKeyPairSync('ed25519');
    const launcher = isolatedLauncher({
      client,
      config: loaded,
      configPath: cfgPath,
      homeCtlPath: stubPath,
      graceMs: 2_000,
      postKillTimeoutMs: 1_000,
    });
    const launched = launcher({
      name: 'k7m2q9xw4d',
      dataDir: join(dataDir, 'homes', 'k7m2q9xw4d'),
      origin: 'https://k7m2q9xw4d.example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: ticketKeyText(publicKey),
      uid: 61_000,
      sockets: {
        wall: join(socketDir, 'k7m2q9xw4d', 'wall.sock'),
        dashboard: join(socketDir, 'k7m2q9xw4d', 'dashboard.sock'),
      },
    });
    await launched.ready;
    await launched.stop();

    const dirPath = join(dataDir, 'directory.sqlite');
    const seeded = openDirectory(dirPath, {
      draw: (() => {
        const names = ['k7m2q9xw4d', 'm3n4p5q6r7'];
        let index = 0;
        return () => names[index++] ?? 'zzzzzzzzzz';
      })(),
    });
    seeded.invite('a@example.com', 1_000);
    const admitted = seeded.admit(
      { issuer: 'https://login.example.com', subject: 'sub-1', email: 'a@example.com' },
      1_100,
      { uidRange: { first: 61_000, count: 4 } },
    );
    seeded.close();
    if (!admitted || admitted === 'full') throw new Error('Expected admitted isolated home.');

    let out = '';
    const refusedNoCfg = run(['remove-home', 'k7m2q9xw4d', '--data', dataDir], {
      out: (text) => {
        out += text;
      },
      env: {},
      now: () => 2_000,
    });
    expect(refusedNoCfg).toBe(1);
    expect(out).toContain('isolated under UID 61000');

    await expect(
      startHost({
        dataDir,
        domain: 'example.com',
        listen: 0,
        frontDoorPort: 0,
        sockets: { dir: socketDir, maxHomes: 2 },
        oidc: {
          issuer: 'https://login.example.com',
          clientId: 'cid',
          clientSecret: 'secret',
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/--home-ctl-config/i);

    writeFileSync(stateFile, JSON.stringify({ allowRemove: false, checkStoppedOk: false }));
    out = '';
    const refusedRunning = run(
      ['remove-home', 'k7m2q9xw4d', '--data', dataDir, '--home-ctl-config', cfgPath, '--home-ctl', stubPath],
      {
        out: (text) => {
          out += text;
        },
        env: {},
        now: () => 2_100,
      },
    );
    expect(refusedRunning).toBe(1);
    expect(out).toContain('Home still runs.');

    writeFileSync(stateFile, JSON.stringify({ allowRemove: false, checkStoppedOk: true }));
    out = '';
    const lockedRemove = run(
      ['remove-home', 'k7m2q9xw4d', '--data', dataDir, '--home-ctl-config', cfgPath, '--home-ctl', stubPath],
      {
        out: (text) => {
          out += text;
        },
        env: {},
        now: () => 2_200,
      },
    );
    expect(lockedRemove).toBe(0);
    expect(out).toContain('held lock');

    const afterLocked = openDirectory(dirPath);
    expect(afterLocked.retiredHome('k7m2q9xw4d')?.uidReleased).toBe(false);
    afterLocked.close();

    writeFileSync(stateFile, JSON.stringify({ allowRemove: true, checkStoppedOk: true }));
    mkdirSync(join(dataDir, 'homes', 'k7m2q9xw4d'), { recursive: true, mode: 0o700 });
    const hostLogs: string[] = [];
    const host = await startHost({
      dataDir,
      domain: 'example.com',
      listen: 0,
      frontDoorPort: 0,
      sockets: { dir: socketDir, maxHomes: 2 },
      isolation: {
        configPath: cfgPath,
        homeCtlPath: stubPath,
        verifyRootOwned: false,
        enforceHostIdentity: false,
      },
      oidc: {
        issuer: 'https://login.example.com',
        clientId: 'cid',
        clientSecret: 'secret',
      },
      allowLoopbackHttp: true,
      log: (home, line) => {
        hostLogs.push(`[${home}] ${line}`);
      },
    });
    await host.close();

    const afterStartupRetry = openDirectory(dirPath);
    expect(afterStartupRetry.retiredHome('k7m2q9xw4d')?.uidReleased).toBe(true);
    afterStartupRetry.close();

    const logged = readFileSync(logFile, 'utf8');
    expect(logged).toContain('"cmd":"prepare-roots"');
    expect(logged).toContain('"cmd":"run"');
    expect(logged).toContain('"cmd":"stop"');
    expect(logged).toContain('"cmd":"check-stopped"');
    expect(logged).toContain('"cmd":"remove"');
    expect(hostLogs).toBeDefined();

    const mixDir = mkdtempSync(join(tmpdir(), 'fds-mix-'));
    const mixSock = mkdtempSync('/tmp/fds-ms-');
    onTestFinished(() => {
      rmSync(mixDir, { recursive: true, force: true });
      rmSync(mixSock, { recursive: true, force: true });
    });
    const mixDb = openDirectory(join(mixDir, 'directory.sqlite'));
    mixDb.invite('plain@example.com', 1_000);
    mixDb.admit(
      { issuer: 'https://login.example.com', subject: 'sub-plain', email: 'plain@example.com' },
      1_100,
    );
    mixDb.close();
    const mixCfgPath = join(base, 'etc', 'mix.json');
    writeCfg(mixCfgPath, {
      ...baseConfig,
      dataDir: mixDir,
      socketDir: mixSock,
    });
    await expect(
      startHost({
        dataDir: mixDir,
        domain: 'example.com',
        listen: 0,
        frontDoorPort: 0,
        sockets: { dir: mixSock, maxHomes: 2 },
        isolation: {
          configPath: mixCfgPath,
          homeCtlPath: stubPath,
          verifyRootOwned: false,
          enforceHostIdentity: false,
        },
        oidc: {
          issuer: 'https://login.example.com',
          clientId: 'cid',
          clientSecret: 'secret',
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/no assigned UID/i);
  });

  it('checks the absolute home lock path regardless of an unwritable working directory', async () => {
    const base = mkdtempSync('/tmp/fds-lockcwd-');
    const roCwd = join(base, 'ro-cwd');
    const homeDir = join(base, 'home');
    mkdirSync(roCwd, { recursive: true, mode: 0o555 });
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    chmodSync(roCwd, 0o555);
    onTestFinished(() => {
      try {
        chmodSync(roCwd, 0o755);
      } catch {
        void 0;
      }
      rmSync(base, { recursive: true, force: true });
    });

    const lockPath = join(homeDir, 'lock.db');
    const unlockInit = lockFolder(homeDir, lockPath);
    unlockInit();

    const currentUid = process.getuid?.() ?? 0;
    const savedCwd = process.cwd();
    try {
      process.chdir(roCwd);
      expect(() => verifyUnheldHomeLock(homeDir, currentUid)).not.toThrow();
      expect(existsSync(join(roCwd, 'lock.db'))).toBe(false);

      const serverIndexUrl = pathToFileURL(resolve(savedCwd, 'packages', 'server', 'src', 'index.ts')).href;
      const holderScript = `
        import { lockFolder } from ${JSON.stringify(serverIndexUrl)};
        const release = lockFolder(process.argv[1], process.argv[2]);
        process.stdout.write('LOCKED\\n');
        process.stdin.resume();
        const done = () => { release(); process.exit(0); };
        process.stdin.once('end', done);
        process.stdin.once('close', done);
        setTimeout(done, 30000);
      `;
      const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript, homeDir, lockPath], {
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const holderClosed = new Promise<void>((resolveDone) => {
        holder.once('close', () => resolveDone());
        holder.once('error', () => resolveDone());
      });
      try {
        await new Promise<void>((resolveLocked, rejectLocked) => {
          const timer = setTimeout(() => rejectLocked(new Error('lock holder timed out')), 5_000);
          holder.stdout.on('data', () => {
            clearTimeout(timer);
            resolveLocked();
          });
          holder.once('error', (cause) => {
            clearTimeout(timer);
            rejectLocked(cause);
          });
        });
        expect(() => verifyUnheldHomeLock(homeDir, currentUid)).toThrow(AlreadyRunningError);
        expect(existsSync(join(roCwd, 'lock.db'))).toBe(false);
      } finally {
        holder.stdin.end();
        await holderClosed;
      }
    } finally {
      process.chdir(savedCwd);
    }
  });

  it('retries unreleased retired UIDs on startup even when both folders are already absent', async () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
    const logFile = join(base, 'ctl-absent.log');
    const stubPath = join(base, 'stub-absent.mjs');
    writeFileSync(
      stubPath,
      `
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(argv[1], 'utf8'));
const cmd = argv[2];
const args = argv.slice(3);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd, args }) + '\\n');
if (cmd === 'prepare-roots') {
  mkdirSync(join(cfg.dataDir, 'homes'), { recursive: true, mode: 0o700 });
  mkdirSync(cfg.socketDir, { recursive: true, mode: 0o700 });
  process.exit(0);
}
if (cmd === 'remove') {
  process.stdout.write(JSON.stringify({ folderRemoved: true, socketRemoved: true }) + '\\n');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(stubPath, 0o755);

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dbPath = join(dataDir, 'directory.sqlite');
    const seeded = openDirectory(dbPath, {
      draw: (() => {
        const names = ['aaaaaaaaaa', 'bbbbbbbbbb'];
        let i = 0;
        return () => names[i++] ?? 'zzzzzzzzzz';
      })(),
    });
    seeded.invite('one@example.com', 1_000);
    seeded.admit(
      { issuer: 'https://login.example.com', subject: 'sub-one', email: 'one@example.com' },
      1_100,
      { uidRange: { first: 61_000, count: 1 } },
    );
    expect(seeded.removeHome('aaaaaaaaaa', 1_200)).toBe(true);
    expect(seeded.retiredHome('aaaaaaaaaa')?.uidReleased).toBe(false);
    seeded.close();

    expect(existsSync(join(dataDir, 'homes', 'aaaaaaaaaa'))).toBe(false);
    expect(existsSync(join(socketDir, 'aaaaaaaaaa'))).toBe(false);

    const host = await startHost({
      dataDir,
      domain: 'example.com',
      listen: 0,
      frontDoorPort: 0,
      sockets: { dir: socketDir, maxHomes: 1 },
      isolation: {
        configPath: cfgPath,
        homeCtlPath: stubPath,
        verifyRootOwned: false,
        enforceHostIdentity: false,
      },
      oidc: {
        issuer: 'https://login.example.com',
        clientId: 'cid',
        clientSecret: 'secret',
      },
      allowLoopbackHttp: true,
    });
    await host.close();

    const reopened = openDirectory(dbPath, { draw: () => 'bbbbbbbbbb' });
    onTestFinished(() => reopened.close());
    expect(reopened.retiredHome('aaaaaaaaaa')?.uidReleased).toBe(true);
    reopened.invite('two@example.com', 1_300);
    const readmitted = reopened.admit(
      { issuer: 'https://login.example.com', subject: 'sub-two', email: 'two@example.com' },
      1_400,
      { uidRange: { first: 61_000, count: 1 } },
    );
    expect(readmitted).not.toBe('full');
    if (!readmitted || readmitted === 'full') throw new Error('Expected UID reuse.');
    expect(readmitted.home.uid).toBe(61_000);
    expect(readFileSync(logFile, 'utf8')).toContain('"cmd":"remove"');
  });

  it('waits for delayed client.stop() and client.kill() before resolving exited or stop()', async () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
    const { publicKey } = generateKeyPairSync('ed25519');
    const ticketKey = ticketKeyText(publicKey);

    const stopStub = join(base, 'stub-stop.mjs');
    writeFileSync(
      stopStub,
      `
process.stdout.write('Flightdeck is running.\\n');
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
process.stdin.once('close', () => process.exit(0));
setTimeout(() => process.exit(0), 60000);
`,
      { mode: 0o755 },
    );
    chmodSync(stopStub, 0o755);

    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolveGate) => {
      releaseStop = resolveGate;
    });
    const stopClient = {
      prepareRoots: async () => undefined,
      stop: async () => {
        await stopGate;
      },
      kill: async () => undefined,
      checkStopped: async () => undefined,
      remove: async () => ({ folderRemoved: true, socketRemoved: true }),
      checkStoppedSync: () => undefined,
      removeSync: () => ({ folderRemoved: true, socketRemoved: true }),
    };
    const launchedStop = isolatedLauncher({
      client: stopClient,
      config: baseConfig,
      configPath: cfgPath,
      homeCtlPath: stopStub,
      graceMs: 2_000,
      postKillTimeoutMs: 2_000,
    })({
      name: 'k7m2q9xw4d',
      dataDir: join(dataDir, 'homes', 'k7m2q9xw4d'),
      origin: 'https://k7m2q9xw4d.example.com',
      frontDoor: 'https://app.example.com',
      ticketKey,
      uid: 61_000,
      sockets: {
        wall: join(socketDir, 'k7m2q9xw4d', 'wall.sock'),
        dashboard: join(socketDir, 'k7m2q9xw4d', 'dashboard.sock'),
      },
    });
    await launchedStop.ready;
    let stopExitedSettled = false;
    let stopPromiseSettled = false;
    void launchedStop.exited.then(() => {
      stopExitedSettled = true;
    });
    const stopPromise = launchedStop.stop().then(() => {
      stopPromiseSettled = true;
    });
    await new Promise((done) => setTimeout(done, 150));
    expect(stopExitedSettled).toBe(false);
    expect(stopPromiseSettled).toBe(false);
    releaseStop();
    await Promise.all([launchedStop.exited, stopPromise]);
    expect(stopExitedSettled).toBe(true);
    expect(stopPromiseSettled).toBe(true);

    const pidFile = join(base, 'kill-child.pid');
    const killStub = join(base, 'stub-kill.mjs');
    writeFileSync(
      killStub,
      `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write('Flightdeck is running.\\n');
process.stdin.resume();
setInterval(() => undefined, 60000);
`,
      { mode: 0o755 },
    );
    chmodSync(killStub, 0o755);

    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolveGate) => {
      releaseKill = resolveGate;
    });
    let killCalled!: () => void;
    const killStarted = new Promise<void>((resolveStarted) => {
      killCalled = resolveStarted;
    });
    const killClient = {
      prepareRoots: async () => undefined,
      stop: async () => undefined,
      kill: async () => {
        killCalled();
        try {
          process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
        } catch {
          void 0;
        }
        await killGate;
      },
      checkStopped: async () => undefined,
      remove: async () => ({ folderRemoved: true, socketRemoved: true }),
      checkStoppedSync: () => undefined,
      removeSync: () => ({ folderRemoved: true, socketRemoved: true }),
    };
    const launchedKill = isolatedLauncher({
      client: killClient,
      config: baseConfig,
      configPath: cfgPath,
      homeCtlPath: killStub,
      graceMs: 50,
      postKillTimeoutMs: 2_000,
    })({
      name: 'm3n4p5q6r7',
      dataDir: join(dataDir, 'homes', 'm3n4p5q6r7'),
      origin: 'https://m3n4p5q6r7.example.com',
      frontDoor: 'https://app.example.com',
      ticketKey,
      uid: 61_001,
      sockets: {
        wall: join(socketDir, 'm3n4p5q6r7', 'wall.sock'),
        dashboard: join(socketDir, 'm3n4p5q6r7', 'dashboard.sock'),
      },
    });
    await launchedKill.ready;
    let killExitedSettled = false;
    let killPromiseSettled = false;
    void launchedKill.exited.then(() => {
      killExitedSettled = true;
    });
    const killPromise = launchedKill.stop().then(() => {
      killPromiseSettled = true;
    });
    await killStarted;
    await new Promise((done) => setTimeout(done, 150));
    expect(killExitedSettled).toBe(false);
    expect(killPromiseSettled).toBe(false);
    releaseKill();
    await Promise.all([launchedKill.exited, killPromise]);
    expect(killExitedSettled).toBe(true);
    expect(killPromiseSettled).toBe(true);
  });

  it('keeps the supervisor restart barrier held past a timed-out control stop', async () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
    const { publicKey } = generateKeyPairSync('ed25519');
    const ticketKey = ticketKeyText(publicKey);

    const launchLog = join(base, 'launches.log');
    const stub = join(base, 'stub-restart.mjs');
    writeFileSync(
      stub,
      `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launchLog)}, 'run\\n');
process.stdout.write('Flightdeck is running.\\n');
process.stdin.resume();
process.stdin.once('end', () => process.exit(0));
process.stdin.once('close', () => process.exit(0));
setTimeout(() => process.exit(0), 60000);
`,
      { mode: 0o755 },
    );
    chmodSync(stub, 0o755);

    const launchCount = (): number => {
      if (!existsSync(launchLog)) return 0;
      return readFileSync(launchLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0).length;
    };

    let releaseStop!: () => void;
    let firstStop = true;
    const stopGate = new Promise<void>((resolveGate) => {
      releaseStop = resolveGate;
    });
    const client = {
      prepareRoots: async () => undefined,
      stop: async () => {
        if (firstStop) {
          firstStop = false;
          await stopGate;
        }
      },
      kill: async () => undefined,
      checkStopped: async () => undefined,
      remove: async () => ({ folderRemoved: true, socketRemoved: true }),
      checkStoppedSync: () => undefined,
      removeSync: () => ({ folderRemoved: true, socketRemoved: true }),
    };

    const supervisor = createSupervisor({
      root: dataDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey,
      launcher: isolatedLauncher({
        client,
        config: baseConfig,
        configPath: cfgPath,
        homeCtlPath: stub,
        graceMs: 50,
        postKillTimeoutMs: 50,
      }),
      sockets: { dir: socketDir, maxHomes: 2 },
      uidOf: () => 61_000,
      skipDirSetup: true,
      probeSocket: async () => true,
    });

    try {
      supervisor.start('k7m2q9xw4d');
      await vi.waitFor(() => expect(supervisor.route('k7m2q9xw4d').state).toBe('running'), {
        timeout: 10_000,
      });
      expect(launchCount()).toBe(1);

      const stopPromise = supervisor.stop('k7m2q9xw4d');
      supervisor.start('k7m2q9xw4d');
      await expect(stopPromise).rejects.toThrow(/timed out/i);

      await new Promise((done) => setTimeout(done, 100));
      expect(launchCount()).toBe(1);

      releaseStop();
      await vi.waitFor(() => expect(launchCount()).toBe(2), { timeout: 10_000 });
      await vi.waitFor(() => expect(supervisor.route('k7m2q9xw4d').state).toBe('running'), {
        timeout: 10_000,
      });
    } finally {
      releaseStop();
      await supervisor.close();
    }
  });

  it('keeps the production HomeCtlClient restart barrier held past 15s for stop and kill', async () => {
    const waitRealMs = (ms: number): Promise<void> =>
      new Promise<void>((resolveWait) => {
        const id = setInterval(() => {
          clearInterval(id);
          resolveWait();
        }, ms);
      });

    const waitPidGone = (pid: number): Promise<void> =>
      new Promise<void>((resolveGone, rejectGone) => {
        const deadline = Date.now() + 10_000;
        const id = setInterval(() => {
          try {
            process.kill(pid, 0);
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'ESRCH') {
              clearInterval(id);
              resolveGone();
              return;
            }
          }
          if (Date.now() >= deadline) {
            clearInterval(id);
            rejectGone(new Error(`Timed out waiting for PID ${pid} to exit.`));
          }
        }, 10);
      });

    const runScenario = async (mode: 'stop' | 'kill'): Promise<void> => {
      const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
      writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
      const { publicKey } = generateKeyPairSync('ed25519');
      const ticketKey = ticketKeyText(publicKey);

      const sockets = new Set<NetSocket>();
      let connectedCount = 0;
      const waiters: Array<() => void> = [];
      const gateServer = createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.once('close', () => sockets.delete(socket));
        connectedCount += 1;
        const next = waiters.shift();
        if (next) next();
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        gateServer.once('error', rejectListen);
        gateServer.listen(0, '127.0.0.1', () => resolveListen());
      });
      const address = gateServer.address();
      if (!address || typeof address === 'string') {
        gateServer.close();
        throw new Error('Expected loopback TCP gate port.');
      }
      const gatePort = address.port;
      const waitGateConnection = (expected: number): Promise<void> =>
        new Promise<void>((resolveConnected, rejectConnected) => {
          if (connectedCount >= expected) {
            resolveConnected();
            return;
          }
          const deadline = Date.now() + 10_000;
          const id = setInterval(() => {
            if (Date.now() >= deadline) {
              clearInterval(id);
              rejectConnected(new Error(`Timed out waiting for ${mode} control gate connection.`));
            }
          }, 25);
          waiters.push(() => {
            clearInterval(id);
            resolveConnected();
          });
        });

      const launchLog = join(base, 'launches.log');
      const pidFile = join(base, 'run.pid');
      const stateFile = join(base, 'state.json');
      const doneFile = join(base, 'held.once');
      writeFileSync(stateFile, JSON.stringify({ launches: 0 }));

      const stub = join(base, 'stub-ctl-timeout.mjs');
      writeFileSync(
        stub,
        `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
const cmd = process.argv[4];
const mode = ${JSON.stringify(mode)};
const port = ${gatePort};
const launchLog = ${JSON.stringify(launchLog)};
const pidFile = ${JSON.stringify(pidFile)};
const stateFile = ${JSON.stringify(stateFile)};
const doneFile = ${JSON.stringify(doneFile)};
const holdOnGate = () =>
  new Promise((resolveHold) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = () => resolveHold();
    s.once('close', done);
    s.once('error', done);
    setTimeout(done, 60000);
  });
if (cmd === 'run') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  st.launches += 1;
  writeFileSync(stateFile, JSON.stringify(st));
  appendFileSync(launchLog, 'run\\n');
  writeFileSync(pidFile, String(process.pid));
  process.stdout.write('Flightdeck is running.\\n');
  process.stdin.resume();
  if (!(mode === 'kill' && st.launches === 1)) {
    process.stdin.once('end', () => process.exit(0));
    process.stdin.once('close', () => process.exit(0));
  }
  setTimeout(() => process.exit(0), 60000);
} else if (cmd === 'stop') {
  if (mode === 'stop' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else if (cmd === 'kill') {
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
  } catch {}
  if (mode === 'kill' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else {
  process.exit(0);
}
`,
        { mode: 0o755 },
      );
      chmodSync(stub, 0o755);

      const launchCount = (): number => {
        if (!existsSync(launchLog)) return 0;
        return readFileSync(launchLog, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0).length;
      };

      const client = createHomeCtlClient({ config: baseConfig, configPath: cfgPath, homeCtlPath: stub });
      const baseLauncher = isolatedLauncher({
        client,
        config: baseConfig,
        configPath: cfgPath,
        homeCtlPath: stub,
        graceMs: 2_000,
        postKillTimeoutMs: 2_000,
      });
      let launchCalls = 0;
      const launcher: Launcher = (launch) => {
        launchCalls += 1;
        return baseLauncher(launch);
      };
      const supervisor = createSupervisor({
        root: dataDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey,
        launcher,
        sockets: { dir: socketDir, maxHomes: 2 },
        uidOf: () => 61_000,
        skipDirSetup: true,
        startupTimeoutMs: 60_000,
        closeTimeoutMs: 60_000,
        probeSocket: async () => true,
      });

      try {
        supervisor.start('k7m2q9xw4d');
        await vi.waitFor(() => expect(supervisor.route('k7m2q9xw4d').state).toBe('running'), {
          timeout: 10_000,
        });
        expect(launchCalls).toBe(1);
        expect(launchCount()).toBe(1);
        const firstPid = Number(readFileSync(pidFile, 'utf8').trim());

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const stopPromise = supervisor.stop('k7m2q9xw4d');
        const stopAssertion = expect(stopPromise).rejects.toThrow(/timed out/i);
        supervisor.start('k7m2q9xw4d');

        if (mode === 'kill') {
          await vi.advanceTimersByTimeAsync(2_100);
        }
        await waitGateConnection(1);
        await waitPidGone(firstPid);
        await waitRealMs(50);

        await vi.advanceTimersByTimeAsync(2_100);
        await stopAssertion;

        await vi.advanceTimersByTimeAsync(20_000);
        expect(launchCalls).toBe(1);
        await waitRealMs(50);
        expect(launchCalls).toBe(1);
        expect(launchCount()).toBe(1);

        vi.useRealTimers();
        for (const socket of sockets) {
          socket.destroy();
        }
        await vi.waitFor(() => expect(launchCalls).toBe(2), { timeout: 10_000 });
        await vi.waitFor(() => expect(launchCount()).toBe(2), { timeout: 10_000 });
        await vi.waitFor(() => expect(supervisor.route('k7m2q9xw4d').state).toBe('running'), {
          timeout: 10_000,
        });
      } finally {
        vi.useRealTimers();
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolveClose) => gateServer.close(() => resolveClose()));
        await supervisor.close();
      }
    };

    await runScenario('stop');
    await runScenario('kill');
  });

  it('keeps host.lock held across failed close until lingering stop or kill helper exits', async () => {
    const runCrossHostScenario = async (mode: 'stop' | 'kill'): Promise<void> => {
      const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
      writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDir, 'homes'), { recursive: true, mode: 0o700 });
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });

      const seeded = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => 'k7m2q9xw4d',
      });
      seeded.invite('a@example.com', 1_000);
      const admitted = seeded.admit(
        { issuer: 'https://login.example.com', subject: 'sub-1', email: 'a@example.com' },
        1_100,
        { uidRange: { first: 61_000, count: 4 } },
      );
      seeded.close();
      if (!admitted || admitted === 'full') throw new Error('Expected admitted isolated home.');

      const sockets = new Set<NetSocket>();
      let connectedCount = 0;
      const gateServer = createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.once('close', () => sockets.delete(socket));
        connectedCount += 1;
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        gateServer.once('error', rejectListen);
        gateServer.listen(0, '127.0.0.1', () => resolveListen());
      });
      const address = gateServer.address();
      if (!address || typeof address === 'string') {
        gateServer.close();
        throw new Error('Expected loopback TCP gate port.');
      }
      const gatePort = address.port;

      const launchLog = join(base, 'launches.log');
      const pidFile = join(base, 'run.pid');
      const stateFile = join(base, 'state.json');
      const doneFile = join(base, 'held.once');
      writeFileSync(stateFile, JSON.stringify({ launches: 0 }));

      const stub = join(base, 'stub-cross-host.mjs');
      writeFileSync(
        stub,
        `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
const cfg = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const cmd = process.argv[4];
const mode = ${JSON.stringify(mode)};
const port = ${gatePort};
const launchLog = ${JSON.stringify(launchLog)};
const pidFile = ${JSON.stringify(pidFile)};
const stateFile = ${JSON.stringify(stateFile)};
const doneFile = ${JSON.stringify(doneFile)};
const holdOnGate = () =>
  new Promise((resolveHold) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = () => resolveHold();
    s.once('close', done);
    s.once('error', done);
    setTimeout(done, 60000);
  });
if (cmd === 'prepare-roots') {
  mkdirSync(join(cfg.dataDir, 'homes'), { recursive: true, mode: 0o700 });
  mkdirSync(cfg.socketDir, { recursive: true, mode: 0o700 });
  process.exit(0);
} else if (cmd === 'run') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  st.launches += 1;
  writeFileSync(stateFile, JSON.stringify(st));
  appendFileSync(launchLog, 'run\\n');
  writeFileSync(pidFile, String(process.pid));
  process.stdout.write('Flightdeck is running.\\n');
  process.stdin.resume();
  if (!(mode === 'kill' && st.launches === 1)) {
    process.stdin.once('end', () => process.exit(0));
    process.stdin.once('close', () => process.exit(0));
  }
  setTimeout(() => process.exit(0), 60000);
} else if (cmd === 'stop') {
  if (mode === 'stop' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else if (cmd === 'kill') {
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
  } catch {}
  if (mode === 'kill' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else if (cmd === 'check-stopped') {
  process.exit(0);
} else if (cmd === 'remove') {
  process.stdout.write(JSON.stringify({ folderRemoved: true, socketRemoved: true }) + '\\n');
  process.exit(0);
} else {
  process.exit(0);
}
`,
        { mode: 0o755 },
      );
      chmodSync(stub, 0o755);

      const launchCount = (): number => {
        if (!existsSync(launchLog)) return 0;
        return readFileSync(launchLog, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0).length;
      };

      const sharedOptions = {
        dataDir,
        domain: 'example.com',
        listen: 0,
        frontDoorPort: 0,
        sockets: { dir: socketDir, maxHomes: 2 },
        isolation: {
          configPath: cfgPath,
          homeCtlPath: stub,
          verifyRootOwned: false,
          enforceHostIdentity: false,
        },
        oidc: {
          issuer: 'https://login.example.com',
          clientId: 'cid',
          clientSecret: 'secret',
        },
        allowLoopbackHttp: true,
      };
      const hostBOptions = {
        ...sharedOptions,
        childStopGraceMs: 2_000,
        childPostKillTimeoutMs: 2_000,
      };

      let hostB: Awaited<ReturnType<typeof startHost>> | undefined;
      try {
        const hostA = await startHost({
          ...sharedOptions,
          childStopGraceMs: 250,
          childPostKillTimeoutMs: 250,
          closeTimeoutMs: 2_000,
        });
        await vi.waitFor(() => expect(launchCount()).toBe(1), { timeout: 10_000 });
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });

        await expect(hostA.close()).rejects.toThrow(/Failed to close Flightdeck host cleanly/i);
        expect(connectedCount).toBe(1);
        expect(sockets.size).toBe(1);

        await expect(startHost(hostBOptions)).rejects.toThrow(/Flightdeck host is already running/i);
        expect(launchCount()).toBe(1);

        await new Promise((done) => setTimeout(done, 100));
        expect(sockets.size).toBe(1);
        await expect(startHost(hostBOptions)).rejects.toThrow(/Flightdeck host is already running/i);
        expect(launchCount()).toBe(1);

        for (const socket of sockets) {
          socket.destroy();
        }
        await vi.waitFor(
          () => {
            const release = acquireHostLock(dataDir);
            release();
          },
          { timeout: 10_000 },
        );

        hostB = await startHost(hostBOptions);
        await vi.waitFor(() => expect(launchCount()).toBe(2), { timeout: 10_000 });
        await hostB.close();
        hostB = undefined;
      } finally {
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolveClose) => gateServer.close(() => resolveClose()));
        if (hostB !== undefined) {
          await hostB.close();
        }
        await vi.waitFor(
          () => {
            const release = acquireHostLock(dataDir);
            release();
          },
          { timeout: 10_000 },
        );
      }
    };

    await runCrossHostScenario('stop');
    await runCrossHostScenario('kill');
  });

  it('preserves the host.lock barrier across CLI shutdown until lingering stop or kill helper exits', async () => {
    const hostCliPath = resolve(process.cwd(), 'packages', 'host', 'src', 'cli.ts');
    const runCliScenario = async (mode: 'stop' | 'kill'): Promise<void> => {
      const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
      writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDir, 'homes'), { recursive: true, mode: 0o700 });
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });

      const secretFile = join(base, 'oidc-secret');
      writeFileSync(secretFile, 'test-client-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);

      const seeded = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => 'k7m2q9xw4d',
      });
      seeded.invite('a@example.com', 1_000);
      const admitted = seeded.admit(
        { issuer: 'https://login.example.com', subject: 'sub-1', email: 'a@example.com' },
        1_100,
        { uidRange: { first: 61_000, count: 4 } },
      );
      seeded.close();
      if (!admitted || admitted === 'full') throw new Error('Expected admitted isolated home.');

      const sockets = new Set<NetSocket>();
      let connectedCount = 0;
      const gateServer = createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.once('close', () => sockets.delete(socket));
        connectedCount += 1;
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        gateServer.once('error', rejectListen);
        gateServer.listen(0, '127.0.0.1', () => resolveListen());
      });
      const address = gateServer.address();
      if (!address || typeof address === 'string') {
        gateServer.close();
        throw new Error('Expected loopback TCP gate port.');
      }
      const gatePort = address.port;

      const launchLog = join(base, 'launches.log');
      const pidFile = join(base, 'run.pid');
      const stateFile = join(base, 'state.json');
      const doneFile = join(base, 'held.once');
      writeFileSync(stateFile, JSON.stringify({ launches: 0 }));

      const stub = join(base, 'stub-cli-barrier.mjs');
      writeFileSync(
        stub,
        `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
const cfg = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const cmd = process.argv[4];
const mode = ${JSON.stringify(mode)};
const port = ${gatePort};
const launchLog = ${JSON.stringify(launchLog)};
const pidFile = ${JSON.stringify(pidFile)};
const stateFile = ${JSON.stringify(stateFile)};
const doneFile = ${JSON.stringify(doneFile)};
const holdOnGate = () =>
  new Promise((resolveHold) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = () => resolveHold();
    s.once('close', done);
    s.once('error', done);
    setTimeout(done, 60000);
  });
if (cmd === 'prepare-roots') {
  mkdirSync(join(cfg.dataDir, 'homes'), { recursive: true, mode: 0o700 });
  mkdirSync(cfg.socketDir, { recursive: true, mode: 0o700 });
  process.exit(0);
} else if (cmd === 'run') {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'));
  st.launches += 1;
  writeFileSync(stateFile, JSON.stringify(st));
  appendFileSync(launchLog, 'run\\n');
  writeFileSync(pidFile, String(process.pid));
  process.stdout.write('Flightdeck is running.\\n');
  process.stdin.resume();
  if (!(mode === 'kill' && st.launches === 1)) {
    process.stdin.once('end', () => process.exit(0));
    process.stdin.once('close', () => process.exit(0));
  }
  setTimeout(() => process.exit(0), 60000);
} else if (cmd === 'stop') {
  if (mode === 'stop' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else if (cmd === 'kill') {
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
  } catch {}
  if (mode === 'kill' && !existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else if (cmd === 'check-stopped') {
  process.exit(0);
} else if (cmd === 'remove') {
  process.stdout.write(JSON.stringify({ folderRemoved: true, socketRemoved: true }) + '\\n');
  process.exit(0);
} else {
  process.exit(0);
}
`,
        { mode: 0o755 },
      );
      chmodSync(stub, 0o755);

      const preloadPath = join(base, 'preload-host.mjs');
      writeFileSync(
        preloadPath,
        [
          "import { registerHooks } from 'node:module';",
          'registerHooks({',
          '  load(url, context, nextLoad) {',
          '    const loaded = nextLoad(url, context);',
          "    if (url.endsWith('/packages/host/src/host.ts') && loaded.source) {",
          "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
          '      return {',
          '        ...loaded,',
          '        source: text.replace(',
          "          'export async function startHost(options: HostOptions): Promise<Host> {',",
          "          'export async function startHost(options: HostOptions): Promise<Host> { const grace = Number(process.env.TEST_GRACE_MS ?? 2000); const postKill = Number(process.env.TEST_POST_KILL_MS ?? 2000); const iso = options.isolation ? { ...options.isolation, verifyRootOwned: false, enforceHostIdentity: false } : undefined; return __origStartHost({ ...options, ...(iso ? { isolation: iso } : {}), childStopGraceMs: grace, childPostKillTimeoutMs: postKill, closeTimeoutMs: 2000 }); }\\nasync function __origStartHost(options: HostOptions): Promise<Host> {',",
          '        ),',
          '      };',
          '    }',
          '    return loaded;',
          '  },',
          '});',
        ].join('\n'),
        { mode: 0o644 },
      );

      const launchCount = (): number => {
        if (!existsSync(launchLog)) return 0;
        return readFileSync(launchLog, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0).length;
      };

      const cliArgs = [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.com',
        '--listen',
        '0',
        '--socket-dir',
        socketDir,
        '--max-homes',
        '2',
        '--home-ctl-config',
        cfgPath,
        '--home-ctl',
        stub,
        '--oidc-issuer',
        'https://login.example.com',
        '--oidc-client-id',
        'cid',
        '--oidc-client-secret-file',
        secretFile,
      ];

      const spawned: Array<ReturnType<typeof spawn>> = [];
      const spawnCli = (graceMs: number, postKillMs: number) => {
        const child = spawn(process.execPath, cliArgs, {
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: base,
            TEST_GRACE_MS: String(graceMs),
            TEST_POST_KILL_MS: String(postKillMs),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        const closed = new Promise<number | null>((resolveClosed) => {
          child.once('close', (code) => resolveClosed(code));
          child.once('error', () => resolveClosed(1));
        });
        spawned.push(child);
        return { child, closed, stdout: () => stdout, stderr: () => stderr };
      };

      try {
        const cli1 = spawnCli(250, 250);
        await vi.waitFor(() => expect(cli1.stdout()).toContain('Flightdeck host is running.\n'), {
          timeout: 15_000,
        });
        await vi.waitFor(() => expect(launchCount()).toBe(1), { timeout: 10_000 });
        await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });

        cli1.child.kill('SIGTERM');
        await vi.waitFor(() => expect(cli1.stderr()).toContain('Failed to stop Flightdeck host cleanly.\n'), {
          timeout: 15_000,
        });
        await vi.waitFor(() => expect(connectedCount).toBe(1), { timeout: 10_000 });
        expect(sockets.size).toBe(1);

        await new Promise((done) => setTimeout(done, 200));
        expect(cli1.child.exitCode).toBeNull();
        expect(cli1.child.signalCode).toBeNull();
        expect(sockets.size).toBe(1);

        const cli2 = spawnCli(2_000, 2_000);
        const cli2Code = await cli2.closed;
        expect(cli2Code).toBe(1);
        expect(cli2.stdout()).toBe('');
        expect(cli2.stderr()).toMatch(/Flightdeck host is already running/i);
        expect(launchCount()).toBe(1);

        for (const socket of sockets) {
          socket.destroy();
        }
        const cli1Code = await cli1.closed;
        expect(cli1Code).toBe(1);

        const cli3 = spawnCli(2_000, 2_000);
        await vi.waitFor(() => expect(cli3.stdout()).toContain('Flightdeck host is running.\n'), {
          timeout: 15_000,
        });
        await vi.waitFor(() => expect(launchCount()).toBe(2), { timeout: 10_000 });

        cli3.child.kill('SIGTERM');
        const cli3Code = await cli3.closed;
        expect(cli3Code).toBe(0);
      } finally {
        for (const socket of sockets) {
          socket.destroy();
        }
        for (const child of spawned) {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
          }
        }
        await new Promise<void>((resolveClose) => gateServer.close(() => resolveClose()));
      }
    };

    await runCliScenario('stop');
    await runCliScenario('kill');
  });

  it('preserves a deferred host.lock release failure arriving during a repeated close drain', async () => {
    const { base, dataDir, socketDir, cfgPath, baseConfig } = makeTempConfigDir();
    writeCfg(cfgPath, baseConfig as unknown as Record<string, unknown>);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(dataDir, 'homes'), { recursive: true, mode: 0o700 });
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });

    const seeded = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => 'k7m2q9xw4d',
    });
    seeded.invite('a@example.com', 1_000);
    const admitted = seeded.admit(
      { issuer: 'https://login.example.com', subject: 'sub-1', email: 'a@example.com' },
      1_100,
      { uidRange: { first: 61_000, count: 4 } },
    );
    seeded.close();
    if (!admitted || admitted === 'full') throw new Error('Expected admitted isolated home.');

    const sockets = new Set<NetSocket>();
    const gateServer = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      gateServer.once('error', rejectListen);
      gateServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = gateServer.address();
    if (!address || typeof address === 'string') {
      gateServer.close();
      throw new Error('Expected loopback TCP gate port.');
    }
    const gatePort = address.port;

    const launchLog = join(base, 'launches.log');
    const pidFile = join(base, 'run.pid');
    const doneFile = join(base, 'held.once');
    const stub = join(base, 'stub-sticky-release.mjs');
    writeFileSync(
      stub,
      `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
const cfg = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const cmd = process.argv[4];
const port = ${gatePort};
const launchLog = ${JSON.stringify(launchLog)};
const pidFile = ${JSON.stringify(pidFile)};
const doneFile = ${JSON.stringify(doneFile)};
const holdOnGate = () =>
  new Promise((resolveHold) => {
    const s = connect({ host: '127.0.0.1', port });
    const done = () => resolveHold();
    s.once('close', done);
    s.once('error', done);
    setTimeout(done, 60000);
  });
if (cmd === 'prepare-roots') {
  mkdirSync(join(cfg.dataDir, 'homes'), { recursive: true, mode: 0o700 });
  mkdirSync(cfg.socketDir, { recursive: true, mode: 0o700 });
  process.exit(0);
} else if (cmd === 'run') {
  appendFileSync(launchLog, 'run\\n');
  writeFileSync(pidFile, String(process.pid));
  process.stdout.write('Flightdeck is running.\\n');
  process.stdin.resume();
  process.stdin.once('end', () => process.exit(0));
  process.stdin.once('close', () => process.exit(0));
  setTimeout(() => process.exit(0), 60000);
} else if (cmd === 'stop') {
  if (!existsSync(doneFile)) {
    writeFileSync(doneFile, '1');
    await holdOnGate();
  }
  process.exit(0);
} else {
  process.exit(0);
}
`,
      { mode: 0o755 },
    );
    chmodSync(stub, 0o755);

    const launchCount = (): number => {
      if (!existsSync(launchLog)) return 0;
      return readFileSync(launchLog, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0).length;
    };

    const realClose = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, 'close')?.value as (
      this: DatabaseSync,
    ) => void;
    let closeSpy: { mockRestore(): void } | undefined;
    try {
      const host = await startHost({
        dataDir,
        domain: 'example.com',
        listen: 0,
        frontDoorPort: 0,
        sockets: { dir: socketDir, maxHomes: 2 },
        isolation: {
          configPath: cfgPath,
          homeCtlPath: stub,
          verifyRootOwned: false,
          enforceHostIdentity: false,
        },
        oidc: {
          issuer: 'https://login.example.com',
          clientId: 'cid',
          clientSecret: 'secret',
        },
        allowLoopbackHttp: true,
        healthListen: 0,
        drainMs: 300,
        childStopGraceMs: 150,
        childPostKillTimeoutMs: 150,
        closeTimeoutMs: 2_000,
      });
      await vi.waitFor(() => expect(launchCount()).toBe(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });

      await expect(host.close()).rejects.toThrow(/Failed to close Flightdeck host cleanly/i);
      expect(sockets.size).toBe(1);

      let threw = false;
      closeSpy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
        Reflect.apply(realClose, this, []);
        if (!threw) {
          threw = true;
          throw new Error('planted deferred lock release failure');
        }
      });

      let secondError: unknown;
      const secondClose = host.close().catch((cause: unknown) => {
        secondError = cause;
      });
      await new Promise((done) => setTimeout(done, 50));
      for (const socket of sockets) {
        socket.destroy();
      }
      await secondClose;

      expect(threw).toBe(true);
      expect(secondError).toBeInstanceOf(AggregateError);
      expect(((secondError as AggregateError).errors as Error[]).map((err) => err.message)).toContain(
        'planted deferred lock release failure',
      );

      let thirdError: unknown;
      try {
        await host.close();
      } catch (cause) {
        thirdError = cause;
      }
      expect(thirdError).toBeInstanceOf(AggregateError);
      expect(((thirdError as AggregateError).errors as Error[]).map((err) => err.message)).toContain(
        'planted deferred lock release failure',
      );
    } finally {
      closeSpy?.mockRestore();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveClose) => gateServer.close(() => resolveClose()));
    }
  });

  it('verifies systemd process identity strictly while allowing Node effective GID in getgroups()', () => {
    const validStatus = [
      'Name:\tnode',
      'Uid:\t61000\t61000\t61000\t61000',
      'Gid:\t61000\t61000\t61000\t61000',
      'Groups:\t',
      'NoNewPrivs:\t1',
      'CapInh:\t0000000000000000',
      'CapPrm:\t0000000000000000',
      'CapEff:\t0000000000000000',
      'CapAmb:\t0000000000000000',
    ].join('\n');
    const validRuntime = {
      uid: 61_000,
      euid: 61_000,
      gid: 61_000,
      egid: 61_000,
      groups: [61_000],
    };
    expect(verifySystemdProcessIdentity(61_000, validRuntime, validStatus)).toBe(true);
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, groups: [] }, validStatus)).toBe(true);
    expect(
      verifySystemdProcessIdentity(61_000, { ...validRuntime, groups: [61_000, 60_000] }, validStatus),
    ).toBe(false);
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, groups: undefined }, validStatus)).toBe(
      false,
    );
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, uid: 61_001 }, validStatus)).toBe(false);
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, euid: 61_001 }, validStatus)).toBe(false);
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, gid: 61_001 }, validStatus)).toBe(false);
    expect(verifySystemdProcessIdentity(61_000, { ...validRuntime, egid: 61_001 }, validStatus)).toBe(false);
    expect(
      verifySystemdProcessIdentity(
        61_000,
        validRuntime,
        validStatus.replace('Uid:\t61000\t61000\t61000\t61000', 'Uid:\t61000\t61000\t0\t61000'),
      ),
    ).toBe(false);
    expect(
      verifySystemdProcessIdentity(
        61_000,
        validRuntime,
        validStatus.replace('Gid:\t61000\t61000\t61000\t61000', 'Gid:\t61000\t61000\t60000\t61000'),
      ),
    ).toBe(false);
    expect(
      verifySystemdProcessIdentity(61_000, validRuntime, validStatus.replace('Groups:\t', 'Groups:\t60000')),
    ).toBe(false);
    expect(
      verifySystemdProcessIdentity(
        61_000,
        validRuntime,
        validStatus.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0'),
      ),
    ).toBe(false);
    expect(
      verifySystemdProcessIdentity(
        61_000,
        validRuntime,
        validStatus.replace('CapEff:\t0000000000000000', 'CapEff:\t0000000000000001'),
      ),
    ).toBe(false);
    expect(
      verifySystemdProcessIdentity(
        61_000,
        validRuntime,
        validStatus.replace('CapAmb:\t0000000000000000\n', '').replace('\nCapAmb:\t0000000000000000', ''),
      ),
    ).toBe(false);
    expect(verifySystemdProcessIdentity(999, { ...validRuntime, uid: 999 }, validStatus)).toBe(false);
  });

  it('refuses to import server CLI (including % paths) on identity mismatch and preserves worker thread compatibility', () => {
    const { base, baseConfig } = makeTempConfigDir();
    const percentDir = join(base, 'app%foo');
    mkdirSync(percentDir, { recursive: true });
    const markerFile = join(base, 'loaded');
    const percentMarkerCli = join(percentDir, 'marker.mjs');
    writeFileSync(
      percentMarkerCli,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'loaded'); process.stdout.write('SERVER_LOADED\\n');\n`,
      { mode: 0o644 },
    );
    const result = spawnSync(process.execPath, [defaultHomeEntryPath, '61000', percentMarkerCli], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/process identity mismatch/i);
    expect(result.stdout).not.toContain('SERVER_LOADED');
    expect(existsSync(markerFile)).toBe(false);

    const { publicKey } = generateKeyPairSync('ed25519');
    const sdArgs = buildSystemdRunArgs(
      { ...baseConfig, nodeBin: '/usr/bin/node', serverCli: '/opt/flightdeck/packages/server/src/cli.ts' },
      'k7m2q9xw4d',
      61_000,
      ticketKeyText(publicKey),
      { PATH: '/usr/bin' },
      defaultHomeEntryPath,
    );
    const nodeIdx = sdArgs.indexOf('/usr/bin/node');
    const entryIdx = sdArgs.indexOf(defaultHomeEntryPath);
    expect(nodeIdx).toBeGreaterThan(-1);
    expect(entryIdx).toBeGreaterThan(nodeIdx);
    const nodeFlags = sdArgs.slice(nodeIdx + 1, entryIdx);
    expect(nodeFlags).toEqual([]);

    const tsWorkerPath = join(base, 'tiny-worker.ts');
    writeFileSync(
      tsWorkerPath,
      `import { parentPort } from 'node:worker_threads'; parentPort?.postMessage('WORKER_OK' as const);\n`,
      { mode: 0o644 },
    );
    const workerLauncherPath = join(base, 'launch-worker.mjs');
    writeFileSync(
      workerLauncherPath,
      `import { Worker } from 'node:worker_threads'; import { pathToFileURL } from 'node:url'; const w = new Worker(pathToFileURL(${JSON.stringify(tsWorkerPath)})); w.once('message', (m) => { process.stdout.write(String(m) + '\\n'); process.exit(0); }); w.once('error', (e) => { process.stderr.write(String(e) + '\\n'); process.exit(1); });\n`,
      { mode: 0o644 },
    );
    const workerRun = spawnSync(process.execPath, [...nodeFlags, workerLauncherPath], {
      encoding: 'utf8',
    });
    expect(workerRun.status).toBe(0);
    expect(workerRun.stdout.trim()).toBe('WORKER_OK');
  });
});
