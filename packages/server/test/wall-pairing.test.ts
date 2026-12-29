import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { FirmwareStore, minFirmwareOfferBytes } from '../src/firmware.ts';
import { WallHub } from '../src/hub.ts';
import { type RunningServer, startServer } from '../src/index.ts';
import { NumberBook } from '../src/numbers.ts';
import { Vault } from '../src/vault.ts';
import { createWallServer } from '../src/wall-server.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { type Feed, rawGet, SimWall } from './support/sim-wall.ts';

const id = '0a1b2c';
const name = 'k7m2q9xw4d.example.com';
const caps = 'rle,state,btn,hmac';
const files = {
  settings: '/data/settings.json',
  secrets: '/data/secrets.json',
  access: '/data/access.json',
  code: '/data/code.txt',
};
const pluginsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'plugins');

function image(fill: number): Buffer {
  const bytes = Buffer.alloc(minFirmwareOfferBytes, fill);
  bytes[0] = 0xe9;
  return bytes;
}

describe('the wall server, when walls are paired by number', () => {
  let folder: string;
  let access: Access;
  let vault: Vault;
  let firmware: FirmwareStore;
  let hub: WallHub;
  let server: Server;
  let port: number;
  let numbers: number[];
  const walls: SimWall[] = [];

  const newWall = (wallId = id): SimWall => {
    const wall = new SimWall(port, wallId, '0.6.0');
    wall.host = name;
    walls.push(wall);
    return wall;
  };
  const get = (path: string, headers: readonly string[] = []) => rawGet(port, path, headers, name);
  const shown = async (feed: Feed) => {
    await feed.until(() => feed.of('F').length + feed.of('R').length >= 1);
  };

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-number-'));
    const disk = new CrashDisk();
    access = new Access({ file: files.access, codeFile: files.code, disk });
    vault = new Vault(files, disk);
    firmware = new FirmwareStore(folder);
    numbers = [483_291, 111_111, 222_222, 333_333, 444_444, 555_555, 666_666, 777_777, 888_888];
    hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => firmware.current(),
      keys: {
        get: (wall) => vault.wallKey(wall),
        set: (wall, key) => vault.setWallKey(wall, key),
        waiting: (wall) => vault.waitingWallKey(wall),
        hold: (wall, key) => vault.setWallKey(wall, key, true),
      },
      pairByNumber: true,
      numbers: new NumberBook({ now: Date.now, draw: () => numbers.shift() ?? 0 }),
    });
    hub.start();
    server = createWallServer({ hub, firmware, allowedHosts: [name] });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const wall of walls.splice(0)) wall.drop();
    hub.stop();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(folder, { recursive: true, force: true });
  });

  it('answers only to its own name, not to an address', async () => {
    for (const path of ['/healthz', `/challenge?id=${id}`, `/wall?id=${id}&v=0.6.0&caps=${caps}`]) {
      expect((await rawGet(port, path)).status).toBe(403);
      expect((await rawGet(port, path, [], 'localhost')).status).toBe(403);
      expect((await rawGet(port, path, [], 'other.example.com')).status).toBe(403);
    }
    expect((await get('/healthz')).body.toString()).toBe('ok');
    expect((await rawGet(port, '/healthz', [], `${name.toUpperCase()}:443`)).status).toBe(200);
    const stranger = new SimWall(port, id, '0.6.0');
    stranger.single = true;
    walls.push(stranger);
    expect((await stranger.open(caps)).status).toBe(403);
  });

  it('pairs a wall from its number to its first signed connection', async () => {
    const wall = newWall();
    const first = await wall.open(caps);
    await shown(first);
    expect(first.status).toBe(200);
    expect(first.headers['transfer-encoding']).toBeUndefined();
    expect(hub.waiting).toEqual({ total: 1, numbered: 1 });
    expect(hub.pair('483291', 'Hall', false)).toEqual({ state: 'sent', id });
    await first.until(() => first.ended);
    expect(first.of('K')).toHaveLength(1);
    expect(first.heard.at(-1)?.kind).toBe('K');
    expect(hub.list()[0]).toMatchObject({ id, name: 'Hall', connected: false, pairing: 'waiting' });
    wall.key = first.of('K')[0];
    const second = await wall.open(caps);
    await second.until(() => second.heard.length >= 3);
    expect(second.heard[0]?.kind).toBe('A');
    expect(second.heard[0]?.body.equals(wall.proof ?? Buffer.alloc(0))).toBe(true);
    expect(vault.wallKey(id)).toBe(wall.key?.toString('hex'));
    expect(hub.list()[0]).toMatchObject({ connected: true, secured: true, pairing: null });
    expect(second.tags?.wrong).toBe(0);
  });

  it('pairs a wall that keeps one connection for everything', async () => {
    const wall = newWall();
    wall.single = true;
    const first = await wall.open(caps);
    await shown(first);
    expect(first.status).toBe(101);
    expect(hub.pair('483291', 'Hall', false)).toEqual({ state: 'sent', id });
    await first.until(() => first.ended);
    wall.key = first.of('K')[0];
    const second = await wall.open(caps);
    await second.until(() => second.heard.length >= 3);
    expect(second.heard[0]?.kind).toBe('A');
    expect(hub.list()[0]).toMatchObject({ connected: true, pairing: null });
  });

  it('gives the key to the connection whose number was typed while another waits under the same id', async () => {
    const intruder = newWall();
    const theirs = await intruder.open(caps);
    await shown(theirs);
    const wall = newWall();
    const mine = await wall.open(caps);
    await shown(mine);
    expect(hub.pair('111111', 'Hall', false)).toEqual({ state: 'sent', id });
    await mine.until(() => mine.ended);
    expect(mine.of('K')).toHaveLength(1);
    expect(theirs.of('K')).toEqual([]);
    expect(theirs.ended).toBe(false);
    intruder.drop();
    await theirs.until(() => theirs.ended);
    const next = newWall();
    const later = await next.open(caps);
    await shown(later);
    expect(hub.pair('483291', 'Hall', true)).toEqual({ state: 'unknown' });
    expect(later.of('K')).toEqual([]);
  });

  it('drops a report without a signature and gives no firmware by address', async () => {
    access.approveWall(id, 'Hall', '127.0.0.1', false, '0.7.0');
    writeFileSync(join(folder, 'VERSION'), '0.7.0\n');
    writeFileSync(join(folder, 'firmware.bin'), image(0x33));
    const wall = newWall();
    const feed = await wall.open(caps);
    await shown(feed);
    expect(feed.of('U')).toEqual([]);
    expect(feed.of('K')).toEqual([]);
    const alive = await get(`/alive?id=${id}&rssi=-40&heap=5000&low=4000`);
    expect(alive.status).toBe(200);
    expect(hub.list()[0]).toMatchObject({ heap: null, signal: null, connected: false });
    expect((await get('/firmware.bin')).status).toBe(403);
    expect((await get(`/button?id=${id}&e=1`)).status).toBe(401);
    expect((await get(`/film?id=${id}&f=abcdef01`)).status).toBe(401);
    expect((await get(`/challenge?id=${id}`)).status).toBe(404);
  });

  it('answers the ninth waiting connection with 503', async () => {
    const feeds: Feed[] = [];
    for (let index = 0; index < 8; index += 1) feeds.push(await newWall(`00000${index}`).open(caps));
    expect(feeds.every(({ status }) => status === 200)).toBe(true);
    const ninth = await newWall('00000a').open(caps);
    expect(ninth.status).toBe(503);
    expect(hub.waiting.total).toBe(8);
  });
});

