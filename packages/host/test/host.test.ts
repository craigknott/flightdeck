import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { type AddressInfo, connect as tcpConnect, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ticketKeyFrom } from '@flightdeck/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ListenerPortRangeError, openDirectory, run, startHost } from '../src/index.ts';
import { assertPortFree, reserveFreePortRange } from './support/harness.ts';
import { type StandInIdp, startStandInIdp } from './support/idp.ts';

const domain = 'example.test';
const frontDoorHost = `app.${domain}`;
const frontDoorOrigin = `https://${frontDoorHost}`;

interface RouterReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly setCookies: readonly string[];
  readonly body: string;
}

class CookieJar {
  private readonly store = new Map<string, Map<string, string>>();

  headerFor(host: string): string | undefined {
    const bucket = this.store.get(host.toLowerCase());
    if (!bucket || bucket.size === 0) return undefined;
    return [...bucket.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  get(host: string, cookieName: string): string | undefined {
    return this.store.get(host.toLowerCase())?.get(cookieName);
  }

  set(host: string, cookieName: string, value: string): void {
    const key = host.toLowerCase();
    let bucket = this.store.get(key);
    if (!bucket) {
      bucket = new Map();
      this.store.set(key, bucket);
    }
    bucket.set(cookieName, value);
  }

  record(host: string, setCookies: readonly string[]): void {
    const key = host.toLowerCase();
    let bucket = this.store.get(key);
    if (!bucket) {
      bucket = new Map();
      this.store.set(key, bucket);
    }
    for (const line of setCookies) {
      const parts = line.split(';').map((part) => part.trim());
      const first = parts[0] ?? '';
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq);
      const value = first.slice(eq + 1);
      const lowerAttrs = parts.slice(1).map((attr) => attr.toLowerCase());
      if (name.startsWith('__Host-')) {
        if (!lowerAttrs.includes('secure')) continue;
        if (!lowerAttrs.includes('path=/')) continue;
        if (lowerAttrs.some((attr) => attr.startsWith('domain='))) continue;
      }
      if (lowerAttrs.includes('max-age=0') || value.length === 0) {
        bucket.delete(name);
      } else {
        bucket.set(name, value);
      }
    }
  }
}

function routerHttp(
  routerPort: number,
  options: {
    readonly host: string;
    readonly connectHost?: string;
    readonly method?: string;
    readonly path: string;
    readonly jar?: CookieJar;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<RouterReply> {
  return new Promise((resolveReq, rejectReq) => {
    const outgoing: Record<string, string> = {
      Host: options.host,
      Connection: 'close',
      ...options.headers,
    };
    if (options.jar && outgoing['Cookie'] === undefined && outgoing['cookie'] === undefined) {
      const cookieHeader = options.jar.headerFor(options.host);
      if (cookieHeader !== undefined) {
        outgoing['Cookie'] = cookieHeader;
      }
    }
    if (options.body !== undefined && outgoing['Content-Length'] === undefined) {
      outgoing['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }

    const req = httpRequest(
      {
        hostname: options.connectHost ?? '127.0.0.1',
        port: routerPort,
        method: options.method ?? 'GET',
        path: options.path,
        headers: outgoing,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawSet = res.headers['set-cookie'];
          const setCookies = rawSet === undefined ? [] : Array.isArray(rawSet) ? rawSet : [rawSet];
          options.jar?.record(options.host, setCookies);
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function authorizeAtStandIn(authorizeUrl: string): Promise<URL> {
  const response = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(response.status).toBe(302);
  const location = response.headers.get('location');
  if (!location) {
    throw new Error('Expected redirect location from stand-in IdP.');
  }
  return new URL(location);
}

async function signInFromFrontDoor(
  routerPort: number,
  jar: CookieJar,
): Promise<{ readonly home: string; readonly homeHost: string }> {
  const startRes = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: '/sign-in',
    jar,
  });
  expect(startRes.status).toBe(302);
  const callbackUrl = await authorizeAtStandIn(String(startRes.headers['location'] ?? ''));
  expect(callbackUrl.origin).toBe(frontDoorOrigin);

  const callbackRes = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${callbackUrl.pathname}${callbackUrl.search}`,
    jar,
  });
  expect(callbackRes.status).toBe(302);
  const landingUrl = new URL(String(callbackRes.headers['location'] ?? ''));
  expect(landingUrl.protocol).toBe('https:');
  expect(landingUrl.pathname).toBe('/');
  const homeHost = landingUrl.hostname;
  const home = homeHost.slice(0, homeHost.length - `.${domain}`.length);

  const homeRoot = await routerHttp(routerPort, {
    host: homeHost,
    path: '/',
    jar,
  });
  expect(homeRoot.status).toBe(200);

  await signInAtRunningHome(routerPort, homeHost, jar);
  return { home, homeHost };
}

async function signInAtRunningHome(routerPort: number, homeHost: string, jar: CookieJar): Promise<string> {
  const homeStart = await routerHttp(routerPort, {
    host: homeHost,
    path: '/auth/sign-in',
    jar,
  });
  expect(homeStart.status).toBe(302);
  expect(jar.get(homeHost, '__Host-fd-signin')).toBeTruthy();

  const doorSignInUrl = new URL(String(homeStart.headers['location'] ?? ''));
  expect(doorSignInUrl.origin).toBe(frontDoorOrigin);

  const doorStart = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${doorSignInUrl.pathname}${doorSignInUrl.search}`,
    jar,
  });
  expect(doorStart.status).toBe(302);

  const callbackUrl = await authorizeAtStandIn(String(doorStart.headers['location'] ?? ''));
  const doorFinish = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${callbackUrl.pathname}${callbackUrl.search}`,
    jar,
  });
  expect(doorFinish.status).toBe(302);

  const ticketUrl = new URL(String(doorFinish.headers['location'] ?? ''));
  expect(ticketUrl.origin).toBe(`https://${homeHost}`);
  expect(ticketUrl.pathname).toBe('/auth/ticket');

  const handOver = await routerHttp(routerPort, {
    host: homeHost,
    path: `${ticketUrl.pathname}${ticketUrl.search}`,
    jar,
  });
  expect(handOver.status).toBe(200);
  expect(jar.get(homeHost, '__Host-fd-signin')).toBeUndefined();
  const session = jar.get(homeHost, '__Host-fd-session');
  if (!session) {
    throw new Error('Expected __Host-fd-session cookie after ticket handover.');
  }
  return session;
}

function inviteEmail(dataDir: string, email: string): void {
  let out = '';
  const code = run(['invite', email, '--data', dataDir], {
    out: (text) => {
      out += text;
    },
    env: {},
    now: () => Date.now(),
  });
  if (code !== 0) {
    throw new Error(`Failed to invite ${email}: ${out}`);
  }
}

function findHomePids(homeDataDir: string): number[] {
  try {
    const raw = execFileSync('pgrep', ['-f', '--', `--data=${homeDataDir}`], { encoding: 'utf8' });
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line))
      .map((line) => Number(line))
      .filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcessCommandAndEnv(pid: number): string {
  if (process.platform === 'linux' && existsSync(`/proc/${pid}/cmdline`)) {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ');
    const environ = readFileSync(`/proc/${pid}/environ`).toString('utf8').replaceAll('\0', ' ');
    return `${cmdline}\n${environ}`;
  }
  return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
}

function expectPortRefused(port: number, host = '127.0.0.1'): Promise<void> {
  return new Promise((resolveCheck, rejectCheck) => {
    const socket = tcpConnect({ port, host });
    socket.once('connect', () => {
      socket.destroy();
      rejectCheck(new Error(`Expected connection to port ${port} to be refused, but it connected.`));
    });
    socket.once('error', () => {
      resolveCheck();
    });
  });
}

function listAllFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

describe('startHost with real processes', { timeout: 60_000 }, () => {
  let rootDir = '';
  let dataDir = '';
  let idp: StandInIdp;
  const spawnedChildren = new Set<ChildProcess>();
  const trackedPids = new Set<number>();

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-live-'));
    dataDir = join(rootDir, 'host-data');
    idp = await startStandInIdp({
      clientId: 'flightdeck-host-client',
      clientSecret: 'oidc-secret-live-marker-8c2f4a',
    });
  });

  afterEach(async () => {
    for (const child of spawnedChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          void 0;
        }
        await new Promise<void>((resolveExit) => {
          child.once('exit', () => resolveExit());
        });
      }
    }
    spawnedChildren.clear();

    const homesRoot = join(dataDir, 'homes');
    if (existsSync(homesRoot)) {
      for (const entry of readdirSync(homesRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          for (const pid of findHomePids(join(homesRoot, entry.name))) {
            trackedPids.add(pid);
          }
        }
      }
    }
    for (const pid of trackedPids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        void 0;
      }
    }
    trackedPids.clear();

    await idp.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('signs an invited person in from nothing after starting their new home, and signs them in a second time starting from the running home', async () => {
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => host.close());

    const missingHomeRes = await routerHttp(host.port, {
      host: `k7m2q9xw4d.${domain}`,
      path: '/',
    });
    expect(missingHomeRes.status).toBe(404);

    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    inviteEmail(dataDir, 'alice@example.test');

    const firstBrowser = new CookieJar();
    const { homeHost } = await signInFromFrontDoor(host.port, firstBrowser);

    const statusRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/auth/status',
      jar: firstBrowser,
    });
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusRes.body)).toMatchObject({
      hosted: true,
      authenticated: true,
      role: 'owner',
    });

    const stateRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar: firstBrowser,
    });
    expect(stateRes.status).toBe(200);

    const secondBrowser = new CookieJar();
    await signInAtRunningHome(host.port, homeHost, secondBrowser);
    const secondStateRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar: secondBrowser,
    });
    expect(secondStateRes.status).toBe(200);

    await host.close();
  });

  it('gives two invited people two separate homes and refuses cross-home session cookies, bind cookies, tickets, and replayed tickets', async () => {
    const range = await reserveFreePortRange(6);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => host.close());

    inviteEmail(dataDir, 'alice@example.test');
    inviteEmail(dataDir, 'bob@example.test');

    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const jarA = new CookieJar();
    const { home: homeA, homeHost: hostA } = await signInFromFrontDoor(host.port, jarA);
    const sessionA = jarA.get(hostA, '__Host-fd-session') ?? '';
    expect(sessionA.length).toBeGreaterThan(20);

    idp.setAccount({ sub: 'sub-bob', email: 'bob@example.test', emailVerified: true });
    const jarB = new CookieJar();
    const { home: homeB, homeHost: hostB } = await signInFromFrontDoor(host.port, jarB);
    expect(homeB).not.toBe(homeA);

    const crossSessionRead = await routerHttp(host.port, {
      host: hostB,
      path: '/api/state',
      headers: { Cookie: `__Host-fd-session=${sessionA}` },
    });
    expect(crossSessionRead.status).toBe(401);

    const mintUnusedTicket = async (
      targetHomeHost: string,
      account: { readonly sub: string; readonly email: string },
    ): Promise<{ readonly bindCookie: string; readonly ticketPathAndQuery: string }> => {
      idp.setAccount({ ...account, emailVerified: true });
      const tempJar = new CookieJar();
      const homeStart = await routerHttp(host.port, {
        host: targetHomeHost,
        path: '/auth/sign-in',
        jar: tempJar,
      });
      expect(homeStart.status).toBe(302);
      const bindCookie = tempJar.get(targetHomeHost, '__Host-fd-signin') ?? '';
      expect(bindCookie.length).toBeGreaterThan(20);

      const doorUrl = new URL(String(homeStart.headers['location'] ?? ''));
      const doorStart = await routerHttp(host.port, {
        host: frontDoorHost,
        path: `${doorUrl.pathname}${doorUrl.search}`,
        jar: tempJar,
      });
      expect(doorStart.status).toBe(302);
      const cbUrl = await authorizeAtStandIn(String(doorStart.headers['location'] ?? ''));
      const doorFinish = await routerHttp(host.port, {
        host: frontDoorHost,
        path: `${cbUrl.pathname}${cbUrl.search}`,
        jar: tempJar,
      });
      expect(doorFinish.status).toBe(302);
      const ticketUrl = new URL(String(doorFinish.headers['location'] ?? ''));
      return {
        bindCookie,
        ticketPathAndQuery: `${ticketUrl.pathname}${ticketUrl.search}`,
      };
    };

    const mintedA = await mintUnusedTicket(hostA, { sub: 'sub-alice', email: 'alice@example.test' });
    const mintedB = await mintUnusedTicket(hostB, { sub: 'sub-bob', email: 'bob@example.test' });

    const ticketAAtHomeBWithBindA = await routerHttp(host.port, {
      host: hostB,
      path: mintedA.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${mintedA.bindCookie}` },
    });
    expect(ticketAAtHomeBWithBindA.status).toBe(403);

    const ticketAAtHomeBWithBindB = await routerHttp(host.port, {
      host: hostB,
      path: mintedA.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${mintedB.bindCookie}` },
    });
    expect(ticketAAtHomeBWithBindB.status).toBe(403);

    const bindAAtHomeBWithTicketB = await routerHttp(host.port, {
      host: hostB,
      path: mintedB.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${mintedA.bindCookie}` },
    });
    expect(bindAAtHomeBWithTicketB.status).toBe(403);

    const freshBindB = await mintUnusedTicket(hostB, { sub: 'sub-bob', email: 'bob@example.test' });
    const validTicketB = await routerHttp(host.port, {
      host: hostB,
      path: freshBindB.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${freshBindB.bindCookie}` },
    });
    expect(validTicketB.status).toBe(200);

    const firstUseTicketA = await routerHttp(host.port, {
      host: hostA,
      path: mintedA.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${mintedA.bindCookie}` },
    });
    expect(firstUseTicketA.status).toBe(200);

    const replaySameBind = await routerHttp(host.port, {
      host: hostA,
      path: mintedA.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${mintedA.bindCookie}` },
    });
    expect(replaySameBind.status).toBe(403);

    const freshStartA = await routerHttp(host.port, {
      host: hostA,
      path: '/auth/sign-in',
    });
    const freshJarA = new CookieJar();
    freshJarA.record(hostA, freshStartA.setCookies);
    const freshBindCookieA = freshJarA.get(hostA, '__Host-fd-signin') ?? '';
    const replayFreshBind = await routerHttp(host.port, {
      host: hostA,
      path: mintedA.ticketPathAndQuery,
      headers: { Cookie: `__Host-fd-signin=${freshBindCookieA}` },
    });
    expect(replayFreshBind.status).toBe(403);

    await host.close();
  });

  it('shows the no-invitation page to an uninvited person without creating a home or starting a process', async () => {
    const homeLogs: Array<{ home: string; line: string }> = [];
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => homeLogs.push({ home, line }),
    });
    onTestFinished(() => host.close());

    idp.setAccount({ sub: 'sub-stranger', email: 'stranger@example.test', emailVerified: true });
    const jar = new CookieJar();
    const startRes = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar,
    });
    expect(startRes.status).toBe(302);

    const callbackUrl = await authorizeAtStandIn(String(startRes.headers['location'] ?? ''));
    const callbackRes = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${callbackUrl.pathname}${callbackUrl.search}`,
      jar,
    });
    expect(callbackRes.status).toBe(403);
    expect(callbackRes.body).toContain('You have no invitation');
    expect(homeLogs).toEqual([]);
    expect(existsSync(join(dataDir, 'homes'))).toBe(false);
    expect(findHomePids(join(dataDir, 'homes'))).toEqual([]);

    let homesOutput = '';
    const listCode = run(['homes', '--data', dataDir], {
      out: (text) => {
        homesOutput += text;
      },
      env: {},
      now: () => Date.now(),
    });
    expect(listCode).toBe(0);
    expect(homesOutput).toBe('No homes.\n');

    await host.close();
  });

  it('answers 503 while a SIGKILLed or stopped home restarts, restarts it, and preserves its saved session on disk', async () => {
    const logs: Array<{ home: string; line: string }> = [];
    const logWaiters: Array<() => void> = [];
    const waitForLog = (predicate: () => boolean, timeoutMs = 25_000): Promise<void> => {
      if (predicate()) return Promise.resolve();
      return new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          rejectWait(new Error(`Timed out waiting for log:\n${JSON.stringify(logs)}`));
        }, timeoutMs);
        const check = () => {
          if (predicate()) {
            clearTimeout(timer);
            resolveWait();
            return;
          }
          logWaiters.push(check);
        };
        logWaiters.push(check);
      });
    };

    const range = await reserveFreePortRange(6);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => {
        logs.push({ home, line });
        for (const wake of logWaiters.splice(0)) wake();
      },
    });
    onTestFinished(() => host.close());

    inviteEmail(dataDir, 'alice@example.test');
    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const jar = new CookieJar();
    const { home, homeHost } = await signInFromFrontDoor(host.port, jar);

    const homeDataDir = join(dataDir, 'homes', home);
    const initialPids = findHomePids(homeDataDir);
    expect(initialPids).toHaveLength(1);
    const firstPid = initialPids[0]!;

    const countRunningLogs = () =>
      logs.filter((entry) => entry.home === home && entry.line.startsWith('running on wall ')).length;
    expect(countRunningLogs()).toBe(1);

    process.kill(firstPid, 'SIGKILL');
    await waitForLog(() =>
      logs.some((entry) => entry.home === home && entry.line.startsWith('exited; restarting in ')),
    );

    const duringRestartRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar,
    });
    expect(duringRestartRes.status).toBe(503);

    await waitForLog(() => countRunningLogs() >= 2);
    const restartedPids = findHomePids(homeDataDir);
    expect(restartedPids).toHaveLength(1);
    expect(restartedPids[0]).not.toBe(firstPid);

    const afterKillSameSession = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar,
    });
    expect(afterKillSameSession.status).toBe(200);

    await host.stopHome(home);
    expect(findHomePids(homeDataDir)).toEqual([]);

    const whileStoppedRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar,
    });
    expect(whileStoppedRes.status).toBe(503);

    const wakeJar = new CookieJar();
    const wakeStart = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar: wakeJar,
    });
    expect(wakeStart.status).toBe(302);
    const wakeCb = await authorizeAtStandIn(String(wakeStart.headers['location'] ?? ''));
    const wakeFinish = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${wakeCb.pathname}${wakeCb.search}`,
      jar: wakeJar,
    });
    expect(wakeFinish.status).toBe(302);
    expect(wakeFinish.headers['location']).toBe(`https://${homeHost}/`);
    expect(countRunningLogs()).toBeGreaterThanOrEqual(3);

    const afterStoppedSameSession = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar,
    });
    expect(afterStoppedSameSession.status).toBe(200);

    await signInAtRunningHome(host.port, homeHost, wakeJar);
    const wakeAuthedRes = await routerHttp(host.port, {
      host: homeHost,
      path: '/api/state',
      jar: wakeJar,
    });
    expect(wakeAuthedRes.status).toBe(200);

    await host.close();
  });

  it('leaves no child process, no listening port, and no timer after close, and makes a second close harmless', async () => {
    const activeTimeouts = new Map<
      ReturnType<typeof setTimeout>,
      { readonly handle: ReturnType<typeof setTimeout>; readonly stack: string }
    >();
    const activeIntervals = new Set<ReturnType<typeof setInterval>>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const stack = new Error().stack ?? '';
      const handle: ReturnType<typeof realSetTimeout> = realSetTimeout(
        (...cbArgs: unknown[]) => {
          activeTimeouts.delete(handle);
          callback(...cbArgs);
        },
        ms,
        ...args,
      );
      activeTimeouts.set(handle, { handle, stack });
      return handle;
    }) as typeof setTimeout);

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle?: ReturnType<typeof setTimeout>,
    ) => {
      if (handle !== undefined) {
        activeTimeouts.delete(handle);
      }
      realClearTimeout(handle);
    }) as typeof clearTimeout);

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetInterval(callback, ms, ...args);
      activeIntervals.add(handle);
      return handle;
    }) as typeof setInterval);

    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((
      handle?: ReturnType<typeof setInterval>,
    ) => {
      if (handle !== undefined) {
        activeIntervals.delete(handle);
      }
      realClearInterval(handle);
    }) as typeof clearInterval);

    onTestFinished(() => {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });

    const recordedPorts = new Map<string, { wall: number; dashboard: number }>();
    const range = await reserveFreePortRange(6);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => {
        const match = /^running on wall (\d+), dashboard (\d+)$/.exec(line);
        if (match?.[1] && match[2]) {
          recordedPorts.set(home, {
            wall: Number(match[1]),
            dashboard: Number(match[2]),
          });
        }
      },
    });
    onTestFinished(() => host.close());

    expect(host.frontDoorPort).toEqual(expect.any(Number));
    expect(host.frontDoorPort).toBeGreaterThan(0);

    inviteEmail(dataDir, 'one@example.test');
    inviteEmail(dataDir, 'two@example.test');

    idp.setAccount({ sub: 'sub-one', email: 'one@example.test', emailVerified: true });
    const { home: homeOne } = await signInFromFrontDoor(host.port, new CookieJar());

    idp.setAccount({ sub: 'sub-two', email: 'two@example.test', emailVerified: true });
    const { home: homeTwo } = await signInFromFrontDoor(host.port, new CookieJar());

    const pidsOne = findHomePids(join(dataDir, 'homes', homeOne));
    const pidsTwo = findHomePids(join(dataDir, 'homes', homeTwo));
    expect(pidsOne).toHaveLength(1);
    expect(pidsTwo).toHaveLength(1);
    const allPids = [...pidsOne, ...pidsTwo];

    const portsOne = recordedPorts.get(homeOne);
    const portsTwo = recordedPorts.get(homeTwo);
    expect(portsOne).toBeDefined();
    expect(portsTwo).toBeDefined();

    const idleClient = tcpConnect({ port: host.port, host: '127.0.0.1' });
    await new Promise<void>((resolveConnect, rejectConnect) => {
      idleClient.once('connect', () => resolveConnect());
      idleClient.once('error', rejectConnect);
    });
    idleClient.on('error', () => undefined);

    await host.close();
    await expect(host.close()).resolves.toBeUndefined();

    for (const pid of allPids) {
      expect(isPidAlive(pid)).toBe(false);
    }

    const portsToVerify = [
      host.port,
      host.frontDoorPort!,
      portsOne!.wall,
      portsOne!.dashboard,
      portsTwo!.wall,
      portsTwo!.dashboard,
    ];
    for (const port of portsToVerify) {
      await expectPortRefused(port);
      await assertPortFree(port);
    }

    expect(activeIntervals.size).toBe(0);
    const leakedTimeouts = [...activeTimeouts.values()].filter(
      (entry) => entry.handle.hasRef() || !entry.stack.includes('node:internal/deps/undici'),
    );
    expect(leakedTimeouts).toEqual([]);
  });

  it('tells a real home child process nothing secret in its command line, environment, or files on disk', async () => {
    const parentSecretEnv = 'parent-oidc-env-secret-6d1a9e';
    const parentCookieEnv = 'parent-cookie-key-marker-4f8c2b';
    const prevOidc = process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'];
    const prevCookie = process.env['FLIGHTDECK_DOOR_COOKIE_KEY'];
    process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'] = parentSecretEnv;
    process.env['FLIGHTDECK_DOOR_COOKIE_KEY'] = parentCookieEnv;
    onTestFinished(() => {
      if (prevOidc === undefined) delete process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'];
      else process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'] = prevOidc;
      if (prevCookie === undefined) delete process.env['FLIGHTDECK_DOOR_COOKIE_KEY'];
      else process.env['FLIGHTDECK_DOOR_COOKIE_KEY'] = prevCookie;
    });

    const hostLogs: string[] = [];
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => hostLogs.push(`[${home}] ${line}`),
    });
    onTestFinished(() => host.close());

    inviteEmail(dataDir, 'alice@example.test');
    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const { home } = await signInFromFrontDoor(host.port, new CookieJar());

    const homeDataDir = join(dataDir, 'homes', home);
    const pids = findHomePids(homeDataDir);
    expect(pids).toHaveLength(1);
    const childPid = pids[0]!;

    const cmdAndEnv = readProcessCommandAndEnv(childPid);
    expect(cmdAndEnv).toContain('--hosted');
    const keyMatch = /--ticket-key=([A-Za-z0-9_-]+)/.exec(cmdAndEnv);
    expect(keyMatch?.[1]).toBeDefined();
    const parsedKey = ticketKeyFrom(keyMatch?.[1] ?? '');
    expect(parsedKey.type).toBe('public');
    expect(parsedKey.asymmetricKeyType).toBe('ed25519');

    for (const forbidden of [
      idp.clientSecret,
      parentSecretEnv,
      parentCookieEnv,
      'FLIGHTDECK_HOST_OIDC_CLIENT_SECRET',
      'FLIGHTDECK_DOOR_COOKIE_KEY',
      'PRIVATE KEY',
    ]) {
      expect(cmdAndEnv).not.toContain(forbidden);
      expect(hostLogs.join('\n')).not.toContain(forbidden);
    }

    for (const file of listAllFiles(dataDir)) {
      const content = readFileSync(file);
      expect(content.includes(idp.clientSecret)).toBe(false);
      expect(content.includes(parentSecretEnv)).toBe(false);
      expect(content.includes('PRIVATE KEY')).toBe(false);
    }

    await host.close();
  });

  it('stops started homes, closes listeners and directory, and rejects with AbortError when aborted during or before start', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const untouchedDataDir = join(rootDir, 'pre-aborted-data');
    const preRange = await reserveFreePortRange(3);

    await expect(
      startHost({
        dataDir: untouchedDataDir,
        domain,
        listen: preRange.first,
        ports: { first: preRange.first + 1, count: 2 },
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(untouchedDataDir)).toBe(false);
    await expectPortRefused(preRange.first);

    const seededHome = 'k7m2q9xw4d';
    const range = await reserveFreePortRange(3);
    const listenPort = range.first;
    const homePorts = { first: range.first + 1, count: 2 };

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seededDir.invite('alice@example.test', 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-alice', email: 'alice@example.test' }, 1_000);
    } finally {
      seededDir.close();
    }

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    let capturedFrontDoorPort = 0;
    let releaseRouterListen: (() => void) | undefined;
    let routerListenEntered!: () => void;
    const waitForRouterListen = new Promise<void>((resolve) => {
      routerListenEntered = resolve;
    });

    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      const firstArg = args[0];
      if (firstArg === 0) {
        this.once('listening', () => {
          const addr = this.address() as AddressInfo | null;
          if (addr) {
            capturedFrontDoorPort = addr.port;
          }
        });
        return originalListen.apply(this, args);
      }
      if (firstArg === listenPort) {
        releaseRouterListen = () => {
          releaseRouterListen = undefined;
          originalListen.apply(this, args);
        };
        routerListenEntered();
        return this;
      }
      return originalListen.apply(this, args);
    });

    const homeDataDir = join(dataDir, 'homes', seededHome);
    let sawFirstHomeLog!: () => void;
    const firstHomeLogged = new Promise<void>((resolve) => {
      sawFirstHomeLog = resolve;
    });

    const dbCloseSpy = vi.spyOn(DatabaseSync.prototype, 'close');
    onTestFinished(() => {
      dbCloseSpy.mockRestore();
    });

    const controller = new AbortController();
    const startPromise = startHost({
      dataDir,
      domain,
      listen: listenPort,
      ports: homePorts,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      signal: controller.signal,
      log: (home) => {
        if (home === seededHome) {
          sawFirstHomeLog();
        }
      },
    });

    onTestFinished(async () => {
      listenSpy.mockRestore();
      releaseRouterListen?.();
      const maybeHost = await startPromise.catch(() => undefined);
      await maybeHost?.close();
      for (const pid of findHomePids(homeDataDir)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          void 0;
        }
      }
    });

    await waitForRouterListen;
    await firstHomeLogged;

    const pidsWhileStarting = findHomePids(homeDataDir);
    expect(pidsWhileStarting).toHaveLength(1);
    expect(capturedFrontDoorPort).toBeGreaterThan(0);

    const doorWhileHeld = await routerHttp(capturedFrontDoorPort, {
      host: frontDoorHost,
      path: '/',
    });
    expect(doorWhileHeld.status).toBe(200);

    controller.abort();
    setImmediate(() => {
      releaseRouterListen?.();
    });
    try {
      await expect(startPromise).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      listenSpy.mockRestore();
    }

    expect(dbCloseSpy).toHaveBeenCalledTimes(1);
    dbCloseSpy.mockRestore();

    for (const pid of pidsWhileStarting) {
      expect(isPidAlive(pid)).toBe(false);
    }
    expect(findHomePids(homeDataDir)).toEqual([]);
    await expectPortRefused(listenPort);
    await expectPortRefused(capturedFrontDoorPort);

    const reopened = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(reopened.homes().map((home) => home.name)).toEqual([seededHome]);
      reopened.invite('bob@example.test', 2_000);
      expect(reopened.invitations()).toEqual(['bob@example.test']);
    } finally {
      reopened.close();
    }
  });

  it('refuses a third invited person with 503 keeping two homes and the invitation across restart when given four home ports', async () => {
    const range = await reserveFreePortRange(4);
    const firstHost = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => firstHost.close());

    inviteEmail(dataDir, 'alice@example.test');
    inviteEmail(dataDir, 'bob@example.test');
    inviteEmail(dataDir, 'carol@example.test');

    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const jarAlice = new CookieJar();
    const { home: homeAlice, homeHost: hostAlice } = await signInFromFrontDoor(firstHost.port, jarAlice);

    idp.setAccount({ sub: 'sub-bob', email: 'bob@example.test', emailVerified: true });
    const jarBob = new CookieJar();
    const { home: homeBob, homeHost: hostBob } = await signInFromFrontDoor(firstHost.port, jarBob);

    idp.setAccount({ sub: 'sub-carol', email: 'carol@example.test', emailVerified: true });
    const jarCarol = new CookieJar();
    const startCarol = await routerHttp(firstHost.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar: jarCarol,
    });
    expect(startCarol.status).toBe(302);
    const cbCarol = await authorizeAtStandIn(String(startCarol.headers['location'] ?? ''));
    const finishCarol = await routerHttp(firstHost.port, {
      host: frontDoorHost,
      path: `${cbCarol.pathname}${cbCarol.search}`,
      jar: jarCarol,
    });
    expect(finishCarol.status).toBe(503);
    expect(finishCarol.body).toContain(
      'This Flightdeck service has no room for a new home right now. Your invitation is kept. Try again later.',
    );

    await firstHost.close();

    const checkDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(
        checkDir
          .homes()
          .map((home) => home.name)
          .toSorted(),
      ).toEqual([homeAlice, homeBob].toSorted());
      expect(checkDir.invitations()).toEqual(['carol@example.test']);
    } finally {
      checkDir.close();
    }

    const secondHost = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => secondHost.close());

    await vi.waitFor(
      async () => {
        const resA = await routerHttp(secondHost.port, { host: hostAlice, path: '/healthz' });
        const resB = await routerHttp(secondHost.port, { host: hostBob, path: '/healthz' });
        expect(resA.status).toBe(200);
        expect(resB.status).toBe(200);
      },
      { timeout: 25_000 },
    );

    await secondHost.close();
  });

  it('starts two homes and leaves a pre-existing third home stopped with 503 and one log line when only four home ports exist', async () => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const homeNames = ['k7m2q9xw4d', 'm3n4p5q6r7', 'p3n8r5tv6y'];
    let idx = 0;
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => homeNames[idx++] ?? 'w4x7z2bc8f',
    });
    try {
      seededDir.invite('one@example.test', 1_000);
      seededDir.invite('two@example.test', 1_100);
      seededDir.invite('three@example.test', 1_200);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-1', email: 'one@example.test' }, 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-2', email: 'two@example.test' }, 1_100);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-3', email: 'three@example.test' }, 1_200);
    } finally {
      seededDir.close();
    }

    const logs: Array<{ readonly home: string; readonly line: string }> = [];
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => {
        logs.push({ home, line });
      },
    });
    onTestFinished(() => host.close());

    await vi.waitFor(
      async () => {
        const r1 = await routerHttp(host.port, { host: `${homeNames[0]}.${domain}`, path: '/healthz' });
        const r2 = await routerHttp(host.port, { host: `${homeNames[1]}.${domain}`, path: '/healthz' });
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
      },
      { timeout: 25_000 },
    );

    const thirdRouterRes = await routerHttp(host.port, {
      host: `${homeNames[2]}.${domain}`,
      path: '/healthz',
    });
    expect(thirdRouterRes.status).toBe(503);

    const thirdLogs = logs.filter((entry) => entry.home === homeNames[2]);
    expect(thirdLogs).toHaveLength(1);
    expect(thirdLogs[0]?.line).toMatch(/port/i);

    idp.setAccount({ sub: 'sub-3', email: 'three@example.test', emailVerified: true });
    const jarThree = new CookieJar();
    const startThree = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar: jarThree,
    });
    expect(startThree.status).toBe(302);
    const cbThree = await authorizeAtStandIn(String(startThree.headers['location'] ?? ''));
    const finishThree = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${cbThree.pathname}${cbThree.search}`,
      jar: jarThree,
    });
    expect(finishThree.status).toBe(503);
    expect(finishThree.body).toContain('Your home is starting');

    await host.close();

    const blockedDataDir = join(rootDir, 'blocked-homes-data');
    mkdirSync(blockedDataDir, { recursive: true, mode: 0o700 });
    const blockedDir = openDirectory(join(blockedDataDir, 'directory.sqlite'), {
      draw: () => 'k7m2q9xw4d',
    });
    try {
      blockedDir.invite('one@example.test', 1_000);
      blockedDir.admit({ issuer: idp.issuer, subject: 'sub-1', email: 'one@example.test' }, 1_000);
    } finally {
      blockedDir.close();
    }
    writeFileSync(join(blockedDataDir, 'homes'), 'not-a-folder');
    await expect(
      startHost({
        dataDir: blockedDataDir,
        domain,
        ports: range,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow();
  });

  it('aborts an in-flight token exchange on close so releasing the token afterwards sends no JWKS request and touches no closed directory', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const hostLogs: Array<{ readonly home: string; readonly line: string }> = [];
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      log: (home, line) => {
        hostLogs.push({ home, line });
      },
    });
    onTestFinished(() => host.close());

    inviteEmail(dataDir, 'alice@example.test');
    idp.setAccount({ sub: 'sub-close-inflight', email: 'alice@example.test', emailVerified: true });

    const jar = new CookieJar();
    const startRes = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar,
    });
    expect(startRes.status).toBe(302);
    const cbUrl = await authorizeAtStandIn(String(startRes.headers['location'] ?? ''));

    const heldTokenPromise = idp.holdNextToken();
    const pendingCallback = routerHttp(host.port, {
      host: frontDoorHost,
      path: `${cbUrl.pathname}${cbUrl.search}`,
      jar,
    }).catch(() => undefined);

    const heldToken = await heldTokenPromise;
    const countsAtHold = { ...idp.counts };
    expect(countsAtHold.jwks).toBe(0);

    await host.close();
    await pendingCallback;

    heldToken.release();
    await heldToken.settled;
    await fetch(`${idp.issuer}/_flush1`);
    await fetch(`${idp.issuer}/_flush2`);

    expect(idp.counts).toEqual(countsAtHold);
    expect(unhandled).toEqual([]);
    expect(hostLogs).toEqual([]);

    const checkDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(checkDir.homes()).toEqual([]);
      expect(checkDir.invitations()).toEqual(['alice@example.test']);
    } finally {
      checkDir.close();
    }
  });

  it('stops a supervised home within 10 seconds when flightdeck-host start is killed with SIGKILL and answers /healthz after restart on the same data folder', async () => {
    const seededHome = 'k7m2q9xw4d';
    const homeHost = `${seededHome}.${domain}`;
    const homeDataDir = join(dataDir, 'homes', seededHome);
    const hostCliPath = resolve(import.meta.dirname, '..', 'src', 'cli.ts');
    const secretFile = join(rootDir, 'oidc-secret.txt');
    writeFileSync(secretFile, `${idp.clientSecret}\n`, { mode: 0o600 });

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seededDir.invite('alice@example.test', 1_000);
      seededDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-alice', email: 'alice@example.test' },
        1_000,
      );
    } finally {
      seededDir.close();
    }

    const spawnRealHost = async (): Promise<{
      readonly child: ChildProcess;
      readonly routerPort: number;
    }> => {
      const range = await reserveFreePortRange(3);
      const routerPort = range.first;
      const child = spawn(
        process.execPath,
        [
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          domain,
          '--listen',
          String(routerPort),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          idp.clientId,
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: rootDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      spawnedChildren.add(child);
      if (child.pid !== undefined) {
        trackedPids.add(child.pid);
      }

      let stdout = '';
      let stderr = '';
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(
          () =>
            rejectReady(
              new Error(`flightdeck-host start timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`),
            ),
          25_000,
        );
        const checkReady = () => {
          if (
            stdout.includes('Flightdeck host is running.\n') &&
            stdout.includes(`[${seededHome}] running on wall `)
          ) {
            clearTimeout(timer);
            resolveReady();
          }
        };
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          checkReady();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          rejectReady(
            new Error(
              `flightdeck-host exited early (${String(code)}, ${String(signal)}):\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          );
        });
      });

      return { child, routerPort };
    };

    const firstHost = await spawnRealHost();
    const firstPids = findHomePids(homeDataDir);
    expect(firstPids).toHaveLength(1);
    const firstHomePid = firstPids[0]!;
    trackedPids.add(firstHomePid);

    const firstHealth = await routerHttp(firstHost.routerPort, {
      host: homeHost,
      path: '/healthz',
    });
    expect(firstHealth.status).toBe(200);
    expect(firstHealth.body).toBe('ok');

    await new Promise<void>((resolveKilled) => {
      firstHost.child.once('exit', () => resolveKilled());
      firstHost.child.kill('SIGKILL');
    });

    const deadline = Date.now() + 10_000;
    while (isPidAlive(firstHomePid) && Date.now() < deadline) {
      await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
    }
    expect(isPidAlive(firstHomePid)).toBe(false);
    trackedPids.delete(firstHomePid);

    const secondHost = await spawnRealHost();
    const secondPids = findHomePids(homeDataDir);
    expect(secondPids).toHaveLength(1);
    const secondHomePid = secondPids[0]!;
    trackedPids.add(secondHomePid);
    expect(secondHomePid).not.toBe(firstHomePid);

    const secondHealth = await routerHttp(secondHost.routerPort, {
      host: homeHost,
      path: '/healthz',
    });
    expect(secondHealth.status).toBe(200);
    expect(secondHealth.body).toBe('ok');

    const secondExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Second host did not stop on SIGTERM')), 20_000);
      secondHost.child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
      secondHost.child.kill('SIGTERM');
    });
    expect(secondExit).toEqual({ code: 0, signal: null });
    expect(findHomePids(homeDataDir)).toEqual([]);
    trackedPids.delete(secondHomePid);
  });

  it('refuses an explicit front-door port in the home range, retries ephemeral ports inside the range, and fails after 8 collisions with ListenerPortRangeError', async () => {
    const range = await reserveFreePortRange(6);
    const homeRangeTwo = { first: range.first, count: 2 };
    const outsideDoorPort = range.first + 2;
    const explicitRouterPort = range.first + 3;

    const untouchedDir = join(rootDir, 'explicit-door-in-range');
    const explicitDoorAttempt = startHost({
      dataDir: untouchedDir,
      domain,
      listen: explicitRouterPort,
      frontDoorPort: homeRangeTwo.first,
      ports: homeRangeTwo,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(async () => {
      const leaked = await explicitDoorAttempt.catch(() => undefined);
      await leaked?.close();
    });
    await expect(explicitDoorAttempt).rejects.toThrow(
      'The front door listen port must not fall inside the home port range.',
    );
    expect(existsSync(untouchedDir)).toBe(false);

    const seededHome = 'k7m2q9xw4d';
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seededDir.invite('alice@example.test', 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-alice', email: 'alice@example.test' }, 1_000);
    } finally {
      seededDir.close();
    }
    const seededHomeDir = join(dataDir, 'homes', seededHome);

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;

    const installPortZeroQueue = (plannedPorts: readonly number[]) => {
      let cursor = 0;
      const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
        this: NetServer,
        ...args: unknown[]
      ) {
        if (args[0] === 0 && cursor < plannedPorts.length) {
          const forcedPort = plannedPorts[cursor++]!;
          return originalListen.apply(this, [forcedPort, ...args.slice(1)]);
        }
        return originalListen.apply(this, args);
      });
      return {
        spy,
        attempts: () => cursor,
      };
    };

    const retryDoorQueue = installPortZeroQueue([
      homeRangeTwo.first,
      homeRangeTwo.first + 1,
      homeRangeTwo.first,
      outsideDoorPort,
    ]);
    try {
      const started = await startHost({
        dataDir,
        domain,
        listen: explicitRouterPort,
        ports: homeRangeTwo,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
      onTestFinished(() => started.close());
      expect(retryDoorQueue.attempts()).toBe(4);
      expect(started.frontDoorPort).toBe(outsideDoorPort);
      expect(started.port).toBe(explicitRouterPort);

      await vi.waitFor(
        async () => {
          const health = await routerHttp(started.port, {
            host: `${seededHome}.${domain}`,
            path: '/healthz',
          });
          expect(health.status).toBe(200);
          expect(health.body).toBe('ok');
        },
        { timeout: 25_000 },
      );

      const doorLanding = await routerHttp(started.port, {
        host: frontDoorHost,
        path: '/',
      });
      expect(doorLanding.status).toBe(200);
      await started.close();
    } finally {
      retryDoorQueue.spy.mockRestore();
    }

    const failDoorQueue = installPortZeroQueue([
      homeRangeTwo.first,
      homeRangeTwo.first + 1,
      homeRangeTwo.first,
      homeRangeTwo.first + 1,
      homeRangeTwo.first,
      homeRangeTwo.first + 1,
      homeRangeTwo.first,
      homeRangeTwo.first + 1,
      outsideDoorPort,
    ]);
    let doorRangeErr: unknown;
    let leakedDoorHost: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      leakedDoorHost = await startHost({
        dataDir,
        domain,
        listen: explicitRouterPort,
        ports: homeRangeTwo,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
    } catch (cause) {
      doorRangeErr = cause;
    } finally {
      failDoorQueue.spy.mockRestore();
      await leakedDoorHost?.close();
    }
    expect(doorRangeErr).toBeInstanceOf(ListenerPortRangeError);
    expect((doorRangeErr as ListenerPortRangeError).listener).toBe('frontDoor');
    expect((doorRangeErr as Error).message).toMatch(/front door/i);
    expect(failDoorQueue.attempts()).toBe(8);
    expect(findHomePids(seededHomeDir)).toEqual([]);
    for (const port of [homeRangeTwo.first, homeRangeTwo.first + 1, outsideDoorPort, explicitRouterPort]) {
      await expectPortRefused(port);
      await assertPortFree(port);
    }

    const homeRangeFour = { first: range.first, count: 4 };
    const explicitDoorPort = range.first + 4;
    const outsideRouterPort = range.first + 5;

    const retryRouterQueue = installPortZeroQueue([
      homeRangeFour.first + 2,
      homeRangeFour.first + 3,
      outsideRouterPort,
    ]);
    try {
      const started = await startHost({
        dataDir,
        domain,
        listen: 0,
        frontDoorPort: explicitDoorPort,
        ports: homeRangeFour,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
      onTestFinished(() => started.close());
      expect(retryRouterQueue.attempts()).toBe(3);
      expect(started.port).toBe(outsideRouterPort);
      expect(started.frontDoorPort).toBe(explicitDoorPort);

      inviteEmail(dataDir, 'bob@example.test');
      idp.setAccount({ sub: 'sub-bob', email: 'bob@example.test', emailVerified: true });
      const { homeHost: bobHost } = await signInFromFrontDoor(started.port, new CookieJar());

      await vi.waitFor(
        async () => {
          const resA = await routerHttp(started.port, {
            host: `${seededHome}.${domain}`,
            path: '/healthz',
          });
          const resB = await routerHttp(started.port, { host: bobHost, path: '/healthz' });
          expect(resA.status).toBe(200);
          expect(resB.status).toBe(200);
        },
        { timeout: 25_000 },
      );

      await started.close();
    } finally {
      retryRouterQueue.spy.mockRestore();
    }

    const routerFailDir = join(rootDir, 'router-fail-data');
    mkdirSync(routerFailDir, { recursive: true, mode: 0o700 });
    const routerSeed = openDirectory(join(routerFailDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      routerSeed.invite('alice@example.test', 1_000);
      routerSeed.admit({ issuer: idp.issuer, subject: 'sub-alice', email: 'alice@example.test' }, 1_000);
    } finally {
      routerSeed.close();
    }

    const failRouterQueue = installPortZeroQueue([
      homeRangeFour.first + 2,
      homeRangeFour.first + 3,
      homeRangeFour.first + 2,
      homeRangeFour.first + 3,
      homeRangeFour.first + 2,
      homeRangeFour.first + 3,
      homeRangeFour.first + 2,
      homeRangeFour.first + 3,
      outsideRouterPort,
    ]);
    let routerRangeErr: unknown;
    let leakedRouterHost: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      leakedRouterHost = await startHost({
        dataDir: routerFailDir,
        domain,
        listen: 0,
        frontDoorPort: explicitDoorPort,
        ports: homeRangeFour,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
    } catch (cause) {
      routerRangeErr = cause;
    } finally {
      failRouterQueue.spy.mockRestore();
      await leakedRouterHost?.close();
    }
    expect(routerRangeErr).toBeInstanceOf(ListenerPortRangeError);
    expect((routerRangeErr as ListenerPortRangeError).listener).toBe('router');
    expect((routerRangeErr as Error).message).toMatch(/router/i);
    expect(failRouterQueue.attempts()).toBe(8);
    expect(findHomePids(join(routerFailDir, 'homes', seededHome))).toEqual([]);
    for (let offset = 0; offset < 6; offset += 1) {
      await expectPortRefused(range.first + offset);
      await assertPortFree(range.first + offset);
    }
  });

  it('prevents router and front-door listeners from sharing a port when both are explicit or when either port is chosen', async () => {
    const pickSecondLoopbackHost = (): Promise<string> =>
      new Promise((resolveHost) => {
        const probe = new NetServer();
        probe.once('error', () => resolveHost('127.0.0.2'));
        probe.listen(0, '::1', () => {
          probe.close(() => resolveHost('::1'));
        });
      });

    const secondLoopback = await pickSecondLoopbackHost();
    const range = await reserveFreePortRange(6);
    const homeRange = { first: range.first, count: 2 };
    const portA = range.first + 2;
    const portB = range.first + 3;

    const equalExplicitDir = join(rootDir, 'equal-explicit-ports');
    const equalExplicitAttempt = startHost({
      dataDir: equalExplicitDir,
      domain,
      listen: portA,
      listenHost: secondLoopback,
      frontDoorPort: portA,
      ports: homeRange,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(async () => {
      const leaked = await equalExplicitAttempt.catch(() => undefined);
      await leaked?.close();
    });
    await expect(equalExplicitAttempt).rejects.toThrow(
      'The router listen port and the front door listen port must not be the same.',
    );
    expect(existsSync(equalExplicitDir)).toBe(false);

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;

    const installPortZeroQueue = (plannedPorts: readonly number[]) => {
      let cursor = 0;
      const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
        this: NetServer,
        ...args: unknown[]
      ) {
        if (args[0] === 0 && cursor < plannedPorts.length) {
          const forcedPort = plannedPorts[cursor++]!;
          return originalListen.apply(this, [forcedPort, ...args.slice(1)]);
        }
        return originalListen.apply(this, args);
      });
      return {
        spy,
        attempts: () => cursor,
      };
    };

    const chosenDoorRetryQueue = installPortZeroQueue([portA, homeRange.first, portA, portB]);
    try {
      const started = await startHost({
        dataDir: join(rootDir, 'chosen-door-retry'),
        domain,
        listen: portA,
        frontDoorPort: 0,
        ports: homeRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
      onTestFinished(() => started.close());
      expect(chosenDoorRetryQueue.attempts()).toBe(4);
      expect(started.port).toBe(portA);
      expect(started.frontDoorPort).toBe(portB);

      const landing = await routerHttp(started.port, {
        host: frontDoorHost,
        path: '/',
      });
      expect(landing.status).toBe(200);
      await started.close();
    } finally {
      chosenDoorRetryQueue.spy.mockRestore();
    }

    const chosenDoorExhaustedQueue = installPortZeroQueue([
      portA,
      homeRange.first,
      portA,
      homeRange.first + 1,
      portA,
      portA,
      portA,
      portA,
      portB,
    ]);
    let doorCollideErr: unknown;
    let leakedDoorCollide: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      leakedDoorCollide = await startHost({
        dataDir: join(rootDir, 'chosen-door-exhausted'),
        domain,
        listen: portA,
        frontDoorPort: 0,
        ports: homeRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
    } catch (cause) {
      doorCollideErr = cause;
    } finally {
      chosenDoorExhaustedQueue.spy.mockRestore();
      await leakedDoorCollide?.close();
    }
    expect(doorCollideErr).toBeInstanceOf(ListenerPortRangeError);
    expect((doorCollideErr as ListenerPortRangeError).listener).toBe('frontDoor');
    expect(chosenDoorExhaustedQueue.attempts()).toBe(8);
    await expectPortRefused(portA);
    await expectPortRefused(portB);

    const chosenRouterRetryQueue = installPortZeroQueue([portA, portA, homeRange.first, portA, portB]);
    try {
      const started = await startHost({
        dataDir: join(rootDir, 'chosen-router-retry'),
        domain,
        listen: 0,
        listenHost: secondLoopback,
        frontDoorPort: 0,
        ports: homeRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
      onTestFinished(() => started.close());
      expect(chosenRouterRetryQueue.attempts()).toBe(5);
      expect(started.frontDoorPort).toBe(portA);
      expect(started.port).toBe(portB);

      const landing = await routerHttp(started.port, {
        connectHost: secondLoopback,
        host: frontDoorHost,
        path: '/',
      });
      expect(landing.status).toBe(200);
      await started.close();
    } finally {
      chosenRouterRetryQueue.spy.mockRestore();
    }

    const chosenRouterExhaustedQueue = installPortZeroQueue([
      portA,
      homeRange.first,
      portA,
      homeRange.first + 1,
      portA,
      portA,
      portA,
      portA,
      portB,
    ]);
    let routerCollideErr: unknown;
    let leakedRouterCollide: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      leakedRouterCollide = await startHost({
        dataDir: join(rootDir, 'chosen-router-exhausted'),
        domain,
        listen: 0,
        listenHost: secondLoopback,
        frontDoorPort: portA,
        ports: homeRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      });
    } catch (cause) {
      routerCollideErr = cause;
    } finally {
      chosenRouterExhaustedQueue.spy.mockRestore();
      await leakedRouterCollide?.close();
    }
    expect(routerCollideErr).toBeInstanceOf(ListenerPortRangeError);
    expect((routerCollideErr as ListenerPortRangeError).listener).toBe('router');
    expect(chosenRouterExhaustedQueue.attempts()).toBe(8);
    await expectPortRefused(portA);
    await expectPortRefused(portA, secondLoopback);
    await expectPortRefused(portB, secondLoopback);
  });

  it('rejects with AbortError and leaves no port open when aborted during close of the eighth port-0 candidate for either listener', async () => {
    const range = await reserveFreePortRange(4);
    const homeRange = { first: range.first, count: 2 };
    const explicitDoorPort = range.first + 2;
    const explicitRouterPort = range.first + 3;

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    const originalClose = Reflect.get(NetServer.prototype, 'close') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;

    const eightCandidates = [
      homeRange.first,
      homeRange.first + 1,
      homeRange.first,
      homeRange.first + 1,
      homeRange.first,
      homeRange.first + 1,
      homeRange.first,
      homeRange.first + 1,
    ];

    const runEighthCloseAbortCase = async (listenerKind: 'frontDoor' | 'router'): Promise<unknown> => {
      const controller = new AbortController();
      let portZeroCount = 0;
      const candidateServers = new WeakSet<NetServer>();
      let candidateCloses = 0;

      const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
        this: NetServer,
        ...args: unknown[]
      ) {
        if (args[0] === 0 && portZeroCount < eightCandidates.length) {
          const forced = eightCandidates[portZeroCount]!;
          portZeroCount += 1;
          candidateServers.add(this);
          return originalListen.apply(this, [forced, ...args.slice(1)]);
        }
        return originalListen.apply(this, args);
      });

      const closeSpy = vi.spyOn(NetServer.prototype, 'close').mockImplementation(function (
        this: NetServer,
        ...args: unknown[]
      ) {
        if (candidateServers.has(this)) {
          candidateCloses += 1;
          if (candidateCloses === 8) {
            controller.abort();
          }
        }
        return originalClose.apply(this, args);
      });

      let caught: unknown;
      let leaked: Awaited<ReturnType<typeof startHost>> | undefined;
      try {
        leaked = await startHost({
          dataDir: join(rootDir, `abort-eighth-${listenerKind}`),
          domain,
          listen: listenerKind === 'frontDoor' ? explicitRouterPort : 0,
          frontDoorPort: listenerKind === 'router' ? explicitDoorPort : 0,
          ports: homeRange,
          signal: controller.signal,
          oidc: {
            issuer: idp.issuer,
            clientId: idp.clientId,
            clientSecret: idp.clientSecret,
          },
          allowLoopbackHttp: true,
        });
      } catch (cause) {
        caught = cause;
      } finally {
        listenSpy.mockRestore();
        closeSpy.mockRestore();
        await leaked?.close();
      }

      expect(portZeroCount).toBe(8);
      expect(candidateCloses).toBe(8);
      for (const port of [homeRange.first, homeRange.first + 1, explicitDoorPort, explicitRouterPort]) {
        await expectPortRefused(port);
        await assertPortFree(port);
      }
      return caught;
    };

    const doorAbortErr = await runEighthCloseAbortCase('frontDoor');
    expect(doorAbortErr).toBeInstanceOf(Error);
    expect((doorAbortErr as Error).name).toBe('AbortError');

    const routerAbortErr = await runEighthCloseAbortCase('router');
    expect(routerAbortErr).toBeInstanceOf(Error);
    expect((routerAbortErr as Error).name).toBe('AbortError');
  });
});
