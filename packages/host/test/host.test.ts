import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import {
  type AddressInfo,
  connect as tcpConnect,
  createServer as createNetServer,
  Server as NetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lockFolder, ticketKeyFrom, waitingPicture } from '@flightdeck/server';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { font, headerHeight } from '../../canvas/src/index.ts';
import { SimWall } from '../../server/test/support/sim-wall.ts';
import type * as FrontDoorModule from '../src/front-door.ts';
import type * as LauncherModule from '../src/launcher.ts';
import type * as OidcModule from '../src/oidc.ts';
import type * as RouterModule from '../src/router.ts';
import type * as SupervisorModule from '../src/supervisor.ts';
import {
  acquireHostLock,
  deleteHomeFolder,
  ListenerPortRangeError,
  openDirectory,
  run,
  startHost,
  validateHostDomain,
} from '../src/index.ts';
import {
  assertPortFree,
  findHomePids,
  isConfirmedFixturePid,
  isPidAlive,
  killConfirmedHomePids,
  reserveFreePortRange,
} from './support/harness.ts';
import { type StandInIdp, startStandInIdp } from './support/idp.ts';

interface HostTestSeamHooks {
  onCreateRouter?: (
    actual: typeof RouterModule.createRouter,
    options: Parameters<typeof RouterModule.createRouter>[0],
  ) => ReturnType<typeof RouterModule.createRouter>;
  onNodeLauncher?: (
    actual: typeof LauncherModule.nodeLauncher,
    options: LauncherModule.NodeLauncherOptions,
  ) => ReturnType<typeof LauncherModule.nodeLauncher>;
  onOidcClient?: (
    client: ReturnType<typeof OidcModule.createOidcClient>,
  ) => ReturnType<typeof OidcModule.createOidcClient>;
  onServeFrontDoor?: (
    actual: typeof FrontDoorModule.serveFrontDoor,
    args: Parameters<typeof FrontDoorModule.serveFrontDoor>,
  ) => ReturnType<typeof FrontDoorModule.serveFrontDoor>;
  onSupervisor?: (
    sup: ReturnType<typeof SupervisorModule.createSupervisor>,
  ) => ReturnType<typeof SupervisorModule.createSupervisor>;
}

const hostSeamHooks: HostTestSeamHooks = {};

vi.mock('../src/front-door.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof FrontDoorModule>();
  return {
    ...actual,
    serveFrontDoor: (...args: Parameters<typeof FrontDoorModule.serveFrontDoor>) =>
      hostSeamHooks.onServeFrontDoor
        ? hostSeamHooks.onServeFrontDoor(actual.serveFrontDoor, args)
        : actual.serveFrontDoor(...args),
  };
});

vi.mock('../src/router.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof RouterModule>();
  return {
    ...actual,
    createRouter: (options: Parameters<typeof RouterModule.createRouter>[0]) =>
      hostSeamHooks.onCreateRouter
        ? hostSeamHooks.onCreateRouter(actual.createRouter, options)
        : actual.createRouter(options),
  };
});

vi.mock('../src/launcher.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof LauncherModule>();
  return {
    ...actual,
    nodeLauncher: (options: LauncherModule.NodeLauncherOptions) =>
      hostSeamHooks.onNodeLauncher
        ? hostSeamHooks.onNodeLauncher(actual.nodeLauncher, options)
        : actual.nodeLauncher(options),
  };
});

vi.mock('../src/oidc.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof OidcModule>();
  return {
    ...actual,
    createOidcClient: (...args: Parameters<typeof actual.createOidcClient>) => {
      const client = actual.createOidcClient(...args);
      return hostSeamHooks.onOidcClient ? hostSeamHooks.onOidcClient(client) : client;
    },
  };
});

vi.mock('../src/supervisor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof SupervisorModule>();
  return {
    ...actual,
    createSupervisor: (...args: Parameters<typeof actual.createSupervisor>) => {
      const sup = actual.createSupervisor(...args);
      return hostSeamHooks.onSupervisor ? hostSeamHooks.onSupervisor(sup) : sup;
    },
  };
});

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

function readWaitingNumberFromPanel(panel: Uint8Array): string | undefined {
  const glyphFont = font('3xl');
  const spaceAdvance = glyphFont.glyphs.get(32)?.advance ?? 4;
  const digits = Array.from({ length: 10 }, (_, d) => ({
    char: String(d),
    glyph: glyphFont.glyphs.get(48 + d)!,
  }));
  const y0 = headerHeight + 7;
  const isLit = (x: number, y: number): boolean => {
    if (x < 0 || x >= 128 || y < 0 || y >= 64) return false;
    const offset = (y * 128 + x) * 2;
    return (panel[offset] ?? 0) !== 0 || (panel[offset + 1] ?? 0) !== 0;
  };
  const matchAt = (x: number): Array<{ readonly char: string; readonly advance: number }> => {
    const matches: Array<{ readonly char: string; readonly advance: number }> = [];
    for (const { char, glyph } of digits) {
      let ok = true;
      const litDots = new Set<string>();
      for (let idx = 0; idx < glyph.dots.length; idx += 2) {
        const dx = glyph.dots[idx] ?? 0;
        const dy = glyph.dots[idx + 1] ?? 0;
        litDots.add(`${dx},${dy}`);
        if (!isLit(x + dx, y0 + dy)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      for (let dy = 0; dy < glyphFont.capHeight && ok; dy += 1) {
        for (let dx = 0; dx < glyph.advance; dx += 1) {
          if (!litDots.has(`${dx},${dy}`) && isLit(x + dx, y0 + dy)) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        matches.push({ char, advance: glyph.advance });
      }
    }
    return matches;
  };

  for (let startX = 16; startX <= 34; startX += 1) {
    const walk = (position: number, x: number, acc: string): string | undefined => {
      if (position === 6) return acc;
      for (const hit of matchAt(x)) {
        const nextX = x + hit.advance + (position === 2 ? spaceAdvance : 0);
        const found = walk(position + 1, nextX, acc + hit.char);
        if (found !== undefined) return found;
      }
      return undefined;
    };
    const candidate = walk(0, startX, '');
    if (candidate !== undefined && Buffer.from(waitingPicture(candidate, true)).equals(panel)) {
      return candidate;
    }
  }
  return undefined;
}

function extractCsrf(html: string): string {
  const match =
    /<input\b[^>]*\bname="csrf"[^>]*\bvalue="([^"]*)"/i.exec(html) ??
    /<input\b[^>]*\bvalue="([^"]*)"[^>]*\bname="csrf"/i.exec(html);
  if (!match?.[1]) {
    throw new Error('Expected hidden csrf field in confirm form.');
  }
  return match[1];
}

async function deleteHomeThroughFrontDoor(routerPort: number, typedName: string): Promise<RouterReply> {
  const jar = new CookieJar();
  const deleteLanding = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: '/delete',
    jar,
  });
  expect(deleteLanding.status).toBe(200);
  expect(deleteLanding.body).toContain('Sign in to continue');

  const signInRes = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: '/delete/sign-in',
    jar,
  });
  expect(signInRes.status).toBe(302);
  const authorizeLocation = String(signInRes.headers['location'] ?? '');
  expect(new URL(authorizeLocation).searchParams.get('prompt')).toBe('select_account');

  const cbUrl = await authorizeAtStandIn(authorizeLocation);
  const cbRes = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${cbUrl.pathname}${cbUrl.search}`,
    jar,
  });
  expect(cbRes.status).toBe(303);
  expect(cbRes.headers['location']).toBe('/delete/confirm');

  const confirmGet = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: '/delete/confirm',
    jar,
  });
  expect(confirmGet.status).toBe(200);
  const csrf = extractCsrf(confirmGet.body);

  return await routerHttp(routerPort, {
    host: frontDoorHost,
    method: 'POST',
    path: '/delete/confirm',
    jar,
    headers: {
      Origin: frontDoorOrigin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ name: typedName, csrf }).toString(),
  });
}

async function pairSimWallThroughRouter(
  routerPort: number,
  homeHost: string,
  jar: CookieJar,
  id: string,
  wallName: string,
) {
  const waiting = new SimWall(routerPort, id, '0.6.0');
  waiting.host = homeHost;
  waiting.single = true;
  const waitingFeed = await waiting.open('state,btn,hmac');
  await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
  const frame = waitingFeed.of('F')[0];
  if (!frame || frame.byteLength < 8) throw new Error('Expected waiting frame.');
  const number = readWaitingNumberFromPanel(frame.subarray(8));
  if (!number) throw new Error('Could not decode waiting number from frame.');

  const pairRes = await routerHttp(routerPort, {
    host: homeHost,
    method: 'POST',
    path: '/api/walls/pair',
    jar,
    headers: {
      Origin: `https://${homeHost}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ number, name: wallName }),
  });
  expect(pairRes.status).toBe(200);
  await waitingFeed.until(() => waitingFeed.ended);
  const key = waitingFeed.of('K')[0];
  expect(key).toHaveLength(32);

  const connected = new SimWall(routerPort, id, '0.6.0');
  connected.host = homeHost;
  connected.single = true;
  connected.key = key;
  const signedFeed = await connected.open('rle,state,btn,hmac,card,fade');
  await signedFeed.until(() => signedFeed.heard.length > 0);
  expect(signedFeed.heard[0]?.body.equals(connected.proof ?? Buffer.alloc(0))).toBe(true);
  return { wall: connected, feed: signedFeed };
}

