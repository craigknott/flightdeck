import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ticketKeyText } from '@flightdeck/server';
import { describe, expect, it } from 'vitest';
import { parseProcStatusGids, parseProcStatusGroups, parseProcStatusUids } from '../src/isolation.ts';
import { startStandInIdp } from './support/idp.ts';

const runLinuxIsolation =
  process.platform === 'linux' && process.env['FLIGHTDECK_RUN_LINUX_ISOLATION_TESTS'] === '1';
const requireSystemdIsolation = process.env['FLIGHTDECK_REQUIRE_SYSTEMD_ISOLATION'] === '1';

function sudo(args: readonly string[], input?: string, cwd?: string): string {
  return execFileSync('sudo', ['-n', ...args], {
    encoding: 'utf8',
    input,
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function usedSystemNames(filePath: string): Set<string> {
  const names = new Set<string>();
  try {
    for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const name = line.split(':')[0];
      if (name) names.add(name);
    }
  } catch {
    void 0;
  }
  return names;
}

function usedSystemIds(filePath: string): Set<number> {
  const ids = new Set<number>();
  try {
    for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const parts = line.split(':');
      const id = Number(parts[2]);
      if (Number.isInteger(id)) ids.add(id);
    }
  } catch {
    void 0;
  }
  return ids;
}

function pickUnusedId(start: number, end: number, used: ReadonlySet<number>): number {
  for (let id = start; id <= end; id += 1) {
    if (!used.has(id)) return id;
  }
  throw new Error(`No unused ID available in ${start}..${end}.`);
}

function pickUnusedRange(start: number, count: number, used: ReadonlySet<number>): number {
  for (let base = start; base < start + 1_000; base += count) {
    let ok = true;
    for (let offset = 0; offset < count; offset += 1) {
      if (used.has(base + offset)) {
        ok = false;
        break;
      }
    }
    if (ok) return base;
  }
  throw new Error('No unused home UID range available.');
}

function routerRequest(
  port: number,
  host: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: { Host: host, ...headers },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', rejectReq);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function parseSetCookie(raw: string | string[] | undefined): string {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.map((line) => line.split(';')[0] ?? '').join('; ');
}

function hasSystemd(): boolean {
  if (!existsSync('/run/systemd/system') || !existsSync('/usr/bin/setpriv')) return false;
  try {
    execFileSync('systemd-run', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

describe.skipIf(!runLinuxIsolation)('Linux multi-UID per-home isolation', { timeout: 120_000 }, () => {
  it('enforces OS user isolation, permissions, deletion, stdin shutdown, and offline removal', async () => {
    execFileSync('sudo', ['-n', 'true'], { stdio: 'pipe' });

    const usedUids = usedSystemIds('/etc/passwd');
    const usedGids = usedSystemIds('/etc/group');
    const usedBoth = new Set([...usedUids, ...usedGids]);
    const usedNames = new Set([...usedSystemNames('/etc/passwd'), ...usedSystemNames('/etc/group')]);
    const hostUid = pickUnusedId(60_000, 60_999, usedBoth);
    const hostGid = hostUid;
    const hostUser = `fdhost${String(hostUid)}`;
    if (usedNames.has(hostUser)) {
      throw new Error(`Host test username ${hostUser} already exists.`);
    }
    const uidFirst = pickUnusedRange(61_000, 10, usedBoth);

    const repoRoot = resolve(process.cwd());
    const nodeBin = process.execPath;
    const hostCliPath = join(repoRoot, 'packages', 'host', 'src', 'cli.ts');
    const hostIndexUrl = pathToFileURL(join(repoRoot, 'packages', 'host', 'src', 'index.ts')).href;
    const homeCtlPath = join(repoRoot, 'packages', 'host', 'src', 'home-ctl.ts');
    const serverCliPath = join(repoRoot, 'packages', 'server', 'src', 'cli.ts');
    const sudoersPath = '/etc/sudoers.d/flightdeck-ci-iso-test';

    const baseDir = sudo(['mktemp', '-d', '/run/fd-iso-XXXXXX']).trim();
    const etcDir = join(baseDir, 'etc');
    const dataDir = join(baseDir, 'data');
    const socketDir = join(baseDir, 'sock');
    const secretFile = join(etcDir, 'oidc-secret');
    const runnerFile = join(etcDir, 'runner.mjs');
    const probeFile = join(etcDir, 'probe.mjs');
    const idp = await startStandInIdp();
    const domain = 'example.com';
    const frontDoorHost = `app.${domain}`;
    const frontDoorOrigin = `https://${frontDoorHost}`;

    let hostChild: ReturnType<typeof spawn> | undefined;
    let hostPid = 0;
    let collisionUserName: string | undefined;

    const killAllTestPids = () => {
      const targetUids = new Set<number>([hostUid]);
      for (let i = 0; i < 10; i += 1) targetUids.add(uidFirst + i);
      const killScript = `
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const targets = new Set(${JSON.stringify([...targetUids])});
for (const entry of readdirSync('/proc')) {
  if (!/^\\d+$/.test(entry)) continue;
  try {
    const status = readFileSync(join('/proc', entry, 'status'), 'utf8');
    const uidLine = status.split('\\n').find((l) => l.startsWith('Uid:'));
    if (!uidLine) continue;
    const uids = uidLine.slice(4).trim().split(/\\s+/).map(Number);
    if (uids.some((u) => targets.has(u))) {
      process.kill(Number(entry), 'SIGKILL');
    }
  } catch {}
}
`;
      try {
        sudo([nodeBin, '--input-type=module', '-e', killScript]);
      } catch {
        void 0;
      }
    };

    const runScenario = async (sandbox: 'uid' | 'systemd') => {
      const scenarioData = join(dataDir, sandbox);
      const scenarioSock = join(socketDir, sandbox);
      const scenarioCfg = join(etcDir, `home-ctl-${sandbox}.json`);
      const cfg = {
        hostUid,
        hostGid,
        uidFirst,
        uidCount: 10,
        dataDir: scenarioData,
        socketDir: scenarioSock,
        nodeBin,
        serverCli: serverCliPath,
        domain,
        frontDoor: frontDoorOrigin,
        sandbox,
        memoryMax: '512M',
        tasksMax: 128,
        denyPrivateNet: true,
        allowDnsIps: [],
      };
      sudo(['tee', scenarioCfg], `${JSON.stringify(cfg, null, 2)}\n`);
      sudo(['chown', '0:0', scenarioCfg]);
      sudo(['chmod', '0644', scenarioCfg]);

      const sudoersContent = [
        `Defaults:${hostUser} !use_pty`,
        `${hostUser} ALL=(root) NOPASSWD: ${nodeBin} ${homeCtlPath} --config ${scenarioCfg} *`,
        '',
      ].join('\n');
      sudo(['tee', sudoersPath], sudoersContent);
      sudo(['chown', '0:0', sudoersPath]);
      sudo(['chmod', '0440', sudoersPath]);
      sudo(['visudo', '-cf', sudoersPath]);

      const runnerScript = `
import { startHost } from ${JSON.stringify(hostIndexUrl)};
const host = await startHost({
  dataDir: ${JSON.stringify(scenarioData)},
  domain: ${JSON.stringify(domain)},
  listen: 0,
  frontDoorPort: 0,
  sockets: { dir: ${JSON.stringify(scenarioSock)}, maxHomes: 4 },
  isolation: {
    configPath: ${JSON.stringify(scenarioCfg)},
    homeCtlPath: ${JSON.stringify(homeCtlPath)},
    useSudo: true,
  },
  oidc: {
    issuer: ${JSON.stringify(idp.issuer)},
    clientId: ${JSON.stringify(idp.clientId)},
    clientSecret: ${JSON.stringify(idp.clientSecret)},
  },
  allowLoopbackHttp: true,
  log: (home, line) => {
    process.stderr.write('[' + home + '] ' + line + '\\n');
  },
});
process.stdout.write('READY ' + JSON.stringify({ port: host.port, pid: process.pid }) + '\\n');
const stop = async () => {
  await host.close();
  process.exit(0);
};
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
`;
      sudo(['tee', runnerFile], runnerScript);
      sudo(['chown', '0:0', runnerFile]);
      sudo(['chmod', '0644', runnerFile]);

      hostChild = spawn('sudo', ['-n', '-u', hostUser, '-g', hostUser, nodeBin, runnerFile], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const activeHostChild = hostChild;
      const hostChildClosed = new Promise<void>((resolveClosed) => {
        activeHostChild.once('close', () => resolveClosed());
        activeHostChild.once('error', () => resolveClosed());
      });
      let stderrText = '';
      hostChild.stderr?.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });
      const readyInfo = await new Promise<{ port: number; pid: number }>((resolveReady, rejectReady) => {
        let out = '';
        const timer = setTimeout(
          () => rejectReady(new Error(`host runner timed out (${stderrText})`)),
          30_000,
        );
        hostChild?.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const match = /READY (\{.*\})\n/.exec(out);
          if (match?.[1]) {
            clearTimeout(timer);
            resolveReady(JSON.parse(match[1]) as { port: number; pid: number });
          }
        });
        hostChild?.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`host runner exited ${String(code)}: ${stderrText}`));
        });
      });
      hostPid = readyInfo.pid;
      const routerPort = readyInfo.port;

      const signIn = async (email: string, sub: string): Promise<{ home: string; cookie: string }> => {
        sudo(['-u', hostUser, '-g', hostUser, nodeBin, hostCliPath, 'invite', email, '--data', scenarioData]);
        idp.setAccount({ sub, email, emailVerified: true });
        const startRes = await routerRequest(routerPort, frontDoorHost, 'GET', '/sign-in');
        expect(startRes.status).toBe(302);
        const startCookie = parseSetCookie(startRes.headers['set-cookie']);
        const idpRes = await fetch(String(startRes.headers['location'] ?? ''), { redirect: 'manual' });
        const cbUrl = new URL(idpRes.headers.get('location') ?? '');
        const cbRes = await routerRequest(
          routerPort,
          frontDoorHost,
          'GET',
          `${cbUrl.pathname}${cbUrl.search}`,
          { Cookie: startCookie },
        );
        if (cbRes.status !== 302) {
          let journalText: string;
          try {
            journalText = sudo(['journalctl', '-u', 'flightdeck-home-*', '--no-pager', '-n', '50']);
          } catch (cause) {
            journalText = cause instanceof Error ? cause.message : String(cause);
          }
          expect(
            cbRes.status,
            `sandbox=${sandbox} body=${cbRes.body}\nstderr:\n${stderrText}\njournal:\n${journalText}`,
          ).toBe(302);
        }
        expect(cbRes.status).toBe(302);
        const homeHost = new URL(String(cbRes.headers['location'] ?? '')).hostname;
        const home = homeHost.split('.')[0] ?? '';
        const h1 = await routerRequest(routerPort, `${home}.${domain}`, 'GET', '/healthz');
        expect(h1.status).toBe(200);
        return { home, cookie: startCookie };
      };

      const user1 = await signIn(`u1-${sandbox}@example.test`, `sub-u1-${sandbox}`);
      const user2 = await signIn(`u2-${sandbox}@example.test`, `sub-u2-${sandbox}`);
      expect(user1.home).not.toBe(user2.home);

      const dbInspect = sudo([
        nodeBin,
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(join(scenarioData, 'directory.sqlite'))}, { readOnly: true }); console.log(JSON.stringify(db.prepare('SELECT name, uid FROM homes').all())); db.close();`,
      ]);
      const homeRows = JSON.parse(dbInspect) as Array<{ name: string; uid: number }>;
      const uid1 = homeRows.find((r) => r.name === user1.home)?.uid ?? 0;
      const uid2 = homeRows.find((r) => r.name === user2.home)?.uid ?? 0;
      expect(uid1).toBe(uidFirst);
      expect(uid2).toBe(uidFirst + 1);

      const findPids = (targetUid: number): number[] => {
        const raw = sudo([
          nodeBin,
          '--input-type=module',
          '-e',
          `import { readdirSync, readFileSync } from 'node:fs'; import { join } from 'node:path'; const out = []; for (const e of readdirSync('/proc')) { if (!/^\\d+$/.test(e)) continue; try { const s = readFileSync(join('/proc', e, 'status'), 'utf8'); const u = s.split('\\n').find((l) => l.startsWith('Uid:')); const g = s.split('\\n').find((l) => l.startsWith('Gid:')); const gr = s.split('\\n').find((l) => l.startsWith('Groups:')); if (u && u.slice(4).trim().split(/\\s+/).map(Number).includes(${targetUid})) out.push({ pid: Number(e), status: u + '\\n' + (g ?? '') + '\\n' + (gr ?? '') }); } catch {} } console.log(JSON.stringify(out));`,
        ]);
        const list = JSON.parse(raw) as Array<{ pid: number; status: string }>;
        for (const item of list) {
          expect(parseProcStatusUids(item.status)).toEqual([targetUid, targetUid, targetUid, targetUid]);
          expect(parseProcStatusGids(item.status)).toEqual([targetUid, targetUid, targetUid, targetUid]);
          expect(parseProcStatusGroups(item.status)).toEqual([]);
        }
        return list.map((item) => item.pid);
      };

      const home1Pids = findPids(uid1);
      const home2Pids = findPids(uid2);
      expect(home1Pids.length).toBeGreaterThan(0);
      expect(home2Pids.length).toBeGreaterThan(0);
      const home1Pid = home1Pids[0]!;
      const home2Pid = home2Pids[0]!;

      const statJson = sudo([
        nodeBin,
        '--input-type=module',
        '-e',
        `import { statSync } from 'node:fs'; const paths = ${JSON.stringify([
          scenarioData,
          join(scenarioData, 'homes'),
          scenarioSock,
          join(scenarioData, 'homes', user1.home),
          join(scenarioData, 'homes', user2.home),
          join(scenarioSock, user1.home),
          join(scenarioSock, user1.home, 'wall.sock'),
          join(scenarioSock, user1.home, 'dashboard.sock'),
        ])}; console.log(JSON.stringify(paths.map((p) => { const s = statSync(p); return { p, uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 }; })));`,
      ]);
      const stats = JSON.parse(statJson) as Array<{ p: string; uid: number; gid: number; mode: number }>;
      expect(stats[0]).toMatchObject({ uid: hostUid, gid: hostGid, mode: 0o711 });
      expect(stats[1]).toMatchObject({ uid: 0, gid: hostGid, mode: 0o751 });
      expect(stats[2]).toMatchObject({ uid: 0, gid: hostGid, mode: 0o751 });
      expect(stats[3]).toMatchObject({ uid: uid1, gid: uid1, mode: 0o700 });
      expect(stats[4]).toMatchObject({ uid: uid2, gid: uid2, mode: 0o700 });
      expect(stats[5]).toMatchObject({ uid: uid1, gid: hostGid, mode: 0o2750 });
      expect(stats[6]).toMatchObject({ uid: uid1, gid: hostGid, mode: 0o660 });
      expect(stats[7]).toMatchObject({ uid: uid1, gid: hostGid, mode: 0o660 });

      const probeScript = `
import { readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
process.setgroups([]);
process.setgid(${uid1});
process.setuid(${uid1});
const expectDenied = async (label, fn) => {
  try {
    await fn();
    throw new Error('ALLOWED: ' + label);
  } catch (err) {
    const code = err && err.code;
    if (code !== 'EACCES' && code !== 'EPERM') {
      throw new Error(label + ' threw unexpected ' + String(err));
    }
  }
};
const tryConnect = (socketPath) => new Promise((res, rej) => {
  const s = connect({ path: socketPath });
  s.once('connect', () => { s.destroy(); res(true); });
  s.once('error', rej);
});
await expectDenied('list dataDir', () => readdirSync(${JSON.stringify(scenarioData)}));
await expectDenied('list homesDir', () => readdirSync(${JSON.stringify(join(scenarioData, 'homes'))}));
await expectDenied('list socketDir', () => readdirSync(${JSON.stringify(scenarioSock)}));
await expectDenied('read directory.sqlite', () => readFileSync(${JSON.stringify(join(scenarioData, 'directory.sqlite'))}));
await expectDenied('read host.lock', () => readFileSync(${JSON.stringify(join(scenarioData, 'host.lock'))}));
await expectDenied('read oidc-secret', () => readFileSync(${JSON.stringify(secretFile)}));
await expectDenied('list home2', () => readdirSync(${JSON.stringify(join(scenarioData, 'homes', user2.home))}));
await expectDenied('read home2 secrets.json', () => readFileSync(${JSON.stringify(join(scenarioData, 'homes', user2.home, 'secrets.json'))}));
await expectDenied('connect home2 dashboard.sock', () => tryConnect(${JSON.stringify(join(scenarioSock, user2.home, 'dashboard.sock'))}));
await expectDenied('connect home2 wall.sock', () => tryConnect(${JSON.stringify(join(scenarioSock, user2.home, 'wall.sock'))}));
await expectDenied('kill home2 pid', () => process.kill(${home2Pid}, 0));
await expectDenied('kill host pid', () => process.kill(${hostPid}, 0));
process.stdout.write('PROBE_OK\\n');
`;
      sudo(['tee', probeFile], probeScript);
      sudo(['chown', '0:0', probeFile]);
      sudo(['chmod', '0644', probeFile]);
      expect(sudo([nodeBin, probeFile]).trim()).toBe('PROBE_OK');

      if (sandbox === 'systemd') {
        const unitShow = sudo([
          'systemctl',
          'show',
          `flightdeck-home-${user1.home}.service`,
          '-p',
          'ExecStart,NoNewPrivileges,PrivateTmp,ProtectSystem,ProtectHome,ProtectProc,ProcSubset,RestrictNamespaces,RestrictSUIDSGID,LockPersonality,MemoryMax,TasksMax,IPAddressDeny,ReadWritePaths',
        ]);
        const unitProps = new Map<string, string>();
        for (const line of unitShow.split(/\r?\n/)) {
          const eq = line.indexOf('=');
          if (eq > 0) {
            unitProps.set(line.slice(0, eq), line.slice(eq + 1));
          }
        }
        const execStart = unitProps.get('ExecStart') ?? '';
        expect(execStart).toContain('/usr/bin/setpriv');
        expect(execStart).toContain(`--reuid=${uid1}`);
        expect(execStart).toContain(`--regid=${uid1}`);
        expect(execStart).toContain('--clear-groups');
        expect(execStart).toContain('--inh-caps=-all');
        expect(execStart).toContain('--no-new-privs');
        expect(unitProps.get('NoNewPrivileges')).toBe('yes');
        expect(unitProps.get('PrivateTmp')).toBe('yes');
        expect(unitProps.get('ProtectSystem')).toBe('strict');
        expect(unitProps.get('ProtectHome')).toBe('yes');
        expect(unitProps.get('ProtectProc')).toBe('invisible');
        expect(unitProps.get('ProcSubset')).toBe('pid');
        expect(unitProps.get('RestrictNamespaces')).toBe('yes');
        expect(unitProps.get('RestrictSUIDSGID')).toBe('yes');
        expect(unitProps.get('LockPersonality')).toBe('yes');
        expect(unitProps.get('MemoryMax')).toBe('536870912');
        expect(unitProps.get('TasksMax')).toBe('128');
        expect(unitProps.get('IPAddressDeny') ?? '').toContain('127.0.0.0/8');
        expect(unitProps.get('IPAddressDeny') ?? '').toContain('169.254.0.0/16');
        expect(unitProps.get('ReadWritePaths') ?? '').toContain(join(scenarioData, 'homes', user1.home));
        expect(unitProps.get('ReadWritePaths') ?? '').toContain(join(scenarioSock, user1.home));

        const home1Status = sudo(['cat', `/proc/${home1Pid}/status`]);
        expect(parseProcStatusUids(home1Status)).toEqual([uid1, uid1, uid1, uid1]);
        expect(parseProcStatusGids(home1Status)).toEqual([uid1, uid1, uid1, uid1]);
        expect(parseProcStatusGroups(home1Status)).toEqual([]);
        expect(home1Status).toContain('NoNewPrivs:\t1');
        expect(home1Status).toContain('CapInh:\t0000000000000000');
        expect(home1Status).toContain('CapPrm:\t0000000000000000');
        expect(home1Status).toContain('CapEff:\t0000000000000000');
        expect(home1Status).toContain('CapAmb:\t0000000000000000');

        const sdProbeOut = sudo([
          'systemd-run',
          '--pipe',
          '--wait',
          '--collect',
          '--quiet',
          '-p',
          'ProtectProc=invisible',
          '-p',
          'ProcSubset=pid',
          '-p',
          'IPAddressDeny=127.0.0.0/8',
          '--',
          '/usr/bin/setpriv',
          `--reuid=${uid1}`,
          `--regid=${uid1}`,
          '--clear-groups',
          '--inh-caps=-all',
          '--no-new-privs',
          '--',
          nodeBin,
          '--input-type=module',
          '-e',
          `import { createSocket } from 'node:dgram'; import { statSync } from 'node:fs'; import { connect } from 'node:net'; let procHidden = false; try { statSync('/proc/${home2Pid}'); } catch { procHidden = true; } if (!procHidden) throw new Error('proc visible'); await new Promise((res, rej) => { const u = createSocket('udp4'); let done = false; const finish = (fn, val) => { if (done) return; done = true; try { u.close(); } catch {} fn(val); }; u.once('error', (err) => finish(rej, err)); u.send(Buffer.from('x'), ${routerPort}, '127.0.0.1', (err) => { if (err && err.code === 'EPERM') finish(res); else finish(rej, new Error('udp loopback not blocked: ' + (err ? err.code || err.message : 'sent'))); }); }); await new Promise((res, rej) => { const s = connect({ host: '127.0.0.1', port: ${routerPort} }); const timer = setTimeout(() => { s.destroy(); res(); }, 1500); s.once('connect', () => { clearTimeout(timer); s.destroy(); rej(new Error('loopback reachable')); }); s.once('error', () => { clearTimeout(timer); res(); }); }); console.log('SYSTEMD_OK');`,
        ]);
        expect(sdProbeOut.trim()).toBe('SYSTEMD_OK');

        idp.setAccount({
          sub: `sub-u1-${sandbox}`,
          email: `u1-${sandbox}@example.test`,
          emailVerified: true,
        });
        const homeSignIn = await routerRequest(routerPort, `${user1.home}.${domain}`, 'GET', '/auth/sign-in');
        expect(homeSignIn.status).toBe(302);
        const signInCookie = parseSetCookie(homeSignIn.headers['set-cookie']);
        const doorUrl = new URL(String(homeSignIn.headers['location'] ?? ''));
        const doorStart = await routerRequest(
          routerPort,
          frontDoorHost,
          'GET',
          `${doorUrl.pathname}${doorUrl.search}`,
        );
        expect(doorStart.status).toBe(302);
        const doorCookie = parseSetCookie(doorStart.headers['set-cookie']);
        const doorIdp = await fetch(String(doorStart.headers['location'] ?? ''), { redirect: 'manual' });
        const doorCbUrl = new URL(doorIdp.headers.get('location') ?? '');
        const doorFinish = await routerRequest(
          routerPort,
          frontDoorHost,
          'GET',
          `${doorCbUrl.pathname}${doorCbUrl.search}`,
          { Cookie: doorCookie },
        );
        expect(doorFinish.status).toBe(302);
        const ticketUrl = new URL(String(doorFinish.headers['location'] ?? ''));
        const ticketRes = await routerRequest(
          routerPort,
          `${user1.home}.${domain}`,
          'GET',
          `${ticketUrl.pathname}${ticketUrl.search}`,
          { Cookie: signInCookie },
        );
        expect(ticketRes.status).toBe(200);
        const sessionCookie = parseSetCookie(ticketRes.headers['set-cookie']);
        let pluginCount = 0;
        const pluginDeadline = Date.now() + 10_000;
        while (Date.now() < pluginDeadline) {
          const pluginsRes = await routerRequest(
            routerPort,
            `${user1.home}.${domain}`,
            'GET',
            '/api/plugins',
            {
              Cookie: sessionCookie,
            },
          );
          if (pluginsRes.status === 200) {
            const parsed = JSON.parse(pluginsRes.body) as { plugins?: unknown[] };
            if (Array.isArray(parsed.plugins) && parsed.plugins.length > 0) {
              pluginCount = parsed.plugins.length;
              break;
            }
          }
          await new Promise((done) => setTimeout(done, 100));
        }
        expect(pluginCount).toBeGreaterThan(0);
      }

      const status2 = await routerRequest(routerPort, `${user2.home}.${domain}`, 'GET', '/api/auth/status');
      expect(status2.status).toBe(200);

      idp.setAccount({ sub: `sub-u1-${sandbox}`, email: `u1-${sandbox}@example.test`, emailVerified: true });
      const delStart = await routerRequest(routerPort, frontDoorHost, 'GET', '/delete/sign-in');
      expect(delStart.status).toBe(302);
      const delCookie = parseSetCookie(delStart.headers['set-cookie']);
      const delIdp = await fetch(String(delStart.headers['location'] ?? ''), { redirect: 'manual' });
      const delCbUrl = new URL(delIdp.headers.get('location') ?? '');
      const delCb = await routerRequest(
        routerPort,
        frontDoorHost,
        'GET',
        `${delCbUrl.pathname}${delCbUrl.search}`,
        { Cookie: delCookie },
      );
      expect(delCb.status).toBe(303);
      const permitCookie = parseSetCookie(delCb.headers['set-cookie']);
      const confirmPage = await routerRequest(routerPort, frontDoorHost, 'GET', '/delete/confirm', {
        Cookie: permitCookie,
      });
      const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(confirmPage.body);
      const csrf = csrfMatch?.[1] ?? '';
      const delPost = await routerRequest(
        routerPort,
        frontDoorHost,
        'POST',
        '/delete/confirm',
        {
          Origin: frontDoorOrigin,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: permitCookie,
        },
        new URLSearchParams({ csrf, name: user1.home }).toString(),
      );
      expect(delPost.status).toBe(200);
      expect(existsSync(join(scenarioData, 'homes', user1.home))).toBe(false);
      expect(existsSync(join(scenarioSock, user1.home))).toBe(false);

      const retiredCheck = sudo([
        nodeBin,
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(join(scenarioData, 'directory.sqlite'))}, { readOnly: true }); console.log(JSON.stringify(db.prepare('SELECT uid_released FROM retired_homes WHERE name = ?').get(${JSON.stringify(user1.home)}))); db.close();`,
      ]);
      expect(JSON.parse(retiredCheck)).toEqual({ uid_released: 1 });

      const status2After = await routerRequest(
        routerPort,
        `${user2.home}.${domain}`,
        'GET',
        '/api/auth/status',
      );
      expect(status2After.status).toBe(200);

      expect(() =>
        sudo(
          [nodeBin, homeCtlPath, '--config', scenarioCfg, 'check-stopped', user2.home, String(uid2)],
          undefined,
          '/',
        ),
      ).toThrow();
      expect(existsSync('/lock.db')).toBe(false);

      sudo(['kill', '-SIGKILL', String(hostPid)]);
      await hostChildClosed;
      await waitForCondition(() => findPids(uid2).length === 0, 15_000, 'home2 exit after host SIGKILL');

      sudo(
        [nodeBin, homeCtlPath, '--config', scenarioCfg, 'check-stopped', user2.home, String(uid2)],
        undefined,
        '/',
      );
      expect(existsSync('/lock.db')).toBe(false);

      const offlineRemove = sudo([
        '-u',
        hostUser,
        '-g',
        hostUser,
        nodeBin,
        hostCliPath,
        'remove-home',
        user2.home,
        '--data',
        scenarioData,
        '--home-ctl-config',
        scenarioCfg,
        '--home-ctl',
        homeCtlPath,
        '--home-ctl-sudo',
      ]);
      expect(offlineRemove).toContain(`Removed home ${user2.home}.`);
      expect(existsSync(join(scenarioData, 'homes', user2.home))).toBe(false);
      expect(existsSync(join(scenarioSock, user2.home))).toBe(false);
    };

    try {
      sudo(['groupadd', '--gid', String(hostGid), hostUser]);
      sudo([
        'useradd',
        '--uid',
        String(hostUid),
        '--gid',
        String(hostGid),
        '--no-create-home',
        '--shell',
        '/usr/sbin/nologin',
        hostUser,
      ]);
      sudo(['chown', '0:0', baseDir]);
      sudo(['chmod', '0755', baseDir]);
      sudo(['mkdir', '-p', etcDir, dataDir, socketDir]);
      sudo(['chown', '0:0', etcDir, socketDir]);
      sudo(['chmod', '0755', etcDir, socketDir]);
      sudo(['chown', `${hostUid}:${hostGid}`, dataDir]);
      sudo(['chmod', '0711', dataDir]);
      sudo(['tee', secretFile], `${idp.clientSecret}\n`);
      sudo(['chown', `${hostUid}:${hostGid}`, secretFile]);
      sudo(['chmod', '0600', secretFile]);

      await runScenario('uid');
      const runSystemd = requireSystemdIsolation || hasSystemd();
      if (requireSystemdIsolation) {
        expect(hasSystemd(), 'systemd-run and /usr/bin/setpriv are required in CI').toBe(true);
      }
      if (runSystemd) {
        await runScenario('systemd');
        const collisionUid = uidFirst + 8;
        const otherUid = uidFirst + 9;
        expect(usedNames.has(String(collisionUid))).toBe(false);
        collisionUserName = String(collisionUid);
        sudo([
          'useradd',
          '--badname',
          '--no-user-group',
          '--uid',
          String(otherUid),
          '--gid',
          String(hostGid),
          '--no-create-home',
          '--shell',
          '/usr/sbin/nologin',
          collisionUserName,
        ]);
        expect(
          sudo([
            '/usr/bin/setpriv',
            `--reuid=${collisionUid}`,
            `--regid=${collisionUid}`,
            '--clear-groups',
            '--',
            '/usr/bin/id',
            '-u',
          ]).trim(),
        ).toBe(String(otherUid));

        const markerCli = join(etcDir, 'collision-marker.mjs');
        sudo(['tee', markerCli], `process.stdout.write('SERVER_LOADED\\n');\n`);
        sudo(['chown', '0:0', markerCli]);
        sudo(['chmod', '0644', markerCli]);
        expect(
          sudo([
            '/usr/bin/setpriv',
            `--reuid=${otherUid}`,
            `--regid=${hostGid}`,
            '--clear-groups',
            '--',
            nodeBin,
            markerCli,
          ]).trim(),
        ).toBe('SERVER_LOADED');

        const collisionCfgPath = join(etcDir, 'home-ctl-collision.json');
        const collisionCfg = {
          hostUid,
          hostGid,
          uidFirst,
          uidCount: 10,
          dataDir: join(dataDir, 'collision'),
          socketDir: join(socketDir, 'collision'),
          nodeBin,
          serverCli: markerCli,
          domain,
          frontDoor: frontDoorOrigin,
          sandbox: 'systemd',
          memoryMax: '512M',
          tasksMax: 128,
          denyPrivateNet: true,
          allowDnsIps: [],
        };
        sudo(['tee', collisionCfgPath], `${JSON.stringify(collisionCfg, null, 2)}\n`);
        sudo(['chown', '0:0', collisionCfgPath]);
        sudo(['chmod', '0644', collisionCfgPath]);

        const collisionHome = 'k7m2q9xw4d';
        const ticketKey = ticketKeyText(generateKeyPairSync('ed25519').publicKey);
        const collisionRun = spawnSync(
          'sudo',
          [
            '-n',
            nodeBin,
            homeCtlPath,
            '--config',
            collisionCfgPath,
            'run',
            collisionHome,
            String(collisionUid),
            `--ticket-key=${ticketKey}`,
          ],
          { encoding: 'utf8', input: '', stdio: ['pipe', 'pipe', 'pipe'] },
        );
        expect(collisionRun.status).not.toBe(0);
        expect(collisionRun.stderr).not.toMatch(/Usage:|Invalid home name/i);
        expect(collisionRun.stderr).toMatch(/process identity mismatch/i);
        expect(collisionRun.stdout).not.toContain('SERVER_LOADED');
      }
    } finally {
      killAllTestPids();
      try {
        sudo(['systemctl', 'reset-failed', 'flightdeck-home-k7m2q9xw4d.service']);
      } catch {
        void 0;
      }
      if (collisionUserName !== undefined) {
        try {
          sudo(['userdel', collisionUserName]);
        } catch {
          void 0;
        }
      }
      try {
        sudo(['rm', '-f', sudoersPath]);
      } catch {
        void 0;
      }
      try {
        sudo(['rm', '-rf', baseDir]);
      } catch {
        void 0;
      }
      try {
        sudo(['userdel', hostUser]);
      } catch {
        void 0;
      }
      try {
        sudo(['groupdel', hostUser]);
      } catch {
        void 0;
      }
      await idp.close();
      expect(existsSync(sudoersPath)).toBe(false);
    }
  });
});
