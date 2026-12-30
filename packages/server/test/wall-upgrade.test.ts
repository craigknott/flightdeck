import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { FirmwareStore } from '../src/firmware.ts';
import { WallHub } from '../src/hub.ts';
import { startServer } from '../src/index.ts';
import type { PictureLink } from '../src/link.ts';
import { NumberBook } from '../src/numbers.ts';
import { createWallServer, lastWordMs } from '../src/wall-server.ts';
import { pictureBytes, pieceBytes } from '../src/wire.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { rawGet, SimWall } from './support/sim-wall.ts';

const id = '0a1b2c';
const caps = 'rle,state,btn,hmac';
const able = `${caps},card,film&film=`;
const ask = ['Connection: Upgrade', 'Upgrade: flightdeck-wall'];
const isGone = (hub: WallHub) => hub.list()[0]?.connected === false;

function send(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    socket.on('data', (part) => parts.push(Buffer.from(part)));
    socket.on('close', () => resolve(Buffer.concat(parts).toString('latin1')));
    socket.on('error', reject);
  });
}

describe('a wall that keeps to one connection', () => {
  let folder: string;
  let access: Access;
  let hub: WallHub;
  let server: Server;
  let port: number;
  let wall: SimWall;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-upgrade-'));
    access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
    const book = new Map<string, string>();
    hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      keys: {
        get: (wallId) => book.get(wallId),
        set: (wallId, key) => {
          if (key === undefined) book.delete(wallId);
          else book.set(wallId, key);
        },
      },
    });
    server = createWallServer({ hub, firmware: new FirmwareStore(folder) });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    wall = new SimWall(port, id, '0.5.0');
    wall.single = true;
  });

  afterEach(async () => {
    wall.drop();
    hub.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  });

  async function enrol(): Promise<void> {
    access.approveWall(id, 'Office', '127.0.0.1');
    const first = await wall.open(caps);
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    await first.close();
  }

  async function signIn(what = caps) {
    await enrol();
    const feed = await wall.open(what);
    await feed.until(() => feed.heard.length >= 3);
    return feed;
  }

  async function fallBehind(): Promise<() => void> {
    const resume = wall.pause();
    const sent = () => hub.list()[0]?.pictures ?? 0;
    for (let before = -1; before !== sent();) {
      before = sent();
      hub.show(randomBytes(pictureBytes));
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return resume;
  }

  it('gets the stream that any other wall gets, behind a 101', async () => {
    await enrol();
    hub.show(Buffer.alloc(pictureBytes, 0x21));
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('R').length === 1 && feed.tags?.waiting === false);
    expect(feed.status).toBe(101);
    expect(feed.headers).toEqual({ connection: 'Upgrade', upgrade: 'flightdeck-wall' });
    expect(feed.heard[0]?.body.equals(wall.proof ?? Buffer.alloc(0))).toBe(true);
    expect(feed.tags).toMatchObject({ wrong: 0, tagged: feed.heard.length - 1 });
    const kinds = feed.heard.map(({ kind }) => kind);
    await feed.close();
    await vi.waitUntil(() => isGone(hub));

    wall.single = false;
    const usual = await wall.open(caps);
    await usual.until(() => usual.of('R').length === 1 && usual.tags?.waiting === false);
    expect(usual.status).toBe(200);
    expect(usual.heard.map(({ kind }) => kind)).toEqual(kinds);
  });

  it('reports and tells about its button on that connection', async () => {
    const pressed: number[] = [];
    hub.on('button', (_, presses) => pressed.push(presses));
    const feed = await signIn();
    const asked = vi.fn();
    server.on('connection', asked);
    wall.say(wall.sign(`/alive?id=${id}&rssi=-72&heap=30000&low=21000`));
    await vi.waitUntil(() => hub.list()[0]?.lowestHeap === 21_000);
    expect(hub.list()[0]).toMatchObject({ signal: -72, heap: 30_000, connected: true });
    wall.say(wall.sign(`/button?id=${id}&e=2`), wall.sign(`/button?id=${id}&e=1`));
    await vi.waitUntil(() => pressed.length === 2);
    const halves = wall.sign(`/button?id=${id}&e=2`);
    wall.part(halves.slice(0, 40));
    await new Promise((resolve) => setTimeout(resolve, 20));
    wall.part(`${halves.slice(40)}\n`);
    await vi.waitUntil(() => pressed.length === 3);
    expect(pressed).toEqual([2, 1, 2]);
    expect(asked).not.toHaveBeenCalled();
    expect(feed.ended).toBe(false);
  });

  it.each<[string, (path: string) => readonly string[]]>([
    ['has no signature', (path) => [path]],
    ['has a wrong signature', (path) => [`${wall.sign(path).slice(0, -64)}${'0'.repeat(64)}`]],
    [
      'comes twice',
      (path) => {
        const line = wall.sign(path);
        return [line, line];
      },
    ],
    ['names something that is not asked this way', () => [wall.sign(`/firmware.bin?id=${id}&e=1`)]],
    ['asks for a theme from nowhere', () => [wall.sign(`/film?id=${id}&f=00000000&from=-1`)]],
    ['asks for a theme that cannot be', () => [wall.sign(`/film?id=${id}&f=0000&from=0`)]],
    ['has a press that does not exist', () => [wall.sign(`/button?id=${id}&e=3`)]],
    ['is empty', () => ['']],
    ['never ends', () => ['/alive?'.padEnd(600, 'x')]],
  ])('loses the connection when a line %s', async (_what, lines) => {
    const feed = await signIn();
    wall.say(...lines(`/alive?id=${id}&rssi=-72`));
    await feed.until(() => feed.ended);
    await vi.waitUntil(() => isGone(hub));
    expect((await rawGet(port, '/healthz')).status).toBe(200);
  });

  it('is cut off when it sends too much without the end of a line', async () => {
    const feed = await signIn();
    wall.part('x'.repeat(600));
    await feed.until(() => feed.ended);
  });

  it('may say nothing before it has signed', async () => {
    access.approveWall(id, 'Office', null);
    const feed = await wall.open(caps);
    expect(feed.status).toBe(101);
    wall.say(`/alive?id=${id}&rssi=-72`);
    await feed.until(() => feed.ended);
    expect(hub.list()[0]).toMatchObject({ signal: -61 });
  });

  it('loses only its own connection when a line fails inside the server', async () => {
    const feed = await signIn();
    const report = vi.spyOn(hub, 'report').mockImplementation(() => {
      throw new Error('disk full');
    });
    wall.say(wall.sign(`/alive?id=${id}&rssi=-72`));
    await feed.until(() => feed.ended);
    report.mockRestore();
    expect((await wall.open(caps)).status).toBe(101);
  });

  it('meets the guards of the wall port', async () => {
    await enrol();
    const target = await wall.target(caps);
    const refusal = async (path: string, extra: readonly string[] = []) =>
      (await rawGet(port, path, [...ask, ...extra])).status;
    expect(await refusal(target, ['X-Forwarded-For: 203.0.113.1'])).toBe(403);
    expect(await refusal(target, ['Origin: http://evil.example'])).toBe(403);
    expect(await refusal(`/alive?id=${id}`)).toBe(404);
    expect(await refusal('/wall?id=nothex')).toBe(400);
    expect(await refusal(target, ['Content-Length: 5'])).toBe(400);
    expect(await refusal(`${target.slice(0, -64)}${'0'.repeat(64)}`)).toBe(401);
    const head = (method: string, host: string) =>
      [`${method} ${target} HTTP/1.1`, `Host: ${host}`, ...ask, '', ''].join('\r\n');
    expect(await send(port, head('GET', 'evil.example'))).toMatch(/^HTTP\/1\.1 403 /);
    expect(await send(port, head('POST', `127.0.0.1:${port}`))).toMatch(/^HTTP\/1\.1 405 /);
    expect(hub.list()[0]).toMatchObject({ connected: false });
    vi.spyOn(hub, 'connect').mockReturnValueOnce(undefined);
    expect(await refusal(target)).toBe(503);
  });

  it('is asked for by that name only', async () => {
    const reply = await send(
      port,
      `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade, close\r\nUpgrade: websocket\r\n\r\n`,
    );
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);
    expect(reply.endsWith('\r\n\r\nok')).toBe(true);
  });

  it('keeps the stream it has when a request that it hung up on arrives late', async () => {
    const feed = await signIn();
    const late = connect(port, '127.0.0.1');
    const twin = new SimWall(port, id, '0.5.0');
    twin.key = wall.key;
    const target = await twin.target(caps);
    late.end([`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...ask, '', ''].join('\r\n'));
    await new Promise<void>((resolve) => late.on('close', () => resolve()));
    hub.setLight({ on: true, brightness: 33, alert: false });
    await feed.until(() => feed.of('L').some((body) => body[0] === 33));
    expect(hub.list()[0]).toMatchObject({ connected: true });
  });

  it('is gone for the server as soon as it closes its side', async () => {
    await signIn();
    wall.end();
    await vi.waitUntil(() => isGone(hub));
  });

  it('catches up with the newest picture after it was slow to read', async () => {
    const feed = await signIn();
    const resume = await fallBehind();
    const newest = Buffer.concat([Buffer.alloc(8, 0xff), randomBytes(pictureBytes)]);
    hub.show(newest.subarray(8));
    resume();
    await feed.until(() => feed.of('F').at(-1)?.equals(newest) === true);
    expect(feed.of('F')).toHaveLength(hub.list()[0]?.pictures ?? 0);
    expect(feed.ended).toBe(false);
  }, 60_000);

  it('gets the theme in pieces that it asks for, between its pages, on that connection', async () => {
    const body = randomBytes(2 * pieceBytes + 700);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const film = { id: sha256.slice(0, 8), sha256, body };
    hub.setFilm(film);
    const feed = await signIn(able);
    await feed.until(() => feed.of('N').length === 1);
    const asked = vi.fn();
    server.on('connection', asked);
    const got: Buffer[] = [];
    for (let from = 0; from < body.length; from += got.at(-1)?.length ?? 0) {
      wall.say(wall.sign(`/film?id=${id}&f=${film.id}&from=${from}`));
      hub.setLight({ on: true, brightness: 20 + got.length, alert: false });
      await feed.until(() => feed.of('G').length === got.length + 1);
      const piece = feed.of('G').at(-1) ?? Buffer.alloc(0);
      expect(piece.toString('hex', 0, 4)).toBe(film.id);
      expect(piece.readUInt32LE(4)).toBe(from);
      got.push(piece.subarray(8));
    }
    expect(got.map(({ length }) => length)).toEqual([pieceBytes, pieceBytes, 700]);
    expect(Buffer.concat(got).equals(body)).toBe(true);
    expect(
      feed
        .of('L')
        .slice(-3)
        .map((light) => light[0]),
    ).toEqual([20, 21, 22]);
    expect(hub.list()[0]).toMatchObject({ theme: 'streamed' });
    wall.say(wall.sign(`/alive?id=${id}&film=${film.id}`));
    await vi.waitUntil(() => hub.list()[0]?.theme === 'stored');
    expect(asked).not.toHaveBeenCalled();
    expect(feed).toMatchObject({ ended: false, tags: { wrong: 0 } });
  });

  it('gets an empty piece when the theme is another one now, and past the end', async () => {
    const body = Buffer.alloc(5000, 0x5a);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const film = { id: sha256.slice(0, 8), sha256, body };
    hub.setFilm(film);
    const feed = await signIn(able);
    for (const [asked, from] of [
      ['0badf00d', 0],
      ['0badf00d', 2048],
      [film.id, 5000],
    ] as const) {
      const before = feed.of('G').length;
      wall.say(wall.sign(`/film?id=${id}&f=${asked}&from=${from}`));
      await feed.until(() => feed.of('G').length === before + 1);
      const start = Buffer.alloc(4);
      start.writeUInt32LE(from);
      expect(feed.of('G').at(-1)).toEqual(Buffer.concat([Buffer.from(asked, 'hex'), start]));
    }
  });

  it.each([
    ['while it still talks', 0, false],
    ['when it reads nothing for more than two seconds', 2300, false],
    ['when it has closed its own side', 0, true],
  ])(
    'is told to forget its key as the last word, %s',
    async (_when, waits, closes) => {
      let served: Socket | undefined;
      server.on('upgrade', ({ socket }) => {
        served = socket;
      });
      const feed = await signIn();
      const resume = await fallBehind();
      const report = wall.sign(`/alive?id=${id}&rssi=-72`);
      const before = served?.bytesRead ?? 0;
      access.removeWall(id);
      wall.say(report);
      await vi.waitUntil(() => (served?.bytesRead ?? 0) > before);
      if (closes) wall.end();
      if (closes) await vi.waitUntil(() => served?.readableEnded === true);
      await new Promise((resolve) => setTimeout(resolve, waits));
      resume();
      await feed.until(() => feed.ended);
      expect(wall.unsealed(feed)).toEqual([{ kind: 'K', body: Buffer.alloc(0) }]);
    },
    60_000,
  );

  it('is not let in while the server stops', async () => {
    const target = await wall.target(caps);
    const connects = vi.spyOn(hub, 'connect');
    let closed: Promise<void> | undefined;
    server.prependListener('upgrade', () => {
      closed = new Promise((resolve) => server.close(() => resolve()));
    });
    const text = [`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...ask, '', ''].join('\r\n');
    expect(await send(port, text)).toBe('');
    await closed;
    expect(connects).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  });

  it('does not keep the server from stopping while it is slow to read its last word', async () => {
    await signIn();
    await fallBehind();
    access.removeWall(id);
    const began = performance.now();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    expect(performance.now() - began).toBeLessThan(2000);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  }, 60_000);

  it('does not keep the server from stopping', async () => {
    const dataDir = join(folder, 'data');
    const pluginsDir = join(folder, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
    const running = await startServer({
      dataDir,
      pluginsDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });
    const visitor = new SimWall(running.wallPort, id, '0.5.0');
    visitor.single = true;
    const feed = await visitor.open(caps);
    expect(feed.status).toBe(101);
    const began = performance.now();
    await running.close();
    expect(performance.now() - began).toBeLessThan(3000);
    await feed.until(() => feed.ended);
  });

  it('destroys an upgraded socket at lastWordMs when a removed wall reads the last word and keeps its sending half open', async () => {
    const countConnections = (srv: Server): Promise<number> =>
      new Promise((resolveCount, rejectCount) => {
        srv.getConnections((err, count) => {
          if (err) rejectCount(err);
          else resolveCount(count);
        });
      });

    await enrol();
    const target = await wall.target(caps);
    let served: Socket | undefined;
    server.once('upgrade', (req) => {
      served = req.socket;
    });

    const received: Buffer[] = [];
    let peerSawEnd = false;
    const peer = connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => {
      peer.write([`GET ${target} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...ask, '', ''].join('\r\n'));
    });
    peer.on('data', (chunk: Buffer) => received.push(Buffer.from(chunk)));
    peer.on('end', () => {
      peerSawEnd = true;
    });
    onTestFinished(() => {
      peer.destroy();
      vi.useRealTimers();
    });

    await vi.waitUntil(() => hub.list()[0]?.connected === true && served !== undefined);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    access.removeWall(id);
    await hub.flush();

    while (!peerSawEnd) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    expect(Buffer.concat(received).toString('latin1')).toContain('HTTP/1.1 101 ');

    await vi.advanceTimersByTimeAsync(lastWordMs - 1);
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(served?.destroyed).toBe(false);
    expect(await countConnections(server)).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    for (let turn = 0; turn < 5 && (await countConnections(server)) > 0; turn += 1) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    expect(served?.destroyed).toBe(true);
    expect(await countConnections(server)).toBe(0);
  });

  it('destroys a pairing upgraded socket at lastWordMs after K when the peer reads K and keeps its sending half open', async () => {
    const countConnections = (srv: Server): Promise<number> =>
      new Promise((resolveCount, rejectCount) => {
        srv.getConnections((err, count) => {
          if (err) rejectCount(err);
          else resolveCount(count);
        });
      });

    const pairAccess = new Access({
      file: '/data/pair-access.json',
      codeFile: '/data/pair-code.txt',
      disk: new CrashDisk(),
    });
    const activeKeys = new Map<string, string>();
    const waitingKeys = new Map<string, string>();
    const numbers = new NumberBook({ now: () => Date.now() });
    const issueSpy = vi.spyOn(numbers, 'issue');
    const pairHub = new WallHub({
      access: pairAccess,
      timezone: () => 'America/Chicago',
      pairByNumber: true,
      numbers,
      keys: {
        get: (wallId) => activeKeys.get(wallId),
        set: (wallId, key) => {
          waitingKeys.delete(wallId);
          if (key === undefined) activeKeys.delete(wallId);
          else activeKeys.set(wallId, key);
        },
        waiting: (wallId) => waitingKeys.get(wallId),
        hold: (wallId, key) => {
          waitingKeys.set(wallId, key);
        },
      },
    });
    const pairHost = 'home.example.test';
    const pairServer = createWallServer({
      hub: pairHub,
      firmware: new FirmwareStore(folder),
      allowedHosts: [pairHost],
    });
    await new Promise<void>((resolveListen) => pairServer.listen(0, '127.0.0.1', resolveListen));
    const pairPort = (pairServer.address() as AddressInfo).port;

    let served: Socket | undefined;
    pairServer.once('upgrade', (req) => {
      served = req.socket;
    });

    let guestLink: PictureLink | undefined;
    const realConnect = pairHub.connect.bind(pairHub);
    const connectSpy = vi.spyOn(pairHub, 'connect').mockImplementation((...args) => {
      const created = realConnect(...args);
      guestLink = created;
      return created;
    });
    onTestFinished(() => connectSpy.mockRestore());

    const received: Buffer[] = [];
    let peerSawEnd = false;
    const peer = connect({ port: pairPort, host: '127.0.0.1', allowHalfOpen: true }, () => {
      peer.write(
        [
          `GET /wall?id=${id}&v=0.6.0&rssi=-60&heap=40000&starts=&caps=${caps} HTTP/1.1`,
          `Host: ${pairHost}`,
          ...ask,
          '',
          '',
        ].join('\r\n'),
      );
    });
    peer.on('data', (chunk: Buffer) => received.push(Buffer.from(chunk)));
    peer.on('end', () => {
      peerSawEnd = true;
    });
    onTestFinished(async () => {
      peer.destroy();
      vi.useRealTimers();
      pairHub.stop();
      pairServer.closeAllConnections();
      await new Promise<void>((resolveClose) => pairServer.close(() => resolveClose()));
    });

    await vi.waitUntil(() => pairHub.waiting.numbered === 1 && served !== undefined);
    const issuedNumber = String(issueSpy.mock.results.at(-1)?.value ?? '');
    expect(issuedNumber).toMatch(/^\d{6}$/);

    expect(guestLink).toBeDefined();
    const realLinkFinish = guestLink!.finish.bind(guestLink!);
    let finishPromise: Promise<void> | undefined;
    const finishSpy = vi.spyOn(guestLink!, 'finish').mockImplementation(() => {
      const result = realLinkFinish();
      finishPromise = result;
      return result;
    });
    onTestFinished(() => finishSpy.mockRestore());

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(pairHub.pair(issuedNumber, 'Hall', false)).toEqual({ state: 'sent', id });
    expect(finishPromise).toBeDefined();
    await finishPromise;

    while (!peerSawEnd) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    const rawStream = Buffer.concat(received);
    expect(rawStream.toString('latin1')).toContain('HTTP/1.1 101 ');
    const expectedKey = Buffer.from(waitingKeys.get(id) ?? '', 'hex');
    expect(expectedKey).toHaveLength(32);
    expect(rawStream.includes(expectedKey)).toBe(true);

    await vi.advanceTimersByTimeAsync(lastWordMs - 1);
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    expect(served?.destroyed).toBe(false);
    expect(await countConnections(pairServer)).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    for (let turn = 0; turn < 5 && (await countConnections(pairServer)) > 0; turn += 1) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    expect(served?.destroyed).toBe(true);
    expect(await countConnections(pairServer)).toBe(0);
  });
});
