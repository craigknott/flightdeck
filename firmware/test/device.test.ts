import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import { type AddressInfo, connect, createServer as createPlainServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Film } from '../../packages/engine/src/index.ts';
import { Access } from '../../packages/server/src/access.ts';
import type { Disk } from '../../packages/server/src/disk.ts';
import { FirmwareStore, minFirmwareOfferBytes } from '../../packages/server/src/firmware.ts';
import { pairingPicture, WallHub } from '../../packages/server/src/hub.ts';
import { buildReply, parseQuery } from '../../packages/server/src/mdns.ts';
import { createWallServer } from '../../packages/server/src/wall-server.ts';
import {
  cardMessage,
  filmMessage,
  keyMessage,
  lightMessage,
  offerMessage,
  pictureBytes,
  pictureMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard, weatherCard } from '../../packages/server/test/support/wall.ts';
import {
  buildDevice,
  chipHeaderList,
  deviceBenchNames,
  shadowedNames,
  wallSourceNames,
  wallVersion,
} from './build.ts';
import { awayScreen, flashOf, keep, settleBench, startUp, until, Wall, Wires } from './device.ts';
import { bigFilm, FilmBench, filmOf, liveFilm } from './film.ts';
import { Script, VirtualWall } from './wall.ts';

vi.mock(import('../../packages/server/src/link.ts'), async (original) => {
  const { PictureLink, ...rest } = await original();
  return {
    ...rest,
    PictureLink: class extends PictureLink {
      constructor(...[pipe, options]: ConstructorParameters<typeof PictureLink>) {
        super(pipe, { ...options, gap: 0 });
      }
    },
  };
});

const id = 'a1b2c3';
const settled = wallVersion();
const newer = `${settled}.1`;
const second = 1000;
const minute = 60 * second;
const watchdog = 40 * second;
const sum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function memoryDisk(): Disk {
  const files = new Map<string, string>();
  return {
    read: (path) => files.get(path),
    create: (path, text) => {
      files.set(path, text);
    },
    sync: () => undefined,
    rename: (from, to) => {
      files.set(to, files.get(from) ?? '');
      files.delete(from);
    },
    syncFolder: () => undefined,
    remove: (path) => {
      files.delete(path);
    },
  };
}

function picture(color: number): Uint8Array {
  const bytes = new Uint8Array(pictureBytes);
  for (let at = 0; at < bytes.length; at += 2) {
    bytes[at] = color & 255;
    bytes[at + 1] = color >> 8;
  }
  return bytes;
}

function image(fill: number): Buffer {
  const bytes = Buffer.alloc(minFirmwareOfferBytes + 4321, fill);
  bytes[0] = 0xe9;
  return bytes;
}

function streamOver(socket: Duplex): ServerResponse<IncomingMessage> & { req: IncomingMessage } {
  const stream = {
    writeHead: (status: number) => {
      socket.write(`HTTP/1.1 ${status === 200 ? 101 : status} So\r\n\r\n`);
      return stream;
    },
    write: (bytes: Uint8Array) => socket.write(bytes),
    on: (event: string, done: () => void) => socket.on(event, done),
  } as unknown as ServerResponse<IncomingMessage> & { req: IncomingMessage };
  return stream;
}

const green = picture(0x07e0);
const blue = picture(0x001f);
const red = picture(0xf800);

interface Door {
  readonly port: number;
  readonly address: string;
}

interface Station extends Door {
  readonly access: Access;
  readonly hub: WallHub;
  readonly book: Map<string, string>;
  readonly firmware: FirmwareStore;
  readonly files: string;
}

let built = '';
let programs = new Map<string, string>();

beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'flightdeck-device-'));
  programs = await buildDevice(built, [settled, newer]);
}, 120_000);
afterAll(() => {
  rmSync(built, { recursive: true, force: true });
});

describe('the files of the bench', () => {
  it('stand in for a chip header only under its own name, and never share a name with a wall source', () => {
    const names = deviceBenchNames();
    const chip = chipHeaderList().split(/\r?\n/);
    expect(shadowedNames(chipHeaderList(), names).filter((name) => !chip.includes(name))).toEqual([]);
    expect(shadowedNames(wallSourceNames().join('\n'), names)).toEqual([]);
    expect(names).toContain('Update.h');
  });
});

const safeName = 'wall.test';
const ways = [
  { way: 'on its own network', isSafe: false },
  { way: 'over TLS', isSafe: true },
];

