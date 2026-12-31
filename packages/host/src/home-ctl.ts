#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeStaleUnixSocket } from '@flightdeck/server';
import {
  assertValidSandboxPaths,
  buildHomeServerArgs,
  buildSystemdRunArgs,
  type HomeCtlConfig,
  type HomeCtlRemoveResult,
  loadHomeCtlConfig,
  parseProcStatusUids,
  validateHomeUidInRange,
  verifyUnheldHomeLock,
} from './isolation.ts';
import { isName } from './names.ts';

const allowedEnvKeys = ['PATH', 'TZ', 'LANG', 'LC_ALL'] as const;
const internalSocketEntryPattern = /^\.[sp]-[0-9a-f]{8}$/;
const lineBreakPattern = /[\r\n\v\f\u0085\u2028\u2029]+/g;

function singleLine(raw: string): string {
  return raw.replace(lineBreakPattern, ' ').trim();
}

function writeErr(message: string): void {
  process.stderr.write(`${singleLine(message)}\n`);
}

function writeJson(value: HomeCtlRemoveResult): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function cleanEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedEnvKeys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (extra) {
    Object.assign(env, extra);
  }
  return env;
}

function parseStrictUid(raw: string | undefined, config: HomeCtlConfig): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error('Invalid home UID.');
  }
  const uid = Number(raw);
  validateHomeUidInRange(uid, config);
  return uid;
}

function ensureDataRootDir(dir: string, ownerUid: number, ownerGid: number): void {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(dir, { recursive: true, mode: 0o711 });
      chownSync(dir, ownerUid, ownerGid);
      chmodSync(dir, 0o711);
      return;
    }
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Directory ${dir} must be a plain folder.`);
  }
  chownSync(dir, ownerUid, ownerGid);
  chmodSync(dir, 0o711);
}

function ensureRootOwnedDir(dir: string, hostGid: number, recursive: boolean): void {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(dir, { recursive, mode: 0o751 });
      chownSync(dir, 0, hostGid);
      chmodSync(dir, 0o751);
      return;
    }
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Directory ${dir} must be a plain folder.`);
  }
  if (stat.uid !== 0) {
    throw new Error(`Directory ${dir} must be owned by root.`);
  }
  chownSync(dir, 0, hostGid);
  chmodSync(dir, 0o751);
}

function ensureHomeDir(homeDir: string, uid: number): void {
  let stat: Stats;
  try {
    stat = lstatSync(homeDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(homeDir, { mode: 0o700 });
      chownSync(homeDir, uid, uid);
      chmodSync(homeDir, 0o700);
      return;
    }
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Home directory ${homeDir} must be a plain folder.`);
  }
  if (stat.uid !== uid) {
    throw new Error(`Home directory ${homeDir} belongs to unexpected UID ${String(stat.uid)}.`);
  }
  chownSync(homeDir, uid, uid);
  chmodSync(homeDir, 0o700);
}

function ensureHomeSocketDir(homeSocketDir: string, uid: number, hostGid: number): void {
  let stat: Stats;
  try {
    stat = lstatSync(homeSocketDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(homeSocketDir, { mode: 0o2750 });
      chownSync(homeSocketDir, uid, hostGid);
      chmodSync(homeSocketDir, 0o2750);
      return;
    }
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Home socket directory ${homeSocketDir} must be a plain folder.`);
  }
  if (stat.uid !== uid) {
    throw new Error(`Home socket directory ${homeSocketDir} belongs to unexpected UID ${String(stat.uid)}.`);
  }
  chownSync(homeSocketDir, uid, hostGid);
  chmodSync(homeSocketDir, 0o2750);
}

function hasSystemd(): boolean {
  if (!existsSync('/run/systemd/system') || !existsSync('/usr/bin/setpriv')) return false;
  const check = spawnSync('systemd-run', ['--version'], { stdio: 'ignore', shell: false });
  return check.status === 0;
}

function effectiveSandbox(config: HomeCtlConfig): 'systemd' | 'uid' {
  if (config.sandbox === 'uid') return 'uid';
  if (config.sandbox === 'systemd') {
    if (!hasSystemd()) {
      throw new Error('Configured sandbox "systemd" is unavailable on this host.');
    }
    return 'systemd';
  }
  return hasSystemd() ? 'systemd' : 'uid';
}