describe('startHost with real processes', { timeout: 60_000 }, () => {
  let rootDir = '';
  let dataDir = '';
  let idp: StandInIdp;
  const spawnedChildren = new Set<ChildProcess>();
  const trackedPids = new Map<number, string>();

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-live-'));
    dataDir = join(rootDir, 'host-data');
    idp = await startStandInIdp({
      clientId: 'flightdeck-host-client',
      clientSecret: 'oidc-secret-live-marker-8c2f4a',
    });
  });

  afterEach(async () => {
    delete hostSeamHooks.onNodeLauncher;
    delete hostSeamHooks.onOidcClient;
    delete hostSeamHooks.onSupervisor;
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
          killConfirmedHomePids([], join(homesRoot, entry.name));
        }
      }
    }
    for (const [pid, marker] of trackedPids) {
      if (isConfirmedFixturePid(pid, marker)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          void 0;
        }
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
      killConfirmedHomePids([], homeDataDir);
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

    expect(dbCloseSpy).toHaveBeenCalledTimes(2);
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
    trackedPids.set(firstHomePid, `--data=${homeDataDir}`);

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
    trackedPids.set(secondHomePid, `--data=${homeDataDir}`);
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

  it('deletes a home through the front door after telling its connected wall to forget its key, while the other home and its wall keep working', async () => {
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

    inviteEmail(dataDir, 'alice@example.test');
    inviteEmail(dataDir, 'bob@example.test');

    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const jarA = new CookieJar();
    const { home: homeA, homeHost: hostA } = await signInFromFrontDoor(host.port, jarA);

    idp.setAccount({ sub: 'sub-bob', email: 'bob@example.test', emailVerified: true });
    const jarB = new CookieJar();
    const { home: homeB, homeHost: hostB } = await signInFromFrontDoor(host.port, jarB);

    const homeADir = join(dataDir, 'homes', homeA);
    const homeBDir = join(dataDir, 'homes', homeB);
    const pidsA = findHomePids(homeADir);
    const pidsB = findHomePids(homeBDir);
    expect(pidsA).toHaveLength(1);
    expect(pidsB).toHaveLength(1);
    const portsA = recordedPorts.get(homeA);
    expect(portsA).toBeDefined();

    const wallA = await pairSimWallThroughRouter(host.port, hostA, jarA, '0a1b2c', 'Alice Wall');
    const wallB = await pairSimWallThroughRouter(host.port, hostB, jarB, '0d1e2f', 'Bob Wall');
    onTestFinished(() => {
      wallA.wall.drop();
      wallB.wall.drop();
    });

    idp.setAccount({ sub: 'sub-alice', email: 'alice@example.test', emailVerified: true });
    const deleteRes = await deleteHomeThroughFrontDoor(host.port, homeA);
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body).toContain('Your home is deleted');

    await wallA.feed.until(() => wallA.feed.ended);
    expect(wallA.wall.unsealed(wallA.feed).at(-1)).toEqual({ kind: 'K', body: Buffer.alloc(0) });
    expect(wallA.feed.tags?.wrong).toBe(0);

    expect(isPidAlive(pidsA[0]!)).toBe(false);
    expect(findHomePids(homeADir)).toEqual([]);
    await expectPortRefused(portsA!.wall);
    await expectPortRefused(portsA!.dashboard);

    const routerDash404 = await routerHttp(host.port, { host: hostA, path: '/' });
    expect(routerDash404.status).toBe(404);
    const routerWall404 = await routerHttp(host.port, { host: hostA, path: '/challenge?id=0a1b2c' });
    expect(routerWall404.status).toBe(404);
    expect(existsSync(homeADir)).toBe(false);

    const inspectDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(inspectDir.account(idp.issuer, 'sub-alice')).toBeUndefined();
      expect(inspectDir.home(homeA)).toBeUndefined();
      expect(inspectDir.retired(homeA)).toBe(true);
      expect(inspectDir.home(homeB)?.name).toBe(homeB);
    } finally {
      inspectDir.close();
    }

    const laterJar = new CookieJar();
    const laterStart = await routerHttp(host.port, { host: frontDoorHost, path: '/sign-in', jar: laterJar });
    const laterCb = await authorizeAtStandIn(String(laterStart.headers['location'] ?? ''));
    const laterFinish = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${laterCb.pathname}${laterCb.search}`,
      jar: laterJar,
    });
    expect(laterFinish.status).toBe(403);
    expect(laterFinish.body).toContain('You have no invitation');

    expect(wallB.feed.ended).toBe(false);
    expect(isPidAlive(pidsB[0]!)).toBe(true);
    const bobState = await routerHttp(host.port, { host: hostB, path: '/api/state', jar: jarB });
    expect(bobState.status).toBe(200);
    const bobWalls = JSON.parse(bobState.body) as { walls: Array<{ id: string; connected: boolean }> };
    expect(bobWalls.walls).toMatchObject([{ id: '0d1e2f', connected: true }]);

    await host.close();
  });

  it('deletes a stopped home, deletes a running home when POST /auth/leave fails, blocks ready while deleting, and answers 503 keeping the folder when step 4 fails', async () => {
    let leaveMode: 'normal' | 'fail500' | 'hold' = 'normal';
    let notifyLeaveEntered!: () => void;
    const leaveEntered = new Promise<void>((resolve) => {
      notifyLeaveEntered = resolve;
    });
    let releaseHeldLeave!: () => void;
    const heldLeaveGate = new Promise<void>((resolve) => {
      releaseHeldLeave = resolve;
    });

    const hostLogs: Array<{ home: string; line: string }> = [];
    const range = await reserveFreePortRange(8);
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
      log: (home, line) => hostLogs.push({ home, line }),
      sendLeave: async ({ port, host: hostHeader, word }) => {
        if (leaveMode === 'fail500') {
          throw new Error('HTTP 500 from /auth/leave');
        }
        if (leaveMode === 'hold') {
          notifyLeaveEntered();
          await heldLeaveGate;
        }
        await new Promise<void>((resolveReq, rejectReq) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port,
              method: 'POST',
              path: '/auth/leave',
              headers: {
                Host: hostHeader,
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': String(Buffer.byteLength(word, 'utf8')),
                Connection: 'close',
              },
              agent: false,
            },
            (res) => {
              res.resume();
              res.on('end', () => {
                if (res.statusCode === 200) resolveReq();
                else rejectReq(new Error(`Unexpected status ${res.statusCode ?? 0}`));
              });
            },
          );
          req.on('error', rejectReq);
          req.end(word);
        });
      },
    });
    onTestFinished(() => host.close());
    onTestFinished(() => releaseHeldLeave());

    inviteEmail(dataDir, 'stopped@example.test');
    idp.setAccount({ sub: 'sub-stopped', email: 'stopped@example.test', emailVerified: true });
    const { home: stoppedHome, homeHost: stoppedHost } = await signInFromFrontDoor(
      host.port,
      new CookieJar(),
    );
    await host.stopHome(stoppedHome);
    expect((await routerHttp(host.port, { host: stoppedHost, path: '/' })).status).toBe(503);

    const stoppedDel = await deleteHomeThroughFrontDoor(host.port, stoppedHome);
    expect(stoppedDel.status).toBe(200);
    expect(stoppedDel.body).toContain('Your home is deleted');
    expect(existsSync(join(dataDir, 'homes', stoppedHome))).toBe(false);
    expect((await routerHttp(host.port, { host: stoppedHost, path: '/' })).status).toBe(404);

    inviteEmail(dataDir, 'failleave@example.test');
    idp.setAccount({ sub: 'sub-failleave', email: 'failleave@example.test', emailVerified: true });
    const { home: failLeaveHome, homeHost: failLeaveHost } = await signInFromFrontDoor(
      host.port,
      new CookieJar(),
    );
    leaveMode = 'fail500';
    const failLeaveDel = await deleteHomeThroughFrontDoor(host.port, failLeaveHome);
    expect(failLeaveDel.status).toBe(200);
    expect(failLeaveDel.body).toContain('Your home is deleted');
    expect(existsSync(join(dataDir, 'homes', failLeaveHome))).toBe(false);
    expect((await routerHttp(host.port, { host: failLeaveHost, path: '/' })).status).toBe(404);
    expect(hostLogs.some((entry) => entry.home === failLeaveHome && /leave/i.test(entry.line))).toBe(true);

    inviteEmail(dataDir, 'holding@example.test');
    idp.setAccount({ sub: 'sub-holding', email: 'holding@example.test', emailVerified: true });
    const { home: holdingHome, homeHost: holdingHost } = await signInFromFrontDoor(
      host.port,
      new CookieJar(),
    );

    const signInJar = new CookieJar();
    const homeSignIn = await routerHttp(host.port, {
      host: holdingHost,
      path: '/auth/sign-in',
      jar: signInJar,
    });
    const doorSignInUrl = new URL(String(homeSignIn.headers['location'] ?? ''));
    const doorStart = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${doorSignInUrl.pathname}${doorSignInUrl.search}`,
      jar: signInJar,
    });
    const concurrentCbUrl = await authorizeAtStandIn(String(doorStart.headers['location'] ?? ''));

    leaveMode = 'hold';
    const pendingRemoval = host.removeHome(holdingHome);
    await leaveEntered;

    await expect(host.removeHome(holdingHome)).resolves.toBe(false);
    const readyWhileDeleting = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${concurrentCbUrl.pathname}${concurrentCbUrl.search}`,
      jar: signInJar,
    });
    expect(readyWhileDeleting.status).toBe(503);
    expect(readyWhileDeleting.body).toContain('Your home is starting');

    releaseHeldLeave();
    await expect(pendingRemoval).resolves.toBe(true);
    expect(existsSync(join(dataDir, 'homes', holdingHome))).toBe(false);

    leaveMode = 'normal';
    inviteEmail(dataDir, 'step4fail@example.test');
    idp.setAccount({ sub: 'sub-step4', email: 'step4fail@example.test', emailVerified: true });
    const { home: step4Home } = await signInFromFrontDoor(host.port, new CookieJar());
    const step4Folder = join(dataDir, 'homes', step4Home);
    expect(existsSync(step4Folder)).toBe(true);

    const rawDb = new DatabaseSync(join(dataDir, 'directory.sqlite'));
    rawDb.exec(
      "CREATE TRIGGER planted_retire_fail BEFORE INSERT ON retired_homes BEGIN SELECT RAISE(ABORT, 'planted'); END;",
    );
    rawDb.close();

    const failedStep4Res = await deleteHomeThroughFrontDoor(host.port, step4Home);
    expect(failedStep4Res.status).toBe(503);
    expect(failedStep4Res.body).toContain('Your home could not be deleted. Try again');
    expect(existsSync(step4Folder)).toBe(true);
    expect(findHomePids(step4Folder)).toEqual([]);

    const checkDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(checkDir.home(step4Home)?.name).toBe(step4Home);
      expect(checkDir.retired(step4Home)).toBe(false);
    } finally {
      checkDir.close();
    }

    await host.close();
  });

  it('does not follow links in step 5 and deletes only retired home folders at startup in step 6', async () => {
    const outsideDir = join(rootDir, 'outside-target');
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    const outsideFile = join(outsideDir, 'must-stay.txt');
    writeFileSync(outsideFile, 'precious-data');

    const hostLogs: Array<{ home: string; line: string }> = [];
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
      log: (home, line) => hostLogs.push({ home, line }),
    });

    inviteEmail(dataDir, 'link@example.test');
    inviteEmail(dataDir, 'live@example.test');

    idp.setAccount({ sub: 'sub-link', email: 'link@example.test', emailVerified: true });
    const { home: linkHome } = await signInFromFrontDoor(host.port, new CookieJar());

    idp.setAccount({ sub: 'sub-live', email: 'live@example.test', emailVerified: true });
    const { home: liveHome, homeHost: liveHost } = await signInFromFrontDoor(host.port, new CookieJar());

    await host.stopHome(linkHome);
    const linkHomePath = join(dataDir, 'homes', linkHome);
    rmSync(linkHomePath, { recursive: true, force: true });
    symlinkSync(outsideDir, linkHomePath);

    await expect(host.removeHome(linkHome)).resolves.toBe(true);
    expect(existsSync(outsideFile)).toBe(true);
    expect(readFileSync(outsideFile, 'utf8')).toBe('precious-data');
    expect(
      hostLogs.some(
        (entry) =>
          entry.home === linkHome &&
          entry.line === 'refused to delete home folder: target is a link or not a folder',
      ),
    ).toBe(true);

    await host.close();

    rmSync(linkHomePath, { force: true });
    mkdirSync(linkHomePath, { recursive: true, mode: 0o700 });
    writeFileSync(join(linkHomePath, 'leftover.txt'), 'retired-leftover');

    const unknownFolderA = join(dataDir, 'homes', 'm3n4p5q6r7');
    const unknownFolderB = join(dataDir, 'homes', 'stranger-folder');
    mkdirSync(unknownFolderA, { recursive: true, mode: 0o700 });
    mkdirSync(unknownFolderB, { recursive: true, mode: 0o700 });
    writeFileSync(join(unknownFolderA, 'stay-a.txt'), 'keep-a');
    writeFileSync(join(unknownFolderB, 'stay-b.txt'), 'keep-b');
    const liveMarker = join(dataDir, 'homes', liveHome, 'live-marker.txt');
    writeFileSync(liveMarker, 'keep-live');

    const restarted = await startHost({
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
    onTestFinished(() => restarted.close());

    expect(existsSync(linkHomePath)).toBe(false);
    expect(existsSync(join(unknownFolderA, 'stay-a.txt'))).toBe(true);
    expect(existsSync(join(unknownFolderB, 'stay-b.txt'))).toBe(true);
    expect(existsSync(liveMarker)).toBe(true);
    expect(existsSync(outsideFile)).toBe(true);

    idp.setAccount({ sub: 'sub-live', email: 'live@example.test', emailVerified: true });
    const wakeJar = new CookieJar();
    const { homeHost: wokenHost } = await signInFromFrontDoor(restarted.port, wakeJar);
    expect(wokenHost).toBe(liveHost);
    expect(
      (await routerHttp(restarted.port, { host: liveHost, path: '/api/state', jar: wakeJar })).status,
    ).toBe(200);

    await restarted.close();
  });

  it('logs home deletion completion with folder state and logs leave failures with only a fixed sentence plus code or HTTP status without leaking secrets', async () => {
    const hostLogs: Array<{ readonly home: string; readonly line: string }> = [];
    const secretMarker = 'made-up-secret-leave-marker-7b3c';
    const capturedWords: string[] = [];
    let leaveFailureKind: 'code' | 'status' | 'plain' = 'code';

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
      log: (home, line) => hostLogs.push({ home, line }),
      sendLeave: async ({ word }) => {
        capturedWords.push(word);
        if (leaveFailureKind === 'code') {
          const err: NodeJS.ErrnoException = new Error(`connect failed for ${word} with ${secretMarker}`);
          err.code = 'ECONNRESET';
          throw err;
        }
        if (leaveFailureKind === 'status') {
          const err = Object.assign(new Error(`upstream rejected ${word} with ${secretMarker}`), {
            status: 502,
          });
          throw err;
        }
        throw new Error(`unexpected exception ${word} with ${secretMarker}`);
      },
    });
    onTestFinished(() => host.close());

    const emailOne = 'owner-one-privacy@example.test';
    const subOne = 'sub-owner-one-privacy-9f2a';
    inviteEmail(dataDir, emailOne);
    idp.setAccount({ sub: subOne, email: emailOne, emailVerified: true });
    const { home: homeOne } = await signInFromFrontDoor(host.port, new CookieJar());
    await vi.waitFor(
      async () => {
        const res = await routerHttp(host.port, { host: `${homeOne}.${domain}`, path: '/healthz' });
        expect(res.status).toBe(200);
      },
      { timeout: 10_000 },
    );

    leaveFailureKind = 'code';
    const delOne = await deleteHomeThroughFrontDoor(host.port, homeOne);
    expect(delOne.status).toBe(200);
    expect(hostLogs).toContainEqual({
      home: homeOne,
      line: 'leave request failed (ECONNRESET)',
    });
    expect(hostLogs).toContainEqual({
      home: homeOne,
      line: `deleted home ${homeOne} (folder removed)`,
    });

    const emailTwo = 'owner-two-privacy@example.test';
    const subTwo = 'sub-owner-two-privacy-4d1e';
    inviteEmail(dataDir, emailTwo);
    idp.setAccount({ sub: subTwo, email: emailTwo, emailVerified: true });
    const { home: homeTwo } = await signInFromFrontDoor(host.port, new CookieJar());
    await vi.waitFor(
      async () => {
        const res = await routerHttp(host.port, { host: `${homeTwo}.${domain}`, path: '/healthz' });
        expect(res.status).toBe(200);
      },
      { timeout: 10_000 },
    );

    leaveFailureKind = 'status';
    const delTwo = await deleteHomeThroughFrontDoor(host.port, homeTwo);
    expect(delTwo.status).toBe(200);
    expect(hostLogs).toContainEqual({
      home: homeTwo,
      line: 'leave request failed (status 502)',
    });
    expect(hostLogs).toContainEqual({
      home: homeTwo,
      line: `deleted home ${homeTwo} (folder removed)`,
    });

    const emailThree = 'owner-three-privacy@example.test';
    const subThree = 'sub-owner-three-privacy-8c5b';
    inviteEmail(dataDir, emailThree);
    idp.setAccount({ sub: subThree, email: emailThree, emailVerified: true });
    const { home: homeThree } = await signInFromFrontDoor(host.port, new CookieJar());
    await host.stopHome(homeThree);
    const homeThreePath = join(dataDir, 'homes', homeThree);
    rmSync(homeThreePath, { recursive: true, force: true });
    const outsideKeep = join(rootDir, 'log-not-removed-target');
    mkdirSync(outsideKeep, { recursive: true, mode: 0o700 });
    symlinkSync(outsideKeep, homeThreePath);

    await expect(host.removeHome(homeThree)).resolves.toBe(true);
    expect(hostLogs).toContainEqual({
      home: homeThree,
      line: `deleted home ${homeThree} (folder not removed)`,
    });

    expect(capturedWords).toHaveLength(2);
    const fullLogText = hostLogs.map((entry) => `[${entry.home}] ${entry.line}`).join('\n');
    expect(fullLogText).not.toContain(secretMarker);
    for (const word of capturedWords) {
      expect(fullLogText).not.toContain(word);
      expect(fullLogText).not.toContain(word.split('.')[0] ?? '');
    }
    for (const forbidden of [emailOne, emailTwo, emailThree, subOne, subTwo, subThree]) {
      expect(fullLogText).not.toContain(forbidden);
    }

    await host.close();
  });

  it('refuses deleteHomeFolder while lock.db is held and refuses startHost when <data>/homes is a link or file', async () => {
    const targetHome = 'k7m2q9xw4d';
    const homesDir = join(dataDir, 'homes');
    const homeFolder = join(homesDir, targetHome);
    const markerPath = join(homeFolder, 'marker.txt');
    mkdirSync(homeFolder, { recursive: true, mode: 0o700 });
    writeFileSync(markerPath, 'must-stay-while-locked', { mode: 0o600 });

    const serverLockModule = new URL('../../server/src/lock.ts', import.meta.url).href;
    const holdScript = `
      const { lockFolder } = await import(${JSON.stringify(serverLockModule)});
      lockFolder(${JSON.stringify(homeFolder)}, ${JSON.stringify(join(homeFolder, 'lock.db'))});
      process.stdout.write('locked\\n');
      setInterval(() => undefined, 1000);
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holdScript], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL');
      }
    });
    await once(holder.stdout, 'data');

    const logs: Array<{ readonly home: string; readonly line: string }> = [];
    expect(deleteHomeFolder(dataDir, targetHome, (home, line) => logs.push({ home, line }))).toBe(false);
    expect(logs).toEqual([{ home: targetHome, line: 'home still runs' }]);
    expect(existsSync(homeFolder)).toBe(true);
    expect(readFileSync(markerPath, 'utf8')).toBe('must-stay-while-locked');

    holder.kill('SIGKILL');
    await once(holder, 'exit');

    const afterKillLogs: Array<{ readonly home: string; readonly line: string }> = [];
    expect(deleteHomeFolder(dataDir, targetHome, (home, line) => afterKillLogs.push({ home, line }))).toBe(
      true,
    );
    expect(afterKillLogs).toEqual([]);
    expect(existsSync(homeFolder)).toBe(false);

    const badHomesData = join(rootDir, 'bad-homes-data');
    mkdirSync(badHomesData, { recursive: true, mode: 0o700 });
    const badHomesPath = join(badHomesData, 'homes');
    const outsideHomes = join(rootDir, 'outside-homes-dir');
    mkdirSync(outsideHomes, { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideHomes, 'keep.txt'), 'safe-outside');
    symlinkSync(outsideHomes, badHomesPath);

    const range = await reserveFreePortRange(4);
    await expect(
      startHost({
        dataDir: badHomesData,
        domain,
        ports: range,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(badHomesPath);
    expect(lstatSync(badHomesPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outsideHomes, 'keep.txt'), 'utf8')).toBe('safe-outside');
    acquireHostLock(badHomesData)();

    rmSync(badHomesPath, { force: true });
    writeFileSync(badHomesPath, 'plain-file-homes', { mode: 0o600 });

    await expect(
      startHost({
        dataDir: badHomesData,
        domain,
        ports: range,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(badHomesPath);
    expect(readFileSync(badHomesPath, 'utf8')).toBe('plain-file-homes');
    acquireHostLock(badHomesData)();
  });

  it('locks the data folder against a second startHost while running, unlocks on close, and replaces a stale lock from a dead process', async () => {
    const range1 = await reserveFreePortRange(4);
    const range2 = await reserveFreePortRange(4);
    const host1 = await startHost({
      dataDir,
      domain,
      ports: range1,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => host1.close());

    const lockPath = join(dataDir, 'host.lock');
    expect(existsSync(lockPath)).toBe(true);
    expect(() => acquireHostLock(dataDir)).toThrow(/already running.*stop the host first/i);

    inviteEmail(dataDir, 'locked@example.test');
    idp.setAccount({ sub: 'sub-locked', email: 'locked@example.test', emailVerified: true });
    const { home: lockedHome } = await signInFromFrontDoor(host1.port, new CookieJar());
    expect(existsSync(join(dataDir, 'homes', lockedHome))).toBe(true);

    let lockedOut = '';
    const lockedCode = run(['remove-home', lockedHome, '--data', dataDir], {
      out: (text) => {
        lockedOut += text;
      },
      env: {},
      now: () => Date.now(),
    });
    expect(lockedCode).toBe(1);
    expect(lockedOut).toMatch(/stop.*host.*first/i);
    expect(existsSync(join(dataDir, 'homes', lockedHome))).toBe(true);

    await expect(
      startHost({
        dataDir,
        domain,
        ports: range2,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/already running|stop/i);
    expect(existsSync(lockPath)).toBe(true);

    await host1.close();
    expect(existsSync(lockPath)).toBe(true);

    const host2 = await startHost({
      dataDir,
      domain,
      ports: range1,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    await host2.close();
    expect(existsSync(lockPath)).toBe(true);

    let removedOut = '';
    const removedCode = run(['remove-home', lockedHome, '--data', dataDir], {
      out: (text) => {
        removedOut += text;
      },
      env: {},
      now: () => Date.now(),
    });
    expect(removedCode).toBe(0);
    expect(removedOut.trim().split('\n')).toHaveLength(1);
    expect(existsSync(join(dataDir, 'homes', lockedHome))).toBe(false);
    const afterDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(afterDir.home(lockedHome)).toBeUndefined();
      expect(afterDir.retired(lockedHome)).toBe(true);
    } finally {
      afterDir.close();
    }
  });

  it('releases host.lock on SIGKILL, lets at most one of two simultaneous child processes win across 20 races, starts over left-behind or empty host.lock, and refuses non-database or symlink host.lock untouched', async () => {
    const lockModuleUrl = new URL('../src/host.ts', import.meta.url).href;
    const cliEntry = resolve(import.meta.dirname, '..', 'src', 'cli.ts');

    const childDir = join(rootDir, 'sigkill-lock-data');
    mkdirSync(childDir, { recursive: true, mode: 0o700 });
    const childLockPath = join(childDir, 'host.lock');
    const holderScript = `
      const { acquireHostLock } = await import(${JSON.stringify(lockModuleUrl)});
      acquireHostLock(${JSON.stringify(childDir)});
      process.stdout.write('locked\\n');
      setInterval(() => undefined, 1000);
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL');
      }
    });
    await once(holder.stdout, 'data');
    expect(existsSync(childLockPath)).toBe(true);
    expect(() => acquireHostLock(childDir)).toThrow(/already running.*stop the host first/i);

    holder.kill('SIGKILL');
    await once(holder, 'exit');
    expect(existsSync(childLockPath)).toBe(true);
    const takenAfterKill = acquireHostLock(childDir);
    expect(existsSync(childLockPath)).toBe(true);
    takenAfterKill();
    expect(existsSync(childLockPath)).toBe(true);

    const raceDir = join(rootDir, 'race-lock-data');
    mkdirSync(raceDir, { recursive: true, mode: 0o700 });
    const raceLockPath = join(raceDir, 'host.lock');
    acquireHostLock(raceDir)();
    expect(existsSync(raceLockPath)).toBe(true);

    const racerScript = `
      const { acquireHostLock } = await import(${JSON.stringify(lockModuleUrl)});
      process.stdout.write('ready\\n');
      await new Promise((resolveGo) => process.stdin.once('data', resolveGo));
      try {
        acquireHostLock(${JSON.stringify(raceDir)});
      } catch (cause) {
        process.stderr.write(String(cause instanceof Error ? cause.message : cause) + '\\n');
        process.exit(1);
      }
      process.stdout.write('acquired\\n');
      setInterval(() => undefined, 1000);
    `;

    for (let round = 0; round < 20; round += 1) {
      expect(existsSync(raceLockPath)).toBe(true);
      const children: [ChildProcess, ChildProcess] = [
        spawn(process.execPath, ['--input-type=module', '-e', racerScript], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
        spawn(process.execPath, ['--input-type=module', '-e', racerScript], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      ];
      for (const child of children) {
        onTestFinished(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        });
      }

      const waitLine = (stream: NodeJS.ReadableStream, token: string): Promise<void> =>
        new Promise((resolveLine, rejectLine) => {
          let buf = '';
          const timer = setTimeout(() => rejectLine(new Error(`Timed out waiting for ${token}`)), 10_000);
          const onData = (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes(token)) {
              clearTimeout(timer);
              stream.off('data', onData);
              resolveLine();
            }
          };
          stream.on('data', onData);
        });

      await Promise.all([waitLine(children[0].stdout!, 'ready\n'), waitLine(children[1].stdout!, 'ready\n')]);

      const outcomes = children.map(
        (child) =>
          new Promise<{ readonly won: boolean; readonly child: ChildProcess; readonly err: string }>(
            (resolveOutcome, rejectOutcome) => {
              let out = '';
              let err = '';
              const timer = setTimeout(
                () => rejectOutcome(new Error(`Race round ${round} timed out`)),
                10_000,
              );
              child.stdout!.on('data', (chunk: Buffer) => {
                out += chunk.toString('utf8');
                if (out.includes('acquired\n')) {
                  clearTimeout(timer);
                  resolveOutcome({ won: true, child, err });
                }
              });
              child.stderr!.on('data', (chunk: Buffer) => {
                err += chunk.toString('utf8');
              });
              child.once('exit', (code) => {
                clearTimeout(timer);
                if (!out.includes('acquired\n')) {
                  expect(code).toBe(1);
                  resolveOutcome({ won: false, child, err });
                }
              });
            },
          ),
      );

      children[0].stdin!.write('go\n');
      children[1].stdin!.write('go\n');

      const settled = await Promise.all(outcomes);
      const winners = settled.filter((item) => item.won);
      const losers = settled.filter((item) => !item.won);
      expect(winners, `round ${round}`).toHaveLength(1);
      expect(losers, `round ${round}`).toHaveLength(1);
      expect(losers[0]!.err).toMatch(/already running.*stop the host first/i);

      winners[0]!.child.kill('SIGKILL');
      await once(winners[0]!.child, 'exit');
    }

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(raceLockPath, 0o400);
      try {
        const roChildren: [ChildProcess, ChildProcess] = [
          spawn(process.execPath, ['--input-type=module', '-e', racerScript], {
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
          spawn(process.execPath, ['--input-type=module', '-e', racerScript], {
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
        ];
        for (const child of roChildren) {
          onTestFinished(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
            }
          });
        }
        const waitReadyLine = (stream: NodeJS.ReadableStream): Promise<void> =>
          new Promise((resolveLine, rejectLine) => {
            let buf = '';
            const timer = setTimeout(() => rejectLine(new Error('Timed out waiting for ready')), 10_000);
            const onData = (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              if (buf.includes('ready\n')) {
                clearTimeout(timer);
                stream.off('data', onData);
                resolveLine();
              }
            };
            stream.on('data', onData);
          });
        await Promise.all([waitReadyLine(roChildren[0].stdout!), waitReadyLine(roChildren[1].stdout!)]);
        const roOutcomes = roChildren.map(
          (child) =>
            new Promise<{ readonly won: boolean; readonly code: number | null; readonly err: string }>(
              (resolveOutcome, rejectOutcome) => {
                let out = '';
                let err = '';
                const timer = setTimeout(() => rejectOutcome(new Error('Read-only race timed out')), 10_000);
                child.stdout!.on('data', (chunk: Buffer) => {
                  out += chunk.toString('utf8');
                  if (out.includes('acquired\n')) {
                    clearTimeout(timer);
                    resolveOutcome({ won: true, code: null, err });
                  }
                });
                child.stderr!.on('data', (chunk: Buffer) => {
                  err += chunk.toString('utf8');
                });
                child.once('exit', (code) => {
                  clearTimeout(timer);
                  if (!out.includes('acquired\n')) {
                    resolveOutcome({ won: false, code, err });
                  }
                });
              },
            ),
        );
        roChildren[0].stdin!.write('go\n');
        roChildren[1].stdin!.write('go\n');
        const roSettled = await Promise.all(roOutcomes);
        expect(roSettled.filter((item) => item.won)).toHaveLength(0);
        for (const item of roSettled) {
          expect(item.code).toBe(1);
          expect(item.err).toContain(raceLockPath);
          expect(item.err).toMatch(/cannot write.*lock file/i);
        }
      } finally {
        chmodSync(raceLockPath, 0o600);
      }
    }

    const cliStartDir = join(rootDir, 'cli-leftover-lock-data');
    mkdirSync(cliStartDir, { recursive: true, mode: 0o700 });
    const cliLockPath = join(cliStartDir, 'host.lock');
    const secretFile = join(rootDir, 'cli-lock-secret.txt');
    writeFileSync(secretFile, 'lock-test-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const cliRange = await reserveFreePortRange(4);
    const startArgs = [
      cliEntry,
      'start',
      '--data',
      cliStartDir,
      '--domain',
      domain,
      '--listen',
      String(cliRange.first),
      '--port-first',
      String(cliRange.first + 1),
      '--port-count',
      '2',
      '--oidc-issuer',
      'https://accounts.example.test',
      '--oidc-client-id',
      'lock-client',
      '--oidc-client-secret-file',
      secretFile,
    ];

    const spawnRealHost = () => {
      const child = spawn(process.execPath, startArgs, {
        env: { PATH: process.env['PATH'] ?? '', HOME: rootDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      });
      const ready = new Promise<void>((resolveReady, rejectReady) => {
        let out = '';
        let err = '';
        const timer = setTimeout(
          () => rejectReady(new Error(`flightdeck-host start timed out: ${err}`)),
          15_000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('Flightdeck host is running.\n')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        child.once('exit', (code, sig) => {
          clearTimeout(timer);
          rejectReady(new Error(`flightdeck-host exited early (${String(code ?? sig)}): ${err}`));
        });
      });
      return { child, ready };
    };

    const firstReal = spawnRealHost();
    await firstReal.ready;
    expect(existsSync(cliLockPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(lstatSync(cliLockPath).mode & 0o777).toBe(0o600);
      const journalPath = `${cliLockPath}-journal`;
      if (existsSync(journalPath)) {
        expect(lstatSync(journalPath).mode & 0o777).toBe(0o600);
      }
    }
    firstReal.child.kill('SIGKILL');
    await once(firstReal.child, 'exit');
    expect(existsSync(cliLockPath)).toBe(true);

    const waitExitCode = (child: ChildProcess): Promise<number | null> =>
      new Promise((resolveExit) => {
        child.once('exit', (code) => resolveExit(code));
      });

    if (process.platform !== 'win32') {
      chmodSync(cliLockPath, 0o644);
      expect(lstatSync(cliLockPath).mode & 0o777).toBe(0o644);
    }
    const afterKilledReal = spawnRealHost();
    await afterKilledReal.ready;
    if (process.platform !== 'win32') {
      expect(lstatSync(cliLockPath).mode & 0o777).toBe(0o600);
      const journalPath = `${cliLockPath}-journal`;
      if (existsSync(journalPath)) {
        expect(lstatSync(journalPath).mode & 0o777).toBe(0o600);
      }
    }
    afterKilledReal.child.kill('SIGTERM');
    expect(await waitExitCode(afterKilledReal.child)).toBe(0);
    if (process.platform !== 'win32') {
      expect(lstatSync(cliLockPath).mode & 0o777).toBe(0o600);
    }

    writeFileSync(cliLockPath, '', { mode: 0o600 });
    expect(lstatSync(cliLockPath).size).toBe(0);
    const afterEmptyReal = spawnRealHost();
    await afterEmptyReal.ready;
    afterEmptyReal.child.kill('SIGTERM');
    expect(await waitExitCode(afterEmptyReal.child)).toBe(0);

    const oldFormatDir = join(rootDir, 'old-format-lock-data');
    mkdirSync(oldFormatDir, { recursive: true, mode: 0o700 });
    const oldFormatLock = join(oldFormatDir, 'host.lock');
    const oldFormatContent = `${String(process.pid)}\n`;
    writeFileSync(oldFormatLock, oldFormatContent, { mode: 0o600 });

    await expect(
      startHost({
        dataDir: oldFormatDir,
        domain,
        ports: cliRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/host\.lock.*delete/i);
    expect(readFileSync(oldFormatLock, 'utf8')).toBe(oldFormatContent);

    const linkLockDir = join(rootDir, 'symlink-lock-data');
    mkdirSync(linkLockDir, { recursive: true, mode: 0o700 });
    const targetFile = join(rootDir, 'symlink-lock-target.txt');
    writeFileSync(targetFile, 'untouched-target-bytes', { mode: 0o600 });
    const linkLockPath = join(linkLockDir, 'host.lock');
    symlinkSync(targetFile, linkLockPath);

    expect(() => acquireHostLock(linkLockDir)).toThrow(/host\.lock.*plain file/i);
    await expect(
      startHost({
        dataDir: linkLockDir,
        domain,
        ports: cliRange,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/host\.lock.*plain file/i);
    expect(lstatSync(linkLockPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetFile, 'utf8')).toBe('untouched-target-bytes');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a zero-byte read-only 0400 host.lock across two startHost child processes and flightdeck-host start without opening the router port, and refuses deleteHomeFolder on a 0400 lock.db',
    async () => {
      const hostModuleUrl = new URL('../src/host.ts', import.meta.url).href;
      const cliEntry = resolve(import.meta.dirname, '..', 'src', 'cli.ts');

      const roDir = join(rootDir, 'readonly-host-lock-data');
      mkdirSync(roDir, { recursive: true, mode: 0o700 });
      const roLockPath = join(roDir, 'host.lock');
      writeFileSync(roLockPath, '', { mode: 0o600 });
      chmodSync(roLockPath, 0o400);
      onTestFinished(() => {
        if (existsSync(roLockPath)) {
          chmodSync(roLockPath, 0o600);
        }
      });
      expect(lstatSync(roLockPath).size).toBe(0);
      expect(lstatSync(roLockPath).mode & 0o777).toBe(0o400);

      const roRange = await reserveFreePortRange(4);
      const listenPortOne = roRange.first;
      const listenPortTwo = roRange.first + 1;
      const homePorts = { first: roRange.first + 2, count: 2 };

      const makeChildStartScript = (port: number) => `
        const { startHost } = await import(${JSON.stringify(hostModuleUrl)});
        process.stdout.write('ready\\n');
        await new Promise((resolveGo) => process.stdin.once('data', resolveGo));
        try {
          const started = await startHost({
            dataDir: ${JSON.stringify(roDir)},
            domain: ${JSON.stringify(domain)},
            listen: ${String(port)},
            ports: ${JSON.stringify(homePorts)},
            oidc: {
              issuer: ${JSON.stringify(idp.issuer)},
              clientId: ${JSON.stringify(idp.clientId)},
              clientSecret: ${JSON.stringify(idp.clientSecret)},
            },
            allowLoopbackHttp: true,
          });
          process.stdout.write('started:' + String(started.port) + '\\n');
          setInterval(() => undefined, 1000);
        } catch (cause) {
          process.stderr.write(String(cause instanceof Error ? cause.message : cause) + '\\n');
          process.exit(1);
        }
      `;

      const startChildren: [ChildProcess, ChildProcess] = [
        spawn(process.execPath, ['--input-type=module', '-e', makeChildStartScript(listenPortOne)], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
        spawn(process.execPath, ['--input-type=module', '-e', makeChildStartScript(listenPortTwo)], {
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      ];
      for (const child of startChildren) {
        onTestFinished(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        });
      }

      const waitReady = (stream: NodeJS.ReadableStream): Promise<void> =>
        new Promise((resolveReady, rejectReady) => {
          let buf = '';
          const timer = setTimeout(() => rejectReady(new Error('Child did not reach ready')), 10_000);
          const onData = (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('ready\n')) {
              clearTimeout(timer);
              stream.off('data', onData);
              resolveReady();
            }
          };
          stream.on('data', onData);
        });

      await Promise.all([waitReady(startChildren[0].stdout!), waitReady(startChildren[1].stdout!)]);

      const childResults = startChildren.map(
        (child) =>
          new Promise<{ readonly code: number | null; readonly out: string; readonly err: string }>(
            (resolveChild, rejectChild) => {
              let out = '';
              let err = '';
              const timer = setTimeout(() => rejectChild(new Error('Child startHost hung')), 15_000);
              child.stdout!.on('data', (chunk: Buffer) => {
                out += chunk.toString('utf8');
                if (out.includes('started:')) {
                  clearTimeout(timer);
                  resolveChild({ code: 0, out, err });
                }
              });
              child.stderr!.on('data', (chunk: Buffer) => {
                err += chunk.toString('utf8');
              });
              child.once('exit', (code) => {
                clearTimeout(timer);
                resolveChild({ code, out, err });
              });
            },
          ),
      );

      startChildren[0].stdin!.write('go\n');
      startChildren[1].stdin!.write('go\n');

      const settledChildren = await Promise.all(childResults);
      expect(settledChildren).toHaveLength(2);
      for (const res of settledChildren) {
        expect(res.out).not.toContain('started:');
        expect(res.code).toBe(1);
        expect(res.err).toContain(roLockPath);
        expect(res.err).toMatch(/cannot write.*lock file/i);
      }
      await expectPortRefused(listenPortOne);
      await assertPortFree(listenPortOne);
      await expectPortRefused(listenPortTwo);
      await assertPortFree(listenPortTwo);

      const secretFile = join(rootDir, 'ro-cli-secret.txt');
      writeFileSync(secretFile, 'ro-cli-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      const cliChild = spawn(
        process.execPath,
        [
          cliEntry,
          'start',
          '--data',
          roDir,
          '--domain',
          domain,
          '--listen',
          String(listenPortOne),
          '--port-first',
          String(homePorts.first),
          '--port-count',
          String(homePorts.count),
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'ro-client',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: rootDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(() => {
        if (cliChild.exitCode === null && cliChild.signalCode === null) {
          cliChild.kill('SIGKILL');
        }
      });

      const cliOutcome = await new Promise<{
        readonly code: number | null;
        readonly out: string;
        readonly err: string;
      }>((resolveCli, rejectCli) => {
        let out = '';
        let err = '';
        const timer = setTimeout(() => rejectCli(new Error('flightdeck-host start hung on 0400')), 15_000);
        cliChild.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        cliChild.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        cliChild.once('exit', (code) => {
          clearTimeout(timer);
          resolveCli({ code, out, err });
        });
      });
      expect(cliOutcome.code).toBe(1);
      expect(cliOutcome.out).toBe('');
      expect(cliOutcome.err.trim().split('\n')).toHaveLength(1);
      expect(cliOutcome.err).toContain(roLockPath);
      expect(cliOutcome.err).toMatch(/cannot write.*lock file/i);
      await expectPortRefused(listenPortOne);
      await assertPortFree(listenPortOne);

      const targetHome = 'k7m2q9xw4d';
      const homeFolder = join(dataDir, 'homes', targetHome);
      const markerPath = join(homeFolder, 'marker.txt');
      const homeLockPath = join(homeFolder, 'lock.db');
      mkdirSync(homeFolder, { recursive: true, mode: 0o700 });
      writeFileSync(markerPath, 'keep-on-ro-lock', { mode: 0o600 });
      lockFolder(homeFolder, homeLockPath)();
      chmodSync(homeLockPath, 0o400);
      onTestFinished(() => {
        if (existsSync(homeLockPath)) {
          chmodSync(homeLockPath, 0o600);
        }
      });

      const folderLogs: Array<{ readonly home: string; readonly line: string }> = [];
      expect(deleteHomeFolder(dataDir, targetHome, (home, line) => folderLogs.push({ home, line }))).toBe(
        false,
      );
      expect(folderLogs).toHaveLength(1);
      expect(folderLogs[0]?.home).toBe(targetHome);
      expect(folderLogs[0]?.line).toContain(homeLockPath);
      expect(folderLogs[0]?.line).toMatch(/cannot write.*lock file/i);
      expect(existsSync(homeFolder)).toBe(true);
      expect(readFileSync(markerPath, 'utf8')).toBe('keep-on-ro-lock');
    },
  );

  it('releases host.lock when startHost is aborted before start, during step 6, or after the first home starts, and when start fails, so a second startHost succeeds', async () => {
    const retiredOne = 'k7m2q9xw4d';
    const retiredTwo = 'm3n4p5q6r7';
    const liveSeeded = 'p3n8r5tv6y';
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const names = [retiredOne, retiredTwo, liveSeeded];
    let nameIdx = 0;
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => names[nameIdx++] ?? 'w4x7z2bc8f',
    });
    try {
      seededDir.invite('r1@example.test', 1_000);
      seededDir.invite('r2@example.test', 1_100);
      seededDir.invite('live@example.test', 1_200);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-r1', email: 'r1@example.test' }, 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-r2', email: 'r2@example.test' }, 1_100);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-live', email: 'live@example.test' }, 1_200);
      seededDir.removeHome(retiredOne, 1_500);
      seededDir.removeHome(retiredTwo, 1_600);
    } finally {
      seededDir.close();
    }

    const lockPath = join(dataDir, 'host.lock');
    const retiredOnePath = join(dataDir, 'homes', retiredOne);
    const retiredTwoPath = join(dataDir, 'homes', retiredTwo);
    mkdirSync(retiredOnePath, { recursive: true, mode: 0o700 });
    writeFileSync(join(retiredOnePath, 'keep.txt'), 'retired-1');

    const preAborted = new AbortController();
    preAborted.abort();
    const range = await reserveFreePortRange(4);
    await expect(
      startHost({
        dataDir,
        domain,
        listen: range.first,
        ports: { first: range.first + 1, count: 2 },
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(join(retiredOnePath, 'keep.txt'))).toBe(true);

    mkdirSync(retiredTwoPath, { recursive: true, mode: 0o700 });
    writeFileSync(join(retiredTwoPath, 'keep.txt'), 'retired-2');

    let rawUnlockOne: (() => void) | undefined = lockFolder(retiredOnePath, join(retiredOnePath, 'lock.db'));
    let rawUnlockTwo: (() => void) | undefined = lockFolder(retiredTwoPath, join(retiredTwoPath, 'lock.db'));
    const unlockOne = () => {
      const fn = rawUnlockOne;
      rawUnlockOne = undefined;
      fn?.();
    };
    const unlockTwo = () => {
      const fn = rawUnlockTwo;
      rawUnlockTwo = undefined;
      fn?.();
    };
    onTestFinished(() => {
      unlockOne();
      unlockTwo();
    });

    const visitedInStep6: string[] = [];
    const step6Controller = new AbortController();
    await expect(
      startHost({
        dataDir,
        domain,
        listen: range.first,
        ports: { first: range.first + 1, count: 2 },
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
        signal: step6Controller.signal,
        log: (home, line) => {
          if ((home === retiredOne || home === retiredTwo) && line === 'home still runs') {
            visitedInStep6.push(home);
            if (visitedInStep6.length === 1) {
              if (home === retiredOne) {
                unlockTwo();
              } else {
                unlockOne();
              }
              step6Controller.abort();
            }
          }
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    unlockOne();
    unlockTwo();
    expect(existsSync(lockPath)).toBe(true);
    acquireHostLock(dataDir)();
    expect(visitedInStep6).toHaveLength(1);
    const notYetVisited = visitedInStep6[0] === retiredOne ? retiredTwo : retiredOne;
    expect(existsSync(join(dataDir, 'homes', notYetVisited, 'keep.txt'))).toBe(true);

    const occupiedServer = new NetServer();
    await new Promise<void>((resolveBind) => occupiedServer.listen(range.first, '127.0.0.1', resolveBind));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!occupiedServer.listening) {
            resolveClose();
            return;
          }
          occupiedServer.close(() => resolveClose());
        }),
    );

    await expect(
      startHost({
        dataDir,
        domain,
        listen: range.first,
        ports: { first: range.first + 1, count: 2 },
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow();
    expect(existsSync(lockPath)).toBe(true);
    acquireHostLock(dataDir)();
    await new Promise<void>((resolveClose) => occupiedServer.close(() => resolveClose()));

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    let releaseRouterListen: (() => void) | undefined;
    let routerListenEntered!: () => void;
    const waitForRouterListen = new Promise<void>((resolve) => {
      routerListenEntered = resolve;
    });

    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      if (args[0] === range.first) {
        releaseRouterListen = () => {
          releaseRouterListen = undefined;
          originalListen.apply(this, args);
        };
        routerListenEntered();
        return this;
      }
      return originalListen.apply(this, args);
    });

    const liveHomeDir = join(dataDir, 'homes', liveSeeded);
    let sawFirstHomeLog!: () => void;
    const firstHomeLogged = new Promise<void>((resolve) => {
      sawFirstHomeLog = resolve;
    });

    const midController = new AbortController();
    const midStart = startHost({
      dataDir,
      domain,
      listen: range.first,
      ports: { first: range.first + 1, count: 2 },
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
      signal: midController.signal,
      log: (home) => {
        if (home === liveSeeded) {
          sawFirstHomeLog();
        }
      },
    });

    onTestFinished(async () => {
      listenSpy.mockRestore();
      releaseRouterListen?.();
      const maybe = await midStart.catch(() => undefined);
      await maybe?.close();
    });

    await waitForRouterListen;
    await firstHomeLogged;
    expect(existsSync(lockPath)).toBe(true);
    expect(findHomePids(liveHomeDir)).toHaveLength(1);

    midController.abort();
    releaseRouterListen?.();
    try {
      await expect(midStart).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      listenSpy.mockRestore();
    }
    expect(existsSync(lockPath)).toBe(true);
    acquireHostLock(dataDir)();
    expect(findHomePids(liveHomeDir)).toEqual([]);

    const succeeded = await startHost({
      dataDir,
      domain,
      listen: range.first,
      ports: { first: range.first + 1, count: 2 },
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => succeeded.close());
    expect(existsSync(lockPath)).toBe(true);
    await vi.waitFor(
      async () => {
        const res = await routerHttp(succeeded.port, {
          host: `${liveSeeded}.${domain}`,
          path: '/healthz',
        });
        expect(res.status).toBe(200);
      },
      { timeout: 10_000 },
    );
    await succeeded.close();
    expect(existsSync(lockPath)).toBe(true);
    acquireHostLock(dataDir)();
  });

  it('deletes a parked home through the front door without sending a leave word, and admits a waiting invited person after deletion frees room', async () => {
    const runningHome = 'k7m2q9xw4d';
    const parkedHome = 'm3n4p5q6r7';
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const seededNames = [runningHome, parkedHome, 'p3n8r5tv6y'];
    let idx = 0;
    const seededDir = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => seededNames[idx++] ?? 'w4x7z2bc8f',
    });
    try {
      seededDir.invite('one@example.test', 1_000);
      seededDir.invite('two@example.test', 1_100);
      seededDir.invite('waiting@example.test', 1_200);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-running', email: 'one@example.test' }, 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-parked', email: 'two@example.test' }, 1_100);
    } finally {
      seededDir.close();
    }

    mkdirSync(join(dataDir, 'homes', parkedHome), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'homes', parkedHome, 'marker.txt'), 'parked');

    const leaveTargets: string[] = [];
    const logs: Array<{ readonly home: string; readonly line: string }> = [];
    const range = await reserveFreePortRange(2);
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
      log: (home, line) => logs.push({ home, line }),
      sendLeave: async ({ port, host: hostHeader, word }) => {
        leaveTargets.push(hostHeader);
        await new Promise<void>((resolveReq, rejectReq) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port,
              method: 'POST',
              path: '/auth/leave',
              headers: {
                Host: hostHeader,
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Length': String(Buffer.byteLength(word, 'utf8')),
                Connection: 'close',
              },
              agent: false,
            },
            (res) => {
              res.resume();
              res.on('end', () => {
                if (res.statusCode === 200) resolveReq();
                else rejectReq(new Error(`Unexpected status ${res.statusCode ?? 0}`));
              });
            },
          );
          req.on('error', rejectReq);
          req.end(word);
        });
      },
    });
    onTestFinished(() => host.close());

    await vi.waitFor(
      async () => {
        const r1 = await routerHttp(host.port, { host: `${runningHome}.${domain}`, path: '/healthz' });
        expect(r1.status).toBe(200);
      },
      { timeout: 10_000 },
    );
    const parkedHealthBefore = await routerHttp(host.port, {
      host: `${parkedHome}.${domain}`,
      path: '/healthz',
    });
    expect(parkedHealthBefore.status).toBe(503);
    expect(logs.some((entry) => entry.home === parkedHome && /no free ports/i.test(entry.line))).toBe(true);

    idp.setAccount({ sub: 'sub-waiting', email: 'waiting@example.test', emailVerified: true });
    const waitingJar1 = new CookieJar();
    const waitStart1 = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/sign-in',
      jar: waitingJar1,
    });
    const waitCb1 = await authorizeAtStandIn(String(waitStart1.headers['location'] ?? ''));
    const waitFinish1 = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${waitCb1.pathname}${waitCb1.search}`,
      jar: waitingJar1,
    });
    expect(waitFinish1.status).toBe(503);
    expect(waitFinish1.body).toContain('no room for a new home right now');

    idp.setAccount({ sub: 'sub-parked', email: 'two@example.test', emailVerified: true });
    const delParked = await deleteHomeThroughFrontDoor(host.port, parkedHome);
    expect(delParked.status).toBe(200);
    expect(delParked.body).toContain('Your home is deleted');
    expect(leaveTargets).toEqual([]);
    expect(existsSync(join(dataDir, 'homes', parkedHome))).toBe(false);
    expect((await routerHttp(host.port, { host: `${parkedHome}.${domain}`, path: '/healthz' })).status).toBe(
      404,
    );
    expect((await routerHttp(host.port, { host: `${runningHome}.${domain}`, path: '/healthz' })).status).toBe(
      200,
    );

    idp.setAccount({ sub: 'sub-running', email: 'one@example.test', emailVerified: true });
    const delRunning = await deleteHomeThroughFrontDoor(host.port, runningHome);
    expect(delRunning.status).toBe(200);
    expect(leaveTargets).toEqual([`${runningHome}.${domain}`]);

    idp.setAccount({ sub: 'sub-waiting', email: 'waiting@example.test', emailVerified: true });
    const waitingJar2 = new CookieJar();
    const { home: admittedHome, homeHost: admittedHost } = await signInFromFrontDoor(host.port, waitingJar2);
    expect(admittedHome).not.toBe(runningHome);
    expect(admittedHome).not.toBe(parkedHome);
    const stateRes = await routerHttp(host.port, {
      host: admittedHost,
      path: '/api/state',
      jar: waitingJar2,
    });
    expect(stateRes.status).toBe(200);

    await host.close();
  });

  it('carries an already-running removal to its end before close resolves without closing the directory under it, including when step 4 fails and when the removal outlasts closeTimeoutMs', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    for (const failStep4 of [false, true] as const) {
      const caseDir = join(rootDir, failStep4 ? 'close-during-remove-fail4' : 'close-during-remove-ok');
      let notifyLeaveEntered!: () => void;
      const leaveEntered = new Promise<void>((resolve) => {
        notifyLeaveEntered = resolve;
      });
      let releaseLeave!: () => void;
      const leaveGate = new Promise<void>((resolve) => {
        releaseLeave = resolve;
      });
      onTestFinished(() => releaseLeave());

      const hostLogs: Array<{ readonly home: string; readonly line: string }> = [];
      const range = await reserveFreePortRange(4);
      const host = await startHost({
        dataDir: caseDir,
        domain,
        ports: range,
        oidc: {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        },
        allowLoopbackHttp: true,
        closeTimeoutMs: 300,
        log: (home, line) => hostLogs.push({ home, line }),
        sendLeave: async () => {
          notifyLeaveEntered();
          await leaveGate;
        },
      });
      onTestFinished(() => host.close());

      const email = failStep4 ? 'fail4@example.test' : 'ok@example.test';
      const sub = failStep4 ? 'sub-close-fail4' : 'sub-close-ok';
      inviteEmail(caseDir, email);
      idp.setAccount({ sub, email, emailVerified: true });
      const { home } = await signInFromFrontDoor(host.port, new CookieJar());
      const homeFolder = join(caseDir, 'homes', home);
      expect(existsSync(homeFolder)).toBe(true);

      if (failStep4) {
        const rawDb = new DatabaseSync(join(caseDir, 'directory.sqlite'));
        rawDb.exec(
          "CREATE TRIGGER planted_close_retire_fail BEFORE INSERT ON retired_homes BEGIN SELECT RAISE(ABORT, 'planted'); END;",
        );
        rawDb.close();
      }

      const deleteJar = new CookieJar();
      const signInRes = await routerHttp(host.frontDoorPort!, {
        host: frontDoorHost,
        path: '/delete/sign-in',
        jar: deleteJar,
      });
      const cbUrl = await authorizeAtStandIn(String(signInRes.headers['location'] ?? ''));
      await routerHttp(host.frontDoorPort!, {
        host: frontDoorHost,
        path: `${cbUrl.pathname}${cbUrl.search}`,
        jar: deleteJar,
      });
      const confirmGet = await routerHttp(host.frontDoorPort!, {
        host: frontDoorHost,
        path: '/delete/confirm',
        jar: deleteJar,
      });
      const csrf = extractCsrf(confirmGet.body);

      const pendingDeletePost = routerHttp(host.frontDoorPort!, {
        host: frontDoorHost,
        method: 'POST',
        path: '/delete/confirm',
        jar: deleteJar,
        headers: {
          Origin: frontDoorOrigin,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ name: home, csrf }).toString(),
      }).catch(() => undefined);

      await leaveEntered;
      killConfirmedHomePids([], homeFolder);
      await vi.waitFor(() => expect(findHomePids(homeFolder)).toEqual([]), { timeout: 10_000 });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      let closeFinished = false;
      const closing = host.close().then(() => {
        closeFinished = true;
      });
      await expectPortRefused(host.port);
      await expectPortRefused(host.frontDoorPort!);
      await fetch(`${idp.issuer}/_flush`);
      expect(closeFinished).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await fetch(`${idp.issuer}/_flush`);
      expect(closeFinished).toBe(false);
      vi.useRealTimers();

      releaseLeave();
      await closing;
      await pendingDeletePost;

      expect(closeFinished).toBe(true);
      expect(existsSync(join(caseDir, 'host.lock'))).toBe(true);
      acquireHostLock(caseDir)();
      expect(findHomePids(homeFolder)).toEqual([]);
      expect(hostLogs.some((entry) => /database is not open/i.test(entry.line))).toBe(false);

      const inspectDir = openDirectory(join(caseDir, 'directory.sqlite'));
      try {
        if (failStep4) {
          expect(existsSync(homeFolder)).toBe(true);
          expect(inspectDir.home(home)?.name).toBe(home);
          expect(inspectDir.retired(home)).toBe(false);
        } else {
          expect(existsSync(homeFolder)).toBe(false);
          expect(inspectDir.home(home)).toBeUndefined();
          expect(inspectDir.retired(home)).toBe(true);
        }
      } finally {
        inspectDir.close();
      }
    }

    expect(unhandled).toEqual([]);
  });

  it('bounds a caller-supplied sendLeave at leaveTimeoutMs, completes removal with ETIMEDOUT log, and ignores late resolve or reject', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    });

    interface HeldLeave {
      readonly timeoutMs: number;
      readonly resolve: () => void;
      readonly reject: (reason: unknown) => void;
    }
    const heldLeaves: HeldLeave[] = [];
    let onNextLeave: (() => void) | undefined;

    const hostLogs: Array<{ readonly home: string; readonly line: string }> = [];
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
      log: (home, line) => hostLogs.push({ home, line }),
      sendLeave: ({ timeoutMs }) =>
        new Promise<void>((resolveLeave, rejectLeave) => {
          heldLeaves.push({
            timeoutMs,
            resolve: resolveLeave,
            reject: rejectLeave,
          });
          onNextLeave?.();
        }),
    });
    onTestFinished(() => host.close());
    onTestFinished(() => {
      for (const held of heldLeaves) {
        held.resolve();
      }
    });

    inviteEmail(dataDir, 'late-resolve@example.test');
    idp.setAccount({ sub: 'sub-late-resolve', email: 'late-resolve@example.test', emailVerified: true });
    const { home: homeResolve } = await signInFromFrontDoor(host.port, new CookieJar());

    inviteEmail(dataDir, 'late-reject@example.test');
    idp.setAccount({ sub: 'sub-late-reject', email: 'late-reject@example.test', emailVerified: true });
    const { home: homeReject } = await signInFromFrontDoor(host.port, new CookieJar());

    await vi.waitFor(
      async () => {
        const r1 = await routerHttp(host.port, { host: `${homeResolve}.${domain}`, path: '/healthz' });
        const r2 = await routerHttp(host.port, { host: `${homeReject}.${domain}`, path: '/healthz' });
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
      },
      { timeout: 10_000 },
    );

    for (const [idx, targetHome] of [homeResolve, homeReject].entries()) {
      const entered = new Promise<void>((resolveEntered) => {
        onNextLeave = resolveEntered;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let removalDone = false;
      const removalPromise = host.removeHome(targetHome).then((ok) => {
        removalDone = true;
        return ok;
      });
      await entered;
      expect(heldLeaves).toHaveLength(idx + 1);
      expect(heldLeaves[idx]?.timeoutMs).toBe(10_000);

      vi.advanceTimersByTime(9_999);
      await Promise.resolve();
      await Promise.resolve();
      expect(removalDone).toBe(false);

      vi.advanceTimersByTime(1);
      vi.useRealTimers();

      const boundedRemoval = await Promise.race([
        removalPromise,
        new Promise<'still-pending'>((resolveTimedOut) => {
          const t = setTimeout(() => resolveTimedOut('still-pending'), 4_000);
          t.unref();
        }),
      ]);
      expect(boundedRemoval).toBe(true);
      expect(findHomePids(join(dataDir, 'homes', targetHome))).toEqual([]);
      expect(existsSync(join(dataDir, 'homes', targetHome))).toBe(false);
      expect(hostLogs).toContainEqual({
        home: targetHome,
        line: 'leave request failed (ETIMEDOUT)',
      });
      expect(hostLogs).toContainEqual({
        home: targetHome,
        line: `deleted home ${targetHome} (folder removed)`,
      });
    }

    const logSnapshot = [...hostLogs];
    heldLeaves[0]?.resolve();
    heldLeaves[1]?.reject(new Error('abandoned sendLeave late rejection'));
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(unhandled).toEqual([]);
    expect(hostLogs).toEqual(logSnapshot);

    await host.close();
    const checkDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(checkDir.home(homeResolve)).toBeUndefined();
      expect(checkDir.retired(homeResolve)).toBe(true);
      expect(checkDir.home(homeReject)).toBeUndefined();
      expect(checkDir.retired(homeReject)).toBe(true);
    } finally {
      checkDir.close();
    }
  });

  it('waits in close() for a direct Host.removeHome() with a held sendLeave before stopping the home, closing directory.sqlite, or releasing host.lock', async () => {
    let notifyLeaveEntered!: () => void;
    const leaveEntered = new Promise<void>((resolveEntered) => {
      notifyLeaveEntered = resolveEntered;
    });
    let releaseLeave!: () => void;
    const leaveGate = new Promise<void>((resolveGate) => {
      releaseLeave = resolveGate;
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
      log: (home, line) => hostLogs.push({ home, line }),
      sendLeave: async () => {
        notifyLeaveEntered();
        await leaveGate;
      },
    });
    onTestFinished(() => host.close());
    onTestFinished(() => releaseLeave());

    inviteEmail(dataDir, 'direct-remove@example.test');
    idp.setAccount({ sub: 'sub-direct-remove', email: 'direct-remove@example.test', emailVerified: true });
    const { home } = await signInFromFrontDoor(host.port, new CookieJar());
    const homeFolder = join(dataDir, 'homes', home);

    await vi.waitFor(
      async () => {
        const health = await routerHttp(host.port, { host: `${home}.${domain}`, path: '/healthz' });
        expect(health.status).toBe(200);
      },
      { timeout: 10_000 },
    );
    expect(findHomePids(homeFolder).length).toBeGreaterThan(0);

    const dbCloseSpy = vi.spyOn(DatabaseSync.prototype, 'close');
    onTestFinished(() => dbCloseSpy.mockRestore());

    const removalPromise = host.removeHome(home);
    await leaveEntered;

    let closeFinished = false;
    const closing = host.close().then(() => {
      closeFinished = true;
    });

    await expectPortRefused(host.port);
    await expectPortRefused(host.frontDoorPort!);

    expect(closeFinished).toBe(false);
    expect(findHomePids(homeFolder).length).toBeGreaterThan(0);
    expect(dbCloseSpy).toHaveBeenCalledTimes(0);

    let listedWhileHeld = '';
    const listCode = run(['homes', '--data', dataDir], {
      out: (text) => {
        listedWhileHeld += text;
      },
      env: {},
      now: () => Date.now(),
    });
    expect(listCode).toBe(0);
    expect(listedWhileHeld).toContain(home);
    expect(dbCloseSpy).toHaveBeenCalledTimes(1);
    expect(() => acquireHostLock(dataDir)).toThrow(/already running.*stop the host first/i);
    const closesWhileHeld = dbCloseSpy.mock.calls.length;
    expect(closeFinished).toBe(false);
    expect(findHomePids(homeFolder).length).toBeGreaterThan(0);

    releaseLeave();

    await expect(removalPromise).resolves.toBe(true);
    await closing;
    expect(closeFinished).toBe(true);
    expect(dbCloseSpy).toHaveBeenCalledTimes(closesWhileHeld + 3);
    dbCloseSpy.mockRestore();

    expect(findHomePids(homeFolder)).toEqual([]);
    expect(existsSync(homeFolder)).toBe(false);
    expect(hostLogs.some((entry) => /database is not open/i.test(entry.line))).toBe(false);
    expect(hostLogs).toContainEqual({
      home,
      line: `deleted home ${home} (folder removed)`,
    });

    const reopened = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(reopened.home(home)).toBeUndefined();
      expect(reopened.retired(home)).toBe(true);
    } finally {
      reopened.close();
    }

    const releaseAgain = acquireHostLock(dataDir);
    releaseAgain();
  });

  it('rejects close() with the identical failure of a running removal after the supervisor observed the child exit, retires the other home, and resolves the next close()', async () => {
    let firstLaunchedHome: string | undefined;
    let firstChildExited: Promise<void> | undefined;
    let observedSupervisor: ReturnType<typeof SupervisorModule.createSupervisor> | undefined;

    hostSeamHooks.onNodeLauncher = (actualNodeLauncher, options) => {
      const zeroGraceLauncher = actualNodeLauncher({
        ...options,
        graceMs: 0,
        postKillTimeoutMs: 0,
      });
      const normalLauncher = actualNodeLauncher(options);
      return (launch) => {
        if (firstLaunchedHome === undefined) {
          firstLaunchedHome = launch.name;
          const launched = zeroGraceLauncher(launch);
          firstChildExited = launched.exited;
          return launched;
        }
        return normalLauncher(launch);
      };
    };
    hostSeamHooks.onSupervisor = (sup) => {
      observedSupervisor = sup;
      return sup;
    };
    onTestFinished(() => {
      delete hostSeamHooks.onNodeLauncher;
      delete hostSeamHooks.onSupervisor;
    });

    let homeOne = '';
    let homeTwo = '';
    let notifyLeaveOneEntered!: () => void;
    const leaveOneEntered = new Promise<void>((resolveEntered) => {
      notifyLeaveOneEntered = resolveEntered;
    });
    let releaseLeaveOne!: () => void;
    const leaveOneGate = new Promise<void>((resolveGate) => {
      releaseLeaveOne = resolveGate;
    });
    let notifyLeaveTwoEntered!: () => void;
    const leaveTwoEntered = new Promise<void>((resolveEntered) => {
      notifyLeaveTwoEntered = resolveEntered;
    });
    let releaseLeaveTwo!: () => void;
    const leaveTwoGate = new Promise<void>((resolveGate) => {
      releaseLeaveTwo = resolveGate;
    });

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
      sendLeave: async (input) => {
        if (input.host === `${homeOne}.${domain}`) {
          notifyLeaveOneEntered();
          await leaveOneGate;
          return;
        }
        if (input.host === `${homeTwo}.${domain}`) {
          notifyLeaveTwoEntered();
          await leaveTwoGate;
          return;
        }
        throw new Error(`Unexpected leave host ${input.host}`);
      },
    });
    onTestFinished(() => host.close().catch(() => undefined));
    onTestFinished(() => {
      releaseLeaveOne();
      releaseLeaveTwo();
    });

    inviteEmail(dataDir, 'lost-stop-one@example.test');
    inviteEmail(dataDir, 'clean-stop-two@example.test');

    idp.setAccount({ sub: 'sub-lost-stop-one', email: 'lost-stop-one@example.test', emailVerified: true });
    ({ home: homeOne } = await signInFromFrontDoor(host.port, new CookieJar()));

    idp.setAccount({ sub: 'sub-clean-stop-two', email: 'clean-stop-two@example.test', emailVerified: true });
    ({ home: homeTwo } = await signInFromFrontDoor(host.port, new CookieJar()));

    expect(firstLaunchedHome).toBe(homeOne);
    expect(firstChildExited).toBeDefined();
    expect(observedSupervisor).toBeDefined();

    const homeOneFolder = join(dataDir, 'homes', homeOne);
    const homeTwoFolder = join(dataDir, 'homes', homeTwo);
    await vi.waitFor(
      async () => {
        const healthOne = await routerHttp(host.port, { host: `${homeOne}.${domain}`, path: '/healthz' });
        const healthTwo = await routerHttp(host.port, { host: `${homeTwo}.${domain}`, path: '/healthz' });
        expect(healthOne.status).toBe(200);
        expect(healthTwo.status).toBe(200);
      },
      { timeout: 25_000 },
    );

    let homeOnePids = findHomePids(homeOneFolder);
    let homeTwoPids = findHomePids(homeTwoFolder);
    expect(homeOnePids.length).toBeGreaterThan(0);
    expect(homeTwoPids.length).toBeGreaterThan(0);
    onTestFinished(() => {
      killConfirmedHomePids(homeOnePids, homeOneFolder);
      killConfirmedHomePids(homeTwoPids, homeTwoFolder);
      homeOnePids = [];
      homeTwoPids = [];
    });

    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    let releaseWithheldChildClose: (() => void) | undefined;
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
      signal?: NodeJS.Signals | number,
    ) {
      if (this.spawnargs.some((arg) => arg.includes(`homes/${homeOne}`))) {
        if (signal === 'SIGTERM') {
          return true;
        }
        if (signal === 'SIGKILL') {
          const origEmit = this.emit.bind(this);
          let holdingClose = true;
          let withheldCloseArgs: [string | symbol, ...unknown[]] | undefined;
          releaseWithheldChildClose = () => {
            if (!holdingClose) return;
            holdingClose = false;
            this.emit = origEmit;
            if (withheldCloseArgs !== undefined) {
              const argsToEmit = withheldCloseArgs;
              withheldCloseArgs = undefined;
              origEmit(...argsToEmit);
            }
          };
          this.emit = ((event: string | symbol, ...rest: unknown[]): boolean => {
            if (holdingClose && event === 'close') {
              withheldCloseArgs = [event, ...rest];
              return false;
            }
            return origEmit(event, ...rest);
          }) as typeof this.emit;
        }
      }
      return origChildKill.call(this, signal);
    });
    onTestFinished(() => {
      killSpy.mockRestore();
      releaseWithheldChildClose?.();
    });

    const removalOne = host.removeHome(homeOne).then(
      (value) => ({ ok: true as const, value }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    const removalTwo = host.removeHome(homeTwo).then(
      (value) => ({ ok: true as const, value }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    await Promise.all([leaveOneEntered, leaveTwoEntered]);

    const closing = host.close().then(
      () => ({ cause: undefined as unknown }),
      (cause: unknown) => ({ cause }),
    );
    await expectPortRefused(host.port);

    releaseLeaveOne();
    const firstResult = await removalOne;
    expect(firstResult.ok).toBe(false);
    if (firstResult.ok) {
      throw new Error('Expected first home removal to reject.');
    }
    expect(firstResult.cause).toBeInstanceOf(Error);
    expect((firstResult.cause as Error).message).toMatch(/timed out 0ms after SIGKILL/);

    killSpy.mockRestore();
    releaseWithheldChildClose?.();
    await firstChildExited;
    await Promise.resolve();
    expect(observedSupervisor?.route(homeOne)).toEqual({ state: 'unknown' });

    releaseLeaveTwo();
    const secondResult = await removalTwo;
    expect(secondResult).toEqual({ ok: true, value: true });

    const closeResult = await closing;
    expect(closeResult.cause).toBeInstanceOf(AggregateError);
    const closeFailure = closeResult.cause as AggregateError;
    expect(closeFailure.message).toBe('Failed to close Flightdeck host cleanly.');
    expect(closeFailure.errors).toHaveLength(1);
    expect(closeFailure.errors[0]).toBe(firstResult.cause);

    await expect(host.close()).resolves.toBeUndefined();

    expect(existsSync(homeOneFolder)).toBe(true);
    expect(existsSync(homeTwoFolder)).toBe(false);
    const reopened = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(reopened.home(homeOne)?.name).toBe(homeOne);
      expect(reopened.retired(homeOne)).toBe(false);
      expect(reopened.home(homeTwo)).toBeUndefined();
      expect(reopened.retired(homeTwo)).toBe(true);
    } finally {
      reopened.close();
    }
    await vi.waitFor(() => expect(findHomePids(homeOneFolder)).toEqual([]), { timeout: 10_000 });
    await vi.waitFor(() => expect(findHomePids(homeTwoFolder)).toEqual([]), { timeout: 10_000 });
    homeOnePids = [];
    homeTwoPids = [];
    acquireHostLock(dataDir)();
  });

  it('leaves no referenced stop timer behind when front-door stop times out in close(), across a repeated close(), and resolves after the held handler finishes', async () => {
    let notifyEnteredAuth!: () => void;
    const enteredAuth = new Promise<void>((resolveEntered) => {
      notifyEnteredAuth = resolveEntered;
    });
    let releaseHeldAuth!: () => void;
    const heldAuthPromise = new Promise<string>((resolveHeld) => {
      releaseHeldAuth = () => resolveHeld(`${idp.issuer}/authorize?state=1`);
    });
    hostSeamHooks.onOidcClient = (client) => ({
      ...client,
      authorizationUrl: async () => {
        notifyEnteredAuth();
        return await heldAuthPromise;
      },
    });
    onTestFinished(() => {
      releaseHeldAuth();
      delete hostSeamHooks.onOidcClient;
    });

    const activeTimeouts = new Map<
      ReturnType<typeof setTimeout>,
      {
        readonly handle: ReturnType<typeof setTimeout>;
        readonly ms: number | undefined;
      }
    >();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle: ReturnType<typeof realSetTimeout> = realSetTimeout(
        (...cbArgs: unknown[]) => {
          activeTimeouts.delete(handle);
          callback(...cbArgs);
        },
        ms,
        ...args,
      );
      activeTimeouts.set(handle, { handle, ms });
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
    onTestFinished(() => {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    });

    const referencedTrackedTimeoutDelays = (): Array<number | undefined> =>
      [...activeTimeouts.values()].filter((entry) => entry.handle.hasRef()).map((entry) => entry.ms);

    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir,
      domain,
      ports: range,
      closeTimeoutMs: 50,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => host.close().catch(() => undefined));

    expect(referencedTrackedTimeoutDelays()).toEqual([]);

    const deleteSignInRequest = routerHttp(host.port, {
      host: frontDoorHost,
      path: '/delete/sign-in',
    }).catch(() => undefined);
    await enteredAuth;

    const firstClose = await host.close().then(
      () => ({ cause: undefined as unknown }),
      (cause: unknown) => ({ cause }),
    );
    expect(firstClose.cause).toBeInstanceOf(AggregateError);
    const firstAggregate = firstClose.cause as AggregateError;
    expect(firstAggregate.errors).toHaveLength(1);
    expect((firstAggregate.errors[0] as Error).message).toMatch(/^Front door stop timed out after \d+ms\.$/);
    await deleteSignInRequest;
    expect(referencedTrackedTimeoutDelays()).toEqual([]);

    const secondClose = await host.close().then(
      () => ({ cause: undefined as unknown }),
      (cause: unknown) => ({ cause }),
    );
    expect(secondClose.cause).toBeInstanceOf(AggregateError);
    const secondAggregate = secondClose.cause as AggregateError;
    expect(secondAggregate.errors).toHaveLength(1);
    expect((secondAggregate.errors[0] as Error).message).toMatch(/^Front door stop timed out after \d+ms\.$/);
    expect(referencedTrackedTimeoutDelays()).toEqual([]);

    releaseHeldAuth();
    await expect(host.close()).resolves.toBeUndefined();
    expect(referencedTrackedTimeoutDelays()).toEqual([]);
    await expectPortRefused(host.port);
    acquireHostLock(dataDir)();
  });

  it('reports a failed directory close and a failed release of host.lock together when the host closes', async () => {
    const caseDir = join(rootDir, 'close-failures-kept');
    const range = await reserveFreePortRange(4);
    const host = await startHost({
      dataDir: caseDir,
      domain,
      ports: range,
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(() => host.close().catch(() => undefined));

    const realClose = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, 'close')?.value as (
      this: DatabaseSync,
    ) => void;
    const closeSpy = vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (
      this: DatabaseSync,
    ) {
      Reflect.apply(realClose, this, []);
      throw new Error('planted close failure');
    });
    let failure: unknown;
    try {
      await host.close();
    } catch (cause) {
      failure = cause;
    } finally {
      closeSpy.mockRestore();
    }

    expect(failure).toBeInstanceOf(AggregateError);
    const aggregate = failure as AggregateError;
    expect(aggregate.message).toBe('Failed to close Flightdeck host cleanly.');
    expect((aggregate.errors as unknown[]).map((item) => (item as Error).message)).toEqual([
      'planted close failure',
      'planted close failure',
    ]);
    await expectPortRefused(host.port);
    acquireHostLock(caseDir)();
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

  it('normalizes Unicode line separators in validateHostDomain error messages', () => {
    expect(() => validateHostDomain('a\vb\fc\u0085d\u2028e\u2029f')).toThrow(
      'Invalid host domain "a b c d e f".',
    );
  });

  it('serves plain HTTP /healthz with drain on close, strips PROXY v1 to homes, and isolates per-IP front-door exchange caps', async () => {
    const aliceHome = 'k7m2q9xw4d';
    const range = await reserveFreePortRange(4);
    const dataRoot = join(rootDir, 'proxy-health-host');
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    const seededDir = openDirectory(join(dataRoot, 'directory.sqlite'), { draw: () => aliceHome });
    try {
      seededDir.invite('alice@example.test', 1_000);
      seededDir.invite('bob@example.test', 1_100);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-alice', email: 'alice@example.test' }, 1_000);
    } finally {
      seededDir.close();
    }

    let notifyTwoHeld!: () => void;
    const twoHeld = new Promise<void>((resolveTwo) => {
      notifyTwoHeld = resolveTwo;
    });
    const heldReleases: (() => void)[] = [];
    let honestCode = '';
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/token')) {
        const body = typeof init?.body === 'string' ? init.body : '';
        const code = new URLSearchParams(body).get('code') ?? '';
        if (code !== honestCode) {
          await new Promise<void>((resolveRelease) => {
            heldReleases.push(resolveRelease);
            if (heldReleases.length === 2) notifyTwoHeld();
          });
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
      }
      return await originalFetch(input, init);
    });

    const host = await startHost({
      dataDir: dataRoot,
      domain,
      listen: 0,
      frontDoorPort: 0,
      healthListen: 0,
      drainMs: 150,
      proxyProtocol: true,
      ports: { first: range.first, count: 4 },
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(async () => {
      for (const release of heldReleases) release();
      fetchSpy.mockRestore();
      await host.close();
    });

    expect(host.healthPort).toBeDefined();
    const healthPort = host.healthPort!;

    const rawHealth = (
      method: string,
      path: string,
    ): Promise<{ readonly status: number; readonly body: string }> =>
      new Promise((resolveReply, rejectReply) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port: healthPort, method, path, agent: false },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () =>
              resolveReply({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
            );
          },
        );
        req.on('error', rejectReply);
        req.end();
      });

    expect(await rawHealth('GET', '/healthz')).toEqual({ status: 200, body: 'ok' });
    expect(await rawHealth('HEAD', '/healthz')).toEqual({ status: 200, body: '' });
    expect(await rawHealth('GET', '/other')).toEqual({ status: 404, body: 'not found' });
    expect(await rawHealth('POST', '/healthz')).toEqual({ status: 405, body: 'method not allowed' });

    const proxyGet = (
      clientIp: string,
      hostHeader: string,
      path: string,
      cookie?: string,
    ): Promise<RouterReply> =>
      new Promise((resolveReply, rejectReply) => {
        const socket = tcpConnect({ host: '127.0.0.1', port: host.port });
        const parts: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
        socket.on('error', rejectReply);
        socket.on('end', () => {
          const raw = Buffer.concat(parts).toString('utf8');
          const split = raw.indexOf('\r\n\r\n');
          const head = split >= 0 ? raw.slice(0, split) : raw;
          const body = split >= 0 ? raw.slice(split + 4) : '';
          const lines = head.split('\r\n');
          const status = Number((lines[0] ?? '').split(' ')[1] ?? '0');
          const headers: Record<string, string | string[] | undefined> = {};
          const setCookies: string[] = [];
          for (const line of lines.slice(1)) {
            const colon = line.indexOf(':');
            if (colon < 0) continue;
            const key = line.slice(0, colon).trim().toLowerCase();
            const val = line.slice(colon + 1).trim();
            if (key === 'set-cookie') setCookies.push(val);
            headers[key] = val;
          }
          resolveReply({ status, headers, setCookies, body });
        });
        socket.once('connect', () => {
          const cookieLine = cookie ? `Cookie: ${cookie}\r\n` : '';
          socket.write(
            `PROXY TCP4 ${clientIp} 10.0.0.1 40000 443\r\nGET ${path} HTTP/1.0\r\nHost: ${hostHeader}\r\n${cookieLine}\r\n`,
          );
        });
      });

    const authorizePath = async (location: string): Promise<string> => {
      const response = await originalFetch(location, { redirect: 'manual' });
      const next = response.headers.get('location') ?? '';
      const parsed = new URL(next);
      return `${parsed.pathname}${parsed.search}`;
    };

    const makeProxiedCallback = async (clientIp: string) => {
      const startReply = await proxyGet(clientIp, frontDoorHost, '/sign-in');
      expect(startReply.status).toBe(302);
      const cookie = (startReply.setCookies[0] ?? '').split(';')[0] ?? '';
      const location = String(startReply.headers['location'] ?? '');
      const cbPath = await authorizePath(location);
      return { cookie, cbPath };
    };

    await vi.waitFor(
      async () => {
        const res = await proxyGet('198.51.100.50', `${aliceHome}.${domain}`, '/healthz');
        expect(res.status).toBe(200);
        expect(res.body).toBe('ok');
      },
      { timeout: 20_000, interval: 100 },
    );

    const a1 = await makeProxiedCallback('198.51.100.1');
    const a2 = await makeProxiedCallback('198.51.100.1');
    const a3 = await makeProxiedCallback('198.51.100.1');

    const pendingA1 = proxyGet('198.51.100.1', frontDoorHost, a1.cbPath, a1.cookie);
    const pendingA2 = proxyGet('198.51.100.1', frontDoorHost, a2.cbPath, a2.cookie);
    await twoHeld;

    const a3Reply = await proxyGet('198.51.100.1', frontDoorHost, a3.cbPath, a3.cookie);
    expect(a3Reply.status).toBe(429);
    expect(a3Reply.headers['retry-after']).toBe('5');

    idp.enqueueAccount({ sub: 'sub-bob-proxy', email: 'bob@example.test', emailVerified: true });
    const bStart = await makeProxiedCallback('203.0.113.2');
    honestCode = new URL(bStart.cbPath, frontDoorOrigin).searchParams.get('code') ?? '';
    const bReply = await proxyGet('203.0.113.2', frontDoorHost, bStart.cbPath, bStart.cookie);
    expect(bReply.status).toBe(302);
    expect(String(bReply.headers['location'] ?? '')).toMatch(/^https:\/\/[a-z0-9]{10}\.example\.test\/$/);

    for (const release of heldReleases) release();
    const [a1Res, a2Res] = await Promise.all([pendingA1, pendingA2]);
    expect(a1Res.status).toBe(400);
    expect(a2Res.status).toBe(400);
    fetchSpy.mockRestore();

    const preCloseSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    preCloseSocket.resume();
    await new Promise<void>((resolveConnect) => preCloseSocket.once('connect', resolveConnect));
    preCloseSocket.end('PROXY TCP4 198.51.100.9 10.0.0.1 40001 443\r\n');
    await new Promise<void>((resolveClose) => preCloseSocket.once('close', () => resolveClose()));

    const malformedSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    malformedSocket.resume();
    await new Promise<void>((resolveConnect) => malformedSocket.once('connect', resolveConnect));
    malformedSocket.write(`PROXY TCP4 198.51.100.9 10.0.0.1 40002 443\r\nBAD\r\n\r\n`);
    await new Promise<void>((resolveClose) => malformedSocket.once('close', () => resolveClose()));

    const keepAliveSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    await new Promise<void>((resolveConnect) => keepAliveSocket.once('connect', resolveConnect));
    const readHttpResponseCount = (expected: number): Promise<string> =>
      new Promise((resolveData, rejectData) => {
        let text = '';
        const timer = setTimeout(() => rejectData(new Error(`Only got: ${text}`)), 5_000);
        const onData = (chunk: Buffer) => {
          text += chunk.toString('utf8');
          const matches = text.match(/HTTP\/1\.1 200 OK/g) ?? [];
          if (matches.length >= expected) {
            clearTimeout(timer);
            keepAliveSocket.off('data', onData);
            resolveData(text);
          }
        };
        keepAliveSocket.on('data', onData);
      });
    const kaDone = readHttpResponseCount(2);
    keepAliveSocket.write(
      `PROXY TCP4 203.0.113.5 10.0.0.1 40003 443\r\nGET / HTTP/1.1\r\nHost: ${frontDoorHost}\r\n\r\nGET / HTTP/1.1\r\nHost: ${frontDoorHost}\r\nConnection: close\r\n\r\n`,
    );
    const kaText = await kaDone;
    expect(kaText.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2);
    keepAliveSocket.destroy();

    const closePromise = host.close();
    const drainingReply = await rawHealth('GET', '/healthz');
    expect(drainingReply).toEqual({ status: 503, body: 'draining' });
    const routedDuringDrain = await proxyGet('198.51.100.50', `${aliceHome}.${domain}`, '/healthz');
    expect(routedDuringDrain.status).toBe(200);
    expect(routedDuringDrain.body).toBe('ok');
    await closePromise;
    await assertPortFree(healthPort);
    await assertPortFree(host.port);
  });

  it('rejects close() with a removal failure that settles during drainMs', async () => {
    const targetHome = 'k7m2q9xw4d';
    const range = await reserveFreePortRange(4);
    const dataRoot = join(rootDir, 'drain-removal-fail');
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    const seededDir = openDirectory(join(dataRoot, 'directory.sqlite'), { draw: () => targetHome });
    try {
      seededDir.invite('drain@example.test', 1_000);
      seededDir.admit({ issuer: idp.issuer, subject: 'sub-drain', email: 'drain@example.test' }, 1_000);
    } finally {
      seededDir.close();
    }

    const removalError = new Error('drain removal boom');
    hostSeamHooks.onSupervisor = (sup) => ({
      ...sup,
      remove: async (name: string) => {
        await sup.remove(name);
        throw removalError;
      },
    });
    onTestFinished(() => {
      delete hostSeamHooks.onSupervisor;
    });

    let notifyLeaveEntered!: () => void;
    const leaveEntered = new Promise<void>((resolveEntered) => {
      notifyLeaveEntered = resolveEntered;
    });
    let releaseLeave!: () => void;
    const leaveGate = new Promise<void>((resolveGate) => {
      releaseLeave = resolveGate;
    });

    const host = await startHost({
      dataDir: dataRoot,
      domain,
      listen: 0,
      frontDoorPort: 0,
      healthListen: 0,
      drainMs: 300,
      ports: { first: range.first, count: 2 },
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
      allowLoopbackHttp: true,
      sendLeave: async () => {
        notifyLeaveEntered();
        await leaveGate;
      },
    });
    onTestFinished(async () => {
      releaseLeave();
      await host.close().catch(() => undefined);
    });

    await vi.waitFor(
      async () => {
        const res = await new Promise<number>((resolveStatus, rejectStatus) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: host.port,
              method: 'GET',
              path: '/healthz',
              headers: { Host: `${targetHome}.${domain}` },
              agent: false,
            },
            (reply) => {
              reply.resume();
              resolveStatus(reply.statusCode ?? 0);
            },
          );
          req.on('error', rejectStatus);
          req.end();
        });
        expect(res).toBe(200);
      },
      { timeout: 20_000, interval: 100 },
    );

    const removePromise = host.removeHome(targetHome);
    removePromise.catch(() => undefined);
    await leaveEntered;

    const realSetTimeout = globalThis.setTimeout;
    let releaseDrainTimer: (() => void) | undefined;
    let placeholderTimer: ReturnType<typeof setTimeout> | undefined;
    let notifyDrainTimerStarted!: () => void;
    const drainTimerStarted = new Promise<void>((resolveTimer) => {
      notifyDrainTimerStarted = resolveTimer;
    });
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 300 && releaseDrainTimer === undefined) {
        timeoutSpy.mockRestore();
        releaseDrainTimer = () => {
          if (placeholderTimer !== undefined) {
            clearTimeout(placeholderTimer);
            placeholderTimer = undefined;
          }
          callback(...args);
        };
        notifyDrainTimerStarted();
        placeholderTimer = realSetTimeout(() => undefined, 60_000);
        return placeholderTimer;
      }
      return realSetTimeout(callback, delay, ...args);
    }) as typeof globalThis.setTimeout);
    onTestFinished(() => {
      timeoutSpy.mockRestore();
      releaseDrainTimer?.();
    });

    const closePromise = host.close();
    let closeSettled = false;
    void closePromise.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      },
    );
    await drainTimerStarted;

    const drainStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: host.healthPort!, method: 'GET', path: '/healthz', agent: false },
        (reply) => {
          reply.resume();
          resolveStatus(reply.statusCode ?? 0);
        },
      );
      req.on('error', rejectStatus);
      req.end();
    });
    expect(drainStatus).toBe(503);

    releaseLeave();
    await expect(removePromise).rejects.toBe(removalError);
    expect(closeSettled).toBe(false);

    const stillDrainingStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: host.healthPort!, method: 'GET', path: '/healthz', agent: false },
        (reply) => {
          reply.resume();
          resolveStatus(reply.statusCode ?? 0);
        },
      );
      req.on('error', rejectStatus);
      req.end();
    });
    expect(stillDrainingStatus).toBe(503);

    releaseDrainTimer?.();
    releaseDrainTimer = undefined;
    let closeError: unknown;
    try {
      await closePromise;
    } catch (cause) {
      closeError = cause;
    }
    expect(closeError).toBeInstanceOf(AggregateError);
    expect((closeError as AggregateError).errors).toContain(removalError);
  });

  it('cleans up unbound front-door IP registrations on parser rejection and preserves client IP across keep-alive requests on a limited route', async () => {
    const range = await reserveFreePortRange(4);
    const dataRoot = join(rootDir, 'unbound-and-keepalive-host');
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

    const events: Array<{
      readonly event: 'register' | 'resolve' | 'close';
      readonly port: number | undefined;
      readonly ip?: string;
    }> = [];
    let capturedResolveClientIp: ((socket: Socket) => string | undefined) | undefined;
    let notifyParserSocketClosed!: () => void;
    let parserRejectedPort: number | undefined;
    const parserSocketClosed = new Promise<void>((resolveClosed) => {
      notifyParserSocketClosed = resolveClosed;
    });

    hostSeamHooks.onCreateRouter = (actual, options) =>
      actual({
        ...options,
        onFrontDoorConnect: options.onFrontDoorConnect
          ? (localPort, clientIp) => {
              events.push({ event: 'register', port: localPort, ip: clientIp });
              if (clientIp === '198.51.100.19') {
                parserRejectedPort = localPort;
              }
              options.onFrontDoorConnect!(localPort, clientIp);
            }
          : undefined,
      });
    hostSeamHooks.onServeFrontDoor = (actual, [frontDoor, port, options]) => {
      capturedResolveClientIp = options?.resolveClientIp;
      return actual(frontDoor, port, {
        ...options,
        resolveClientIp: options?.resolveClientIp
          ? (socket) => {
              const ip = options.resolveClientIp!(socket);
              events.push({ event: 'resolve', port: socket.remotePort, ip });
              return ip;
            }
          : undefined,
        onSocketClose: options?.onSocketClose
          ? (remotePort, socket) => {
              events.push({ event: 'close', port: remotePort });
              options.onSocketClose!(remotePort, socket);
              if (parserRejectedPort !== undefined && remotePort === parserRejectedPort) {
                notifyParserSocketClosed();
              }
            }
          : undefined,
      });
    };
    onTestFinished(() => {
      delete hostSeamHooks.onCreateRouter;
      delete hostSeamHooks.onServeFrontDoor;
    });

    const host = await startHost({
      dataDir: dataRoot,
      domain,
      listen: 0,
      frontDoorPort: 0,
      proxyProtocol: true,
      frontDoorRateLimit: {
        signInPerMinute: 1,
        callbackPerMinute: 20,
        deletePerMinute: 10,
      },
      ports: { first: range.first, count: 2 },
      oidc: {
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
      },
      allowLoopbackHttp: true,
    });
    onTestFinished(async () => {
      await host.close();
    });

    const invalidHttpSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    let invalidHttpRaw = '';
    invalidHttpSocket.on('data', (chunk: Buffer) => {
      invalidHttpRaw += chunk.toString('utf8');
    });
    await new Promise<void>((resolveConnect) => invalidHttpSocket.once('connect', resolveConnect));
    invalidHttpSocket.write(
      `PROXY TCP4 198.51.100.19 10.0.0.1 40004 443\r\nGET / HTTP/1.1\r\nHost: ${frontDoorHost}\r\nContent-Length: invalid\r\n\r\n`,
    );
    await new Promise<void>((resolveClose) => invalidHttpSocket.once('close', () => resolveClose()));
    await parserSocketClosed;

    expect(invalidHttpRaw).toContain('400 Bad Request');
    expect(parserRejectedPort).toBeDefined();
    expect(events.filter((entry) => entry.port === parserRejectedPort)).toEqual([
      { event: 'register', port: parserRejectedPort, ip: '198.51.100.19' },
      { event: 'close', port: parserRejectedPort },
    ]);
    expect(capturedResolveClientIp?.({ remotePort: parserRejectedPort } as Socket)).toBeUndefined();

    const readOneHttpResponse = (
      socket: Socket,
      state: { buffer: Buffer },
    ): Promise<{ readonly status: number }> =>
      new Promise((resolveResponse, rejectResponse) => {
        const timer = setTimeout(() => rejectResponse(new Error('Timed out reading HTTP response')), 5_000);
        const tryParse = (): boolean => {
          const split = state.buffer.indexOf('\r\n\r\n');
          if (split < 0) return false;
          const head = state.buffer.subarray(0, split).toString('utf8');
          const lines = head.split('\r\n');
          const lengthHeader = lines.find((line) => line.toLowerCase().startsWith('content-length:'));
          const contentLength =
            lengthHeader !== undefined ? Number(lengthHeader.slice('content-length:'.length).trim()) : 0;
          const totalBytes = split + 4 + contentLength;
          if (state.buffer.length < totalBytes) return false;
          state.buffer = state.buffer.subarray(totalBytes);
          const status = Number((lines[0] ?? '').split(' ')[1] ?? '0');
          clearTimeout(timer);
          socket.off('data', onData);
          resolveResponse({ status });
          return true;
        };
        const onData = (chunk: Buffer) => {
          state.buffer = Buffer.concat([state.buffer, chunk]);
          tryParse();
        };
        if (tryParse()) return;
        socket.on('data', onData);
      });

    const keepAliveSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    const keepAliveState = { buffer: Buffer.alloc(0) };
    await new Promise<void>((resolveConnect) => keepAliveSocket.once('connect', resolveConnect));
    keepAliveSocket.write(
      `PROXY TCP4 203.0.113.5 10.0.0.1 40010 443\r\nGET /sign-in HTTP/1.1\r\nHost: ${frontDoorHost}\r\n\r\n`,
    );
    const firstSignIn = await readOneHttpResponse(keepAliveSocket, keepAliveState);
    expect(firstSignIn.status).toBe(302);

    keepAliveSocket.write(`GET /sign-in HTTP/1.1\r\nHost: ${frontDoorHost}\r\nConnection: close\r\n\r\n`);
    const secondSignIn = await readOneHttpResponse(keepAliveSocket, keepAliveState);
    expect(secondSignIn.status).toBe(429);
    await new Promise<void>((resolveClose) => keepAliveSocket.once('close', () => resolveClose()));

    const otherSocket = tcpConnect({ host: '127.0.0.1', port: host.port });
    const otherState = { buffer: Buffer.alloc(0) };
    await new Promise<void>((resolveConnect) => otherSocket.once('connect', resolveConnect));
    otherSocket.write(
      `PROXY TCP4 203.0.113.6 10.0.0.1 40011 443\r\nGET /sign-in HTTP/1.1\r\nHost: ${frontDoorHost}\r\nConnection: close\r\n\r\n`,
    );
    const otherSignIn = await readOneHttpResponse(otherSocket, otherState);
    expect(otherSignIn.status).toBe(302);
    await new Promise<void>((resolveClose) => otherSocket.once('close', () => resolveClose()));
  });

  it('keeps /healthz at 503 starting until the router binds, and frees healthListen on startup abort', async () => {
    const range = await reserveFreePortRange(4);
    await expect(
      startHost({
        dataDir: join(rootDir, 'bad-drain'),
        domain,
        listen: 0,
        drainMs: 100,
        ports: { first: range.first, count: 2 },
        oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow('drainMs greater than 0 requires healthListen.');

    await expect(
      startHost({
        dataDir: join(rootDir, 'bad-health-port'),
        domain,
        listen: range.first + 2,
        healthListen: range.first + 2,
        ports: { first: range.first, count: 2 },
        oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow('The health listen port and the router listen port must not be the same.');

    const originalListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;

    let observedHealthPort: number | undefined;
    let notifyRouterBindHeld!: () => void;
    const routerBindHeld = new Promise<void>((resolveHeld) => {
      notifyRouterBindHeld = resolveHeld;
    });
    let releaseRouterBind!: () => void;
    const routerBindGate = new Promise<void>((resolveGate) => {
      releaseRouterBind = resolveGate;
    });
    let holdCalls = 0;
    const holdSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      holdCalls += 1;
      if (holdCalls === 2) {
        this.once('listening', () => {
          const addr = this.address();
          if (addr && typeof addr !== 'string') {
            observedHealthPort = addr.port;
          }
        });
      }
      if (holdCalls === 3) {
        notifyRouterBindHeld();
        void routerBindGate.then(() => {
          originalListen.apply(this, args);
        });
        return this;
      }
      return originalListen.apply(this, args);
    });

    const startPromise = startHost({
      dataDir: join(rootDir, 'starting-health'),
      domain,
      listen: 0,
      frontDoorPort: 0,
      healthListen: 0,
      ports: { first: range.first, count: 2 },
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
      allowLoopbackHttp: true,
    });
    let startedHost: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      await routerBindHeld;
      expect(observedHealthPort).toBeDefined();
      const readHealth = (port: number): Promise<{ readonly status: number; readonly body: string }> =>
        new Promise((resolveReply, rejectReply) => {
          const req = httpRequest(
            { hostname: '127.0.0.1', port, method: 'GET', path: '/healthz', agent: false },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () =>
                resolveReply({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
              );
            },
          );
          req.on('error', rejectReply);
          req.end();
        });
      expect(await readHealth(observedHealthPort!)).toEqual({ status: 503, body: 'starting' });
      releaseRouterBind();
      startedHost = await startPromise;
      expect(await readHealth(startedHost.healthPort!)).toEqual({ status: 200, body: 'ok' });
    } finally {
      releaseRouterBind();
      holdSpy.mockRestore();
      await startedHost?.close();
    }

    const controller = new AbortController();
    let abortedHealthPort: number | undefined;
    let listenCalls = 0;
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      listenCalls += 1;
      if (listenCalls === 2) {
        this.once('listening', () => {
          const addr = this.address();
          if (addr && typeof addr !== 'string') {
            abortedHealthPort = addr.port;
          }
          controller.abort();
        });
      }
      return originalListen.apply(this, args);
    });
    let leaked: Awaited<ReturnType<typeof startHost>> | undefined;
    try {
      await expect(
        startHost({
          dataDir: join(rootDir, 'abort-health'),
          domain,
          listen: 0,
          frontDoorPort: 0,
          healthListen: 0,
          ports: { first: range.first, count: 2 },
          signal: controller.signal,
          oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
          allowLoopbackHttp: true,
        }).then((started) => {
          leaked = started;
          return started;
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(abortedHealthPort).toBeDefined();
      await assertPortFree(abortedHealthPort!);
    } finally {
      listenSpy.mockRestore();
      await leaked?.close();
    }
  });

  it('runs homes over Unix sockets end-to-end, delivers /auth/leave to a paired wall over dashboard.sock, frees slots, cleans only retired socket entries, and refuses overlapping/symlink socket dirs', async () => {
    const shortRoot = mkdtempSync('/tmp/fds-host-');
    const sockDir = join(shortRoot, 's');
    const dataRoot = join(shortRoot, 'd');
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    onTestFinished(() => rmSync(shortRoot, { recursive: true, force: true }));

    const linkDir = join(shortRoot, 'link');
    symlinkSync(join(shortRoot, 'target'), linkDir);
    await expect(
      startHost({
        dataDir: join(shortRoot, 'bad'),
        domain,
        listen: 0,
        frontDoorPort: 0,
        sockets: { dir: linkDir, maxHomes: 2 },
        oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(/plain folder/i);

    const dataAliasParent = mkdtempSync('/tmp/fds-da-');
    onTestFinished(() => rmSync(dataAliasParent, { recursive: true, force: true }));
    symlinkSync(dataRoot, join(dataAliasParent, 'data-link'));
    for (const badSockDir of [
      dataRoot,
      join(dataRoot, 'homes'),
      join(dataAliasParent, 'data-link', 'homes'),
    ]) {
      await expect(
        startHost({
          dataDir: dataRoot,
          domain,
          listen: 0,
          frontDoorPort: 0,
          sockets: { dir: badSockDir, maxHomes: 2 },
          oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
          allowLoopbackHttp: true,
        }),
      ).rejects.toThrow(/must not overlap/i);
    }

    const createStaleSocket = async (path: string): Promise<void> => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          "const net=require('node:net');const s=net.createServer();s.listen(process.argv[1],()=>process.stdout.write('READY\\n'));setInterval(()=>undefined,60000);",
          path,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const exited = new Promise<void>((resolveDone) => {
        child.once('close', () => resolveDone());
        child.once('error', () => resolveDone());
      });
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('stale socket child timed out')), 5_000);
          child.stdout.on('data', () => {
            clearTimeout(timer);
            resolveReady();
          });
          child.once('error', (cause) => {
            clearTimeout(timer);
            rejectReady(cause);
          });
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        await exited;
      }
    };

    const seededDir = openDirectory(join(dataRoot, 'directory.sqlite'));
    let retiredCleanName = '';
    let retiredDirtyName = '';
    let retiredLiveName = '';
    try {
      seededDir.invite('u1@example.test', 1_000);
      seededDir.invite('u2@example.test', 1_100);
      seededDir.invite('u3@example.test', 1_200);
      seededDir.invite('seed1@example.test', 900);
      const seeded1 = seededDir.admit(
        { issuer: idp.issuer, subject: 'sub-retired-1', email: 'seed1@example.test' },
        900,
      );
      if (seeded1) {
        retiredCleanName = seeded1.home.name;
        seededDir.removeHome(retiredCleanName, 910);
      }
      seededDir.invite('seed2@example.test', 920);
      const seeded2 = seededDir.admit(
        { issuer: idp.issuer, subject: 'sub-retired-2', email: 'seed2@example.test' },
        920,
      );
      if (seeded2) {
        retiredDirtyName = seeded2.home.name;
        seededDir.removeHome(retiredDirtyName, 930);
      }
      seededDir.invite('seed3@example.test', 940);
      const seeded3 = seededDir.admit(
        { issuer: idp.issuer, subject: 'sub-retired-3', email: 'seed3@example.test' },
        940,
      );
      if (seeded3) {
        retiredLiveName = seeded3.home.name;
        seededDir.removeHome(retiredLiveName, 950);
      }
    } finally {
      seededDir.close();
    }
    expect(retiredCleanName.length).toBe(10);
    expect(retiredDirtyName.length).toBe(10);
    expect(retiredLiveName.length).toBe(10);

    mkdirSync(join(sockDir, retiredCleanName), { recursive: true, mode: 0o700 });
    await createStaleSocket(join(sockDir, retiredCleanName, 'wall.sock'));
    await createStaleSocket(join(sockDir, retiredCleanName, 'dashboard.sock'));
    mkdirSync(join(sockDir, retiredDirtyName), { recursive: true, mode: 0o700 });
    writeFileSync(join(sockDir, retiredDirtyName, 'keep.txt'), 'do-not-delete');

    const retiredLiveDir = join(sockDir, retiredLiveName);
    const retiredLiveSock = join(retiredLiveDir, 'wall.sock');
    mkdirSync(retiredLiveDir, { recursive: true, mode: 0o700 });
    const liveRetiredServer = createNetServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('live-retired');
    });
    await new Promise<void>((resolveListen) => liveRetiredServer.listen(retiredLiveSock, resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!liveRetiredServer.listening) {
            resolveClose();
            return;
          }
          liveRetiredServer.close(() => resolveClose());
        }),
    );

    const hostLogs: string[] = [];
    const host = await startHost({
      dataDir: dataRoot,
      domain,
      listen: 0,
      frontDoorPort: 0,
      sockets: { dir: sockDir, maxHomes: 2 },
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
      allowLoopbackHttp: true,
      log: (home, line) => {
        hostLogs.push(`[${home}] ${line}`);
      },
    });
    onTestFinished(async () => {
      await host.close();
    });

    expect(existsSync(join(sockDir, retiredCleanName))).toBe(false);
    expect(readFileSync(join(sockDir, retiredDirtyName, 'keep.txt'), 'utf8')).toBe('do-not-delete');
    expect(existsSync(retiredLiveSock)).toBe(true);
    const liveRetiredReply = await new Promise<string>((resolveReply, rejectReply) => {
      const client = tcpConnect({ path: retiredLiveSock });
      let text = '';
      client.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      client.on('end', () => resolveReply(text));
      client.on('error', rejectReply);
    });
    expect(liveRetiredReply).toBe('live-retired');
    expect(
      hostLogs.some((line) => line.startsWith(`[${retiredLiveName}]`) && line.includes('already in use')),
    ).toBe(true);

    const requestRouter = (
      method: string,
      hostHeader: string,
      path: string,
      headers: Record<string, string> = {},
      body?: string,
    ): Promise<{
      readonly status: number;
      readonly headers: Record<string, string | string[] | undefined>;
      readonly body: string;
    }> =>
      new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: host.port,
            method,
            path,
            headers: { Host: hostHeader, ...headers },
            agent: false,
          },
          (res) => {
            const parts: Buffer[] = [];
            res.on('data', (chunk: Buffer) => parts.push(chunk));
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(parts).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', rejectReq);
        if (body !== undefined) req.write(body);
        req.end();
      });

    idp.setAccount({ sub: 'sub-u1', email: 'u1@example.test', emailVerified: true });
    const jar1 = new CookieJar();
    const { home: u1Home, homeHost: u1Host } = await signInFromFrontDoor(host.port, jar1);

    idp.setAccount({ sub: 'sub-u2', email: 'u2@example.test', emailVerified: true });
    const jar2 = new CookieJar();
    const { home: u2Home } = await signInFromFrontDoor(host.port, jar2);

    idp.enqueueAccount({ sub: 'sub-u3', email: 'u3@example.test', emailVerified: true });
    const u3Start = await requestRouter('GET', frontDoorHost, '/sign-in');
    expect(u3Start.status).toBe(302);
    const u3StartCookieRaw = u3Start.headers['set-cookie'];
    const u3StartCookie =
      (Array.isArray(u3StartCookieRaw) ? u3StartCookieRaw[0] : u3StartCookieRaw)?.split(';')[0] ?? '';
    const u3IdpRes = await fetch(String(u3Start.headers['location'] ?? ''), { redirect: 'manual' });
    const u3CbUrl = new URL(u3IdpRes.headers.get('location') ?? '');
    const u3Full = await requestRouter('GET', frontDoorHost, `${u3CbUrl.pathname}${u3CbUrl.search}`, {
      Cookie: u3StartCookie,
    });
    expect(u3Full.status).toBe(503);

    const wallHealth1 = await requestRouter('GET', `${u1Home}.${domain}`, '/healthz');
    expect(wallHealth1.status).toBe(200);
    expect(wallHealth1.body).toBe('ok');
    const dashStatus2 = await requestRouter('GET', `${u2Home}.${domain}`, '/api/auth/status');
    expect(dashStatus2.status).toBe(200);
    expect(JSON.parse(dashStatus2.body)).toMatchObject({ hosted: true });

    const wall1 = await pairSimWallThroughRouter(host.port, u1Host, jar1, '0a1b2c', 'Unix Wall');
    onTestFinished(() => {
      wall1.wall.drop();
    });

    expect(existsSync(join(sockDir, u1Home, 'dashboard.sock'))).toBe(true);
    const removed = await host.removeHome(u1Home);
    expect(removed).toBe(true);

    await wall1.feed.until(() => wall1.feed.ended);
    expect(wall1.wall.unsealed(wall1.feed).at(-1)).toEqual({ kind: 'K', body: Buffer.alloc(0) });
    expect(wall1.feed.tags?.wrong).toBe(0);
    expect(hostLogs.some((line) => line.includes('leave request failed'))).toBe(false);
    expect(
      hostLogs.some((line) => line.includes(`[${u1Home}] deleted home ${u1Home} (folder removed)`)),
    ).toBe(true);
    expect(existsSync(join(dataRoot, 'homes', u1Home))).toBe(false);
    expect(existsSync(join(sockDir, u1Home))).toBe(false);

    const afterDelete = await requestRouter('GET', `${u1Home}.${domain}`, '/healthz');
    expect(afterDelete.status).toBe(404);

    idp.setAccount({ sub: 'sub-u3', email: 'u3@example.test', emailVerified: true });
    const jar3 = new CookieJar();
    const { home: u3Home } = await signInFromFrontDoor(host.port, jar3);
    expect(u3Home.length).toBe(10);
    await host.close();

    const parkLogs: string[] = [];
    const parkedHost = await startHost({
      dataDir: dataRoot,
      domain,
      listen: 0,
      frontDoorPort: 0,
      sockets: { dir: sockDir, maxHomes: 1 },
      oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
      allowLoopbackHttp: true,
      log: (home, line) => {
        parkLogs.push(`[${home}] ${line}`);
      },
    });
    onTestFinished(async () => {
      await parkedHost.close();
    });
    expect(parkLogs).toContain(`[${u3Home}] no free home slots`);
    await parkedHost.close();
  });
});
