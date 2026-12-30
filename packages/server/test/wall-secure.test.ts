import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { type AddressInfo, connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { FirmwareStore, minFirmwareOfferBytes } from '../src/firmware.ts';
import { WallHub } from '../src/hub.ts';
import { buttonStep } from '../src/deck.ts';
import { type RunningServer, startServer } from '../src/index.ts';
import { newWallKey, sessionKeys, signTarget } from '../src/wall-auth.ts';
import { Vault } from '../src/vault.ts';
import { createWallServer } from '../src/wall-server.ts';
import {
  applyDisplayUpdate,
  applySettingsSnapshot,
  emptySettingsSnapshot,
  observeServerState,
} from '../../dashboard/src/revision.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { type Feed, rawGet, SimWall } from './support/sim-wall.ts';

const id = '0a1b2c';
const caps = 'rle,state,btn,hmac';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitDisconnected = (targetHub: WallHub) =>
  vi.waitFor(() => expect(targetHub.list().every((entry) => !entry.connected)).toBe(true), {
    timeout: 5_000,
  });
let nextLightMarker = 31;
async function syncApprovedFeed(targetHub: WallHub, feed: Feed): Promise<number> {
  const marker = nextLightMarker;
  nextLightMarker = nextLightMarker >= 69 ? 31 : nextLightMarker + 1;
  const before = feed.of('L').filter((body) => body[0] === marker).length;
  targetHub.setLight({ on: true, brightness: marker, alert: false });
  await feed.until(() => feed.of('L').filter((body) => body[0] === marker).length > before);
  return marker;
}

function image(fill: number): Buffer {
  const bytes = Buffer.alloc(minFirmwareOfferBytes, fill);
  bytes[0] = 0xe9;
  return bytes;
}

function putFirmware(folder: string, version: string, bytes: Buffer): void {
  writeFileSync(join(folder, 'VERSION'), `${version}\n`);
  writeFileSync(join(folder, 'firmware.bin'), bytes);
}

describe('the wall server and a wall with a key', () => {
  let folder: string;
  let access: Access;
  let firmware: FirmwareStore;
  let hub: WallHub;
  let server: Server;
  let port: number;
  let book: Map<string, string>;
  let wall: SimWall;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-key-'));
    access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
    firmware = new FirmwareStore(folder);
    book = new Map();
    hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => firmware.current(),
      keys: {
        get: (wallId) => book.get(wallId),
        set: (wallId, key) => {
          if (key === undefined) book.delete(wallId);
          else book.set(wallId, key);
        },
      },
    });
    hub.start();
    server = createWallServer({ hub, firmware });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    wall = new SimWall(port, id, '0.2.0');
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

  it('gives a challenge only for a wall that has a key, as plain HTTP/1.0', async () => {
    expect((await rawGet(port, `/challenge?id=${id}`)).status).toBe(404);
    expect((await rawGet(port, '/challenge?id=nothex')).status).toBe(404);
    await enrol();
    const reply = await rawGet(port, `/challenge?id=${id}`);
    expect(reply.status).toBe(200);
    expect(reply.body.toString('latin1')).toMatch(/^[0-9a-f]{32}$/);
    expect(reply.headers).toMatchObject({
      'content-length': '32',
      connection: 'close',
      'cache-control': 'no-store',
    });
    expect(reply.headers['transfer-encoding']).toBeUndefined();
    expect((await rawGet(port, '/challenge?id=ffffff')).status).toBe(404);
  });

  it('keeps its guards on the new paths', async () => {
    await enrol();
    for (const path of [`/challenge?id=${id}`, `/button?id=${id}&e=1`]) {
      expect((await rawGet(port, path, ['X-Forwarded-For: 203.0.113.1'])).status).toBe(403);
      expect((await rawGet(port, path, ['Origin: http://evil.example'])).status).toBe(403);
    }
  });

  it('streams to a wall that signed, starting with its own proof, without chunks', async () => {
    await enrol();
    const feed = await wall.open(caps);
    await feed.until(() => feed.heard.length >= 4);
    expect(feed.status).toBe(200);
    expect(feed.headers['transfer-encoding']).toBeUndefined();
    expect(feed.headers['connection']).toBe('close');
    expect(feed.heard[0]?.kind).toBe('A');
    expect(feed.heard[0]?.body.equals(wall.proof ?? Buffer.alloc(0))).toBe(true);
    expect(hub.list()[0]).toMatchObject({ secured: true, approved: true, version: '0.2.0', signal: -61 });
    expect(feed.target).toContain('&sig=');
    hub.show(Buffer.alloc(128 * 64 * 2, 0x21));
    await feed.until(() => feed.of('F').length + feed.of('R').length >= 1 && feed.tags?.waiting === false);
    expect(feed.tags).toMatchObject({ wrong: 0, waiting: false });
    expect(feed.tags?.tagged).toBe(feed.heard.length - 1);
    expect(feed.of('M')).toEqual([]);
  });

  it('sends no tags on a stream that was not signed', async () => {
    access.approveWall(id, 'Office', '127.0.0.1');
    hub.show(Buffer.alloc(128 * 64 * 2, 0x21));
    const feed = await wall.open(undefined);
    await feed.until(() => feed.of('F').length === 1);
    expect(feed.tags).toBeUndefined();
    expect(feed.of('M')).toEqual([]);
    expect(feed.of('A')).toEqual([]);
  });

  it('ends a stream that fails after it began, and keeps running', async () => {
    access.approveWall(id, 'Office', '127.0.0.1');
    const connect = vi.spyOn(hub, 'connect').mockImplementation((_, pipe) => {
      pipe.write(Buffer.from([0x4c, 1, 0, 50]));
      throw new Error('no settings');
    });
    const closed = await new Promise<boolean>((resolve) => {
      const socket = tcpConnect(port, '127.0.0.1', () => {
        socket.write(`GET /wall?id=${id}&v=0.2.0 HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      });
      socket.on('error', () => undefined);
      socket.on('data', () => undefined);
      socket.on('close', () => resolve(true));
    });
    expect(closed).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    connect.mockRestore();
    expect((await rawGet(port, '/healthz')).status).toBe(200);
    const next = await wall.open(undefined);
    await next.until(() => next.heard.length >= 2);
    expect(hub.list()[0]).toMatchObject({ connected: true });
  });

  it('answers 500 and keeps running when a request fails inside the server', async () => {
    await enrol();
    const feed = await wall.open(caps);
    await feed.until(() => feed.heard.length >= 2);
    const report = vi.spyOn(hub, 'report').mockImplementation(() => {
      throw new Error('disk full');
    });
    const failed = await wall.get(`/alive?id=${id}&rssi=-50&heap=1`);
    expect(failed.status).toBe(500);
    expect(failed.headers).toMatchObject({ connection: 'close' });
    expect(failed.headers['transfer-encoding']).toBeUndefined();
    report.mockRestore();
    expect((await rawGet(port, '/healthz')).status).toBe(200);
    expect((await wall.get(`/alive?id=${id}&rssi=-50&heap=1`)).status).toBe(200);
  });

  it('answers 401 to a wrong signature, a used one, and one from a key the server does not have', async () => {
    await enrol();
    const good = await wall.target(caps);
    const bad = `${good.slice(0, -1)}${good.endsWith('0') ? '1' : '0'}`;
    const refused = await wall.open(caps, bad);
    expect(refused.status).toBe(401);
    expect(refused.headers).toMatchObject({ connection: 'close', 'content-length': '12' });
    await refused.close();
    const first = await wall.open(caps, good);
    expect(first.status).toBe(200);
    await first.close();
    expect((await wall.open(caps, good)).status).toBe(401);
    const other = new SimWall(port, 'ffffff', '0.2.0');
    const forged = signTarget(
      Buffer.from(newWallKey(), 'hex'),
      `/wall?id=ffffff&v=0.2.0&n=${'0'.repeat(32)}&wn=${'0'.repeat(16)}`,
    );
    expect((await other.open(caps, forged)).status).toBe(401);
    other.drop();
    expect(hub.list().map((known) => known.id)).toEqual([id]);
  });

  it('lets a wall with a key in at an address it names only when that is the address it reached', async () => {
    await enrol();
    wall.at = `127.0.0.1:${port}`;
    const direct = await wall.open(caps);
    expect(direct.status).toBe(200);
    await direct.close();
    for (const elsewhere of [`192.168.7.99:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', '']) {
      wall.at = elsewhere;
      const relayed = await wall.open(caps);
      expect(relayed.status).toBe(401);
      expect(relayed.headers).toMatchObject({ connection: 'close', 'content-length': '12' });
      await relayed.close();
    }
    wall.at = undefined;
    const plain = await wall.open(caps);
    expect(plain.status).toBe(200);
    await plain.close();
    const unsigned = new SimWall(port, 'ffffff', '0.2.0');
    access.approveWall('ffffff', 'Hall', null);
    const open = await unsigned.open(caps, '/wall?id=ffffff&v=0.2.0&caps=rle,state&at=192.168.7.99:1');
    expect(open.status).toBe(200);
    unsigned.drop();
  });

  it('takes reports and button presses only with the signature of the connection', async () => {
    await enrol();
    const pressed: number[] = [];
    hub.on('button', (_, presses) => pressed.push(presses));
    const feed = await wall.open(caps);
    await feed.until(() => feed.heard.length > 0);
    const alive = `/alive?id=${id}&rssi=-72&heap=30000&low=21000&blk=18000&ch=11&rc=3&dr=200&up=86400`;
    expect((await rawGet(port, alive)).status).toBe(401);
    expect(hub.list()[0]).toMatchObject({ signal: -61, channel: null });
    const signedAlive = wall.sign(alive);
    expect((await rawGet(port, signedAlive)).status).toBe(200);
    expect(hub.list()[0]).toMatchObject({
      signal: -72,
      heap: 30_000,
      lowestHeap: 21_000,
      largestBlock: 18_000,
      channel: 11,
      rejoins: 3,
      dropReason: 200,
      uptime: 86_400,
    });
    expect((await rawGet(port, signedAlive)).status).toBe(401);
    expect((await rawGet(port, `/button?id=${id}&e=1`)).status).toBe(401);
    expect((await wall.get(`/button?id=${id}&e=2`)).status).toBe(200);
    expect((await wall.get(`/button?id=${id}&e=3`)).status).toBe(400);
    expect((await wall.get(`/button?id=${id}&e=1`)).status).toBe(200);
    const replayed = wall.sign(`/button?id=${id}&e=1`);
    expect((await rawGet(port, replayed)).status).toBe(200);
    expect((await rawGet(port, replayed)).status).toBe(401);
    expect((await rawGet(port, replayed.replace('/button', '/alive'))).status).toBe(401);
    expect(pressed).toEqual([2, 1, 1]);
  });

  it('hands the theme to a signed request while the wall is connected, and to no other one', async () => {
    const body = Buffer.alloc(300_000, 0x5a);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const film = { id: sha256.slice(0, 8), sha256, body };
    const path = `/film?id=${id}&f=${film.id}`;
    hub.setFilm(film);
    await enrol();
    const feed = await wall.open(`${caps},card,film&film=`);
    await feed.until(() => feed.of('N').length === 1);
    const signed = wall.sign(path);
    const reply = await rawGet(port, signed);
    expect(reply.status).toBe(200);
    expect(reply.headers).toMatchObject({ 'content-length': '300000', connection: 'close' });
    expect(reply.headers['transfer-encoding']).toBeUndefined();
    expect(reply.body.equals(body)).toBe(true);
    for (const wrong of [signed, path, `${wall.sign(path).slice(0, -64)}${'0'.repeat(64)}`]) {
      expect((await rawGet(port, wrong)).status).toBe(401);
    }
    expect((await rawGet(port, wall.sign(`/film?id=${id}&f=00000000`))).status).toBe(404);
    expect((await rawGet(port, wall.sign(path), ['X-Forwarded-For: 203.0.113.1'])).status).toBe(403);
    expect((await rawGet(port, wall.sign(path), ['Origin: http://evil.example'])).status).toBe(403);
    await wall.get(`/alive?id=${id}&slow=40&film=${film.id}`);
    expect(hub.list()[0]).toMatchObject({ theme: 'stored', slowest: 40 });
    await wall.get(`/alive?id=${id}&film=${film.id},${film.id},${film.id}`);
    expect(hub.list()[0]).toMatchObject({ theme: 'stored' });
    await wall.get(`/alive?id=${id}&film=`);
    expect(hub.list()[0]).toMatchObject({ theme: 'streamed' });
    const late = wall.sign(path);
    await feed.close();
    await waitDisconnected(hub);
    expect((await rawGet(port, late)).status).toBe(404);
  });

  it('serves firmware to a signed request after the stream closed, and to no unsigned one', async () => {
    const bytes = image(0x44);
    putFirmware(folder, '0.3.0', bytes);
    await enrol();
    access.changeWall(id, { update: '0.3.0' });
    const feed = await wall.open(caps);
    await feed.until(() => wall.unsealed(feed).length === 1);
    expect(feed.of('U')).toEqual([]);
    expect(wall.unsealed(feed)[0]?.body.toString('latin1')).toMatch(/^0\.3\.0 [0-9a-f]{64} 100001$/);
    const path = wall.sign(`/firmware.bin?id=${id}`);
    await feed.close();
    await waitDisconnected(hub);
    expect((await rawGet(port, '/firmware.bin')).status).toBe(403);
    expect((await rawGet(port, `/firmware.bin?id=${id}`)).status).toBe(403);
    const reply = await rawGet(port, path);
    expect(reply.status).toBe(200);
    expect(reply.headers).toMatchObject({ 'content-length': String(bytes.length), connection: 'close' });
    expect(reply.headers['transfer-encoding']).toBeUndefined();
    expect(reply.body.equals(bytes)).toBe(true);
    expect((await rawGet(port, path)).status).toBe(401);
    expect((await rawGet(port, `${path.slice(0, -64)}${'0'.repeat(64)}`)).status).toBe(401);
  });

  it('serves no firmware to a signed request once the owner took the update back', async () => {
    putFirmware(folder, '0.3.0', image(0x44));
    await enrol();
    access.changeWall(id, { update: '0.3.0' });
    const feed = await wall.open(caps);
    await feed.until(() => wall.unsealed(feed).length === 1);
    access.changeWall(id, { update: null });
    expect((await rawGet(port, wall.sign(`/firmware.bin?id=${id}`))).status).toBe(403);
    await feed.close();
    await waitDisconnected(hub);
    expect((await rawGet(port, wall.sign(`/firmware.bin?id=${id}`))).status).toBe(403);
    access.changeWall(id, { update: '0.3.0' });
    expect((await rawGet(port, wall.sign(`/firmware.bin?id=${id}`))).status).toBe(403);
  });

  it('leaves a wall without a key exactly as before: unsigned stream, reports by address, firmware by address', async () => {
    const bytes = image(0x55);
    putFirmware(folder, '0.2.0', bytes);
    access.approveWall(id, 'Office', '127.0.0.1');
    access.changeWall(id, { update: '0.2.0' });
    const old = new SimWall(port, id, '0.1.7');
    const feed = await old.open();
    await feed.until(() => feed.of('U').length === 1);
    expect(new Set(feed.heard.map(({ kind }) => kind))).toEqual(new Set(['T', 'L', 'U']));
    expect((await rawGet(port, `/alive?id=${id}&rssi=-80&heap=20000&low=15000`)).status).toBe(200);
    expect(hub.list()[0]).toMatchObject({ signal: -80, lowestHeap: 15_000, secured: false, caps: [] });
    await feed.close();
    await waitDisconnected(hub);
    const reply = await rawGet(port, '/firmware.bin');
    expect(reply.status).toBe(200);
    expect(reply.body.equals(bytes)).toBe(true);
    expect((await rawGet(port, `/button?id=${id}&e=1`)).status).toBe(401);
    expect(book.size).toBe(0);
  });
});

describe('a wall from 0.1.7 to a key and beyond, on a whole server', () => {
  let root: string;
  let dataDir: string;
  let pluginsDir: string;
  let running: RunningServer | undefined;
  let clock: number | undefined;

  const start = () =>
    startServer({
      dataDir,
      pluginsDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
      now: () => clock ?? Date.now(),
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flightdeck-life-'));
    dataDir = join(root, 'data');
    pluginsDir = join(root, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
  });

  afterEach(async () => {
    await running?.close();
    running = undefined;
    clock = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('updates over the old way, gets its key after the trial, and then signs everything', async () => {
    running = await start();
    const { deck } = running;
    const wall = new SimWall(running.wallPort, id, '0.1.7');
    const secrets = () => readFileSync(join(dataDir, 'secrets.json'), 'utf8');
    const told = () =>
      [
        JSON.stringify(deck.hub.list()),
        JSON.stringify(deck.logs(500)),
        readFileSync(join(dataDir, 'access.json'), 'utf8'),
      ].join('\n');

    const legacy = await wall.open();
    await legacy.until(() => legacy.of('F').length === 1);
    deck.approveWall(id, 'Office');
    putFirmware(deck.folder.firmware, '0.2.0', image(0x21));
    await deck.updateWall(id, { update: '0.2.0' });
    await legacy.until(() => legacy.of('U').length === 1);
    expect(new Set(legacy.heard.map(({ kind }) => kind))).toEqual(new Set(['T', 'L', 'F', 'U']));
    await legacy.close();
    await waitDisconnected(deck.hub);
    expect((await rawGet(running.wallPort, '/firmware.bin')).body.equals(image(0x21))).toBe(true);

    wall.version = '0.2.0';
    const trial = await wall.open('rle,state');
    await trial.until(() => trial.of('C').length === 1 && trial.of('T').length === 1);
    await syncApprovedFeed(deck.hub, trial);
    expect(trial.of('K')).toEqual([]);
    expect(trial.of('U')).toEqual([]);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, secured: false, caps: ['rle', 'state'] });
    await trial.close();

    const stays = await wall.open(caps);
    await stays.until(() => stays.of('K').length === 1);
    wall.key = stays.of('K')[0];
    await stays.close();
    const key = wall.key?.toString('hex') ?? '';
    expect(JSON.parse(secrets())).toEqual({ '@walls': { [id]: key } });
    expect(told()).not.toContain(key);

    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    expect(signed.heard[0]?.body.equals(wall.proof ?? Buffer.alloc(0))).toBe(true);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, secured: true, version: '0.2.0' });
    expect(deck.access.wall(id)).toMatchObject({ secured: true, address: '127.0.0.1' });

    expect(deck.vault.settings.display.on).toBe(true);
    clock = Date.now();
    expect((await wall.get(`/button?id=${id}&e=2`)).status).toBe(200);
    await signed.until(() => !deck.vault.settings.display.on);
    clock += 299;
    expect((await wall.get(`/button?id=${id}&e=1`)).status).toBe(200);
    await pause(60);
    expect(deck.vault.settings.display.on).toBe(false);
    await vi.waitFor(() => expect(deck.state().display.on).toBe(false), { timeout: 5_000, interval: 10 });
    expect(deck.state().display.on).toBe(false);
    clock += 1;
    expect((await wall.get(`/button?id=${id}&e=1`)).status).toBe(200);
    await signed.until(() => deck.vault.settings.display.on);
    clock = undefined;
    expect(JSON.parse(secrets())).toEqual({ '@walls': { [id]: key } });

    putFirmware(deck.folder.firmware, '0.3.0', image(0x31));
    await deck.updateWall(id, { update: '0.3.0' });
    await signed.until(() => wall.unsealed(signed).length === 1);
    expect(signed.of('U')).toEqual([]);
    const fetch = wall.sign(`/firmware.bin?id=${id}`);
    await signed.close();
    await waitDisconnected(deck.hub);
    expect((await rawGet(running.wallPort, '/firmware.bin')).status).toBe(403);
    expect((await rawGet(running.wallPort, fetch)).body.equals(image(0x31))).toBe(true);
    expect((await rawGet(running.wallPort, fetch)).status).toBe(401);

    wall.version = '0.3.0';
    const nextTrial = await wall.open(caps);
    await nextTrial.until(() => nextTrial.heard.length > 0);
    expect(nextTrial.heard[0]?.kind).toBe('A');
    expect(wall.unsealed(nextTrial)).toEqual([]);
    await nextTrial.close();

    wall.version = '0.2.0';
    const rolledBack = await wall.open(caps);
    await rolledBack.until(() => wall.unsealed(rolledBack).length === 1);
    expect(rolledBack.heard[0]?.kind).toBe('A');
    await rolledBack.close();

    const withoutKey = new SimWall(running.wallPort, id, '0.1.7');
    const downgraded = await withoutKey.open();
    await downgraded.until(() => downgraded.of('F').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, moved: true });
    expect(downgraded.of('U')).toEqual([]);
    await downgraded.close();
    expect(told()).not.toContain(key);

    await running.close();
    running = await start();
    const again = new SimWall(running.wallPort, id, '0.2.0');
    again.key = wall.key;
    const afterRestart = await again.open(caps);
    await afterRestart.until(() => afterRestart.heard.length > 0);
    expect(afterRestart.heard[0]?.body.equals(again.proof ?? Buffer.alloc(0))).toBe(true);
    expect(running.deck.hub.list()[0]).toMatchObject({ approved: true, secured: true });

    await running.deck.removeWall(id);
    await afterRestart.until(() => afterRestart.ended);
    expect(again.unsealed(afterRestart).at(-1)).toEqual({ kind: 'K', body: Buffer.alloc(0) });
    expect(JSON.parse(secrets())).toEqual({});
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(404);
  }, 30_000);

  it('gives a wall that lost its key a new one only after the owner approved it again', async () => {
    running = await start();
    const { deck } = running;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    const old = wall.key?.toString('hex');
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    deck.approveWall(id, 'Den');
    expect(deck.access.wall(id)).toMatchObject({ name: 'Den', secured: true });
    await syncApprovedFeed(deck.hub, signed);
    expect(signed.ended).toBe(false);
    await signed.close();
    await waitDisconnected(deck.hub);

    wall.key = undefined;
    const erased = await wall.open(caps);
    await erased.until(() => erased.of('C').length === 1);
    await pause(50);
    expect(erased.of('K')).toEqual([]);
    expect(erased.of('C')[0]?.readUInt8(0)).toBe(4);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, moved: true });
    deck.approveWall(id, 'Den');
    await erased.until(() => erased.of('K').length === 1);
    const fresh = erased.of('K')[0]?.toString('hex');
    expect(fresh).not.toBe(old);
    expect(JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8'))).toEqual({
      '@walls': { [id]: fresh },
    });
    await erased.close();
  }, 30_000);

  it('keeps the record and the key of a wall when the owner dismisses a connection that came without that key, and still removes the wall when asked to', async () => {
    running = await start();
    const { deck } = running;
    const keys = () => JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as unknown;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    await signed.close();
    await waitDisconnected(deck.hub);
    const held = keys();

    const copy = new SimWall(running.wallPort, id, '0.1.7');
    const unsigned = await copy.open();
    await unsigned.until(() => unsigned.of('F').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, lostKey: true });
    deck.dismissWall(id);
    await unsigned.until(() => unsigned.ended);
    expect(deck.access.wall(id)).toMatchObject({ name: 'Office', secured: true });
    expect(keys()).toEqual(held);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, connected: false, lostKey: false });

    const back = await wall.open(caps);
    await back.until(() => back.heard.length > 0);
    expect(back.heard[0]?.body.equals(wall.proof ?? Buffer.alloc(0))).toBe(true);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, secured: true, connected: true });
    deck.dismissWall(id);
    await syncApprovedFeed(deck.hub, back);
    expect(back.ended).toBe(false);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, secured: true, connected: true });
    await back.close();
    await waitDisconnected(deck.hub);
    const waiting = await copy.open();
    await waiting.until(() => waiting.of('F').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, lostKey: true });
    await deck.removeWall(id);
    await waiting.until(() => waiting.ended);
    expect(deck.access.wall(id)).toBeUndefined();
    expect(keys()).toEqual({});
  }, 30_000);

  it('gives a wall that is approved afresh no key that an unfinished removal left behind', async () => {
    running = await start();
    const { deck, wallPort } = running;
    const read = () =>
      JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as Record<string, unknown>;
    const keys = () => read()['@walls'] ?? {};
    const wall = new SimWall(wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    const old = wall.key?.toString('hex');
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    expect(keys()).toEqual({ [id]: old });

    mkdirSync(join(dataDir, 'access.json.new'));
    await expect(deck.removeWall(id)).rejects.toThrow();
    rmSync(join(dataDir, 'access.json.new'), { recursive: true });
    await signed.until(() => signed.ended);
    expect(deck.access.wall(id)).toBeUndefined();
    expect(keys()).toEqual({ [id]: old });
    expect((await rawGet(wallPort, `/challenge?id=${id}`)).status).toBe(404);

    const legacy = new SimWall(wallPort, id, '0.1.7');
    const plain = await legacy.open();
    await plain.until(() => plain.of('F').length === 1);
    deck.approveWall(id, 'Office');
    expect(keys()).toEqual({});
    expect(deck.access.wall(id)).toMatchObject({ secured: false });
    expect((await rawGet(wallPort, `/challenge?id=${id}`)).status).toBe(404);
    await plain.until(() => plain.of('F').length === 2);
    expect(deck.hub.list()[0]).toMatchObject({
      approved: true,
      secured: false,
      connected: true,
      lostKey: false,
    });
    await plain.close();
  }, 30_000);

  it('holds no key for a wall after secrets.json was lost, and gives a new one only when the owner approves the wall again', async () => {
    running = await start();
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    running.deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    const old = wall.key?.toString('hex');
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    await signed.close();
    await running.close();

    rmSync(join(dataDir, 'secrets.json'));
    running = await start();
    const { deck } = running;
    expect(deck.access.wall(id)).toMatchObject({ secured: true });
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(404);
    const reset = new SimWall(running.wallPort, id, '0.2.0');
    const unsigned = await reset.open(caps);
    await unsigned.until(() => unsigned.of('C').length === 1);
    await pause(50);
    expect(unsigned.of('K')).toEqual([]);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, lostKey: true });
    deck.approveWall(id, 'Office');
    await unsigned.until(() => unsigned.of('K').length === 1);
    const fresh = unsigned.of('K')[0]?.toString('hex');
    expect(fresh).not.toBe(old);
    expect(JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8'))).toEqual({
      '@walls': { [id]: fresh },
    });
    await unsigned.close();
  }, 30_000);

  it('keeps the key it just gave when the owner approves the same wall again, before and after the wall went away', async () => {
    running = await start();
    const { deck } = running;
    const keys = () => JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as unknown;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    const given = { '@walls': { [id]: wall.key?.toString('hex') } };
    expect(keys()).toEqual(given);
    deck.approveWall(id, 'Office');
    await syncApprovedFeed(deck.hub, first);
    expect(first.of('K')).toHaveLength(1);
    expect(keys()).toEqual(given);
    await first.close();
    await waitDisconnected(deck.hub);
    deck.approveWall(id, 'Office');
    expect(keys()).toEqual(given);
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(200);
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, secured: true, lostKey: false });
    await signed.close();
  }, 30_000);

  it('drops a key that was given but never used when the owner approves the wall at another address', async () => {
    running = await start();
    const { deck } = running;
    const keys = () => JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as unknown;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    expect(keys()).toEqual({ '@walls': { [id]: wall.key?.toString('hex') } });
    deck.approveWall(id, 'Office', '192.168.7.99');
    expect(keys()).toEqual({});
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(404);
    await first.until(() => first.ended);
    deck.approveWall(id, 'Office', '127.0.0.1');
    wall.key = undefined;
    const again = await wall.open(caps);
    await again.until(() => again.of('K').length === 1);
    expect(again.of('K')[0]?.equals(first.of('K')[0] ?? Buffer.alloc(0))).toBe(false);
    await again.close();
  }, 30_000);

  it('gives no key to whoever sits at the old address when the owner approves a wall that lost its key at another address', async () => {
    running = await start();
    const { deck } = running;
    const keys = () => JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as unknown;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    await signed.close();
    await waitDisconnected(deck.hub);
    expect(deck.access.wall(id)).toMatchObject({ secured: true, address: '127.0.0.1' });

    const stranger = new SimWall(running.wallPort, id, '0.2.0');
    const waiting = await stranger.open(caps);
    await waiting.until(() => waiting.of('C').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, lostKey: true });
    putFirmware(deck.folder.firmware, '0.3.0', image(0x31));
    await deck.updateWall(id, { update: '0.3.0' });
    deck.approveWall(id, 'Office', '192.168.7.99');
    await pause(60);
    expect(waiting.of('K')).toEqual([]);
    expect(waiting.of('U')).toEqual([]);
    expect(deck.access.wall(id)).toMatchObject({ update: '0.3.0' });
    expect((await rawGet(running.wallPort, '/firmware.bin')).status).toBe(403);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, moved: true });
    expect(keys()).toEqual({});
    expect(deck.access.wall(id)).toMatchObject({ secured: false, address: '192.168.7.99' });
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(404);
  }, 30_000);

  it('gives no key while an update that the owner asked for is on offer, so that the update comes first', async () => {
    running = await start();
    const { deck } = running;
    deck.approveWall(id, 'Office', '127.0.0.1');
    putFirmware(deck.folder.firmware, '0.3.0', image(0x31));
    await deck.updateWall(id, { update: '0.3.0' });
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('U').length === 1);
    await syncApprovedFeed(deck.hub, first);
    expect(first.of('K')).toEqual([]);
    expect((await rawGet(running.wallPort, `/challenge?id=${id}`)).status).toBe(404);
    await first.close();
    await waitDisconnected(deck.hub);

    wall.version = '0.3.0';
    const updated = await wall.open(caps);
    await updated.until(() => updated.of('K').length === 1);
    expect(updated.of('U')).toEqual([]);
    await updated.close();
    await waitDisconnected(deck.hub);

    deck.approveWall(id, 'Office', '127.0.0.1');
    const other = new SimWall(running.wallPort, id, '0.2.0');
    await deck.updateWall(id, { update: '0.3.0' });
    const waits = await other.open(caps);
    await waits.until(() => waits.of('U').length === 1);
    await syncApprovedFeed(deck.hub, waits);
    expect(waits.of('K')).toEqual([]);
    await deck.updateWall(id, { update: null });
    await waits.until(() => waits.of('K').length === 1);
    await waits.close();
  }, 30_000);

  it('keeps an update that the owner asked for when the wall is approved again, so that firmware which cannot use its key can be replaced', async () => {
    running = await start();
    const { deck } = running;
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const first = await wall.open(caps);
    await first.until(() => first.of('F').length + first.of('R').length === 1);
    deck.approveWall(id, 'Office');
    await first.until(() => first.of('K').length === 1);
    wall.key = first.of('K')[0];
    await first.close();
    const signed = await wall.open(caps);
    await signed.until(() => signed.heard.length > 0);
    putFirmware(deck.folder.firmware, '0.3.0', image(0x31));
    await deck.updateWall(id, { update: '0.3.0' });
    await signed.until(() => wall.unsealed(signed).length === 1);
    await signed.close();
    await waitDisconnected(deck.hub);

    wall.key = undefined;
    const paired = await wall.open(caps);
    await paired.until(() => paired.of('C').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, lostKey: true, update: '0.3.0' });
    deck.approveWall(id, 'Office');
    await paired.until(() => paired.of('U').length === 1);
    await syncApprovedFeed(deck.hub, paired);
    expect(paired.of('K')).toEqual([]);
    expect(deck.access.wall(id)).toMatchObject({ update: '0.3.0', secured: false });
    await paired.close();
    await waitDisconnected(deck.hub);
    expect((await rawGet(running.wallPort, '/firmware.bin')).body.equals(image(0x31))).toBe(true);

    wall.version = '0.3.0';
    const repaired = await wall.open(caps);
    await repaired.until(() => repaired.of('K').length === 1);
    await repaired.close();
  }, 30_000);

  it('sends a 0.1.7 wall nothing more when the owner approves it again, and drops the update it had asked for as before', async () => {
    running = await start();
    const { deck } = running;
    const wall = new SimWall(running.wallPort, id, '0.1.7');
    const legacy = await wall.open();
    await legacy.until(() => legacy.of('F').length === 1);
    deck.approveWall(id, 'Office');
    putFirmware(deck.folder.firmware, '0.2.0', image(0x21));
    await deck.updateWall(id, { update: '0.2.0' });
    await legacy.until(() => legacy.of('U').length === 1);
    const beforeCount = legacy.heard.length;
    const heard = legacy.heard.filter(({ kind }) => kind !== 'T' && kind !== 'F').length;
    deck.approveWall(id, 'Den');
    const marker = await syncApprovedFeed(deck.hub, legacy);
    const markerIndex = legacy.heard.findIndex(
      (message, index) => index >= beforeCount && message.kind === 'L' && message.body[0] === marker,
    );
    expect(markerIndex).toBeGreaterThanOrEqual(beforeCount);
    const throughMarker = legacy.heard.slice(0, markerIndex + 1);
    expect(throughMarker.filter(({ kind }) => kind === 'U')).toHaveLength(1);
    expect(throughMarker.filter(({ kind }) => kind !== 'T' && kind !== 'F')).toHaveLength(heard + 1);
    expect(new Set(throughMarker.map(({ kind }) => kind))).toEqual(new Set(['T', 'L', 'F', 'U']));
    expect(new Set(legacy.heard.map(({ kind }) => kind))).toEqual(new Set(['T', 'L', 'F', 'U']));
    expect(deck.access.wall(id)).toMatchObject({ name: 'Den', update: null });
    expect((await rawGet(running.wallPort, '/firmware.bin')).status).toBe(403);
    await legacy.close();
  }, 30_000);

  it('serves no firmware to the old address once a wall that was offered an update is approved somewhere else', async () => {
    running = await start();
    const { deck } = running;
    const wall = new SimWall(running.wallPort, id, '0.1.7');
    const legacy = await wall.open();
    await legacy.until(() => legacy.of('F').length === 1);
    deck.approveWall(id, 'Office');
    putFirmware(deck.folder.firmware, '0.2.0', image(0x21));
    await deck.updateWall(id, { update: '0.2.0' });
    await legacy.until(() => legacy.of('U').length === 1);
    await legacy.close();
    await waitDisconnected(deck.hub);
    deck.approveWall(id, 'Office', '192.168.7.99');
    expect(deck.hub.mayFetchFirmware('127.0.0.1')).toBe(false);
    expect((await rawGet(running.wallPort, '/firmware.bin')).status).toBe(403);
    await deck.updateWall(id, { update: '0.2.0' });
    expect(deck.hub.mayFetchFirmware('127.0.0.1')).toBe(false);
    expect((await rawGet(running.wallPort, '/firmware.bin')).status).toBe(403);
    expect(deck.hub.list()[0]).toMatchObject({ approved: false, moved: true });
  }, 30_000);

  it('gives no key to a wall approved for any address until the owner approves the address it connects from', async () => {
    running = await start();
    const { deck } = running;
    deck.approveWall(id, 'Office', null);
    const wall = new SimWall(running.wallPort, id, '0.2.0');
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('C').length === 1 && feed.of('T').length === 1);
    await syncApprovedFeed(deck.hub, feed);
    expect(feed.of('K')).toEqual([]);
    expect(deck.hub.list()[0]).toMatchObject({
      approved: true,
      secured: false,
      bound: false,
      connected: true,
    });
    deck.approveWall(id, 'Office', deck.hub.list()[0]?.address);
    await feed.until(() => feed.of('K').length === 1);
    expect(deck.hub.list()[0]).toMatchObject({ approved: true, bound: true });
    await feed.close();
  }, 30_000);

  it('tells the dashboard the new display settings and their revision when the button changes the power', async () => {
    running = await start();
    const { deck } = running;
    const told: { previous: string; revision: string; on: boolean }[] = [];
    deck.on('display', ({ previous, revision, display }) =>
      told.push({ previous, revision, on: display.on }),
    );
    const before = deck.vault.revision;
    deck.hub.emit('button', id, 2);
    await vi.waitFor(() => expect(told).toHaveLength(1), { timeout: 5_000 });
    expect(told[0]).toEqual({ previous: before, revision: deck.vault.revision, on: false });
    expect(told[0]?.revision).not.toBe(before);
    await deck.updateDisplay({ brightness: 35 }, told[0]?.revision);
    expect(told).toHaveLength(2);
    expect(told[1]?.previous).toBe(told[0]?.revision);
    expect(deck.vault.settings.display).toMatchObject({ on: false, brightness: 35 });
    await expect(deck.updateDisplay({ brightness: 40 }, before)).rejects.toThrow();
  }, 30_000);

  it('does not save the display as off when the button is pressed while an automation keeps it dark', async () => {
    running = await start();
    const { deck } = running;
    const dark = {
      id: 'night',
      name: 'Night',
      on: true,
      match: 'all' as const,
      when: [{ type: 'days' as const, days: [1, 2, 3, 4, 5, 6, 7] }],
      then: [{ type: 'power' as const, on: false }],
    };
    await deck.saveSettings({ automations: [dark] });
    await vi.waitFor(() => expect(deck.state().display.on).toBe(false), { timeout: 5_000 });
    expect(deck.vault.settings.display.on).toBe(true);
    const notes = () =>
      deck.logs(500).filter(({ message }) => message.startsWith('The wall button did nothing'));
    clock = Date.now();
    for (const presses of [2, 1] as const) {
      const noted = notes().length;
      deck.hub.emit('button', id, presses);
      await vi.waitFor(() => expect(notes()).toHaveLength(noted + 1), { timeout: 5_000 });
      clock += 350;
    }
    expect(deck.vault.settings.display.on).toBe(true);
    await deck.saveSettings({ automations: [] });
    await vi.waitFor(() => expect(deck.state().display.on).toBe(true), { timeout: 5_000 });
  }, 30_000);

  it('orders repeated display revisions and concurrent plugin saves monotonically on a real deck', async () => {
    const demoDir = join(pluginsDir, 'demo');
    mkdirSync(demoDir, { recursive: true });
    writeFileSync(
      join(demoDir, 'index.ts'),
      [
        "import { definePlugin, field, z } from '@flightdeck/sdk';",
        'export default definePlugin({',
        '  sdk: 1,',
        "  id: 'demo',",
        "  name: 'Demo',",
        "  summary: 'Integration check plugin.',",
        "  icon: 'clock',",
        "  category: 'tools',",
        '  network: [],',
        "  config: z.object({ label: field.text('Label', { fallback: 'Hi' }) }),",
        '  setup: () => undefined,',
        '});',
        '',
      ].join('\n'),
    );
    running = await start();
    const { deck } = running;
    await deck.updateDisplay({ brightness: 65 });

    type DeckSettings = ReturnType<typeof deck.settingsSnapshot>['settings'];
    const initial = applySettingsSnapshot(emptySettingsSnapshot<DeckSettings>(), deck.settingsSnapshot());
    const first = await deck.updateDisplay({ on: false });
    const second = await deck.updateDisplay({ on: true });
    expect(second.revision).toBe(first.previous);
    expect(first.version).toBe(initial.version + 1);
    expect(second.version).toBe(first.version + 1);
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(true);
    const afterFirstWs = applyDisplayUpdate(initial, first);
    const afterSecondWs = applyDisplayUpdate(afterFirstWs, second);
    expect(applyDisplayUpdate(afterSecondWs, first)).toBe(afterSecondWs);
    expect(afterSecondWs.settings?.display.on).toBe(true);
    expect(afterSecondWs.version).toBe(deck.vault.version);
    expect(afterSecondWs.revision).toBe(deck.vault.revision);

    const emitted: unknown[] = [];
    const onDisplay = (event: unknown) => emitted.push(event);
    deck.on('display', onDisplay);
    const noop = await deck.updateDisplay({ on: true });
    deck.off('display', onDisplay);
    expect(noop.changed).toBe(false);
    expect(noop.version).toBe(deck.vault.version);
    expect(emitted).toEqual([]);

    const beforeRace = applySettingsSnapshot(emptySettingsSnapshot<DeckSettings>(), deck.settingsSnapshot());
    const [pluginSaved, buttonChange] = await Promise.all([
      deck.savePluginConfig('demo', { on: true, config: { label: 'Race' } }),
      deck.updateDisplay({ on: false }),
    ]);
    expect(pluginSaved.version).toBe(beforeRace.version + 1);
    expect(buttonChange.version).toBe(pluginSaved.version + 1);
    expect(buttonChange.previous).toBe(pluginSaved.revision);
    expect(pluginSaved.settings.display.on).toBe(true);
    expect(pluginSaved.config).toEqual({ on: true, config: { label: 'Race' } });

    const pluginFirst = applyDisplayUpdate(applySettingsSnapshot(beforeRace, pluginSaved), buttonChange);
    const displayFirst = applySettingsSnapshot(applyDisplayUpdate(beforeRace, buttonChange), pluginSaved);
    const expected = {
      epoch: deck.vault.epoch,
      revision: deck.vault.revision,
      version: deck.vault.version,
      displayOn: false,
      plugin: { on: true, config: { label: 'Race' } },
      pending: [],
      syncNeeded: false,
    };
    for (const settled of [pluginFirst, displayFirst]) {
      expect({
        epoch: settled.epoch,
        revision: settled.revision,
        version: settled.version,
        displayOn: settled.settings?.display.on,
        plugin: settled.settings?.plugins['demo'],
        pending: settled.pending,
        syncNeeded: settled.syncNeeded,
      }).toEqual(expected);
    }

    const beforeRestart = pluginFirst;
    await running.close();
    running = await start();
    const restarted = running.deck;
    expect(restarted.vault.epoch).not.toBe(beforeRestart.epoch);
    expect(restarted.vault.version).toBe(0);
    expect(restarted.vault.revision).toBe(beforeRestart.revision);
    const sawRestart = observeServerState(beforeRestart, restarted.vault.epoch, restarted.vault.version);
    expect(sawRestart.syncNeeded).toBe(true);
    expect(applySettingsSnapshot(sawRestart, pluginSaved)).toBe(sawRestart);
    const resynced = applySettingsSnapshot(sawRestart, restarted.settingsSnapshot());
    const afterRestart = await restarted.updateDisplay({ on: true });
    expect(applyDisplayUpdate(resynced, afterRestart)).toMatchObject({
      epoch: restarted.vault.epoch,
      revision: afterRestart.revision,
      version: afterRestart.version,
      settings: { display: { on: true } },
      syncNeeded: false,
    });
  }, 30_000);
});