function pidsForUid(uid: number): number[] {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const status = readFileSync(join('/proc', entry, 'status'), 'utf8');
      const uids = parseProcStatusUids(status);
      if (uids.includes(uid)) {
        pids.push(pid);
      }
    } catch {
      void 0;
    }
  }
  return pids;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function signalUnit(name: string, signal: 'SIGTERM' | 'SIGKILL', stopAfter = false): void {
  const unit = `flightdeck-home-${name}.service`;
  spawnSync('systemctl', ['kill', '-s', signal, '--kill-who=all', unit], {
    stdio: 'ignore',
    shell: false,
  });
  if (stopAfter) {
    spawnSync('systemctl', ['stop', unit], { stdio: 'ignore', shell: false });
  }
}

function dropToUidAndVerify(uid: number): void {
  if (
    typeof process.setgroups !== 'function' ||
    typeof process.setgid !== 'function' ||
    typeof process.setuid !== 'function'
  ) {
    throw new Error('System does not support permanent privilege dropping.');
  }
  process.setgroups([]);
  process.setgid(uid);
  process.setuid(uid);
  const actualUid = process.getuid?.();
  const actualEuid = process.geteuid?.();
  const actualGid = process.getgid?.();
  const actualEgid = process.getegid?.();
  const actualGroups = process.getgroups?.() ?? [];
  if (
    actualUid !== uid ||
    actualEuid !== uid ||
    actualGid !== uid ||
    actualEgid !== uid ||
    actualGroups.some((group) => group !== uid)
  ) {
    throw new Error('Privilege drop verification failed.');
  }
}