describe('a server that pairs by number', () => {
  let folder: string;
  let running: RunningServer | undefined;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-number-'));
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
    rmSync(folder, { recursive: true, force: true });
  });

  const start = (allowedHosts?: readonly string[]) =>
    startServer({
      dataDir: folder,
      pluginsDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      allowedHosts,
      pairByNumber: true,
      passwordCost: 1024,
    });

  it('does not start without its name', async () => {
    await expect(start()).rejects.toThrow(/--allow-host/);
    await expect(start([' '])).rejects.toThrow(/--allow-host/);
    await expect(start(['10.1.2.3', '203.0.113.10', '[fd00::1]'])).rejects.toThrow(/--allow-host/);
    await expect(start([`https://${name}`])).rejects.toThrow(/--allow-host/);
  });

  it('answers a wall under its name only, also when an address is among the allowed hosts', async () => {
    running = await start([name, '127.0.0.1']);
    const { wallPort } = running;
    expect((await rawGet(wallPort, '/healthz', [], name)).status).toBe(200);
    expect((await rawGet(wallPort, '/healthz', [], '127.0.0.1')).status).toBe(403);
    expect((await rawGet(wallPort, '/healthz', [], `127.0.0.1:${wallPort}`)).status).toBe(403);
  });

  it('has no approval by id, and pairs by a number with or without the space', async () => {
    const issue = vi.spyOn(NumberBook.prototype, 'issue');
    running = await start([name]);
    const { deck, wallPort } = running;
    expect(() => deck.approveWall(id, 'Hall')).toThrow(/number/);
    const wall = new SimWall(wallPort, id, '0.6.0');
    wall.host = name;
    const feed = await wall.open(caps);
    await feed.until(() => deck.hub.waiting.numbered === 1);
    const pair = vi.spyOn(deck.hub, 'pair');
    const number = issue.mock.results.map(({ value }) => String(value)).at(-1) ?? '';
    expect(number).toMatch(/^\d{6}$/);
    const wrong = String((Number(number) + 1) % 1_000_000).padStart(6, '0');
    expect(deck.pairWall(` ${wrong.slice(0, 3)} ${wrong.slice(3)} `, 'Hall', false)).toEqual({
      state: 'unknown',
    });
    expect(pair).toHaveBeenLastCalledWith(wrong, 'Hall', false);
    const spaced = ` ${number.slice(0, 3)} ${number.slice(3)} `;
    expect(deck.pairWall(spaced, 'Hall', false)).toEqual({ state: 'sent', id });
    expect(pair).toHaveBeenLastCalledWith(number, 'Hall', false);
    expect(deck.hub.list()[0]).toMatchObject({ id, name: 'Hall', pairing: 'waiting' });
    issue.mockRestore();
    wall.drop();
  });
});