describe.each(ways)('the wall firmware on the bench, $way', { timeout: 60_000 }, ({ isSafe }) => {
  const onLan = it.skipIf(isSafe);
  const onSafe = it.skipIf(!isSafe);
  const opening = isSafe ? 2 * second : second;
  let folder = '';
  let state = '';
  let clock = 0;
  let home: Station;
  let wires: Wires;
  let walls: Wall[];
  let images: Map<string, string>;
  let secrets: Set<string>;
  let closers: (() => Promise<void>)[];
  let isTrusted = true;

  const program = (version = settled) => programs.get(version) ?? '';
  const flash = () => flashOf(program(), state);
  const first = (at: Station) => at.hub.list()[0];
  const streams = () => wires.asked.filter((each) => each.target.startsWith('/wall?'));
  const besidesReports = () => wires.paths().filter((path) => !path.startsWith('/alive'));

  async function open(server: Server): Promise<Door> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    wires.watch(server);
    closers.push(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    if (isSafe) {
      const front = wires.safeDoor(server, safeName, () => isTrusted);
      await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
      closers.push(() => new Promise<void>((resolve) => front.close(() => resolve())));
      const { port } = front.address() as AddressInfo;
      return { port, address: `https://${safeName}:${port}` };
    }
    const { port } = server.address() as AddressInfo;
    return { port, address: `127.0.0.1:${port}` };
  }

  const listen = (handler: RequestListener) => {
    const server = createServer(handler);
    if (isSafe)
      server.on('upgrade', (request, socket) => {
        handler(request, streamOver(socket));
      });
    return open(server);
  };
  const door = (hub: WallHub, firmware: FirmwareStore) =>
    open(createWallServer({ hub, firmware, allowedHosts: [safeName] }));

  function pretender(nonce: string, bytes: Buffer, stream: Buffer): Promise<Door> {
    return listen((request, response) => {
      response.useChunkedEncodingByDefault = false;
      if (request.url?.startsWith('/challenge') === true) {
        response.writeHead(200, { 'Content-Length': String(nonce.length), Connection: 'close' });
        response.end(nonce);
        return;
      }
      if (request.url?.startsWith('/firmware.bin') === true) {
        response.writeHead(200, { 'Content-Length': String(bytes.length), Connection: 'close' });
        response.end(bytes);
        return;
      }
      response.writeHead(200, { Connection: 'close' });
      response.write(stream);
    });
  }

  async function station(name: string): Promise<Station> {
    const files = join(folder, name);
    mkdirSync(files);
    const access = new Access({
      file: '/access.json',
      codeFile: '/code.txt',
      disk: memoryDisk(),
      now: () => clock,
    });
    const firmware = new FirmwareStore(files);
    const book = new Map<string, string>();
    const hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => firmware.current(),
      now: () => clock,
      keys: {
        get: (wall) => book.get(wall),
        set: (wall, key) => {
          if (key === undefined) book.delete(wall);
          else {
            book.set(wall, key);
            secrets.add(key);
          }
        },
      },
    });
    const shown = vi.spyOn(hub, 'show');
    let asked = false;
    hub.on('changed', () => {
      const page = asked || !hub.audience.cards ? undefined : shown.mock.lastCall?.[0];
      asked = hub.audience.cards;
      hub.answer(hub.audience);
      if (page) hub.show(page);
    });
    hub.start();
    closers.push(() => {
      hub.stop();
      return Promise.resolve();
    });
    return { ...(await door(hub, firmware)), access, hub, book, firmware, files };
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-bench-'));
    state = join(folder, 'flash');
    clock = Date.UTC(2026, 0, 2, 3, 4, 5);
    wires = new Wires();
    walls = [];
    images = new Map([['usb', settled]]);
    secrets = new Set();
    closers = [];
    isTrusted = true;
    home = await station('home');
  });

  afterEach(async () => {
    await settleBench(walls, closers, () => {
      try {
        vi.useRealTimers();
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });
    const printed = Buffer.concat(walls.map((wall) => wall.printed));
    for (const key of secrets) {
      expect(printed.includes(key)).toBe(false);
      expect(printed.includes(key.toUpperCase())).toBe(false);
      expect(printed.includes(Buffer.from(key, 'hex'))).toBe(false);
    }
    expect(walls.map((wall) => wall.left)).not.toContain('watchdog');
    if (isSafe)
      expect(walls.flatMap((wall) => wall.dialled).filter((end) => !end.startsWith('safe '))).toEqual([]);
    expect(Math.max(0, ...walls.map((wall) => wall.state.gap))).toBeLessThan(watchdog);
  });

  function offer(at: Station, version: string, fill: number): Buffer {
    const bytes = image(fill);
    writeFileSync(join(at.files, 'VERSION'), `${version}\n`);
    writeFileSync(join(at.files, 'firmware.bin'), bytes);
    images.set(sum(bytes), version);
    return bytes;
  }

  async function boot(power = false): Promise<Wall> {
    const { image: running } = startUp(program(), state, power);
    const wall = await Wall.start(program(images.get(running)), state, id, wires);
    walls.push(wall);
    return wall;
  }

  async function pass(wall: Wall, ms: number, step = second): Promise<void> {
    for (let left = ms; left > 0 && !wall.left; left -= step) {
      const slice = Math.min(step, left);
      clock += slice;
      vi.advanceTimersByTime(slice);
      await wall.run(slice);
    }
  }

  async function press(wall: Wall, times: number): Promise<void> {
    for (let count = 0; count < times; count += 1) {
      wall.order('button down');
      await pass(wall, 100, 100);
      wall.order('button up');
      await pass(wall, 100, 100);
    }
    await pass(wall, 500, 100);
  }

  function plain(): void {
    keep(program(), state, { ssid: 'home', tower: home.address });
  }

  function paired(at: Station, saved: string): string {
    const key = sum(Buffer.from(`the key of ${id}`));
    secrets.add(key);
    at.book.set(id, key);
    at.access.approveWall(id, 'Office', '127.0.0.1', true);
    keep(program(), state, { ssid: 'home', tower: saved, proven: '1', key });
    return key;
  }

  async function find(wall: Wall, found: Door): Promise<void> {
    await pass(wall, 20 * second);
    const asked = parseQuery(Buffer.from(wall.sought[0] ?? '', 'hex'));
    if (!asked) throw new Error('The wall asked nothing that the server understands.');
    const reply = buildReply(
      asked,
      { instance: 'Flightdeck', host: 'flightdeck-bench', port: found.port, txt: { v: '1' } },
      [{ address: '127.0.0.1', netmask: '255.0.0.0' }],
      { legacy: true, from: '127.0.0.1' },
    );
    if (!reply) throw new Error('The server has no answer to what the wall asked.');
    wall.order(`found 127.0.0.1 ${reply.toString('hex')}`);
    await pass(wall, 35 * second);
  }

  async function install(): Promise<Buffer> {
    const bytes = offer(home, newer, 0x5a);
    home.access.approveWall(id, 'Office', '127.0.0.1');
    home.access.changeWall(id, { update: newer });
    home.hub.show(green);
    plain();
    const wall = await boot(true);
    await pass(wall, 5 * second);
    expect(wall.left).toBe('restart');
    return bytes;
  }

  it('pairs a wall that has no key, gives it one, and takes its signed reports after that', async () => {
    plain();
    home.hub.show(green);
    const wall = await boot(true);
    await pass(wall, 3 * second);
    const pending = first(home);
    expect(pending).toMatchObject({ id, approved: false, version: settled });
    expect(pending?.caps).toEqual(['rle', 'state', 'btn', 'hmac', 'card', 'fade']);
    expect(wall.state.panel).toBe(sum(pairingPicture(pending?.number ?? '')));
    expect(flash().kept).not.toHaveProperty('key');
    expect(home.book.size).toBe(0);

    home.access.approveWall(id, 'Office', '127.0.0.1');
    await pass(wall, 2 * second);
    const key = home.book.get(id) ?? '';
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(flash().kept).toMatchObject({
      key: { bytes: 32, sum: sum(Buffer.from(key, 'hex')) },
      proven: 1,
      tower: home.address,
    });
    expect(wires.paths()).toEqual(['/wall 200', '/challenge 200', '/wall 200']);
    expect(wires.last('/wall')?.target).toMatch(/&n=[0-9a-f]{32}&wn=[0-9a-f]{16}&sig=[0-9a-f]+$/);
    expect(first(home)).toMatchObject({ approved: true, secured: true, connected: true, lostKey: false });
    expect(wall.state.panel).toBe(sum(green));

    home.hub.show(blue);
    await until(() => first(home)?.pictures === 2, 'for the second picture to leave the server');
    await pass(wall, second);
    expect(wall.state.panel).toBe(sum(blue));

    await pass(wall, 3 * second);
    expect(wires.last('/alive')).toMatchObject({ status: 200 });
    expect(wires.last('/alive')?.target).toContain('&c=1&sig=');
    expect(first(home)).toMatchObject({ channel: 6, lowestHeap: 150_000, largestBlock: 110_000 });

    const presses: [string, number][] = [];
    home.hub.on('button', (wallId, count) => presses.push([wallId, count]));
    await press(wall, 1);
    await press(wall, 2);
    expect(presses).toEqual([
      [id, 1],
      [id, 2],
    ]);
    expect(wires.paths().slice(3)).toEqual(['/alive 200', '/button 200', '/button 200']);
    expect(wires.last('/button')?.target).toContain('&e=2&c=3&sig=');
    expect(wall.left).toBeUndefined();
  });

  it('fades to the next page by itself when the server says so', async () => {
    paired(home, home.address);
    home.hub.show(green, { turn: 1 });
    const wall = await boot(true);
    await pass(wall, 3 * second);
    expect(first(home)?.caps).toContain('fade');
    expect(wall.state).toMatchObject({ panel: sum(green), veil: 256 });
    const { pictures = 0 } = first(home) ?? {};
    wall.trail.length = 0;
    home.hub.show(blue, { turn: 2, fade: 0.45 });
    await until(() => (first(home)?.pictures ?? 0) > pictures, 'for the new page to leave the server');
    for (let slice = 0; slice < 50 && wall.state.veil === 256; slice += 1) await pass(wall, 10, 10);
    expect(wall.state.panel).toBe(sum(green));
    expect(wall.state.veil).toBeLessThan(256);
    await pass(wall, 900, 10);
    expect(wall.state).toMatchObject({ panel: sum(blue), veil: 256 });
    const change = wall.trail.indexOf(`show ${sum(blue)}`);
    expect(wall.trail.filter((each) => each.startsWith('show '))).toEqual([`show ${sum(blue)}`]);
    expect(wall.trail[change - 1]).toBe('veil 0');
    const levels = (trail: readonly string[]) => trail.map((each) => Number(each.split(' ')[1]));
    const [down, up] = [levels(wall.trail.slice(0, change)), levels(wall.trail.slice(change + 1))];
    expect(down.length).toBeGreaterThan(8);
    expect(up.length).toBeGreaterThan(8);
    expect(down).toEqual(down.toSorted((one, two) => two - one));
    expect(up).toEqual(up.toSorted((one, two) => one - two));
    expect(up.at(-1)).toBe(256);
    expect(wall.left).toBeUndefined();
  });

  describe('with a page that it draws itself', () => {
    let scripted: VirtualWall;
    beforeAll(() => {
      scripted = new VirtualWall();
    }, 60_000);
    afterAll(() => scripted.close());

    const page = (life: number) =>
      clockCard({ until: clock + life, seconds: false, weekday: 'THURSDAY', date: 'JAN 1' });
    const drawn = (card: ReturnType<typeof clockCard>, at: number) => {
      const script = new Script().open(0).bytes(0, timeMessage(at, 'America/Chicago'));
      return sum(scripted.play(script.bytes(0, cardMessage(card)).look(0))[0]?.panel ?? Buffer.alloc(0));
    };

    it('keeps the clock right over a signed link and without the server, until the page runs out', async () => {
      paired(home, home.address);
      const card = page(10 * minute);
      home.hub.showCard(card);
      const wall = await boot(true);
      await pass(wall, 3 * second);
      expect(first(home)).toMatchObject({ secured: true, connected: true, cards: 1, pictures: 0 });
      expect(wall.state).toMatchObject({ panel: drawn(card, clock), light: 70 });

      const shows = wall.shown.length;
      await pass(wall, 2 * minute);
      expect(wall.shown).toHaveLength(shows + 2);
      expect(wall.state.panel).toBe(drawn(card, clock));
      expect(first(home)).toMatchObject({ cards: 1, pictures: 0 });

      home.hub.showCard(null);
      home.hub.show(green);
      await until(() => first(home)?.pictures === 1, 'for the picture to leave the server');
      await pass(wall, second);
      expect(wall.state.panel).toBe(sum(green));
      home.hub.showCard(card);
      await until(() => first(home)?.cards === 2, 'for the page to leave the server');
      await pass(wall, second);
      expect(wall.state.panel).toBe(drawn(card, clock));

      wall.order(`cut ${home.address} refused`);
      home.hub.stop();
      await pass(wall, 3 * minute);
      expect(first(home)).toMatchObject({ connected: false });
      expect(wall.state.panel).toBe(drawn(card, clock));
      await pass(wall, 5 * minute);
      expect(wall.state.panel).not.toBe(drawn(card, clock));
      expect(wall.left).toBeUndefined();
    });

    it.each([
      ['plain', false],
      ['signed', true],
    ])('takes the page down on time while its server is silent (%s link)', async (_link, isSigned) => {
      if (isSigned) paired(home, home.address);
      else {
        plain();
        home.access.approveWall(id, 'Office', null);
      }
      for (const left of [1300, 7900, 9100, 33_100, 36_100]) {
        const card = page(40 * second - (clock % second));
        home.hub.showCard(card);
        const wall = await boot(true);
        await pass(wall, 3 * second, 100);
        const shown = drawn(card, clock);
        expect(wall.state.panel).toBe(shown);
        const ends = card.card.until;
        await pass(wall, ends - clock - left, 100);
        wall.order(`cut ${home.address} silent`);
        home.hub.stop();
        await pass(wall, left - 200, 100);
        expect([left, wall.state.panel]).toEqual([left, drawn(card, clock)]);
        await pass(wall, 1300, 100);
        expect([left, wall.state.panel === shown]).toEqual([left, false]);
        wall.order(`cut ${home.address} none`);
        home.hub.start();
        home.hub.showCard(page(10 * minute));
        await pass(wall, 20 * second);
        expect(first(home)).toMatchObject({ connected: true });
        await wall.off();
      }
    });

    it('takes the page down before it fetches an update, also when that download never starts', async () => {
      paired(home, home.address);
      offer(home, newer, 0x5a);
      const card = page(20 * second - (clock % second));
      home.hub.showCard(card);
      const wall = await boot(true);
      await pass(wall, 5 * second);
      const shown = drawn(card, clock);
      expect(wall.state.panel).toBe(shown);
      wall.order(`cut ${home.address} silent`);
      home.access.changeWall(id, { update: newer });
      await pass(wall, 500, 100);
      expect(wall.said.filter((line) => line.startsWith('update'))).toEqual([
        `update: ${settled} to ${newer}`,
      ]);
      expect(wall.state.panel).not.toBe(shown);
      await pass(wall, 30 * second);
      expect(wall.state.panel).not.toBe(shown);
    });

    it('takes the page down on time when somebody presses the button at its end and nobody answers', async () => {
      paired(home, home.address);
      const lasts = async (pressed?: number) => {
        const card = weatherCard({ until: clock + 20 * second - (clock % second) });
        home.hub.showCard(card);
        const wall = await boot(true);
        await pass(wall, 5 * second, 100);
        const shown = drawn(card, clock);
        const ends = card.card.until;
        wall.order(`cut ${home.address} ${isSafe ? 'stuck' : 'silent'}`);
        if (pressed !== undefined) {
          await pass(wall, ends + pressed - clock, 100);
          wall.order('button down');
          await pass(wall, 100, 100);
          wall.order('button up');
        }
        while (wall.state.panel === shown) await pass(wall, 100, 100);
        await wall.off();
        return clock - ends;
      };
      const usual = await lasts();
      expect(usual).toBeGreaterThan(1900);
      expect(usual).toBeLessThan(3100);
      for (let pressed = -3000; pressed < 1900; pressed += 300) {
        const lasted = await lasts(pressed);
        if (isSafe) expect([pressed, lasted <= usual && lasted >= -100]).toEqual([pressed, true]);
        else expect([pressed, lasted]).toEqual([pressed, usual]);
      }
    });

    onLan(
      'takes the page down on time when its first report is due at the end and nobody answers',
      async () => {
        paired(home, home.address);
        const lasts = async (later: number, isSilent: boolean) => {
          clock += second - (clock % second) + later;
          const wall = await boot(true);
          while (first(home)?.connected !== true) await pass(wall, 100, 100);
          const ends = Math.ceil((clock + 1200) / second) * second;
          const card = weatherCard({ until: ends });
          home.hub.showCard(card);
          await pass(wall, 300, 100);
          const shown = drawn(card, ends - second);
          expect(wall.state.panel).toBe(shown);
          if (isSilent) wall.order(`cut ${home.address} silent`);
          while (wall.state.panel === shown) await pass(wall, 100, 100);
          const lasted = clock - ends;
          await wall.off();
          await until(() => first(home)?.connected === false, 'for the server to miss the wall');
          return lasted;
        };
        for (let later = 0; later < second; later += 200)
          expect([later, await lasts(later, true)]).toEqual([later, await lasts(later, false)]);
      },
    );

    it('tells about a press at the end of the page once the next page is there', async () => {
      paired(home, home.address);
      const presses: number[] = [];
      home.hub.on('button', (_wall, count) => presses.push(count));
      const card = page(20 * second - (clock % second));
      home.hub.showCard(card);
      const wall = await boot(true);
      await pass(wall, 5 * second, 100);
      await pass(wall, card.card.until - 900 - clock, 100);
      await press(wall, 1);
      await pass(wall, 1200, 100);
      expect(presses).toEqual([]);
      const next = weatherCard({ until: clock + 10 * minute });
      home.hub.showCard(next);
      while (presses.length === 0 && clock < card.card.until + 2 * second) await pass(wall, 100, 100);
      expect(presses).toEqual([1]);
      expect(wall.state.panel).toBe(drawn(next, clock));
      expect(clock).toBeLessThan(card.card.until + 2 * second);
    });

    it.each(['answers', 'says nothing'])(
      'reports, tells about a press, and shows no page too long while each lasts one second and the server %s',
      async (does) => {
        paired(home, home.address);
        const presses: number[] = [];
        home.hub.on('button', (_wall, count) => presses.push(count));
        clock += second - (clock % second);
        const wall = await boot(true);
        if (does === 'says nothing') {
          home.hub.showCard(page(minute));
          await pass(wall, second, 100);
          wall.order(`cut ${home.address} silent`);
        }
        const ends = new Map<string, number>();
        const longest: number[] = [];
        for (let turn = 0; turn < 25; turn += 1) {
          const until = clock - (clock % second) + second;
          const card = weatherCard({ until, words: `Turn ${turn}` });
          home.hub.showCard(card);
          ends.set(drawn(card, clock), until);
          if (turn === 3) wall.order('button down');
          for (let step = 0; step < 10; step += 1) {
            await pass(wall, 100, 100);
            if (turn === 3 && step === 1) wall.order('button up');
            if (turn > 2) longest.push(clock - (ends.get(wall.state.panel) ?? 0));
          }
        }
        expect(Math.max(...longest)).toBeLessThanOrEqual(3 * second);
        expect(streams()).toHaveLength(1);
        if (does === 'says nothing') return;
        expect(presses).toEqual([1]);
        expect(wires.paths()).toContain('/alive 200');
      },
    );

    it('gives the page up to say that the server no longer knows the wall', async () => {
      paired(home, home.address);
      const card = page(60 * minute);
      home.hub.showCard(card);
      const wall = await boot(true);
      await pass(wall, 3 * second);
      expect(wall.state.panel).toBe(drawn(card, clock));
      home.book.clear();
      home.hub.stop();
      await pass(wall, 8 * second);
      expect(wall.state.panel).toBe(drawn(card, clock));
      await pass(wall, 10 * second);
      expect(wires.paths().at(-1)).toBe('/challenge 404');
      expect(wall.state.panel).not.toBe(drawn(card, clock));
    });

    it('keeps new firmware that only ever drew such a page', async () => {
      await install();
      home.hub.showCard(page(60 * minute));
      const wall = await boot();
      await pass(wall, 295 * second);
      expect(first(home)).toMatchObject({ version: newer, pictures: 0, cards: 1 });
      expect(flash().records[1]).toMatchObject({ state: 'pending', slot: 1 });
      await pass(wall, 15 * second);
      expect(flash().records[1]).toMatchObject({ state: 'valid', slot: 1 });
      expect(wall.left).toBeUndefined();
    });
  });

  describe('with a theme that it keeps', () => {
    const blank = Buffer.alloc(pictureBytes);
    const longestAsk = 320;
    let bench: FilmBench;
    beforeAll(() => {
      bench = new FilmBench();
    }, 60_000);
    afterAll(() => bench.close());

    const films = () => wires.paths().filter((path) => path.startsWith('/film'));
    const kept = () => (existsSync(`${state}.films`) ? readFileSync(`${state}.films`) : Buffer.alloc(0));
    const looks = (film: Film, page: Uint8Array = blank) => {
      const frames = Array.from(
        { length: Buffer.from(film.body.subarray(2, 4)).readUInt16LE() },
        (_, frame) => ({ page, frame }),
      );
      return new Set(bench.draw(film, frames).map(sum));
    };
    const load = (wall: Wall, ms = 10 * second) => pass(wall, ms + second);
    const start = async (wall: Wall) => {
      for (let waited = 0; films().length === 0 && waited < 100; waited += 1) await pass(wall, 50, 50);
      await pass(wall, 50, 50);
    };

    const shelved = () =>
      new URLSearchParams(wires.last('/alive')?.target.split('?')[1]).get('film')?.split(',').sort();

    function wear(at: Station): (film: Film | null) => void {
      const follow = () => {
        const { cards, pictures, films: asked } = at.hub.audience;
        if (asked?.worn === true) at.hub.showPage({ picture: blank, wears: 'theme' });
        if (cards || pictures) at.hub.show(green);
      };
      let last = '';
      at.hub.on('changed', () => {
        const now = JSON.stringify(at.hub.audience);
        if (now === last) return;
        last = now;
        follow();
      });
      return (film) => {
        at.hub.setFilm(film);
        follow();
      };
    }

    it('fetches the theme once, moves it without the server, and still has it after the power was off', async () => {
      paired(home, home.address);
      const set = wear(home);
      const film = liveFilm(1, 30);
      const all = looks(film);
      set(film);
      const wall = await boot(true);
      await pass(wall, opening);
      expect(wall.state.panel).toBe(sum(green));
      expect(first(home)).toMatchObject({ secured: true, theme: 'streamed' });
      await load(wall);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      expect(first(home)?.slowest).toBeTypeOf('number');
      expect(all.has(wall.state.panel)).toBe(true);
      expect(films()).toEqual(['/film 200']);
      expect(wires.last('/film')?.target).toMatch(
        new RegExp(`^/film\\?id=${id}&f=${film.id}(&from=0)?&c=\\d+&sig=[0-9a-f]+$`),
      );

      const { pictures } = first(home) ?? {};
      const from = wall.shown.length;
      const reports = () => wires.paths().filter((path) => path.startsWith('/alive')).length;
      const [told, written] = [reports(), statSync(state, { bigint: true }).mtimeNs];
      await pass(wall, minute);
      expect(reports()).toBe(told);
      expect(statSync(state, { bigint: true }).mtimeNs).toBe(written);
      const moved = wall.shown.slice(from);
      expect(moved.length).toBeGreaterThan(700);
      expect(moved.length).toBeLessThan(730);
      expect(moved.every((each) => all.has(each.sum))).toBe(true);
      expect(first(home)).toMatchObject({ pictures, theme: 'stored' });
      await wall.off();

      const again = await boot(true);
      await pass(again, 5 * second);
      expect(streams().at(-1)?.target).toContain(`&film=${film.id}&n=`);
      expect(films()).toHaveLength(1);
      expect(again.shown.map((each) => each.sum)).not.toContain(sum(green));
      expect(all.has(again.state.panel)).toBe(true);
    });

    it('streams a new theme until it is there, keeps two, and drops the one it did not wear last', async () => {
      paired(home, home.address);
      const set = wear(home);
      const [one, two, three] = [liveFilm(1, 30), liveFilm(2, 30), liveFilm(3, 30)];
      const wall = await boot(true);
      const shows = async (film: Film, loads: number, wait = 10 * second) => {
        set(film);
        await load(wall, wait);
        expect(looks(film).has(wall.state.panel)).toBe(true);
        expect(films()).toHaveLength(loads);
        expect(wall.left).toBeUndefined();
      };
      await shows(one, 1);
      await shows(two, 2);
      await shows(one, 2, second);
      await shows(three, 3);
      await shows(one, 3, second);
      expect(shelved()).toEqual([one.id, three.id].sort());
      set(null);
      await load(wall, second);
      expect(wall.state.panel).toBe(sum(green));
      expect(first(home)).toMatchObject({ connected: true, theme: null });
    });

    it.each([0, 1])(
      'still knows after the power was off which theme it wore last, and keeps that (worn: %i)',
      async (index) => {
        paired(home, home.address);
        const set = wear(home);
        const both = [liveFilm(1, 30), liveFilm(2, 30)];
        const [worn, next] = [both[index] ?? null, liveFilm(3, 30)];
        const wall = await boot(true);
        for (const film of [...both, worn]) {
          set(film);
          await load(wall);
        }
        expect(films()).toHaveLength(2);
        set(null);
        await load(wall, second);
        await wall.off();

        const again = await boot(true);
        await pass(again, 5 * second);
        expect(again.state.panel).toBe(sum(green));
        set(next);
        await load(again);
        expect(films()).toHaveLength(3);
        expect(shelved()).toEqual([worn?.id, next.id].sort());
      },
    );

    it.each([
      ['it has already', true],
      ['it just fetched', false],
    ])(
      'wears no theme that %s while it cannot write down which one that is, and forgets none for it',
      async (_which, isKept) => {
        paired(home, home.address);
        const set = wear(home);
        const [worn, unnoted, next] = [liveFilm(1, 30), liveFilm(2, 30), liveFilm(3, 30)];
        const wall = await boot(true);
        for (const film of isKept ? [unnoted, worn] : [worn]) {
          set(film);
          await load(wall);
        }
        expect(looks(worn).has(wall.state.panel)).toBe(true);
        wall.order('refuse worn');
        const from = wall.shown.length;
        set(unnoted);
        await load(wall, 20 * second);
        await load(wall, 2 * minute);
        expect(films()).toHaveLength(2);
        expect(wall.shown.slice(from).filter((each) => looks(unnoted).has(each.sum))).toEqual([]);
        expect(wall.state.panel).toBe(sum(green));
        expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
        expect(streams()).toHaveLength(1);
        set(worn);
        await load(wall);
        expect(wall.state.panel).toBe(sum(green));
        await wall.off();

        const again = await boot(true);
        await load(again);
        expect(looks(worn).has(again.state.panel)).toBe(true);
        set(next);
        await load(again);
        expect(shelved()).toEqual([worn.id, next.id].sort());
        expect(looks(next).has(again.state.panel)).toBe(true);
      },
    );

    it('goes on after the power was cut in the middle of a load, and shows no half theme', async () => {
      paired(home, home.address);
      const set = wear(home);
      const film = bigFilm(5);
      set(film);
      const wall = await boot(true);
      await start(wall);
      await wall.off();
      const partial = kept();
      expect(partial.includes(film.body.subarray(4, 1000))).toBe(true);
      expect(partial.includes(film.body.subarray(-1000))).toBe(false);

      const again = await boot(true);
      await pass(again, opening, 100);
      expect(streams().at(-1)?.target).toContain('&film=&n=');
      expect(again.state.panel).toBe(sum(green));
      await load(again);
      expect(looks(film).has(again.state.panel)).toBe(true);
      expect(kept().includes(film.body)).toBe(true);
    });

    onLan(
      'takes a page down on time when the server names a theme at its end and does not hand it over',
      async () => {
        paired(home, home.address);
        const lasts = async (named?: number) => {
          const card = weatherCard({ until: clock + 20 * second - (clock % second) });
          home.hub.setFilm(null);
          home.hub.showCard(card);
          const wall = await boot(true);
          await pass(wall, 5 * second, 100);
          const shown = wall.state.panel;
          const ends = card.card.until;
          wall.order(`cut ${home.address} silent`);
          if (named !== undefined) {
            await pass(wall, ends + named - clock, 100);
            home.hub.setFilm(liveFilm(1, 5));
          }
          while (wall.state.panel === shown) await pass(wall, 100, 100);
          await wall.off();
          return clock - ends;
        };
        const usual = await lasts();
        expect(usual).toBeGreaterThan(1900);
        expect(usual).toBeLessThan(3100);
        for (let named = -3000; named < 1900; named += 300)
          expect([named, await lasts(named)]).toEqual([named, usual]);
        expect(films()).toEqual([]);
      },
    );

    onSafe.each([
      ['goes on', false],
      ['takes no more bytes', true],
    ])(
      'asks for no piece at the end of a page, and takes the page down on time, when the connection %s',
      async (_what, isStuck) => {
        paired(home, home.address);
        const film = bigFilm(9);
        const give = home.hub.sendPiece.bind(home.hub);
        const lasts = async (released?: number) => {
          const card = weatherCard({ until: clock + 20 * second - (clock % second) });
          home.hub.setFilm(null);
          home.hub.showCard(card);
          const wall = await boot(true);
          await pass(wall, 5 * second, 100);
          const shown = wall.state.panel;
          const ends = card.card.until;
          const asked: number[] = [];
          let held = true;
          let release: () => void = () => undefined;
          const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementation((...piece) => {
            asked.push(clock - ends);
            release = () => give(...piece);
            if (!held) release();
          });
          if (released !== undefined) {
            await pass(wall, ends - 5 * second - clock, 100);
            home.hub.setFilm(film);
            await pass(wall, ends + released - clock, 100);
            expect(asked).toHaveLength(1);
            if (isStuck) wall.order(`cut ${home.address} stuck`);
            held = false;
            release();
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          while (wall.state.panel === shown) await pass(wall, 100, 100);
          giving.mockRestore();
          await wall.off();
          return { lasted: clock - ends, late: asked.filter((at) => at > -900 && at < 1900) };
        };
        const usual = (await lasts()).lasted;
        expect(usual).toBeGreaterThan(1900);
        expect(usual).toBeLessThan(3100);
        for (let released = -3000; released < 1900; released += 300) {
          const { lasted, late } = await lasts(released);
          expect([released, late]).toEqual([released, []]);
          if (isStuck) expect([released, lasted >= -100 && lasted <= usual]).toEqual([released, true]);
          else expect([released, lasted]).toEqual([released, usual]);
        }
      },
    );

    onSafe('asks again for a theme when an empty piece comes after it gave the load up', async () => {
      paired(home, home.address);
      const film = liveFilm(1, 30);
      const give = home.hub.sendPiece.bind(home.hub);
      let late: () => void = () => undefined;
      const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementationOnce((...piece) => {
        late = () => give(...piece);
      });
      home.hub.setFilm(film);
      const wall = await boot(true);
      await pass(wall, 15 * second);
      vi.spyOn(home.hub, 'giveFilm').mockReturnValueOnce(undefined);
      late();
      await pass(wall, 5 * second);
      expect(films()).toHaveLength(1);
      await load(wall, minute);
      expect(films()).toHaveLength(2);
      expect(streams()).toHaveLength(1);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      giving.mockRestore();
    });

    onSafe(
      'keeps its themes when a piece comes after it gave the load up, and the theme is gone then',
      async () => {
        paired(home, home.address);
        const set = wear(home);
        const [one, two, three, four] = [liveFilm(1, 30), liveFilm(2, 30), liveFilm(3, 30), liveFilm(4, 30)];
        const wall = await boot(true);
        for (const film of [one, two]) {
          set(film);
          await load(wall);
          expect(first(home)).toMatchObject({ theme: 'stored' });
        }
        const give = home.hub.sendPiece.bind(home.hub);
        let late: () => void = () => undefined;
        const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementationOnce((...piece) => {
          late = () => give(...piece);
        });
        set(three);
        await pass(wall, 12 * second);
        late();
        await pass(wall, second);
        set(null);
        await pass(wall, 70 * second);
        expect(giving.mock.calls.map(([, film, from]) => [film, from])).toEqual([
          [three.id, 0],
          [three.id, 0],
        ]);
        expect(shelved()).toEqual([one.id, two.id].sort());
        set(four);
        await load(wall);
        expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
        expect(shelved()).toEqual([two.id, four.id].sort());
        giving.mockRestore();
      },
    );

    onSafe.each([
      ['before', true],
      ['after', false],
    ])(
      'goes on with a theme when an empty piece comes that it did not ask for, %s its own',
      async (_when, isFirst) => {
        paired(home, home.address);
        const film = bigFilm(9);
        const give = home.hub.sendPiece.bind(home.hub);
        let left = 3;
        const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementation((wallId, name, from) => {
          left -= 1;
          if (!isFirst) give(wallId, name, from);
          if (left === 0) {
            vi.spyOn(home.hub, 'giveFilm').mockReturnValueOnce(undefined);
            give(wallId, name, 0);
          }
          if (isFirst) give(wallId, name, from);
        });
        home.hub.setFilm(film);
        const wall = await boot(true);
        await load(wall);
        expect(left).toBeLessThan(0);
        expect(films()).toHaveLength(1);
        expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
        giving.mockRestore();
      },
    );

    onSafe('goes on with a theme after a change of pages that came between two of its pieces', async () => {
      paired(home, home.address);
      const film = bigFilm(9);
      const card = weatherCard({ until: clock + 20 * second - (clock % second) });
      home.hub.showCard(card);
      const wall = await boot(true);
      await pass(wall, card.card.until - 4 * second - clock, 100);
      const give = home.hub.sendPiece.bind(home.hub);
      let release: () => void = () => undefined;
      const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementationOnce((...piece) => {
        release = () => give(...piece);
      });
      home.hub.setFilm(film);
      await pass(wall, card.card.until - 500 - clock, 100);
      release();
      await pass(wall, 1000, 100);
      expect(giving).toHaveBeenCalledTimes(1);
      home.hub.showCard(weatherCard({ until: clock + 10 * minute }));
      await load(wall, 5 * second);
      expect(giving.mock.calls.map(([, , from]) => from)).toEqual(
        Array.from({ length: Math.ceil(film.body.length / 2048) }, (_, at) => at * 2048),
      );
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      giving.mockRestore();
    });

    onSafe.each([
      ['another one', true],
      ['none', false],
    ])('fetches a theme that was %s for a moment while the wall asked for it', async (_what, isOther) => {
      paired(home, home.address);
      const [one, two] = [liveFilm(1, 30), liveFilm(2, 30)];
      const give = home.hub.sendPiece.bind(home.hub);
      const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementationOnce((...piece) => {
        home.hub.setFilm(isOther ? two : null);
        give(...piece);
        home.hub.setFilm(one);
      });
      home.hub.setFilm(one);
      const wall = await boot(true);
      await load(wall, 30 * second);
      expect(giving.mock.calls.slice(0, 2)).toEqual([
        [id, one.id, 0],
        [id, one.id, 0],
      ]);
      expect(streams()).toHaveLength(1);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      giving.mockRestore();
    });

    it('writes nothing while new firmware is on trial, and nothing without a key', async () => {
      const film = liveFilm(1, 30);
      const set = wear(home);
      await install();
      set(film);
      const wall = await boot();
      await pass(wall, 295 * second);
      expect(flash().records[1]).toMatchObject({ state: 'pending', slot: 1 });
      expect(first(home)?.caps).toEqual(['rle', 'state', 'card', 'fade']);
      expect(films()).toEqual([]);
      expect(kept()).toHaveLength(0);
      await pass(wall, 30 * second);
      expect(flash().records[1]).toMatchObject({ state: 'valid', slot: 1 });
      expect(first(home)).toMatchObject({ secured: true, theme: 'stored' });
      expect(films()).toEqual(['/film 200']);
    });

    it('takes a theme on a wall with a key only once its new firmware has settled', async () => {
      const film = liveFilm(1, 30);
      const set = wear(home);
      offer(home, newer, 0x21);
      paired(home, home.address);
      home.access.changeWall(id, { update: newer });
      set(film);
      const old = await boot(true);
      await pass(old, 5 * second);
      expect(old.left).toBe('restart');
      const before = [kept(), films().length] as const;
      const wall = await boot();
      await pass(wall, 295 * second);
      expect(flash().records[1]).toMatchObject({ state: 'pending' });
      expect(first(home)?.caps).toEqual(['rle', 'state', 'btn', 'hmac', 'card', 'fade']);
      expect(wall.state.panel).toBe(sum(green));
      expect(kept().equals(before[0])).toBe(true);
      expect(films()).toHaveLength(before[1]);
      await load(wall, 30 * second);
      expect(flash().records[1]).toMatchObject({ state: 'valid' });
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      expect(looks(film).has(wall.state.panel)).toBe(true);
    });

    it('fetches three themes after a start and one an hour after that, however often they change', async () => {
      paired(home, home.address);
      const set = wear(home);
      const wall = await boot(true);
      for (let seed = 1; seed <= 8; seed += 1) {
        set(liveFilm(seed, 5));
        await pass(wall, 10 * second);
      }
      expect(films()).toEqual(['/film 200', '/film 200', '/film 200']);
      expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
      expect(wall.state.panel).toBe(sum(green));
      await pass(wall, 61 * minute, 4 * second);
      expect(films()).toHaveLength(4);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
    });

    it('goes back to a theme that it dropped a moment before the server asked for it again', async () => {
      paired(home, home.address);
      const set = wear(home);
      const [one, two, three] = [liveFilm(1, 30), liveFilm(2, 30), bigFilm(3)];
      const wall = await boot(true);
      const stores = async (film: Film) => {
        set(film);
        for (let waited = 0; first(home)?.theme !== 'stored' && waited < 200; waited += 1)
          await pass(wall, 100, 50);
      };
      await stores(one);
      await stores(two);
      set(three);
      while (films().length < 3) await pass(wall, 50, 50);
      const from = wall.shown.length;
      set(one);
      expect(first(home)).toMatchObject({ theme: 'streamed' });
      await pass(wall, 11 * second, 50);
      expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
      expect(wall.state.panel).toBe(sum(green));
      expect(wall.shown.slice(from).filter((each) => each.sum !== sum(green))).toEqual([]);
      await load(wall, 61 * minute);
      expect(films()).toHaveLength(4);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      expect(looks(one).has(wall.state.panel)).toBe(true);
    });

    it('goes back to a theme that it kept while the load of another one did not finish', async () => {
      paired(home, home.address);
      const set = wear(home);
      const [one, two] = [liveFilm(1, 30), bigFilm(3)];
      const wall = await boot(true);
      set(one);
      await load(wall);
      set(two);
      while (films().length < 2) await pass(wall, 50, 50);
      set(one);
      await pass(wall, 5 * second, 50);
      expect(films()).toHaveLength(2);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      expect(looks(one).has(wall.state.panel)).toBe(true);
    });

    it('goes on with a load when the server names the same theme again', async () => {
      paired(home, home.address);
      const set = wear(home);
      const film = bigFilm(7);
      set(film);
      const wall = await boot(true);
      await start(wall);
      set(null);
      set(film);
      await load(wall, 30 * second);
      expect(films()).toHaveLength(1);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
    });

    it('takes no theme from a server that did not prove the key', async () => {
      const film = liveFilm(4, 10);
      const said = [lightMessage(100), filmMessage(film), pictureMessage(undefined, red) ?? Buffer.alloc(0)];
      const fake = await listen((request, response) => {
        response.useChunkedEncodingByDefault = false;
        const isFilm = request.url?.startsWith('/film') === true;
        response.writeHead(200, isFilm ? { 'Content-Length': String(film.body.length) } : {});
        if (isFilm) response.end(film.body);
        else response.write(Buffer.concat(said));
      });
      keep(program(), state, { ssid: 'home', tower: fake.address });
      const wall = await boot(true);
      await pass(wall, 30 * second);
      expect(wall.shown.map((each) => each.sum)).toContain(sum(red));
      expect(wires.paths(fake.port).filter((path) => path.startsWith('/film'))).toEqual([]);
      expect(kept()).toHaveLength(0);
    });

    it('asks only once for a theme that the server does not have any more', async () => {
      paired(home, home.address);
      const set = wear(home);
      const film = liveFilm(1, 30);
      const wall = await boot(true);
      await pass(wall, second);
      set(film);
      const missing = vi.spyOn(home.hub, 'giveFilm').mockReturnValue(undefined);
      await pass(wall, 5 * minute);
      expect(films()).toEqual([isSafe ? '/film 200' : '/film 404']);
      expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
      missing.mockRestore();
      set(null);
      set(film);
      await load(wall);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
    });

    it('does not keep a theme that is not the one it was told about, or that it cannot read', async () => {
      paired(home, home.address);
      const set = wear(home);
      const [good, other] = [liveFilm(1, 30), liveFilm(2, 30)];
      const broken = Buffer.from(good.body);
      broken[0] = 2;
      const wall = await boot(true);
      for (const film of [{ ...good, body: other.body }, filmOf(broken)]) {
        set(film);
        await pass(wall, 20 * second);
        expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
        expect(wall.state.panel).toBe(sum(green));
      }
      expect(films()).toHaveLength(2);
      await pass(wall, 3 * 60 * minute, 4 * second);
      expect(films()).toHaveLength(2);
      set(other);
      await pass(wall, 10 * second);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      await wall.off();
      await pass(await boot(true), 5 * second);
      expect(streams().at(-1)?.target).toContain(`&film=${other.id}&n=`);
    });

    onLan.each([
      ['stops', (response: ServerResponse) => () => response.destroy()],
      ['goes quiet', () => undefined],
    ])('tries again when the server %s in the middle of a theme', async (_what, after) => {
      const server = createWallServer({ hub: home.hub, firmware: home.firmware });
      let breaks = 1;
      server.prependListener('request', (request, response) => {
        if (request.url?.startsWith('/film') !== true || breaks === 0) return;
        breaks -= 1;
        const half = (bytes: Uint8Array) => response.write(bytes.subarray(0, 300_000), after(response));
        Object.assign(response, { end: half });
      });
      paired(home, (await open(server)).address);
      const film = bigFilm(6);
      const set = wear(home);
      set(film);
      const wall = await boot(true);
      await pass(wall, 50 * second);
      expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
      expect(wall.state.panel).toBe(sum(green));
      expect(films()).toHaveLength(1);
      await load(wall, 30 * second);
      expect(films()).toHaveLength(2);
      expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
      expect(looks(film).has(wall.state.panel)).toBe(true);
    });

    onSafe.each([
      ['stops', true],
      ['goes quiet and answers when nobody waits for it any more', false],
    ])(
      'tries again when the server %s in the middle of a theme on their one connection',
      async (_what, stops) => {
        const sockets: Duplex[] = [];
        const server = createWallServer({ hub: home.hub, firmware: home.firmware, allowedHosts: [safeName] });
        server.on('upgrade', (_request, socket) => sockets.push(socket));
        paired(home, (await open(server)).address);
        const give = home.hub.sendPiece.bind(home.hub);
        let left = 50;
        let late: () => void = () => undefined;
        const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementation((...asked) => {
          left -= 1;
          if (left > 0) give(...asked);
          else if (stops) sockets.at(-1)?.destroy();
          else late = () => give(...asked);
        });
        const film = bigFilm(6);
        const set = wear(home);
        set(film);
        const wall = await boot(true);
        await pass(wall, 8 * second);
        expect(left).toBe(0);
        expect(films()).toHaveLength(1);
        expect(kept().includes(film.body.subarray(4, 1000))).toBe(true);
        expect(kept().includes(film.body.subarray(-1000))).toBe(false);
        expect(wall.shown.filter((each) => looks(film).has(each.sum))).toEqual([]);
        giving.mockRestore();
        await pass(wall, 10 * second);
        late();
        await load(wall, 80 * second);
        expect(films()).toHaveLength(2);
        expect(streams()).toHaveLength(stops ? 2 : 1);
        expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
        expect(looks(film).has(wall.state.panel)).toBe(true);
      },
    );

    onSafe.each([
      ['that it asked for', true],
      ['from another place', false],
    ])(
      'leaves out a piece of the last theme, %s, that arrives together with the name of the next one',
      async (_which, isAsked) => {
        paired(home, home.address);
        const [one, two] = [bigFilm(6), bigFilm(7)];
        const set = wear(home);
        const give = home.hub.sendPiece.bind(home.hub);
        let left = 50;
        const giving = vi.spyOn(home.hub, 'sendPiece').mockImplementation((id, film, from) => {
          left -= 1;
          give(id, film, left === 0 && !isAsked ? 0 : from);
          if (left === 0) set(two);
        });
        set(one);
        const wall = await boot(true);
        await load(wall, 30 * second);
        giving.mockRestore();
        expect(films()).toEqual(['/film 200', '/film 200']);
        expect(first(home)).toMatchObject({ connected: true, theme: 'stored' });
        expect(looks(two).has(wall.state.panel)).toBe(true);
      },
    );

    onSafe(
      'does everything on one connection: it takes a theme, a new page and a report, and tells of a press',
      async () => {
        paired(home, home.address);
        const presses: number[] = [];
        home.hub.on('button', (_wall, count) => presses.push(count));
        const set = wear(home);
        const film = bigFilm(8);
        const wall = await boot(true);
        home.hub.show(green);
        await pass(wall, opening);
        expect(wall.dialled).toHaveLength(2);
        set(film);
        await start(wall);
        const { pictures = 0 } = first(home) ?? {};
        home.hub.show(blue);
        await until(() => (first(home)?.pictures ?? 0) > pictures, 'for the new page to leave the server');
        wall.order('button down');
        await pass(wall, 100, 50);
        wall.order('button up');
        await pass(wall, 600, 50);
        expect(first(home)).toMatchObject({ connected: true, theme: 'streamed' });
        expect(kept().includes(film.body.subarray(-1000))).toBe(false);
        expect(wall.state.panel).toBe(sum(blue));
        expect(presses).toEqual([1]);
        await load(wall, 20 * second);
        expect(first(home)).toMatchObject({ connected: true, theme: 'stored', channel: 6 });
        expect(kept().includes(film.body)).toBe(true);
        expect(looks(film).has(wall.state.panel)).toBe(true);
        expect(films()).toHaveLength(1);
        await pass(wall, 11 * minute, 4 * second);
        expect(wires.paths().filter((path) => path.startsWith('/alive')).length).toBeGreaterThan(2);
        expect(wall.dialled).toHaveLength(2);
        expect(streams()).toHaveLength(1);
      },
    );

    onLan('asks for its stream in fewer bytes than it has room for, with all there is to say', async () => {
      paired(home, home.address);
      const set = wear(home);
      const wall = await boot(true);
      for (const seed of [1, 2]) {
        set(liveFilm(seed, 5));
        await pass(wall, 10 * second);
      }
      await wall.off();
      keep(program(), state, { why: 'f'.repeat(24) });
      const again = await boot(true);
      const moved = await door(home.hub, home.firmware);
      again.order(`cut ${home.address} refused`);
      await find(again, moved);
      const asked = streams().at(-1)?.target ?? '';
      expect(asked).toMatch(/&film=[0-9a-f]{8},[0-9a-f]{8}&n=.*&at=.*&sig=/);
      expect(asked).toMatch(/&starts=[0-9a-f]{24}&/);
      expect(asked.length + '&at=255.255.255.255:65535'.length).toBeLessThan(longestAsk + 1);
    });
  });

  it('shows nothing from a server that answers at the saved address without proof of the key', async () => {
    const bytes = image(0x33);
    const fake = await pretender(
      '0123456789abcdef0123456789abcdef',
      bytes,
      Buffer.concat([
        lightMessage(100),
        pictureMessage(undefined, red) ?? Buffer.alloc(0),
        offerMessage({ version: newer, sha256: sum(bytes), size: bytes.length }),
      ]),
    );
    paired(home, fake.address);
    const wall = await boot(true);
    await pass(wall, 30 * second);
    expect(wires.paths(fake.port)).toContain('/wall 200');
    expect(wires.paths(fake.port)).not.toContain('/firmware.bin 200');
    expect(wall.said).toContain('the stream makes no sense, starting over');
    expect(wall.shown.map((each) => each.sum)).not.toContain(sum(red));
    expect(wall.state.light).toBe(30);
    expect(wall.left).toBeUndefined();
    expect(flash().kept).not.toHaveProperty('trying');
  });

  onSafe(
    'shows nothing from a server whose certificate it does not trust, and never falls back to plain HTTP',
    async () => {
      paired(home, home.address);
      home.hub.show(green);
      isTrusted = false;
      const wall = await boot(true);
      await pass(wall, 5 * minute);
      expect(wires.asked).toEqual([]);
      expect(wall.sought).toEqual([]);
      expect(new Set(wall.dialled)).toEqual(new Set([`safe ${safeName}:${home.port}`]));
      expect(wall.dialled.length).toBeGreaterThan(8);
      expect(wall.dialled.length).toBeLessThan(14);
      expect(wall.state).toMatchObject({
        setup: false,
        panel: awayScreen(program(), 'No server', `${safeName}:${home.port}`, 'Looking for Flightdeck'),
      });
      isTrusted = true;
      await pass(wall, 35 * second);
      expect(wall.state.panel).toBe(sum(green));
      expect(first(home)).toMatchObject({ secured: true, connected: true });
    },
  );

  onSafe('shows nothing from a server that does not know how to share one connection', async () => {
    const server = createServer((_request, response) => {
      response.useChunkedEncodingByDefault = false;
      response.writeHead(200, { 'Content-Length': '32' });
      response.end('0123456789abcdef0123456789abcdef');
    });
    server.on('upgrade', (_request, socket) => {
      const page = [lightMessage(100), pictureMessage(undefined, red) ?? Buffer.alloc(0)];
      socket.write(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\n\r\n'), ...page]));
    });
    const old = await open(server);
    const key = sum(Buffer.from('a key for an old server'));
    secrets.add(key);
    keep(program(), state, { ssid: 'home', tower: old.address });
    const lives: Record<string, string>[] = [{}, { proven: '1', key }];
    for (const values of lives) {
      keep(program(), state, values);
      const wall = await boot(true);
      await pass(wall, minute);
      expect(wires.paths(old.port)).toContain('/wall 200');
      expect(wall.shown.map((each) => each.sum)).not.toContain(sum(red));
      expect(wall.state.panel).toBe(
        awayScreen(program(), 'Server refused', `${safeName}:${old.port}`, 'Looking for Flightdeck'),
      );
      await wall.off();
    }
  });

  describe('when a phone tells it the address of its server', () => {
    const wish = async (wall: Wall, pairing: 'fresh' | 'same', server: string, ms = 20 * second) => {
      expect(wall.state.setup).toBe(true);
      wall.order(`wish home ${pairing} ${server}`);
      await pass(wall, ms);
    };
    const setup = async () => {
      const wall = await boot(true);
      await pass(wall, 5 * second);
      if (wall.state.setup) return wall;
      wall.order('button down');
      await pass(wall, 3500, 100);
      wall.order('button up');
      await pass(wall, second);
      return wall;
    };
    const bare = () => home.address.replace('https://', '');

    it('closes the page and shows what that server sends', async () => {
      home.access.approveWall(id, 'Office', '127.0.0.1');
      home.hub.show(green);
      const wall = await setup();
      await wish(wall, 'same', home.address, 9 * second);
      expect(wall.page).toEqual([
        isSafe
          ? `done The wall is on home. It now closes this page and tries ${bare()}. If that doesn't work, it shows the code for this page again.`
          : `done The wall is on home and uses Flightdeck at ${bare()}. You can close this page.`,
      ]);
      expect(wall.state).toMatchObject({ setup: false, panel: sum(green) });
      expect(flash().kept).toMatchObject({ ssid: 'home', tower: home.address, proven: 1 });
      expect(first(home)).toMatchObject({ secured: true, connected: true });
    });

    onSafe.each(['fresh', 'same'] as const)(
      'opens the page again when nothing trusted answers there, keeps its key (%s), and tries again by itself',
      async (pairing) => {
        paired(home, '127.0.0.1:1');
        home.hub.show(green);
        keep(program(), state, { tower: '' });
        const before = flash().kept.key;
        isTrusted = false;
        const wall = await setup();
        await wish(wall, pairing, home.address, 40 * second);
        expect(wall.state.setup).toBe(true);
        expect(wires.asked).toEqual([]);
        expect(flash().kept).toMatchObject({ tower: home.address, proven: 0, key: before });
        isTrusted = true;
        await pass(wall, 6 * minute);
        expect(wall.state).toMatchObject({ setup: false, panel: sum(green) });
        expect(flash().kept).toMatchObject({ tower: home.address, proven: 1, key: before });
      },
    );

    it('forgets its key when the owner asked for that and the server answers, and takes a new one', async () => {
      const old = paired(home, home.address);
      home.hub.show(green);
      home.hub.resetKey(id);
      home.access.approveWall(id, 'Office', '127.0.0.1');
      const wall = await setup();
      expect(home.book.get(id)).toBeUndefined();
      await wish(wall, 'fresh', home.address);
      const key = home.book.get(id) ?? '';
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(key).not.toBe(old);
      expect(flash().kept).toMatchObject({
        key: { bytes: 32, sum: sum(Buffer.from(key, 'hex')) },
        proven: 1,
      });
      expect(wall.state).toMatchObject({ setup: false, panel: sum(green) });
    });

    onSafe(
      'forgets an address on the internet when the owner clears it, and looks on its own network again',
      async () => {
        paired(home, home.address);
        const wall = await setup();
        const dialled = wall.dialled.length;
        await wish(wall, 'same', '');
        expect(wall.sought).not.toEqual([]);
        expect(wall.dialled).toHaveLength(dialled);
        expect(wall.page.at(-1)).toMatch(/^error The wall joined home, but found no Flightdeck server there/);
        expect(flash().kept).toMatchObject({ tower: '', proven: 0 });
      },
    );
  });

  it('says that it is not paired when its saved server opens a stream and never proves the key', async () => {
    const fake = await pretender('0123456789abcdef0123456789abcdef', image(0x35), lightMessage(100));
    paired(home, fake.address);
    const wall = await boot(true);
    await pass(wall, minute);
    expect(wall.state.panel).toBe(
      awayScreen(program(), 'Not paired', 'Hold the button 3 s', 'to pair it again'),
    );
  });

  it('installs an update from its saved server, keeps it after five minutes of hearing that server, and takes a key only then', async () => {
    const bytes = await install();
    expect(wires.paths()).toEqual(['/wall 200', '/firmware.bin 200']);
    expect(wires.last('/wall')?.target).toContain('&caps=rle,state,btn,hmac,card,fade');
    expect(flash()).toMatchObject({ slot: 0, images: ['usb', sum(bytes)], kept: { trying: newer } });
    expect(flash().records.map((each) => `${each.state} ${String(each.slot)}`)).toEqual(['unset 0', 'new 1']);
    expect(home.book.size).toBe(0);

    const wall = await boot();
    await pass(wall, 2 * second);
    expect(wall.said).toContain(`wall ${newer}, 180000 bytes free`);
    expect(wires.last('/wall')?.target).toMatch(
      new RegExp(`\\?id=${id}&v=${newer}&.*&caps=rle,state,card,fade$`),
    );
    expect(first(home)).toMatchObject({
      version: newer,
      caps: ['rle', 'state', 'card', 'fade'],
      secured: false,
    });
    expect(wall.state.panel).toBe(sum(green));

    const stray = sum(Buffer.from('a key that came too early'));
    secrets.add(stray);
    wires.last('/wall')?.write(keyMessage(Buffer.from(stray, 'hex')));
    await pass(wall, 3 * second);
    expect(flash().kept).not.toHaveProperty('key');
    expect(first(home)).toMatchObject({ connected: true });

    await pass(wall, 295 * second - wall.state.t);
    expect(flash().records[1]).toMatchObject({ state: 'pending', slot: 1 });
    expect(flash().kept).toMatchObject({ trying: newer });
    expect(home.book.size).toBe(0);
    expect(wires.paths().slice(2)).toEqual(['/wall 200', ...(isSafe ? [] : ['/alive 200'])]);
    expect(wires.last('/alive')?.target ?? '').not.toContain('&sig=');

    await pass(wall, 15 * second);
    expect(flash().records[1]).toMatchObject({ state: 'valid', slot: 1 });
    expect(flash().kept).not.toHaveProperty('trying');
    const key = home.book.get(id) ?? '';
    expect(flash().kept).toMatchObject({ key: { bytes: 32, sum: sum(Buffer.from(key, 'hex')) } });
    expect(besidesReports().slice(3)).toEqual(['/wall 200', '/challenge 200', '/wall 200']);
    expect(streams()[2]?.target).toContain('&caps=rle,state,btn,hmac,card,fade');
    expect(streams()[3]?.target).toContain('&sig=');
    expect(first(home)).toMatchObject({ version: newer, secured: true, connected: true });
    expect(wall.left).toBeUndefined();
  });

  it('goes back to the old firmware when the new one never hears the server, and refuses that version after it', async () => {
    await install();
    const tried = await boot();
    tried.order(`cut ${home.address} refused`);
    await pass(tried, 359 * second);
    expect(tried.left).toBeUndefined();
    expect(flash().records[1]).toMatchObject({ state: 'pending', slot: 1 });
    await pass(tried, 3 * second);
    expect(tried.left).toBe('rollback');
    expect(tried.state.t).toBeGreaterThan(6 * minute);
    expect(tried.state.t).toBeLessThan(6 * minute + second);
    expect(flash().records.map((each) => `${each.state} ${String(each.slot)}`)).toEqual([
      'unset 0',
      'invalid 1',
    ]);

    const wall = await boot();
    expect(flash()).toMatchObject({ slot: 0, reset: 3 });
    await pass(wall, 20 * second);
    expect(wall.said).toContain(`wall ${settled}, 180000 bytes free`);
    expect(flash().kept).toMatchObject({ bad: newer });
    expect(flash().kept).not.toHaveProperty('trying');
    expect(first(home)).toMatchObject({ version: settled, update: newer, connected: true });
    expect(wires.paths()).toEqual([
      '/wall 200',
      '/firmware.bin 200',
      '/wall 200',
      ...(isSafe ? [] : ['/alive 200']),
    ]);
    expect(wall.said.filter((line) => line.startsWith('update'))).toEqual([]);
    expect(wall.state.panel).toBe(sum(green));
    expect(wall.left).toBeUndefined();
  });

  it('takes a version it refused once more after the power was off and on, and not after a restart', async () => {
    await install();
    const tried = await boot();
    tried.order(`cut ${home.address} refused`);
    await pass(tried, 362 * second);
    expect(tried.left).toBe('rollback');

    const back = await boot();
    await pass(back, 20 * second);
    expect(flash().kept).toMatchObject({ bad: newer });
    expect(wires.paths().filter((path) => path === '/firmware.bin 200')).toHaveLength(1);
    await back.off();

    const wall = await boot(true);
    expect(flash()).toMatchObject({ slot: 0, reset: 1 });
    await pass(wall, 5 * second);
    expect(flash().kept).not.toHaveProperty('bad');
    expect(wall.said).toContain(`update: ${settled} to ${newer}`);
    expect(wall.left).toBe('restart');
    expect(wires.paths().filter((path) => path === '/firmware.bin 200')).toHaveLength(2);
  });

  it('takes the same update again when the power was cut during its trial', async () => {
    await install();
    const tried = await boot();
    await pass(tried, 20 * second);
    expect(flash().records[1]).toMatchObject({ state: 'pending' });
    await tried.off();

    const wall = await boot(true);
    expect(flash()).toMatchObject({ slot: 0, reset: 1 });
    expect(flash().records[1]).toMatchObject({ state: 'aborted' });
    await pass(wall, 5 * second);
    expect(flash().kept).not.toHaveProperty('bad');
    expect(wall.left).toBe('restart');
    expect(wires.paths().filter((path) => path === '/firmware.bin 200')).toHaveLength(2);
  });

  onLan(
    'does not take an update from a server it found that has no key for it, and saves no address',
    async () => {
      const other = await station('other');
      offer(other, newer, 0x77);
      other.access.approveWall(id, 'Copy', '127.0.0.1');
      other.access.changeWall(id, { update: newer });
      other.hub.show(red);
      paired(home, home.address);
      const wall = await boot(true);
      wall.order(`cut ${home.address} refused`);
      await find(wall, other);
      expect(new Set(wires.paths(other.port))).toEqual(new Set(['/challenge 404']));
      expect(wires.paths(home.port)).toEqual([]);
      expect(flash()).toMatchObject({ images: ['usb', ''], kept: { tower: home.address } });
      expect(flash().kept).not.toHaveProperty('trying');
      expect(wall.state.panel).toBe(
        awayScreen(program(), 'New server found', 'Hold the button 3 s', 'to pair it again'),
      );
      expect(wall.left).toBeUndefined();
    },
  );

  onLan(
    'does not take an update from a found server that opens a stream and offers one without proof',
    async () => {
      const bytes = image(0x44);
      const fake = await pretender(
        'fedcba9876543210fedcba9876543210',
        bytes,
        offerMessage({ version: newer, sha256: sum(bytes), size: bytes.length }),
      );
      paired(home, home.address);
      const wall = await boot(true);
      wall.order(`cut ${home.address} refused`);
      await find(wall, fake);
      expect(wires.paths(fake.port)).toContain('/wall 200');
      expect(wires.last('/wall', fake.port)?.target).toContain(`&at=${fake.address}&sig=`);
      expect(wires.paths(fake.port)).not.toContain('/firmware.bin 200');
      expect(flash()).toMatchObject({ images: ['usb', ''], kept: { tower: home.address } });
      expect(flash().kept).not.toHaveProperty('trying');
      expect(wall.left).toBeUndefined();
    },
  );

  onLan(
    'follows its server to a new address once that server proved the key, and takes its update there',
    async () => {
      const bytes = offer(home, newer, 0x66);
      const key = paired(home, home.address);
      home.access.changeWall(id, { update: newer });
      home.hub.show(green);
      const moved = await door(home.hub, home.firmware);
      const wall = await boot(true);
      wall.order(`cut ${home.address} refused`);
      await find(wall, moved);
      expect(wires.paths(moved.port)).toEqual(['/challenge 200', '/wall 200', '/firmware.bin 200']);
      expect(wires.asked[1]?.target).toContain(`&at=${moved.address}&sig=`);
      expect(wires.asked[2]?.target).toMatch(new RegExp(`^/firmware\\.bin\\?id=${id}&c=1&sig=`));
      expect(wall.left).toBe('restart');
      expect(flash()).toMatchObject({
        images: ['usb', sum(bytes)],
        kept: { tower: moved.address, trying: newer, key: { sum: sum(Buffer.from(key, 'hex')) } },
      });
    },
  );

  onLan(
    'is refused when it reaches its server through an address that the server does not listen on',
    async () => {
      paired(home, home.address);
      home.hub.show(green);
      const relay = await listen((request, response) => {
        const done = wires.hold();
        const parts: Buffer[] = [];
        const upstream = connect(home.port, '127.0.0.1', () => {
          upstream.write(`GET ${request.url ?? '/'} HTTP/1.0\r\nHost: ${home.address}\r\n\r\n`);
        });
        upstream.on('error', () => undefined);
        upstream.on('data', (part: Buffer) => parts.push(part));
        upstream.on('close', () => {
          response.socket?.end(Buffer.concat(parts));
          done();
        });
      });
      const wall = await boot(true);
      wall.order(`cut ${home.address} refused`);
      await find(wall, relay);
      expect(wires.paths(home.port)).toContain('/challenge 200');
      expect(wires.last('/wall', home.port)).toMatchObject({ status: 401 });
      expect(wires.last('/wall', home.port)?.target).toContain(`&at=${relay.address}&sig=`);
      expect(wires.paths(home.port)).not.toContain('/wall 200');
      expect(flash().kept).toMatchObject({ tower: home.address });
      expect(wall.shown.map((each) => each.sum)).not.toContain(sum(green));
      expect(wall.left).toBeUndefined();
    },
  );

  it('keeps new firmware when its server only lost the key, and says that it is not paired', async () => {
    const bytes = offer(home, newer, 0x21);
    paired(home, home.address);
    home.access.changeWall(id, { update: newer });
    home.hub.show(green);
    const old = await boot(true);
    await pass(old, 5 * second);
    expect(old.left).toBe('restart');
    expect(wires.paths()).toEqual(['/challenge 200', '/wall 200', '/firmware.bin 200']);
    expect(flash()).toMatchObject({ images: ['usb', sum(bytes)] });

    home.hub.resetKey(id);
    const wall = await boot();
    await pass(wall, 299 * second);
    expect(flash().records[1]).toMatchObject({ state: 'pending' });
    await pass(wall, isSafe ? 32 * second : 5 * second);
    expect(flash().records[1]).toMatchObject({ state: 'valid' });
    expect(new Set(wires.paths().slice(3))).toEqual(new Set(['/challenge 404']));
    await pass(wall, 90 * second);
    expect(wall.left).toBeUndefined();
    expect(flash().kept).toHaveProperty('key');
    expect(wall.state.panel).toBe(
      awayScreen(program(newer), 'Not paired', 'Hold the button 3 s', 'to pair it again'),
    );
  });

  it('installs the update first when a key and an offer arrive together', async () => {
    const bytes = offer(home, newer, 0x12);
    plain();
    const wall = await boot(true);
    await pass(wall, 3 * second);
    expect(first(home)).toMatchObject({ approved: false, connected: true });
    home.access.approveWall(id, 'Office', '127.0.0.1');
    home.access.changeWall(id, { update: newer });
    expect(home.book.size).toBe(1);
    await pass(wall, 5 * second);
    expect(wall.left).toBe('restart');
    expect(wires.paths()).toEqual(['/wall 200', '/firmware.bin 200']);
    expect(flash()).toMatchObject({ images: ['usb', sum(bytes)], kept: { trying: newer } });
    expect(flash().kept).not.toHaveProperty('key');
  });

  it('goes to setup after a hold of three seconds, whenever that hold began while no server answered', async () => {
    plain();
    for (let late = 0; late < 8 * second; late += 500) {
      const wall = await boot(true);
      wall.order(`cut ${home.address} silent`);
      await pass(wall, 8 * second + late);
      expect(wall.state.setup).toBe(false);
      wall.order('button down');
      await pass(wall, 3200, 3200);
      wall.order('button up');
      await pass(wall, 6 * second);
      expect([late, wall.state.setup]).toEqual([late, true]);
      await wall.off();
    }
  });

  it('keeps a three-second hold when a quick tap fires before the main loop resumes', async () => {
    plain();
    for (let late = 0; late < 7 * second; late += 300) {
      const wall = await boot(true);
      wall.order(`cut ${home.address} silent`);
      await pass(wall, 8 * second + late);
      expect(wall.state.setup).toBe(false);
      wall.order('button down');
      await pass(wall, 3100, 3100);
      wall.order('button up');
      await pass(wall, 50, 50);
      wall.order('button down');
      await pass(wall, 100, 100);
      wall.order('button up');
      await pass(wall, 400, 400);
      await pass(wall, 6 * second);
      expect([late, wall.state.setup]).toEqual([late, true]);
      await wall.off();
    }
  });

  it('tells how it started to the server that knows it, and not to one that only answered', async () => {
    const starts = () =>
      new URL(`http://wall${wires.last('/wall')?.target ?? ''}`).searchParams.get('starts');
    const fake = await pretender('0123456789abcdef0123456789abcdef', image(0x36), lightMessage(100));
    paired(home, fake.address);
    home.hub.show(green);
    const wall = await boot(true);
    await pass(wall, 20 * second);
    await wall.off();
    expect(wires.paths(fake.port)).toContain('/wall 200');
    keep(program(), state, { tower: home.address });
    const again = await boot(true);
    await pass(again, 5 * second);
    await again.off();
    expect(first(home)).toMatchObject({ secured: true });
    expect(starts()).toHaveLength(2);
    const third = await boot(true);
    await pass(third, 5 * second);
    expect(starts()).toHaveLength(1);
  });

  it('gives up a stream on which no whole message arrives for a minute, and keeps one on which they do', async () => {
    let seen = 0;
    const slow = await listen((_request, response) => {
      seen += 1;
      response.useChunkedEncodingByDefault = false;
      response.writeHead(200, { Connection: 'close' });
      if (seen === 1) {
        const frame = pictureMessage(undefined, green);
        if (frame) response.write(frame);
      }
      response.write(Buffer.from([0x46, 0x08, 0x40, ...Array.from({ length: 8 }, () => 0xff)]));
      const drip = setInterval(() => response.write(Buffer.from([0])), 5 * second);
      response.on('close', () => clearInterval(drip));
    });
    keep(program(), state, { ssid: 'home', tower: slow.address, proven: '1' });
    const opened = () => wires.paths(slow.port).filter((path) => path.startsWith('/wall'));
    const wall = await boot(true);
    await pass(wall, 50 * second);
    expect(opened()).toEqual(['/wall 200']);
    expect(wall.state.panel).toBe(sum(green));
    await pass(wall, 30 * second);
    expect(opened()).toEqual(['/wall 200', '/wall 200']);
    expect(wall.state.panel).not.toBe(sum(green));
    await pass(wall, 90 * second);
    expect(opened().length).toBeGreaterThanOrEqual(3);
    expect(wall.state.panel).not.toBe(sum(green));
    expect(wall.shown.filter((each) => each.t > 65 * second && each.sum === sum(green))).toEqual([]);
    await wall.off();
    home.access.approveWall(id, 'Office', '127.0.0.1');
    home.hub.show(green);
    keep(program(), state, { tower: home.address });
    const well = await boot(true);
    await pass(well, 10 * second);
    const before = streams().length;
    await pass(well, 3 * minute);
    expect(first(home)).toMatchObject({ connected: true });
    expect(streams()).toHaveLength(before);
  });

  it('finishes bench cleanup even when a wall child exits abnormally or a closer fails', async () => {
    const order: string[] = [];
    const firstError = new Error('first wall failed');
    const closerError = new Error('closer failed');
    const finishError = new Error('finish failed');
    await expect(
      settleBench(
        [
          {
            off: async () => {
              order.push('wall-1');
              throw firstError;
            },
          },
          {
            off: async () => {
              order.push('wall-2');
            },
          },
        ],
        [
          async () => {
            order.push('close-1');
          },
          async () => {
            order.push('close-2');
            throw closerError;
          },
        ],
        () => {
          order.push('finish');
          throw finishError;
        },
      ),
    ).rejects.toBe(firstError);
    expect(order).toEqual(['wall-1', 'wall-2', 'close-2', 'close-1', 'finish']);

    await expect(
      settleBench([], [], () => {
        throw finishError;
      }),
    ).rejects.toBe(finishError);

    const probePorts = async (lines: readonly string[], pattern: RegExp) => {
      const closed: number[] = [];
      const fakeWires = {
        shut: async (port: number) => {
          closed.push(port);
          if (port === 1001) throw new Error('shut 1001 failed');
        },
      } as unknown as Wires;
      const script = `process.stdout.write(${JSON.stringify(`${lines.join('\n')}\n`)}); process.exit(13);`;
      const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      const fakeWall = Wall.fromProcess(child, fakeWires);
      await expect(fakeWall.off()).rejects.toThrow(pattern);
      await expect(fakeWall.off()).resolves.toBeUndefined();
      expect(closed).toEqual([1001, 1002]);
    };

    await probePorts(['open 1001', 'open 1002', 'broken boom'], /The bench said: broken boom/);
    await probePorts(['open 1001', 'open 1002'], /stopped with 13/);

    home.access.approveWall(id, 'Office', '127.0.0.1');
    plain();
    const broken = await boot(false);
    await pass(broken, 5 * second);
    broken.order('bogus');
    await expect(broken.off()).rejects.toThrow(/The bench said: broken/);
    await expect(broken.off()).resolves.toBeUndefined();
    const index = walls.indexOf(broken);
    if (index >= 0) walls.splice(index, 1);
  });

  it('never prints its key, in any state it goes through', async () => {
    plain();
    home.access.approveWall(id, 'Office', '127.0.0.1');
    home.hub.show(green);
    const wall = await boot(true);
    await pass(wall, 5 * second);
    await press(wall, 1);
    wall.order('button down');
    await pass(wall, 4 * second, 500);
    wall.order('button up');
    await pass(wall, 2 * second);
    await wall.off();
    const again = await boot(true);
    await pass(again, 5 * second);
    const key = home.book.get(id) ?? '';
    expect(flash().kept).toMatchObject({ key: { sum: sum(Buffer.from(key, 'hex')) } });
    expect(first(home)).toMatchObject({ secured: true, connected: true });
    const printed = Buffer.concat([wall.printed, again.printed, Buffer.from(JSON.stringify(flash()))]);
    expect(wall.said.length + again.said.length).toBeGreaterThan(3);
    expect(printed.includes(key)).toBe(false);
    expect(printed.includes(key.toUpperCase())).toBe(false);
    expect(printed.includes(Buffer.from(key, 'hex'))).toBe(false);
  });

  const lives: readonly { readonly known: string; readonly values: Readonly<Record<string, string>> }[] = [
    { known: 'has no key and never reached its server', values: {} },
    { known: 'has no key and reached its server before', values: { proven: '1' } },
    { known: 'has a key', values: { proven: '1', key: sum(Buffer.from('a key for the watchdog')) } },
  ];

  describe.each(lives)('a wall that $known', ({ values }) => {
    async function start(tower: string): Promise<Wall> {
      if (values.key !== undefined) secrets.add(values.key);
      keep(program(), state, { ssid: 'home', tower, ...values });
      return boot(true);
    }

    it('feeds its watchdog while a server takes its connection and says nothing', async () => {
      const mute = createPlainServer((socket) => socket.resume());
      mute.on('connection', (socket) => socket.on('error', () => undefined));
      await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
      wires.watchPlain(mute);
      closers.push(() => new Promise<void>((resolve) => mute.close(() => resolve())));
      const { port } = mute.address() as AddressInfo;
      const wall = await start(isSafe ? `https://${safeName}:${port}` : `127.0.0.1:${port}`);
      await pass(wall, 4 * minute);
      expect(wall.left).toBeUndefined();
      expect(wall.state.gap).toBeLessThan(watchdog);
      expect(wall.state.gap).toBeGreaterThan(second);
    });

    onSafe('feeds its watchdog while nobody answers what the address of its server is', async () => {
      const wall = await start(home.address);
      wall.order(`cut ${safeName} silent`);
      await pass(wall, 4 * minute);
      expect(wall.left).toBeUndefined();
      expect(wall.state.gap).toBeLessThan(watchdog);
      expect(wall.state.gap).toBeGreaterThan(10 * second);
      expect(wall.dialled).toEqual([]);
    });

    it('feeds its watchdog while nothing answers at the address of its server', async () => {
      const wall = await start(home.address);
      wall.order(`cut ${home.address} silent`);
      await pass(wall, 4 * minute);
      expect(wall.left).toBeUndefined();
      expect(wall.state.gap).toBeLessThan(watchdog);
      expect(wall.state.gap).toBeGreaterThan(second);
      expect(wires.paths()).toEqual([]);
    });
  });
});