function inspectChildFolder(
  rootDir: string,
  name: string,
  expectedUid: number,
  label: string,
): { readonly status: 'absent' } | { readonly status: 'ok'; readonly path: string } {
  let rootStat: Stats;
  try {
    rootStat = lstatSync(rootDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'absent' };
    }
    throw cause;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${label} root ${rootDir} is not a plain folder.`);
  }
  if (rootStat.uid !== 0) {
    throw new Error(`${label} root ${rootDir} must be owned by root.`);
  }
  const rootReal = realpathSync(rootDir);
  const candidate = join(rootDir, name);
  let candidateStat: Stats;
  try {
    candidateStat = lstatSync(candidate);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'absent' };
    }
    throw cause;
  }
  if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
    throw new Error(`${label} ${name} is a link or not a plain folder.`);
  }
  const candidateReal = realpathSync(candidate);
  if (candidateReal === rootReal || dirname(candidateReal) !== rootReal || basename(candidateReal) !== name) {
    throw new Error(`${label} ${name} resolves outside its parent folder.`);
  }
  if (candidateStat.uid !== expectedUid) {
    throw new Error(`${label} ${name} belongs to unexpected UID ${String(candidateStat.uid)}.`);
  }
  return { status: 'ok', path: candidateReal };
}

function runPrepareRoots(config: HomeCtlConfig, mode: 'systemd' | 'uid' = effectiveSandbox(config)): void {
  assertValidSandboxPaths(config, mode);
  ensureDataRootDir(config.dataDir, config.hostUid, config.hostGid);
  ensureRootOwnedDir(join(config.dataDir, 'homes'), config.hostGid, false);
  ensureRootOwnedDir(config.socketDir, config.hostGid, true);
}

function runHome(config: HomeCtlConfig, name: string, uid: number, ticketKey: string): Promise<number> {
  const mode = effectiveSandbox(config);
  runPrepareRoots(config, mode);
  const homeDir = join(config.dataDir, 'homes', name);
  const homeSocketDir = join(config.socketDir, name);
  ensureHomeDir(homeDir, uid);
  ensureHomeSocketDir(homeSocketDir, uid, config.hostGid);

  if (mode === 'systemd') {
    const unit = `flightdeck-home-${name}.service`;
    spawnSync('systemctl', ['reset-failed', unit], { stdio: 'ignore', shell: false });
    const args = buildSystemdRunArgs(config, name, uid, ticketKey);
    const child = spawn('systemd-run', args, {
      stdio: 'inherit',
      shell: false,
      env: cleanEnv(),
    });
    const forward = () => {
      signalUnit(name, 'SIGTERM', false);
    };
    process.on('SIGTERM', forward);
    process.on('SIGINT', forward);
    return new Promise<number>((resolveExit) => {
      child.on('error', (cause) => {
        process.off('SIGTERM', forward);
        process.off('SIGINT', forward);
        writeErr(`Failed to start systemd-run: ${cause.message}`);
        resolveExit(1);
      });
      child.on('close', (code) => {
        process.off('SIGTERM', forward);
        process.off('SIGINT', forward);
        resolveExit(code === 0 ? 0 : (code ?? 1));
      });
    });
  }

  dropToUidAndVerify(uid);
  const serverArgs = buildHomeServerArgs(config, name, ticketKey);
  const child = spawn(config.nodeBin, serverArgs, {
    stdio: 'inherit',
    shell: false,
    cwd: homeDir,
    env: cleanEnv({ HOME: homeDir }),
  });
  const forward = () => {
    try {
      child.kill('SIGTERM');
    } catch {
      void 0;
    }
  };
  process.on('SIGTERM', forward);
  process.on('SIGINT', forward);
  return new Promise<number>((resolveExit) => {
    child.on('error', (cause) => {
      process.off('SIGTERM', forward);
      process.off('SIGINT', forward);
      writeErr(`Failed to start home server: ${cause.message}`);
      resolveExit(1);
    });
    child.on('close', (code) => {
      process.off('SIGTERM', forward);
      process.off('SIGINT', forward);
      resolveExit(code === 0 ? 0 : (code ?? 1));
    });
  });
}

function runStop(config: HomeCtlConfig, name: string, uid: number): void {
  if (config.sandbox !== 'uid' && hasSystemd()) {
    signalUnit(name, 'SIGTERM', false);
  }
  for (const pid of pidsForUid(uid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      void 0;
    }
  }
}

function runKill(config: HomeCtlConfig, name: string, uid: number): void {
  if (config.sandbox !== 'uid' && hasSystemd()) {
    signalUnit(name, 'SIGKILL', true);
  }
  const deadline = Date.now() + 1_500;
  for (;;) {
    const pids = pidsForUid(uid);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        void 0;
      }
    }
    if (Date.now() >= deadline) return;
    sleepSync(50);
  }
}

function runCheckStopped(config: HomeCtlConfig, name: string, uid: number): void {
  if (pidsForUid(uid).length > 0) {
    throw new Error(`Home "${name}" still runs.`);
  }
  const homesDir = join(config.dataDir, 'homes');
  const inspected = inspectChildFolder(homesDir, name, uid, 'Home folder');
  if (inspected.status === 'absent') return;
  const lockPath = join(inspected.path, 'lock.db');
  let lockStat: Stats;
  try {
    lockStat = lstatSync(lockPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
  if (!lockStat.isFile() || lockStat.nlink !== 1 || lockStat.uid !== uid) {
    throw new Error(`Home "${name}" lock file is invalid or owned by another user.`);
  }
  dropToUidAndVerify(uid);
  verifyUnheldHomeLock(inspected.path, uid);
}

async function runRemove(
  config: HomeCtlConfig,
  configPath: string,
  name: string,
  uid: number,
): Promise<HomeCtlRemoveResult> {
  const selfPath = fileURLToPath(import.meta.url);
  const check = spawnSync(
    process.execPath,
    [selfPath, '--config', configPath, 'check-stopped', name, String(uid)],
    {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: cleanEnv(),
    },
  );
  if (check.status !== 0) {
    const note = singleLine(check.stderr || check.error?.message || 'home check-stopped failed');
    return { folderRemoved: false, socketRemoved: false, note };
  }
  if (pidsForUid(uid).length > 0) {
    return { folderRemoved: false, socketRemoved: false, note: `home "${name}" still runs` };
  }

  try {
    const homesDir = join(config.dataDir, 'homes');
    const inspected = inspectChildFolder(homesDir, name, uid, 'Home folder');
    if (inspected.status !== 'absent') {
      rmSync(inspected.path, { recursive: true, force: false });
    }
  } catch (cause) {
    return {
      folderRemoved: false,
      socketRemoved: false,
      note: singleLine(cause instanceof Error ? cause.message : String(cause)),
    };
  }

  try {
    const inspected = inspectChildFolder(config.socketDir, name, uid, 'Home socket folder');
    if (inspected.status !== 'absent') {
      const entries = readdirSync(inspected.path).sort();
      for (const entry of entries) {
        if (entry !== 'wall.sock' && entry !== 'dashboard.sock' && !internalSocketEntryPattern.test(entry)) {
          throw new Error('refused to delete home socket folder: unexpected non-socket entry');
        }
      }
      for (const entry of entries) {
        await removeStaleUnixSocket(join(inspected.path, entry));
      }
      rmdirSync(inspected.path);
    }
  } catch (cause) {
    return {
      folderRemoved: true,
      socketRemoved: false,
      note: singleLine(cause instanceof Error ? cause.message : String(cause)),
    };
  }

  return { folderRemoved: true, socketRemoved: true };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] !== '--config' || argv.length < 3) {
    throw new Error('Usage: flightdeck-home-ctl --config <path> <command> [args]');
  }
  const configPath = argv[1]!;
  const command = argv[2]!;
  const args = argv.slice(3);

  if (process.platform !== 'linux') {
    throw new Error('flightdeck-home-ctl requires Linux.');
  }
  if (process.geteuid?.() !== 0) {
    throw new Error('flightdeck-home-ctl must run as root.');
  }

  const config = loadHomeCtlConfig(configPath, { requireRootOwner: true });

  if (command === 'prepare-roots') {
    if (args.length !== 0) throw new Error('Usage: flightdeck-home-ctl --config <path> prepare-roots');
    runPrepareRoots(config);
    return 0;
  }

  if (command === 'run') {
    if (args.length !== 3 || !args[2]?.startsWith('--ticket-key=')) {
      throw new Error('Usage: flightdeck-home-ctl --config <path> run <name> <uid> --ticket-key=<key>');
    }
    const name = args[0]!;
    if (!isName(name)) throw new Error('Invalid home name.');
    const uid = parseStrictUid(args[1], config);
    const ticketKey = args[2].slice('--ticket-key='.length);
    return await runHome(config, name, uid, ticketKey);
  }

  if (command === 'stop') {
    if (args.length !== 2) throw new Error('Usage: flightdeck-home-ctl --config <path> stop <name> <uid>');
    const name = args[0]!;
    if (!isName(name)) throw new Error('Invalid home name.');
    const uid = parseStrictUid(args[1], config);
    runStop(config, name, uid);
    return 0;
  }

  if (command === 'kill') {
    if (args.length !== 2) throw new Error('Usage: flightdeck-home-ctl --config <path> kill <name> <uid>');
    const name = args[0]!;
    if (!isName(name)) throw new Error('Invalid home name.');
    const uid = parseStrictUid(args[1], config);
    runKill(config, name, uid);
    return 0;
  }

  if (command === 'check-stopped') {
    if (args.length !== 2) {
      throw new Error('Usage: flightdeck-home-ctl --config <path> check-stopped <name> <uid>');
    }
    const name = args[0]!;
    if (!isName(name)) throw new Error('Invalid home name.');
    const uid = parseStrictUid(args[1], config);
    runCheckStopped(config, name, uid);
    return 0;
  }

  if (command === 'remove') {
    if (args.length !== 2) throw new Error('Usage: flightdeck-home-ctl --config <path> remove <name> <uid>');
    const name = args[0]!;
    if (!isName(name)) throw new Error('Invalid home name.');
    const uid = parseStrictUid(args[1], config);
    writeJson(await runRemove(config, configPath, name, uid));
    return 0;
  }

  throw new Error(`Unknown home-ctl command "${singleLine(command)}".`);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (cause: unknown) => {
    writeErr(cause instanceof Error ? cause.message : String(cause));
    process.exitCode = 1;
  },
);