describe('canceled firmware offers under backpressure', () => {
  function messageKinds(chunks: readonly Uint8Array[]): string[] {
    const raw = Buffer.concat(chunks);
    const kinds: string[] = [];
    for (let at = 0; at + 3 <= raw.length;) {
      const kind = String.fromCharCode(raw[at] ?? 0);
      const length = raw.readUInt16LE(at + 1);
      kinds.push(kind);
      at += 3 + length;
    }
    return kinds;
  }

  function makeHub() {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-bp-'));
    const access = new Access({
      file: '/data/access.json',
      codeFile: '/data/code.txt',
      disk: new CrashDisk(),
    });
    const firmware = new FirmwareStore(folder);
    const book = new Map<string, string>();
    const hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => firmware.current(),
      keys: {
        get: (wallId) => book.get(wallId),
        set: (wallId, key) => {
          if (key === undefined) book.delete(wallId);
          else book.set(wallId, key);
        },
      },
    });
    putFirmware(folder, '0.3.0', image(0x52));
    return { folder, access, hub, book };
  }

  it('drops a queued legacy offer when re-approval cancels the update while the pipe is blocked', () => {
    const { folder, access, hub } = makeHub();
    try {
      access.approveWall(id, 'Office', '127.0.0.1');
      let blocked = true;
      const chunks: Buffer[] = [];
      const link = hub.connect(
        { id, address: '127.0.0.1', version: '0.1.7', signal: -50, heap: 100_000, starts: '1' },
        {
          write: (data) => {
            if (blocked) return false;
            chunks.push(Buffer.from(data));
            return true;
          },
          close: () => undefined,
        },
      );
      expect(link).toBeDefined();
      access.changeWall(id, { update: '0.3.0' });
      access.approveWall(id, 'Office', '127.0.0.1');
      blocked = false;
      link?.drained();
      expect(access.wall(id)?.update).toBeNull();
      expect(hub.expectedFirmware('127.0.0.1')).toBeUndefined();
      expect(messageKinds(chunks)).not.toContain('U');
    } finally {
      hub.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('drops a queued signed offer when the update is canceled while the pipe is blocked', () => {
    const { folder, access, hub, book } = makeHub();
    try {
      const rawKey = newWallKey();
      book.set(id, rawKey);
      access.approveWall(id, 'Office', '127.0.0.1', true);
      const keys = sessionKeys(Buffer.from(rawKey, 'hex'), id, 'a'.repeat(32), 'b'.repeat(16));
      let blocked = true;
      const chunks: Buffer[] = [];
      const link = hub.connect(
        {
          id,
          address: '127.0.0.1',
          version: '0.2.0',
          signal: -50,
          heap: 100_000,
          starts: '1',
          caps: ['rle', 'state', 'btn', 'hmac'],
          keys,
        },
        {
          write: (data) => {
            if (blocked) return false;
            chunks.push(Buffer.from(data));
            return true;
          },
          close: () => undefined,
        },
      );
      expect(link).toBeDefined();
      access.changeWall(id, { update: '0.3.0' });
      access.changeWall(id, { update: null });
      blocked = false;
      link?.drained();
      expect(hub.signedFirmware(id)).toBeUndefined();
      expect(messageKinds(chunks)).not.toContain('S');
    } finally {
      hub.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('sends no enrolment key on a home server when secrets folder sync and read-back both fail', async () => {
    const vaultFiles = {
      settings: '/data/settings.json',
      secrets: '/data/secrets.json',
      access: '/data/access.json',
      code: '/data/code.txt',
    };
    const disk = new CrashDisk();
    const vault = new Vault(vaultFiles, disk);
    const homeAccess = new Access({ file: vaultFiles.access, codeFile: vaultFiles.code, disk });
    const notes: string[] = [];
    const homeFolder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-enrol-'));
    const homeFirmware = new FirmwareStore(homeFolder);
    const homeHub = new WallHub({
      access: homeAccess,
      timezone: () => 'America/Chicago',
      firmware: () => homeFirmware.current(),
      note: (message) => notes.push(message),
      keys: {
        get: (wallId) => vault.wallKey(wallId),
        set: (wallId, key) => vault.setWallKey(wallId, key),
      },
    });
    homeHub.start();
    const homeServer = createWallServer({ hub: homeHub, firmware: homeFirmware });
    await new Promise<void>((resolve) => homeServer.listen(0, '127.0.0.1', resolve));
    const homePort = (homeServer.address() as AddressInfo).port;
    const homeWall = new SimWall(homePort, id, '0.2.0');

    const rename = disk.rename.bind(disk);
    const syncFolder = disk.syncFolder.bind(disk);
    const read = disk.read.bind(disk);
    let armed = false;
    let blind = false;
    disk.rename = (from, to) => {
      rename(from, to);
      if (to === vaultFiles.secrets) armed = true;
    };
    disk.syncFolder = (path) => {
      syncFolder(path);
      if (armed) {
        armed = false;
        blind = true;
        throw new Error('The folder could not be synced.');
      }
    };
    disk.read = (path) => {
      if (blind && path === vaultFiles.secrets) throw new Error('The file could not be read.');
      return read(path);
    };

    try {
      homeAccess.approveWall(id, 'Office', '127.0.0.1');
      const feed = await homeWall.open(caps);
      const expectedNote = 'The wall "Office" keeps its old way to connect: its key could not be saved.';
      await vi.waitFor(() => expect(notes).toContain(expectedNote), { timeout: 5_000 });
      homeHub.setLight({ on: true, brightness: 37, alert: false });
      await feed.until(() => feed.of('L').some((body) => body[0] === 37));
      expect(notes.filter((line) => line.includes('keeps its old way'))).toEqual([expectedNote]);
      expect(feed.of('K')).toEqual([]);
      expect(vault.wallKey(id)).toBeUndefined();
      expect(homeAccess.wall(id)?.secured).toBe(false);
      await feed.close();
    } finally {
      disk.rename = rename;
      disk.syncFolder = syncFolder;
      disk.read = read;
      homeWall.drop();
      homeHub.stop();
      homeServer.closeAllConnections();
      await new Promise<void>((resolve) => homeServer.close(() => resolve()));
      rmSync(homeFolder, { recursive: true, force: true });
    }

    const restarted = new Vault(vaultFiles, disk.restart('nothing'));
    expect(restarted.wallKey(id)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('what the button of the wall does to the display', () => {
  it('turns a display on that was saved as off, leaves one alone that an automation keeps dark, and otherwise skips or turns off', () => {
    const rows = [true, false].flatMap((saved) =>
      [true, false].flatMap((shown) =>
        ([1, 2] as const).map(
          (presses) =>
            `${String(saved)} ${String(shown)} ${String(presses)} ${buttonStep(saved, shown, presses)}`,
        ),
      ),
    );
    expect(rows).toEqual([
      'true true 1 skip',
      'true true 2 off',
      'true false 1 held',
      'true false 2 held',
      'false true 1 skip',
      'false true 2 held',
      'false false 1 on',
      'false false 2 on',
    ]);
  });
});
