import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import { type AddressInfo, connect as tcpConnect, createServer as createPlainServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { font, headerHeight } from '../../packages/canvas/src/index.ts';
import { run, startHost } from '../../packages/host/src/index.ts';
import { reserveFreePortRange } from '../../packages/host/test/support/harness.ts';
import { type StandInIdp, startStandInIdp } from '../../packages/host/test/support/idp.ts';
import { waitingPicture } from '../../packages/server/src/hub.ts';
import { buildDevice, wallVersion } from './build.ts';
import { awayScreen, flashOf, keep, settleBench, startUp, Wall, Wires } from './device.ts';
import { Script, VirtualWall } from './wall.ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const domain = 'example.test';
const frontDoorHost = `app.${domain}`;
const settled = wallVersion();
const sum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

class CookieJar {
  private readonly store = new Map<string, Map<string, string>>();

  headerFor(host: string): string | undefined {
    const bucket = this.store.get(host.toLowerCase());
    if (!bucket || bucket.size === 0) return undefined;
    return [...bucket.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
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
    readonly method?: string;
    readonly path: string;
    readonly jar?: CookieJar;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}> {
  return new Promise((resolveReq, rejectReq) => {
    const outgoing: Record<string, string> = {
      Host: options.host,
      Connection: 'close',
      ...options.headers,
    };
    if (options.jar && outgoing['Cookie'] === undefined) {
      const cookieHeader = options.jar.headerFor(options.host);
      if (cookieHeader !== undefined) {
        outgoing['Cookie'] = cookieHeader;
      }
    }
    if (options.body !== undefined) {
      outgoing['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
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
            body: Buffer.concat(chunks),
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

async function signInOwner(
  routerPort: number,
  idp: StandInIdp,
  dataDir: string,
  account: { readonly sub: string; readonly email: string },
): Promise<{ readonly home: string; readonly homeHost: string; readonly jar: CookieJar }> {
  run(['invite', account.email, '--data', dataDir], {
    out: () => undefined,
    env: {},
    now: () => Date.now(),
  });
  idp.setAccount({ ...account, emailVerified: true });

  const jar = new CookieJar();
  const startDoor = await routerHttp(routerPort, { host: frontDoorHost, path: '/sign-in', jar });
  expect(startDoor.status).toBe(302);
  const authRes = await fetch(String(startDoor.headers['location'] ?? ''), { redirect: 'manual' });
  expect(authRes.status).toBe(302);
  const cbUrl = new URL(authRes.headers.get('location') ?? '');
  const finishDoor = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${cbUrl.pathname}${cbUrl.search}`,
    jar,
  });
  expect(finishDoor.status).toBe(302);
  const homeUrl = new URL(String(finishDoor.headers['location'] ?? ''));
  const homeHost = homeUrl.hostname;
  const home = homeHost.slice(0, homeHost.length - `.${domain}`.length);

  const homeSignIn = await routerHttp(routerPort, { host: homeHost, path: '/auth/sign-in', jar });
  expect(homeSignIn.status).toBe(302);
  const doorWithBind = new URL(String(homeSignIn.headers['location'] ?? ''));
  const startBind = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${doorWithBind.pathname}${doorWithBind.search}`,
    jar,
  });
  expect(startBind.status).toBe(302);
  const authRes2 = await fetch(String(startBind.headers['location'] ?? ''), { redirect: 'manual' });
  const cbUrl2 = new URL(authRes2.headers.get('location') ?? '');
  const finishBind = await routerHttp(routerPort, {
    host: frontDoorHost,
    path: `${cbUrl2.pathname}${cbUrl2.search}`,
    jar,
  });
  expect(finishBind.status).toBe(302);
  const ticketUrl = new URL(String(finishBind.headers['location'] ?? ''));
  const handOver = await routerHttp(routerPort, {
    host: homeHost,
    path: `${ticketUrl.pathname}${ticketUrl.search}`,
    jar,
  });
  expect(handOver.status).toBe(200);
  return { home, homeHost, jar };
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

interface TlsRouterDoor {
  readonly port: number;
  readonly address: string;
  readonly statuses: number[];
  readonly exchanges: Array<{ readonly target: string; readonly status: number }>;
  readonly latestStreamBytes: () => Buffer;
}

let builtDir = '';
let wallBinary = '';
let virtualWall: VirtualWall;

beforeAll(async () => {
  builtDir = mkdtempSync(join(tmpdir(), 'flightdeck-hosted-bench-bin-'));
  const programs = await buildDevice(builtDir, [settled]);
  wallBinary = programs.get(settled) ?? '';
  virtualWall = new VirtualWall();
}, 120_000);

afterAll(() => {
  virtualWall?.close();
  if (builtDir) {
    rmSync(builtDir, { recursive: true, force: true });
  }
});

describe('the wall firmware on the bench through the host router', { timeout: 90_000 }, () => {
  let folder = '';
  let idp: StandInIdp;
  let wires: Wires;
  let walls: Wall[];
  let closers: Array<() => Promise<void>>;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-hosted-bench-'));
    idp = await startStandInIdp();
    wires = new Wires();
    walls = [];
    closers = [];
  });

  afterEach(async () => {
    await settleBench(walls, closers, () => undefined);
    await idp.close();
    rmSync(folder, { recursive: true, force: true });
    expect(walls.map((wall) => wall.left)).not.toContain('watchdog');
    expect(walls.flatMap((wall) => wall.dialled).filter((end) => !end.startsWith('safe '))).toEqual([]);
  });

  async function openTlsDoorToRouter(routerPort: number, hostName: string): Promise<TlsRouterDoor> {
    const statuses: number[] = [];
    const exchanges: Array<{ readonly target: string; readonly status: number }> = [];
    let currentStream: Buffer = Buffer.alloc(0);

    const bridge = createPlainServer((client) => {
      const upstream = tcpConnect({ port: routerPort, host: '127.0.0.1', allowHalfOpen: true });
      upstream.setNoDelay(true);
      let rawRequest: Buffer = Buffer.alloc(0);
      let requestTarget = '';
      let rawResponse: Buffer = Buffer.alloc(0);
      let headParsed = false;
      let isUpgradedStream = false;

      client.on('data', (chunk: Buffer) => {
        if (requestTarget.length === 0) {
          rawRequest = Buffer.concat([rawRequest, Buffer.from(chunk)]);
          const lineEnd = rawRequest.indexOf('\r\n');
          if (lineEnd >= 0) {
            const firstLine = rawRequest.subarray(0, lineEnd).toString('latin1');
            requestTarget = firstLine.split(' ')[1] ?? '';
          }
        }
      });

      client.pipe(upstream);
      upstream.on('data', (chunk: Buffer) => {
        const copy = Buffer.from(chunk);
        if (!headParsed) {
          rawResponse = Buffer.concat([rawResponse, copy]);
          const split = rawResponse.indexOf('\r\n\r\n');
          if (split >= 0) {
            headParsed = true;
            const statusLine = rawResponse.subarray(0, split).toString('latin1').split('\r\n')[0] ?? '';
            const code = Number(statusLine.split(' ')[1] ?? 0);
            if (code > 0) {
              statuses.push(code);
              exchanges.push({ target: requestTarget, status: code });
            }
            if (code === 101) {
              isUpgradedStream = true;
              currentStream = rawResponse.subarray(split + 4);
            }
          }
        } else if (isUpgradedStream) {
          currentStream = Buffer.concat([currentStream, copy]);
        }
        if (!client.destroyed && !client.writableEnded) {
          client.write(copy);
        }
      });
      upstream.on('end', () => {
        if (!client.destroyed && !client.writableEnded) {
          client.end();
        }
      });
      upstream.on('error', () => {
        if (!client.destroyed) client.destroy();
      });
      client.on('error', () => {
        if (!upstream.destroyed) upstream.destroy();
      });
      client.on('close', () => {
        if (!upstream.destroyed) upstream.destroy();
      });
    });

    const front = wires.safeDoor(bridge as unknown as Server, hostName, () => true);
    await new Promise<void>((resolveListen) => front.listen(0, '127.0.0.1', resolveListen));
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          front.close(() => resolveClose());
        }),
    );
    const { port } = front.address() as AddressInfo;
    return {
      port,
      address: `https://${hostName}:${port}`,
      statuses,
      exchanges,
      latestStreamBytes: () => currentStream,
    };
  }

  async function bootWall(stateFile: string, wallId: string): Promise<Wall> {
    startUp(wallBinary, stateFile, true);
    const wall = await Wall.start(wallBinary, stateFile, wallId, wires);
    walls.push(wall);
    return wall;
  }

  async function driveWallUntil(
    wall: Wall,
    check: () => boolean,
    what: string,
    timeoutMs = 25_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting ${what} (panel=${wall.state.panel}).`);
      }
      await wall.run(100);
      if (!check()) {
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 15));
      }
    }
  }

  function decodeWaitingNumber(door: TlsRouterDoor, wall: Wall): string | undefined {
    const stream = door.latestStreamBytes();
    if (stream.byteLength === 0) return undefined;
    try {
      const seen = virtualWall.play(new Script().open(0).bytes(0, stream).look(0))[0];
      if (!seen) return undefined;
      const number = readWaitingNumberFromPanel(seen.panel);
      if (number !== undefined && wall.state.panel === sum(waitingPicture(number, true))) {
        return number;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  it('pairs two walls through the router into their own homes, keeps them isolated, and answers 404 for an unknown home', async () => {
    const dataDir = join(folder, 'host-data');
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
    closers.push(() => host.close());

    const ownerA = await signInOwner(host.port, idp, dataDir, {
      sub: 'sub-bench-a',
      email: 'alice@example.test',
    });
    const ownerB = await signInOwner(host.port, idp, dataDir, {
      sub: 'sub-bench-b',
      email: 'bob@example.test',
    });
    expect(ownerA.home).not.toBe(ownerB.home);

    const showSample = async (
      owner: { readonly homeHost: string; readonly jar: CookieJar },
      sample: number,
    ): Promise<string> => {
      const displayRes = await routerHttp(host.port, {
        host: owner.homeHost,
        method: 'POST',
        path: '/api/display',
        jar: owner.jar,
        headers: {
          Origin: `https://${owner.homeHost}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ clock: false, theme: 'none' }),
      });
      expect(displayRes.status).toBe(200);

      const preview = await routerHttp(host.port, {
        host: owner.homeHost,
        path: `/api/preview/screen/guest-wifi/code?sample=${sample}&format=rgb565`,
        jar: owner.jar,
      });
      expect(preview.status).toBe(200);
      const showRes = await routerHttp(host.port, {
        host: owner.homeHost,
        method: 'POST',
        path: '/api/show',
        jar: owner.jar,
        headers: {
          Origin: `https://${owner.homeHost}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ screen: 'guest-wifi/code', sample, seconds: 600 }),
      });
      expect(showRes.status).toBe(200);
      return sum(preview.body);
    };

    const pageHashA = await showSample(ownerA, 0);
    const pageHashB = await showSample(ownerB, 1);
    expect(pageHashA).not.toBe(pageHashB);

    const doorA = await openTlsDoorToRouter(host.port, ownerA.homeHost);
    const doorB = await openTlsDoorToRouter(host.port, ownerB.homeHost);
    const doorMissing = await openTlsDoorToRouter(host.port, `missing123.${domain}`);

    const stateA = join(folder, 'flash-a');
    const idA = 'a1b2c3';
    keep(wallBinary, stateA, { ssid: 'home', tower: doorA.address });
    const wallA = await bootWall(stateA, idA);

    let numberA: string | undefined;
    await driveWallUntil(
      wallA,
      () => {
        numberA = decodeWaitingNumber(doorA, wallA);
        return numberA !== undefined;
      },
      'for wall A to show its pairing number',
    );
    expect(numberA).toMatch(/^\d{6}$/);

    const wrongHomePairA = await routerHttp(host.port, {
      host: ownerB.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: ownerB.jar,
      headers: {
        Origin: `https://${ownerB.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberA, name: 'Stolen Wall A' }),
    });
    expect(wrongHomePairA.status).toBe(404);
    expect(wallA.state.panel).toBe(sum(waitingPicture(numberA, true)));

    const pairResA = await routerHttp(host.port, {
      host: ownerA.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: ownerA.jar,
      headers: {
        Origin: `https://${ownerA.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberA, name: 'Living Room' }),
    });
    expect(pairResA.status).toBe(200);
    expect(JSON.parse(pairResA.body.toString('utf8'))).toMatchObject({
      ok: true,
      state: 'sent',
      id: idA,
    });

    await driveWallUntil(
      wallA,
      () => wallA.state.panel === pageHashA,
      'for wall A to sign and display home A page',
    );
    expect(flashOf(wallBinary, stateA).kept).toHaveProperty('key');

    const stateB = join(folder, 'flash-b');
    const idB = 'd4e5f6';
    keep(wallBinary, stateB, { ssid: 'home', tower: doorB.address });
    const wallB = await bootWall(stateB, idB);

    let numberB: string | undefined;
    await driveWallUntil(
      wallB,
      () => {
        numberB = decodeWaitingNumber(doorB, wallB);
        return numberB !== undefined;
      },
      'for wall B to show its pairing number',
    );
    expect(numberB).toMatch(/^\d{6}$/);

    const wrongHomePairB = await routerHttp(host.port, {
      host: ownerA.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: ownerA.jar,
      headers: {
        Origin: `https://${ownerA.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberB, name: 'Stolen Wall B' }),
    });
    expect(wrongHomePairB.status).toBe(404);

    const pairResB = await routerHttp(host.port, {
      host: ownerB.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: ownerB.jar,
      headers: {
        Origin: `https://${ownerB.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberB, name: 'Studio' }),
    });
    expect(pairResB.status).toBe(200);
    expect(JSON.parse(pairResB.body.toString('utf8'))).toMatchObject({
      ok: true,
      state: 'sent',
      id: idB,
    });

    await driveWallUntil(
      wallB,
      () => wallB.state.panel === pageHashB,
      'for wall B to sign and display home B page',
    );

    expect(wallA.state.panel).toBe(pageHashA);
    expect(wallB.state.panel).toBe(pageHashB);

    const wallsListA = JSON.parse(
      (
        await routerHttp(host.port, {
          host: ownerA.homeHost,
          path: '/api/walls',
          jar: ownerA.jar,
        })
      ).body.toString('utf8'),
    ) as { walls: Array<{ id: string; secured: boolean; connected: boolean; pairing: string | null }> };
    expect(wallsListA.walls.map((entry) => entry.id)).toEqual([idA]);
    expect(wallsListA.walls[0]).toMatchObject({
      id: idA,
      secured: true,
      connected: true,
      pairing: null,
    });

    const wallsListB = JSON.parse(
      (
        await routerHttp(host.port, {
          host: ownerB.homeHost,
          path: '/api/walls',
          jar: ownerB.jar,
        })
      ).body.toString('utf8'),
    ) as { walls: Array<{ id: string; secured: boolean; connected: boolean; pairing: string | null }> };
    expect(wallsListB.walls.map((entry) => entry.id)).toEqual([idB]);
    expect(wallsListB.walls[0]).toMatchObject({
      id: idB,
      secured: true,
      connected: true,
      pairing: null,
    });

    await wallA.off();
    keep(wallBinary, stateA, { tower: doorB.address });
    const misdirectedWallA = await bootWall(stateA, idA);
    const expectedNotPaired = awayScreen(wallBinary, 'Not paired', 'Hold the button 3 s', 'to pair it again');
    await driveWallUntil(
      misdirectedWallA,
      () => misdirectedWallA.state.panel === expectedNotPaired,
      'for wall A with home A key to be refused at home B',
    );
    expect(misdirectedWallA.state.panel).not.toBe(pageHashB);

    const stateMissing = join(folder, 'flash-missing');
    const idMissing = '112233';
    keep(wallBinary, stateMissing, { ssid: 'home', tower: doorMissing.address });
    const wallMissing = await bootWall(stateMissing, idMissing);
    const expectedMissingScreen = awayScreen(
      wallBinary,
      'Server refused',
      `missing123.${domain}:${doorMissing.port}`,
      'Looking for Flightdeck',
    );
    await driveWallUntil(
      wallMissing,
      () => {
        if (doorMissing.statuses.some((code) => code !== 404)) {
          throw new Error(`Expected 404 for unknown home, got ${doorMissing.statuses.join(', ')}`);
        }
        return doorMissing.statuses.includes(404) && wallMissing.state.panel === expectedMissingScreen;
      },
      'for wall aimed at an unknown home to get 404',
    );
    expect(doorMissing.statuses).toContain(404);
  });

  it("a deleted home leaves one connected wall without a key and one switched-off wall that says 'Not paired' when it returns", async () => {
    const dataDir = join(folder, 'host-data');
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
    closers.push(() => host.close());

    const owner = await signInOwner(host.port, idp, dataDir, {
      sub: 'sub-bench-leave',
      email: 'leave@example.test',
    });

    const displayRes = await routerHttp(host.port, {
      host: owner.homeHost,
      method: 'POST',
      path: '/api/display',
      jar: owner.jar,
      headers: {
        Origin: `https://${owner.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clock: false, theme: 'none' }),
    });
    expect(displayRes.status).toBe(200);

    const preview = await routerHttp(host.port, {
      host: owner.homeHost,
      path: '/api/preview/screen/guest-wifi/code?sample=0&format=rgb565',
      jar: owner.jar,
    });
    expect(preview.status).toBe(200);
    const pageHash = sum(preview.body);

    const showRes = await routerHttp(host.port, {
      host: owner.homeHost,
      method: 'POST',
      path: '/api/show',
      jar: owner.jar,
      headers: {
        Origin: `https://${owner.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ screen: 'guest-wifi/code', sample: 0, seconds: 600 }),
    });
    expect(showRes.status).toBe(200);

    const doorConnected = await openTlsDoorToRouter(host.port, owner.homeHost);
    const doorOff = await openTlsDoorToRouter(host.port, owner.homeHost);

    const stateConnected = join(folder, 'flash-connected');
    const idConnected = 'a1b2c3';
    keep(wallBinary, stateConnected, { ssid: 'home', tower: doorConnected.address });
    const wallConnected = await bootWall(stateConnected, idConnected);

    let numberConnected: string | undefined;
    await driveWallUntil(
      wallConnected,
      () => {
        numberConnected = decodeWaitingNumber(doorConnected, wallConnected);
        return numberConnected !== undefined;
      },
      'for the connected wall to show its pairing number',
    );
    const pairConnected = await routerHttp(host.port, {
      host: owner.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: owner.jar,
      headers: {
        Origin: `https://${owner.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberConnected, name: 'Connected Wall' }),
    });
    expect(pairConnected.status).toBe(200);
    await driveWallUntil(
      wallConnected,
      () => wallConnected.state.panel === pageHash,
      'for the connected wall to sign and display the home page',
    );
    expect(flashOf(wallBinary, stateConnected).kept).toHaveProperty('key');

    const stateOff = join(folder, 'flash-off');
    const idOff = 'd4e5f6';
    keep(wallBinary, stateOff, { ssid: 'home', tower: doorOff.address });
    const wallOff = await bootWall(stateOff, idOff);

    let numberOff: string | undefined;
    await driveWallUntil(
      wallOff,
      () => {
        numberOff = decodeWaitingNumber(doorOff, wallOff);
        return numberOff !== undefined;
      },
      'for the second wall to show its pairing number',
    );
    const pairOff = await routerHttp(host.port, {
      host: owner.homeHost,
      method: 'POST',
      path: '/api/walls/pair',
      jar: owner.jar,
      headers: {
        Origin: `https://${owner.homeHost}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number: numberOff, name: 'Switched-off Wall' }),
    });
    expect(pairOff.status).toBe(200);
    await driveWallUntil(
      wallOff,
      () => wallOff.state.panel === pageHash,
      'for the second wall to sign and display the home page',
    );
    const savedOffKey = flashOf(wallBinary, stateOff).kept.key;
    expect(savedOffKey).toBeDefined();

    await wallOff.off();

    const deleteJar = new CookieJar();
    const deletePage = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/delete',
      jar: deleteJar,
    });
    expect(deletePage.status).toBe(200);

    const deleteStart = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/delete/sign-in',
      jar: deleteJar,
    });
    expect(deleteStart.status).toBe(302);
    const authRes = await fetch(String(deleteStart.headers['location'] ?? ''), { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const cbUrl = new URL(authRes.headers.get('location') ?? '');
    const deleteCb = await routerHttp(host.port, {
      host: frontDoorHost,
      path: `${cbUrl.pathname}${cbUrl.search}`,
      jar: deleteJar,
    });
    expect(deleteCb.status).toBe(303);

    const confirmForm = await routerHttp(host.port, {
      host: frontDoorHost,
      path: '/delete/confirm',
      jar: deleteJar,
    });
    expect(confirmForm.status).toBe(200);
    const csrfMatch = /<input\b[^>]*\bname="csrf"[^>]*\bvalue="([^"]*)"/i.exec(
      confirmForm.body.toString('utf8'),
    );
    const csrf = csrfMatch?.[1] ?? '';
    expect(csrf.length).toBeGreaterThan(20);

    const confirmPost = await routerHttp(host.port, {
      host: frontDoorHost,
      method: 'POST',
      path: '/delete/confirm',
      jar: deleteJar,
      headers: {
        Origin: `https://${frontDoorHost}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ name: owner.home, csrf }).toString(),
    });
    expect(confirmPost.status).toBe(200);
    expect(confirmPost.body.toString('utf8')).toContain('Your home is deleted');

    await driveWallUntil(
      wallConnected,
      () => !('key' in flashOf(wallBinary, stateConnected).kept),
      'for the connected wall to forget its key',
    );
    expect(flashOf(wallBinary, stateConnected).kept).not.toHaveProperty('key');

    doorOff.statuses.length = 0;
    doorOff.exchanges.length = 0;
    const returnedWallOff = await bootWall(stateOff, idOff);
    const expectedNotPaired = awayScreen(wallBinary, 'Not paired', 'Hold the button 3 s', 'to pair it again');
    await driveWallUntil(
      returnedWallOff,
      () => {
        if (doorOff.statuses.some((code) => code !== 404)) {
          throw new Error(`Expected 404 for deleted home, got ${doorOff.statuses.join(', ')}`);
        }
        return returnedWallOff.state.panel === expectedNotPaired;
      },
      'for the returning switched-off wall to get 404 for its challenge and show Not paired',
    );
    expect(doorOff.exchanges).toContainEqual({
      target: `/challenge?id=${idOff}`,
      status: 404,
    });
    expect(doorOff.statuses.every((code) => code === 404)).toBe(true);
    expect(flashOf(wallBinary, stateOff).kept.key).toEqual(savedOffKey);
    expect(returnedWallOff.state.panel).toBe(expectedNotPaired);
  });
});
