import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { type Pairing, WallHub, type WallHello, waitingPicture } from '../src/hub.ts';
import { NumberBook } from '../src/numbers.ts';
import { ConflictError, Vault } from '../src/vault.ts';
import { seal, signTarget } from '../src/wall-auth.ts';
import { cardMessage, type ClockStyle, type FirmwareOffer } from '../src/wire.ts';
import { Crash, CrashDisk, type Loss } from './support/crash-disk.ts';
import { clockCard, FakeWall, plainPicture } from './support/wall.ts';

const id = '0a1b2c';
const other = 'ffffff';
const files = {
  settings: '/data/settings.json',
  secrets: '/data/secrets.json',
  access: '/data/access.json',
  code: '/data/code.txt',
};
const offer: FirmwareOffer = { version: '0.7.0', sha256: 'c'.repeat(64), size: 900_000 };
const oneWrite = (name: string) => [
  `create ${name}.new`,
  `sync ${name}.new`,
  `rename ${name}.new`,
  'sync folder',
];
const losses: readonly Loss[] = ['nothing', 'names', 'contents'];

const hello = (changes: Partial<WallHello> = {}): WallHello => ({
  id,
  address: '10.1.2.3',
  version: '0.6.0',
  signal: -60,
  heap: 120_000,
  starts: '',
  caps: ['state', 'btn', 'hmac', 'card', 'film', 'fade'],
  ...changes,
});

interface Options {
  readonly disk?: CrashDisk;
  readonly most?: number;
  readonly firmware?: FirmwareOffer;
  readonly draw?: () => number;
  readonly style?: () => ClockStyle;
}

function setUp({ disk = new CrashDisk(), most, firmware, draw, style }: Options = {}) {
  const vault = new Vault(files, disk);
  const access = new Access({ file: files.access, codeFile: files.code, disk });
  const notes: string[] = [];
  const issued: string[] = [];
  const book = new NumberBook({ now: Date.now, most, draw });
  const issue = book.issue.bind(book);
  book.issue = () => {
    const number = issue();
    if (number !== undefined) issued.push(number);
    return number;
  };
  const hub = new WallHub({
    access,
    timezone: () => 'America/Chicago',
    firmware: () => firmware,
    style,
    note: (message) => notes.push(message),
    keys: {
      get: (wall) => vault.wallKey(wall),
      set: (wall, key) => vault.setWallKey(wall, key),
      waiting: (wall) => vault.waitingWallKey(wall),
      hold: (wall, key) => vault.setWallKey(wall, key, true),
    },
    pairByNumber: true,
    numbers: book,
  });
  hub.start();
  disk.log.length = 0;
  disk.crashAfter(Number.POSITIVE_INFINITY);
  const join = (changes: Partial<WallHello> = {}) => {
    const wall = new FakeWall();
    const link = hub.connect(hello(changes), wall);
    return { wall, link };
  };
  const numberOn = (wall: FakeWall): string | undefined =>
    issued.find((number) => wall.picture.equals(Buffer.from(waitingPicture(number, true))));
  const sign = (wall: string, key: Buffer, changes: Partial<WallHello> = {}) => {
    const nonce = hub.challenge(wall);
    if (nonce === undefined) return undefined;
    const target = signTarget(key, `/wall?id=${wall}&v=0.6.0&n=${nonce}&wn=${'1'.repeat(16)}`);
    const entry = hub.enter(wall, target);
    if (!entry) return undefined;
    const pipe = new FakeWall();
    pipe.expect(entry.keys.session);
    const caps: WallHello['caps'] = ['state', 'btn', 'hmac'];
    const link = hub.connect(hello({ id: wall, keys: entry.keys, films: [], caps, ...changes }), pipe);
    return link ? { wall: pipe, link, keys: entry.keys } : undefined;
  };
  return { disk, vault, access, hub, notes, join, numberOn, sign };
}

function failWrites(disk: CrashDisk, path: string): () => void {
  const create = disk.create.bind(disk);
  disk.create = (to, text) => {
    if (to.startsWith(path)) throw new Error('The disk is full.');
    create(to, text);
  };
  return () => {
    disk.create = create;
  };
}

function drawn(numbers: readonly number[]): () => number {
  let at = 0;
  return () => numbers[at++ % numbers.length] ?? 0;
}

const keyOn = (wall: FakeWall): Buffer | undefined => wall.of('K')[0];

function paired(options: Options = {}) {
  const all = setUp(options);
  const first = all.join();
  vi.advanceTimersByTime(100);
  all.hub.pair(all.numberOn(first.wall) ?? '', 'Hall', false);
  const key = keyOn(first.wall) ?? Buffer.alloc(0);
  const signed = all.sign(id, key);
  if (!signed) throw new Error('The wall could not sign.');
  all.access.changeWall(id, { update: offer.version, location: { latitude: 1, longitude: 2 } });
  vi.advanceTimersByTime(100);
  all.disk.log.length = 0;
  return { ...all, key, signed };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-28T18:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a connection without a signature, when walls are paired by number', () => {
  it('gets the time, a dim light, and a page with its number', () => {
    const { hub, join } = setUp({ draw: drawn([483_291]) });
    const { wall } = join();
    vi.advanceTimersByTime(100);
    expect(wall.of('T')).toHaveLength(1);
    expect(wall.lights).toEqual([40]);
    expect(wall.picture).toEqual(Buffer.from(waitingPicture('483291', true)));
    expect(hub.waiting).toEqual({ total: 1, numbered: 1 });
    expect(hub.list()).toEqual([]);
  });

  it('never gets a page of the show, a card, a theme, or an offer, whatever its id is', () => {
    const { access, vault, hub, join } = setUp({ firmware: offer });
    access.approveWall(id, 'Hall', '10.1.2.3', false, offer.version);
    access.approveWall(other, 'Kitchen', null, true, offer.version);
    vault.setWallKey(other, 'a'.repeat(64));
    const guests = [join(), join({ id: other }), join({ id: '000001' })];
    hub.show(plainPicture(9));
    hub.showPage({ picture: plainPicture(8), wears: 'none' });
    hub.showCard(clockCard());
    hub.setFilm({ id: 'abcdef01', sha256: 'd'.repeat(64), body: new Uint8Array(64) });
    hub.setLight({ on: true, brightness: 90, alert: false });
    access.changeWall(id, { update: offer.version });
    vi.advanceTimersByTime(60_000);
    for (const { wall } of guests) {
      const kinds = new Set(wall.heard.map(({ kind }) => kind));
      expect([...kinds].sort()).toEqual(['C', 'F', 'L', 'T']);
      expect(wall.lights).toEqual([40]);
      expect(wall.of('F')).toHaveLength(1);
      expect(wall.picture).not.toEqual(Buffer.from(plainPicture(9)));
      expect(wall.picture).not.toEqual(Buffer.from(plainPicture(8)));
    }
    expect(hub.expectedFirmware('10.1.2.3')).toBeUndefined();
    expect(hub.audience).toEqual({ cards: false, pictures: true, films: undefined });
    expect(Buffer.from(cardMessage(clockCard())).length).toBeGreaterThan(0);
  });

  it('shows the same page whether its id has a record or not', () => {
    const { access, vault, join } = setUp({ draw: drawn([111_111, 111_111, 222_222]) });
    access.approveWall(other, 'Kitchen', null, true);
    vault.setWallKey(other, 'a'.repeat(64));
    const fresh = join();
    const again = join({ id: other });
    vi.advanceTimersByTime(100);
    expect(fresh.wall.picture).toEqual(Buffer.from(waitingPicture('111111', true)));
    expect(again.wall.picture).toEqual(Buffer.from(waitingPicture('222222', true)));
  });

  it('is never replaced: two under one id wait side by side, each with its own number', () => {
    const { hub, join, numberOn } = setUp();
    const first = join();
    const second = join();
    vi.advanceTimersByTime(100);
    expect(first.wall.closed).toBe(0);
    expect(second.wall.closed).toBe(0);
    expect(numberOn(first.wall)).not.toBe(numberOn(second.wall));
    expect(hub.waiting).toEqual({ total: 2, numbered: 2 });
  });

  it('is the ninth and gets no place, while a wall with a key still gets in', () => {
    const { access, vault, hub, join, sign } = setUp();
    access.approveWall(other, 'Kitchen', null, true);
    vault.setWallKey(other, 'a'.repeat(64));
    const guests = Array.from({ length: 8 }, () => join());
    expect(guests.every(({ link }) => link !== undefined)).toBe(true);
    expect(join().link).toBeUndefined();
    expect(join({ id: '000001' }).link).toBeUndefined();
    expect(sign(other, Buffer.alloc(32, 0xaa))).toBeDefined();
    expect(hub.waiting.total).toBe(8);
    const [gone] = guests;
    if (gone?.link) hub.gone(id, gone.link);
    expect(join().link).toBeDefined();
  });

  it('is closed after a quarter of an hour, and its number goes to nobody for ten minutes', () => {
    const { hub, join, numberOn } = setUp({ draw: drawn([5, 5, 5, 6, 5]) });
    const first = join();
    vi.advanceTimersByTime(100);
    expect(numberOn(first.wall)).toBe('000005');
    vi.advanceTimersByTime(15 * 60_000);
    expect(first.wall.closed).toBe(1);
    expect(hub.waiting.total).toBe(0);
    expect(hub.pair('000005', 'Hall', false)).toEqual({ state: 'unknown' });
    const second = join();
    vi.advanceTimersByTime(100);
    expect(numberOn(second.wall)).toBe('000006');
    vi.advanceTimersByTime(10 * 60_000);
    const third = join();
    vi.advanceTimersByTime(100);
    expect(numberOn(third.wall)).toBe('000005');
  });

  it('keeps getting the time, hears of a new style, and is closed when it takes no data', () => {
    let hour24 = false;
    const { disk, hub, join, numberOn } = setUp({ style: () => ({ hour24, dayFirst: false }) });
    const { wall } = join();
    const quiet = join();
    vi.advanceTimersByTime(1100);
    const [times, styles] = [wall.of('T').length, wall.of('C').length];
    expect(styles).toBe(1);
    vi.advanceTimersByTime(15_000);
    expect(wall.of('T')).toHaveLength(times + 3);
    hour24 = true;
    quiet.wall.slow = true;
    vi.advanceTimersByTime(1000);
    expect(wall.of('C')).toHaveLength(2);
    expect(wall.of('C')[1]).not.toEqual(wall.of('C')[0]);
    const stuck = numberOn(quiet.wall) ?? '';
    const told: number[] = [];
    hub.on('changed', () => told.push(hub.waiting.total));
    disk.log.length = 0;
    vi.advanceTimersByTime(13_000);
    expect(quiet.wall.closed).toBe(1);
    expect(wall.closed).toBe(0);
    expect(hub.waiting).toEqual({ total: 1, numbered: 1 });
    expect(told).toEqual([1]);
    expect(hub.pair(stuck, 'Hall', false)).toEqual({ state: 'unknown' });
    expect(disk.log).toEqual([]);
  });

  it('cannot be paired once its link is closed, also before the hub looked at it again', () => {
    const { disk, hub, join, numberOn } = setUp();
    const { wall, link } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    link?.close();
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'unknown' });
    expect(hub.waiting.total).toBe(0);
    expect(disk.log).toEqual([]);
    expect(wall.of('K')).toEqual([]);
  });

  it('is gone at once when the hub stops: its number names nobody and nothing is written', () => {
    const { disk, hub, join, numberOn } = setUp({ draw: drawn([5, 5, 6]) });
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    expect(number).toBe('000005');
    hub.stop();
    expect(wall.closed).toBe(1);
    expect(hub.waiting).toEqual({ total: 0, numbered: 0 });
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'unknown' });
    expect(disk.log).toEqual([]);
    expect(wall.of('K')).toEqual([]);
    const next = join();
    vi.advanceTimersByTime(100);
    expect(numberOn(next.wall)).toBe('000006');
  });

  it('gets no number and a page that asks to wait when it cannot take a key', () => {
    const { hub, join, numberOn } = setUp();
    const { wall } = join({ caps: ['state', 'card'] });
    const old = join({ caps: undefined });
    vi.advanceTimersByTime(20 * 1000);
    expect(wall.picture).toEqual(Buffer.from(waitingPicture(undefined, false)));
    expect(old.wall.picture).toEqual(Buffer.from(waitingPicture(undefined, false)));
    expect(numberOn(wall)).toBeUndefined();
    expect(hub.waiting).toEqual({ total: 2, numbered: 0 });
  });

  it('waits without a number when the ration is used up, and gets one later, oldest first', () => {
    const { hub, join, numberOn } = setUp({ most: 2 });
    const early = [join(), join({ id: '000001' })];
    vi.advanceTimersByTime(9 * 60_000);
    const third = join({ id: '000002' });
    const fourth = join({ id: '000003' });
    vi.advanceTimersByTime(100);
    expect(third.wall.picture).toEqual(Buffer.from(waitingPicture(undefined, true)));
    expect(hub.waiting).toEqual({ total: 4, numbered: 2 });
    for (const { link } of early) if (link) hub.gone(id, link);
    vi.advanceTimersByTime(50_000);
    expect(numberOn(third.wall)).toBeUndefined();
    vi.advanceTimersByTime(12_000);
    expect(numberOn(third.wall)).toBeDefined();
    expect(numberOn(fourth.wall)).toBeDefined();
    expect(third.wall.closed).toBe(0);
  });

  it('gives the next number to the oldest that waits, also when a younger one came first to mind', () => {
    const { hub, join, numberOn } = setUp({ most: 1 });
    const holder = join();
    const older = join({ id: '000001' });
    const younger = join({ id: '000002' });
    vi.advanceTimersByTime(10 * 60_000 + 1000);
    expect(numberOn(older.wall)).toBeDefined();
    expect(numberOn(younger.wall)).toBeUndefined();
    expect(holder.wall.closed).toBe(0);
    expect(hub.waiting.numbered).toBe(2);
  });

  it('is not trusted by its address, also when an older record names that address', () => {
    const { access, hub, join } = setUp({ firmware: offer });
    access.approveWall(id, 'Hall', '10.1.2.3', false, offer.version);
    const { wall } = join();
    hub.show(plainPicture(9));
    access.changeWall(id, { name: 'Hallway' });
    vi.advanceTimersByTime(60_000);
    expect(wall.of('K')).toEqual([]);
    expect(wall.of('U')).toEqual([]);
    expect(wall.picture).not.toEqual(Buffer.from(plainPicture(9)));
    expect(hub.list()[0]).toMatchObject({ id, connected: false });
  });
});

describe('typing a number', () => {
  it('changes nothing when no connection shows it', () => {
    const { disk, hub, join } = setUp({ draw: drawn([42]) });
    const { wall } = join();
    expect(hub.pair('000043', 'Hall', false)).toEqual({ state: 'unknown' });
    expect(hub.pair('', 'Hall', true)).toEqual({ state: 'unknown' });
    expect(disk.log).toEqual([]);
    expect(wall.of('K')).toEqual([]);
    expect(hub.waiting.total).toBe(1);
  });

  it('pairs a new wall: the key waits in the file, then the record, then K on that connection, which ends', () => {
    const { disk, vault, access, hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'sent', id });
    expect(disk.log).toEqual([...oneWrite('secrets.json'), ...oneWrite('access.json')]);
    const key = keyOn(wall);
    expect(key?.toString('hex')).toBe(vault.waitingWallKey(id));
    expect(vault.wallKey(id)).toBeUndefined();
    expect(access.wall(id)).toMatchObject({ name: 'Hall', secured: true, address: null });
    expect(wall.closed).toBe(1);
    expect(hub.waiting.total).toBe(0);
    expect(hub.pair(number, 'Hall', true)).toEqual({ state: 'unknown' });
    expect(hub.list()[0]).toMatchObject({ id, connected: false, pairing: 'waiting' });
  });

  it('says paired only after a connection signed with the new key', () => {
    const { disk, vault, hub, join, numberOn, sign } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    const key = keyOn(wall) ?? Buffer.alloc(0);
    expect(hub.list()[0]?.pairing).toBe('waiting');
    disk.log.length = 0;
    const signed = sign(id, key);
    expect(signed).toBeDefined();
    expect(disk.log).toEqual(oneWrite('secrets.json'));
    expect(vault.wallKey(id)).toBe(key.toString('hex'));
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(hub.list()[0]).toMatchObject({ id, connected: true, secured: true, pairing: null });
    hub.show(plainPicture(9));
    vi.advanceTimersByTime(100);
    expect(signed?.wall.picture).toEqual(Buffer.from(plainPicture(9)));
    expect(signed?.wall.check?.wrong).toBe(0);
  });

  it('says that a pairing did not finish when no signed connection came for two minutes', () => {
    const { hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    const changes: (string | null | undefined)[] = [];
    hub.on('changed', () => changes.push(hub.list()[0]?.pairing));
    vi.advanceTimersByTime(2 * 60_000 - 1000);
    expect(hub.list()[0]?.pairing).toBe('waiting');
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(hub.list()[0]?.pairing).toBe('stalled');
    vi.advanceTimersByTime(1000);
    expect(changes).toEqual(['stalled']);
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual(['stalled']);
  });

  it('tells its listeners once when a pairing did not finish', () => {
    const { hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const told: unknown[] = [];
    hub.on('changed', () => told.push(hub.list()[0]?.pairing));
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    vi.advanceTimersByTime(10 * 60_000);
    expect(told).toEqual(['waiting', 'stalled']);
  });

  it('gives the typed number to nobody for ten minutes after its wall got the key', () => {
    const { hub, join, numberOn } = setUp({ draw: drawn([5, 5, 5, 6, 5]) });
    const first = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(first.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    expect(hub.pair('000005', 'Hall', true)).toEqual({ state: 'unknown' });
    const second = join({ id: other });
    vi.advanceTimersByTime(100);
    expect(numberOn(second.wall)).toBe('000006');
    vi.advanceTimersByTime(10 * 60_000);
    const third = join({ id: '000001' });
    vi.advanceTimersByTime(100);
    expect(numberOn(third.wall)).toBe('000005');
  });

  it('does not turn a waiting key into a paired wall when the server starts again', () => {
    const first = setUp();
    const { wall } = first.join();
    vi.advanceTimersByTime(100);
    first.hub.pair(first.numberOn(wall) ?? '', 'Hall', false);
    const key = keyOn(wall) ?? Buffer.alloc(0);
    const later = setUp({ disk: first.disk.restart('names') });
    expect(later.hub.list()[0]).toMatchObject({ id, pairing: 'stalled', connected: false });
    expect(later.sign(id, key)).toBeDefined();
    expect(later.hub.list()[0]).toMatchObject({ id, pairing: null, connected: true });
  });

  it('sends the key down the connection that showed the number, and no other under that id', () => {
    const { hub, join, numberOn } = setUp();
    const intruder = join();
    const owner = join();
    const later = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(owner.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    expect(owner.wall.of('K')).toHaveLength(1);
    expect(intruder.wall.of('K')).toEqual([]);
    expect(later.wall.of('K')).toEqual([]);
    expect(intruder.wall.closed).toBe(0);
    expect(numberOn(intruder.wall)).toBeDefined();
    expect(hub.waiting).toEqual({ total: 2, numbered: 2 });
  });

  it('changes nothing and keeps the number good when the key cannot be written', () => {
    const { disk, vault, access, hub, join, numberOn, notes } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    const before = disk.read(files.secrets);
    disk.crashAfter(1);
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'failed' });
    expect(disk.read(files.secrets)).toBe(before);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(access.wall(id)).toBeUndefined();
    expect(wall.of('K')).toEqual([]);
    expect(wall.closed).toBe(0);
    expect(notes.at(-1)).toMatch(/not paired/);
    disk.crashAfter(Number.POSITIVE_INFINITY);
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'sent', id });
  });

  it('takes the waiting key out again when the record of a new wall cannot be written', () => {
    const disk = new CrashDisk();
    const { vault, access, hub, join, numberOn } = setUp({ disk });
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    const stop = failWrites(disk, files.access);
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'failed' });
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(JSON.parse(disk.read(files.secrets) ?? '{}')).toEqual({});
    expect(access.wall(id)).toBeUndefined();
    expect(wall.of('K')).toEqual([]);
    expect(wall.closed).toBe(0);
    stop();
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'sent', id });
  });

  it('sends no key while the record is on the disk but its folder could not be synced', () => {
    const { disk, vault, access, hub, join, numberOn, notes } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    const told: unknown[] = [];
    hub.on('changed', () => told.push(hub.list()[0]?.pairing));
    disk.failOnce(7, 'before');
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'failed' });
    expect(told).toEqual(['stalled']);
    expect(notes.at(-1)).toMatch(/not paired/);
    expect(wall.of('K')).toEqual([]);
    expect(wall.closed).toBe(0);
    expect(access.wall(id)).toMatchObject({ name: 'Hall', secured: true });
    const held = vault.waitingWallKey(id);
    expect(held).toBeDefined();
    expect(hub.list()[0]).toMatchObject({ id, pairing: 'stalled' });
    const lost = setUp({ disk: disk.restart('names') });
    expect([lost.access.wall(id), lost.vault.waitingWallKey(id)]).toEqual([undefined, held]);
    expect(hub.pair(number, 'Other', false)).toEqual({ state: 'confirm', id, name: 'Hall' });
    disk.log.length = 0;
    expect(hub.pair(number, 'Other', true)).toEqual({ state: 'sent', id });
    expect(disk.log).toEqual(oneWrite('secrets.json'));
    const sent = keyOn(wall)?.toString('hex');
    expect(sent).not.toBe(held);
    for (const loss of losses) {
      const after = setUp({ disk: disk.restart(loss) });
      expect(after.access.wall(id)).toMatchObject({ name: 'Hall' });
      expect(after.vault.waitingWallKey(id)).toBe(sent);
    }
  });

  it('keeps the key of a record that is on the disk when a second try fails too', () => {
    for (const second of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const { disk, vault, hub, join, numberOn } = setUp();
      const { wall } = join();
      vi.advanceTimersByTime(100);
      const number = numberOn(wall) ?? '';
      disk.failOnce(7, 'after');
      disk.blind = files.access;
      expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'failed' });
      disk.blind = undefined;
      disk.failOnce(second, 'before');
      expect(hub.pair(number, 'Other', false)).toEqual({ state: 'failed' });
      expect(wall.of('K')).toEqual([]);
      const kept = vault.waitingWallKey(id);
      expect(kept).toBeDefined();
      for (const loss of losses) {
        const after = setUp({ disk: disk.restart(loss) });
        expect(after.access.wall(id)).toBeDefined();
        expect(after.vault.waitingWallKey(id)).toBeDefined();
      }
    }
  });

  it('keeps a key for a wall whose removal failed when a pairing after it fails too', () => {
    for (const second of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const { disk, vault, access, hub, join, numberOn } = setUp();
      const first = join();
      vi.advanceTimersByTime(100);
      hub.pair(numberOn(first.wall) ?? '', 'Hall', false);
      const stop = failWrites(disk, files.access);
      expect(() => access.removeWall(id)).toThrow(/disk is full/);
      stop();
      const again = join();
      vi.advanceTimersByTime(100);
      disk.failOnce(second, 'before');
      expect(hub.pair(numberOn(again.wall) ?? '', 'Other', false)).toEqual({ state: 'failed' });
      expect(again.wall.of('K')).toEqual([]);
      expect(vault.waitingWallKey(id)).toBeDefined();
      for (const loss of losses) {
        const after = setUp({ disk: disk.restart(loss) });
        expect(after.access.wall(id)).toBeDefined();
        expect(after.vault.waitingWallKey(id)).toBeDefined();
      }
    }
  });

  it('keeps the waiting key when it cannot tell whether the record reached the disk', () => {
    const disk = new CrashDisk();
    const { vault, access, hub, join, numberOn, notes } = setUp({ disk });
    const { wall } = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(wall) ?? '';
    const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
    let writes = 0;
    let blind = false;
    disk.syncFolder = (path) => {
      syncFolder(path);
      writes += 1;
      blind = writes === 2;
      if (blind) throw new Error('The folder could not be synced.');
    };
    disk.read = (path) => {
      if (blind && path === files.access) throw new Error('The file could not be read.');
      return read(path);
    };
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'failed' });
    expect(wall.of('K')).toEqual([]);
    expect(wall.closed).toBe(0);
    expect(notes.at(-1)).toMatch(/not paired/);
    expect(access.wall(id)).toBeUndefined();
    const held = vault.waitingWallKey(id);
    expect(held).toBeDefined();
    for (const loss of losses) {
      const after = setUp({ disk: disk.restart(loss) });
      expect(after.access.wall(id)).toMatchObject({ name: 'Hall' });
      expect(after.vault.waitingWallKey(id)).toBe(held);
    }
    blind = false;
    expect(hub.pair(number, 'Hall', false)).toEqual({ state: 'sent', id });
    expect(keyOn(wall)?.toString('hex')).toBe(vault.waitingWallKey(id));
    expect(access.wall(id)).toMatchObject({ name: 'Hall' });
  });

  it('lets no connection in that signed for a wall whose record is gone', () => {
    const { access, hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    const key = keyOn(wall) ?? Buffer.alloc(0);
    const nonce = hub.challenge(id) ?? '';
    const entry = hub.enter(id, signTarget(key, `/wall?id=${id}&v=0.6.0&n=${nonce}&wn=${'1'.repeat(16)}`));
    expect(entry).toBeDefined();
    access.removeWall(id);
    const late = new FakeWall();
    expect(hub.connect(hello({ keys: entry?.keys, films: [] }), late)).toBeUndefined();
    expect(hub.list()).toEqual([]);
    expect(hub.waiting.total).toBe(0);
    expect(late.heard).toEqual([]);
  });

  it('keeps a pairing open when the record of an older wall cannot be marked as secured', () => {
    const { disk, vault, access, hub, join, numberOn, sign, notes } = setUp();
    access.approveWall(id, 'Hall', '10.1.2.3', false);
    const { wall } = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(wall) ?? '', '', true)).toEqual({ state: 'sent', id });
    const key = keyOn(wall) ?? Buffer.alloc(0);
    const told: unknown[] = [];
    hub.on('changed', () => told.push(hub.list()[0]?.pairing));
    const stop = failWrites(disk, files.access);
    expect(sign(id, key)).toBeUndefined();
    expect(notes.at(-1)).toMatch(/could not connect/);
    expect(vault.waitingWallKey(id)).toBe(key.toString('hex'));
    expect(vault.wallKey(id)).toBeUndefined();
    expect(hub.list()[0]).toMatchObject({ connected: false, pairing: 'waiting' });
    expect(told).toEqual([]);
    stop();
    expect(sign(id, key)).toBeDefined();
    expect(access.wall(id)).toMatchObject({ secured: true });
    expect(hub.list()[0]).toMatchObject({ connected: true, secured: true, pairing: null });
  });

  it('refuses a signed connection when the key cannot be marked as in use, and takes the next one', () => {
    const { disk, vault, hub, join, numberOn, sign, notes } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    const key = keyOn(wall) ?? Buffer.alloc(0);
    disk.crashAfter(0);
    expect(sign(id, key)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBe(key.toString('hex'));
    expect(hub.list()[0]).toMatchObject({ connected: false, pairing: 'waiting' });
    expect(notes.at(-1)).toMatch(/could not connect/);
    disk.crashAfter(Number.POSITIVE_INFINITY);
    expect(sign(id, key)).toBeDefined();
    expect(hub.list()[0]).toMatchObject({ connected: true, pairing: null });
  });

  it('leaves a waiting key without a record worth nothing', () => {
    const { vault, hub, sign } = setUp();
    vault.setWallKey(id, 'a'.repeat(64), true);
    expect(hub.challenge(id)).toBeUndefined();
    expect(sign(id, Buffer.alloc(32, 0xaa))).toBeUndefined();
    expect(hub.list()).toEqual([]);
  });

  it('deletes a waiting key when its wall is removed', () => {
    const { vault, access, hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(wall) ?? '', 'Hall', false);
    access.removeWall(id);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(hub.challenge(id)).toBeUndefined();
    expect(hub.list()).toEqual([]);
  });

  it('keeps the key of a wall whose removal cannot be written, and still lets nothing in', () => {
    for (const signs of [false, true]) {
      const { disk, vault, access, hub, join, numberOn, sign } = setUp();
      const { wall } = join();
      vi.advanceTimersByTime(100);
      hub.pair(numberOn(wall) ?? '', 'Hall', false);
      const key = keyOn(wall) ?? Buffer.alloc(0);
      const signed = signs ? sign(id, key) : undefined;
      const sealed = signed?.wall.of('S').length;
      const stop = failWrites(disk, files.access);
      expect(() => access.removeWall(id)).toThrow(/disk is full/);
      expect(vault.wallKey(id) ?? vault.waitingWallKey(id)).toBe(key.toString('hex'));
      expect(hub.challenge(id)).toBeUndefined();
      expect(hub.list()).toEqual([]);
      if (signed) expect([signed.wall.closed, signed.wall.of('S').length]).toEqual([1, sealed]);
      stop();
      const after = setUp({ disk: disk.restart('names') });
      expect(after.access.wall(id)).toMatchObject({ name: 'Hall' });
      expect(after.sign(id, key)).toBeDefined();
    }
  });

  it.each(losses)(
    'keeps the key of a wall until its removal is on the disk, whenever the power goes (%s lost)',
    (loss) => {
      for (const signs of [false, true]) {
        const probe = setUp();
        const first = probe.join();
        vi.advanceTimersByTime(100);
        probe.hub.pair(probe.numberOn(first.wall) ?? '', 'Hall', false);
        if (signs) probe.sign(id, keyOn(first.wall) ?? Buffer.alloc(0));
        probe.disk.log.length = 0;
        probe.disk.crashAfter(Number.POSITIVE_INFINITY);
        probe.access.removeWall(id);
        expect(probe.disk.log).toEqual([...oneWrite('access.json'), ...oneWrite('secrets.json')]);
        for (let cut = 0; cut <= 8; cut += 1) {
          const run = setUp();
          const guest = run.join();
          vi.advanceTimersByTime(100);
          run.hub.pair(run.numberOn(guest.wall) ?? '', 'Hall', false);
          const key = keyOn(guest.wall) ?? Buffer.alloc(0);
          if (signs) run.sign(id, key);
          run.disk.cutPowerAfter(cut);
          try {
            run.access.removeWall(id);
          } catch (cause) {
            expect(cause).toBeInstanceOf(Crash);
          }
          expect(run.hub.challenge(id)).toBeUndefined();
          const after = setUp({ disk: run.disk.restart(loss) });
          const kept = after.vault.wallKey(id) ?? after.vault.waitingWallKey(id);
          if (after.access.wall(id)) expect(kept).toBe(key.toString('hex'));
          if (cut === 8) expect([after.access.wall(id), kept]).toEqual([undefined, undefined]);
        }
      }
    },
  );

  it.each(losses)(
    'never leaves a record without its key when the power goes at any write (%s lost)',
    (loss) => {
      const probe = setUp();
      const { wall } = probe.join();
      vi.advanceTimersByTime(100);
      probe.hub.pair(probe.numberOn(wall) ?? '', 'Hall', false);
      const steps = probe.disk.stepsTaken;
      expect(steps).toBe(8);
      for (let cut = 0; cut <= steps; cut += 1) {
        const run = setUp();
        const guest = run.join();
        vi.advanceTimersByTime(100);
        run.disk.cutPowerAfter(cut);
        const result = run.hub.pair(run.numberOn(guest.wall) ?? '', 'Hall', false);
        const sent = keyOn(guest.wall);
        const after = setUp({ disk: run.disk.restart(loss) });
        const record = after.access.wall(id);
        const waiting = after.vault.waitingWallKey(id);
        if (record) expect(waiting).toBeDefined();
        if (!record) expect(after.hub.challenge(id)).toBeUndefined();
        expect(after.vault.wallKey(id)).toBeUndefined();
        expect(sent !== undefined).toBe(cut === steps);
        expect(result.state).toBe(sent ? 'sent' : 'failed');
        if (sent) expect([record?.name, waiting]).toEqual(['Hall', sent.toString('hex')]);
        if (sent) expect(after.sign(id, sent)).toBeDefined();
      }
    },
  );
});

describe('pairing a wall again', () => {
  it('asks first, and names the wall', () => {
    const { disk, hub, join, numberOn, signed } = paired();
    const again = join();
    vi.advanceTimersByTime(100);
    const result: Pairing = hub.pair(numberOn(again.wall) ?? '', 'Other name', false);
    expect(result).toEqual({ state: 'confirm', id, name: 'Hall' });
    expect(disk.log).toEqual([]);
    expect(again.wall.of('K')).toEqual([]);
    expect(signed.wall.closed).toBe(0);
    expect(hub.waiting.total).toBe(1);
  });

  it('ends the old connection, takes back its offer, and replaces the key in one write; the record stays', () => {
    const { disk, vault, access, hub, join, numberOn, signed, key } = paired({ firmware: offer });
    expect(hub.signedFirmware(id)).toEqual(offer);
    const record = disk.read(files.access);
    const again = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(again.wall) ?? '', 'Other name', true)).toEqual({ state: 'sent', id });
    expect(disk.log).toEqual(oneWrite('secrets.json'));
    expect(disk.read(files.access)).toBe(record);
    expect(access.wall(id)).toMatchObject({ name: 'Hall', update: offer.version });
    expect(signed.wall.closed).toBe(1);
    expect(hub.signedFirmware(id)).toBeUndefined();
    expect(hub.signedBy(id, signTarget(signed.keys.session, `/alive?id=${id}&c=1`))).toBeUndefined();
    const fresh = keyOn(again.wall) ?? Buffer.alloc(0);
    expect(fresh.equals(key)).toBe(false);
    expect(vault.waitingWallKey(id)).toBe(fresh.toString('hex'));
    expect(vault.wallKey(id)).toBeUndefined();
    expect(hub.list()[0]).toMatchObject({ connected: false, pairing: 'waiting' });
  });

  it('accepts no signature with the old key afterwards, and offers the update again to the new one', () => {
    const { hub, join, numberOn, sign, key } = paired({ firmware: offer });
    const again = join();
    vi.advanceTimersByTime(100);
    hub.pair(numberOn(again.wall) ?? '', 'Hall', true);
    expect(sign(id, key)).toBeUndefined();
    const fresh = keyOn(again.wall) ?? Buffer.alloc(0);
    const signed = sign(id, fresh);
    expect(signed).toBeDefined();
    vi.advanceTimersByTime(100);
    expect(signed?.wall.of('S')).toHaveLength(1);
    expect(hub.signedFirmware(id)).toEqual(offer);
    expect(hub.list()[0]).toMatchObject({ connected: true, pairing: null });
  });

  it('sends no key while an offer is out: the offer is taken back before the key is saved', () => {
    const { vault, hub, join, numberOn, signed } = paired({ firmware: offer });
    expect(signed.wall.of('S')).toHaveLength(1);
    const again = join();
    vi.advanceTimersByTime(100);
    const order: string[] = [];
    signed.wall.onHeard = ({ kind }) => order.push(`old ${kind}`);
    again.wall.onHeard = ({ kind }) => {
      if (kind === 'K') order.push(hub.signedFirmware(id) ? 'K with an offer out' : 'K');
    };
    const save = vault.setWallKey.bind(vault);
    vault.setWallKey = (wall, key, waiting) => {
      order.push(
        `save, old connection closed ${signed.wall.closed}, offer ${hub.signedFirmware(id)?.version}`,
      );
      save(wall, key, waiting);
    };
    hub.pair(numberOn(again.wall) ?? '', 'Hall', true);
    expect(order).toEqual(['save, old connection closed 1, offer undefined', 'K']);
  });

  it('keeps the old key and lets the wall back in when the new key cannot be written', () => {
    const { disk, vault, hub, join, numberOn, sign, signed, key } = paired();
    const again = join();
    vi.advanceTimersByTime(100);
    disk.crashAfter(2);
    expect(hub.pair(numberOn(again.wall) ?? '', 'Hall', true)).toEqual({ state: 'failed' });
    disk.crashAfter(Number.POSITIVE_INFINITY);
    expect(vault.wallKey(id)).toBe(key.toString('hex'));
    expect(signed.wall.closed).toBe(1);
    expect(again.wall.of('K')).toEqual([]);
    expect(sign(id, key)).toBeDefined();
    expect(hub.pair(numberOn(again.wall) ?? '', 'Hall', true)).toEqual({ state: 'sent', id });
  });

  it('says at once that a pairing did not finish when a later one put its key in the file and failed', () => {
    for (const [step, pairing] of [
      [0, 'waiting'],
      [3, 'stalled'],
    ] as const) {
      const { disk, vault, hub, join, numberOn } = setUp();
      const first = join();
      vi.advanceTimersByTime(100);
      hub.pair(numberOn(first.wall) ?? '', 'Hall', false);
      const sent = keyOn(first.wall)?.toString('hex');
      expect(hub.list()[0]?.pairing).toBe('waiting');
      const second = join();
      vi.advanceTimersByTime(100);
      disk.failOnce(step, 'before');
      expect(hub.pair(numberOn(second.wall) ?? '', 'Hall', true)).toEqual({ state: 'failed' });
      expect(second.wall.of('K')).toEqual([]);
      expect(vault.waitingWallKey(id) === sent).toBe(pairing === 'waiting');
      expect(hub.list()[0]?.pairing).toBe(pairing);
    }
  });

  it('sends no key when the key file can be neither synced nor read, and writes no key until it starts again', () => {
    const { disk, vault, hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    disk.failOnce(2, 'after');
    disk.blind = files.secrets;
    disk.glimpses = 1;
    expect(hub.pair(numberOn(wall) ?? '', 'Hall', false)).toEqual({ state: 'failed' });
    disk.blind = undefined;
    expect(disk.log).toEqual(['create secrets.json.new', 'sync secrets.json.new', 'rename secrets.json.new']);
    expect(wall.of('K')).toEqual([]);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(() => vault.setWallKey('ffeedd', 'ab'.repeat(32))).toThrow(ConflictError);
    for (const loss of losses) {
      const after = setUp({ disk: disk.restart(loss) });
      expect(after.access.wall(id)).toBeUndefined();
      expect(() => after.vault.setWallKey('ffeedd', 'ab'.repeat(32))).not.toThrow();
    }
  });

  it('sends no key while the new key is in the file but its folder could not be synced', () => {
    const { disk, vault, hub, join, numberOn, sign, key } = paired();
    const again = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(again.wall) ?? '';
    disk.failOnce(3, 'before');
    expect(hub.pair(number, 'Hall', true)).toEqual({ state: 'failed' });
    expect(again.wall.of('K')).toEqual([]);
    expect(again.wall.closed).toBe(0);
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBeDefined();
    expect(sign(id, key)).toBeUndefined();
    const back = setUp({ disk: disk.restart('names') });
    expect(back.vault.wallKey(id)).toBe(key.toString('hex'));
    expect(hub.pair(number, 'Hall', true)).toEqual({ state: 'sent', id });
    const sent = keyOn(again.wall)?.toString('hex');
    for (const loss of losses) {
      const after = setUp({ disk: disk.restart(loss) });
      expect(after.vault.wallKey(id)).toBeUndefined();
      expect(after.vault.waitingWallKey(id)).toBe(sent);
      expect(after.sign(id, key)).toBeUndefined();
    }
  });

  it('never lists the wall as paired after a second pairing whose key landed without a sync and could not be read back', () => {
    const { disk, vault, hub, join, numberOn, sign, key } = paired();
    const again = join();
    vi.advanceTimersByTime(100);
    const number = numberOn(again.wall) ?? '';
    const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
    let blind = false;
    disk.syncFolder = (path) => {
      syncFolder(path);
      blind = true;
      throw new Error('The folder could not be synced.');
    };
    disk.read = (path) => {
      if (blind) throw new Error('The file could not be read.');
      return read(path);
    };
    expect(hub.pair(number, 'Hall', true)).toEqual({ state: 'failed' });
    disk.syncFolder = syncFolder;
    disk.read = read;
    expect(again.wall.of('K')).toEqual([]);
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBeDefined();
    expect(sign(id, key)).toBeUndefined();
    expect(hub.list()).toMatchObject([{ id, secured: false, pairing: 'stalled' }]);
    const back = setUp({ disk: disk.restart('nothing') });
    expect(back.hub.list()).toMatchObject([{ id, secured: false, pairing: 'stalled' }]);
    expect(hub.pair(number, 'Hall', true)).toEqual({ state: 'sent', id });
    expect(hub.list()).toMatchObject([{ id, secured: false, pairing: 'waiting' }]);
  });

  it('lists a recorded wall whose key file was lost as a wall without a key, never as paired', () => {
    const { disk, hub, join, numberOn } = setUp();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    expect(hub.list()).toMatchObject([{ id, secured: false, pairing: 'waiting' }]);
    disk.remove(files.secrets);
    const back = setUp({ disk: disk.restart('nothing') });
    expect(back.access.wall(id)).toMatchObject({ name: 'Hall', secured: true });
    expect(back.vault.wallKey(id)).toBeUndefined();
    expect(back.vault.waitingWallKey(id)).toBeUndefined();
    expect(back.hub.list()).toMatchObject([{ id, secured: false, pairing: null, connected: false }]);
  });

  it.each(losses)('keeps a key for the record when the power goes at any write (%s lost)', (loss) => {
    for (let cut = 0; cut <= 4; cut += 1) {
      const run = paired();
      const again = run.join();
      vi.advanceTimersByTime(100);
      run.disk.cutPowerAfter(cut);
      run.hub.pair(run.numberOn(again.wall) ?? '', 'Hall', true);
      const sent = keyOn(again.wall);
      const after = setUp({ disk: run.disk.restart(loss) });
      const [inUse, waiting] = [after.vault.wallKey(id), after.vault.waitingWallKey(id)];
      expect(after.access.wall(id)).toMatchObject({ name: 'Hall' });
      expect(inUse ?? waiting).toBeDefined();
      if (inUse !== undefined) expect(inUse).toBe(run.key.toString('hex'));
      expect(sent !== undefined).toBe(cut === 4);
      if (sent) expect(waiting).toBe(sent.toString('hex'));
    }
  });

  it('pairs a wall whose record has lost its key', () => {
    const { vault, access, hub, join, numberOn, sign } = setUp();
    access.approveWall(id, 'Hall', null, true);
    expect(hub.challenge(id)).toBeUndefined();
    const { wall } = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(wall) ?? '', '', true)).toEqual({ state: 'sent', id });
    expect(sign(id, keyOn(wall) ?? Buffer.alloc(0))).toBeDefined();
    expect(vault.wallKey(id)).toBeDefined();
  });
});

describe('a disk that fails once in each of two tries', () => {
  const times = ['before', 'after'] as const;

  it.each(losses)(
    'leaves no record without a key, and sends no key that the files could lose (%s lost)',
    (loss) => {
      let sends = 0;
      let written = 0;
      for (const start of ['new', 'paired'] as const) {
        const steps = start === 'new' ? 8 : 4;
        for (const [blind, glimpses] of [
          [undefined, 0],
          [files.access, 0],
          [files.secrets, 0],
          [files.secrets, 1],
        ] as const) {
          for (let first = 0; first <= steps; first += 1) {
            for (const when of times) {
              for (let second = 0; second <= steps; second += 1) {
                const before = start === 'new' ? undefined : paired();
                const run = before ?? setUp();
                const old = before?.key.toString('hex');
                const guest = run.join();
                vi.advanceTimersByTime(100);
                const number = run.numberOn(guest.wall) ?? '';
                run.disk.failOnce(first, when);
                run.disk.blind = blind;
                run.disk.glimpses = glimpses;
                const logged = run.disk.log.length;
                run.hub.pair(number, 'Hall', true);
                if (glimpses > 0) written += run.disk.log.length - logged;
                run.disk.blind = undefined;
                run.disk.glimpses = 0;
                run.disk.failOnce(second, when === 'before' && second % 2 === 0 ? 'after' : 'before');
                if (!keyOn(guest.wall)) run.hub.pair(number, 'Hall', true);
                run.disk.failOnce();
                const sent = keyOn(guest.wall)?.toString('hex');
                const after = setUp({ disk: run.disk.restart(loss) });
                const record = after.access.wall(id);
                const [inUse, waiting] = [after.vault.wallKey(id), after.vault.waitingWallKey(id)];
                if (record) expect(inUse ?? waiting).toBeDefined();
                if (start === 'paired') expect(record).toBeDefined();
                if (inUse !== undefined) expect([inUse, sent]).toEqual([old, undefined]);
                if (sent !== undefined) expect([record?.name, waiting]).toEqual(['Hall', sent]);
                if (sent !== undefined) sends += 1;
              }
            }
          }
        }
      }
      expect(sends).toBeGreaterThan(100);
      expect(written).toBeGreaterThan(100);
    },
  );
});

describe('a long run of pairings and removals on a disk that fails now and then', () => {
  it.each(losses)('never leaves a record without a key, whenever the server stops (%s lost)', (loss) => {
    let seed = 20_261_228;
    const draw = (below: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const counts = { sent: 0, removed: 0, refused: 0, restarted: 0 };
    for (let round = 0; round < 250; round += 1) {
      let run = setUp();
      for (let step = 0; step < 6; step += 1) {
        const act = draw(5);
        if (draw(3) > 0) run.disk.failOnce(draw(9), draw(2) === 0 ? 'before' : 'after');
        run.disk.blind = [undefined, undefined, files.access, files.secrets][draw(4)];
        let sent: string | undefined;
        if (act === 0) {
          try {
            run.access.removeWall(id);
            counts.removed += 1;
          } catch {
            counts.refused += 1;
          }
        } else if (act === 1) {
          vi.advanceTimersByTime(60_000 * draw(12));
        } else {
          const guest = run.join();
          vi.advanceTimersByTime(100);
          run.hub.pair(run.numberOn(guest.wall) ?? '', 'Hall', true);
          const key = keyOn(guest.wall);
          sent = key?.toString('hex');
          if (key && draw(2) === 0) run.sign(id, key);
        }
        run.disk.blind = undefined;
        run.disk.failOnce();
        const after = setUp({ disk: run.disk.restart(loss) });
        const record = after.access.wall(id);
        const held = after.vault.wallKey(id) ?? after.vault.waitingWallKey(id);
        if (record) expect(held).toBeDefined();
        if (sent !== undefined) expect([record?.id, held]).toEqual([id, sent]);
        if (sent !== undefined) counts.sent += 1;
        if (draw(4) === 0) {
          run.hub.stop();
          run = after;
          counts.restarted += 1;
        } else {
          after.hub.stop();
        }
      }
      run.hub.stop();
    }
    expect(Math.min(counts.sent, counts.removed, counts.refused, counts.restarted)).toBeGreaterThan(50);
  });
});

function faultSecretsSyncAndRead(disk: CrashDisk): () => void {
  const rename = disk.rename.bind(disk);
  const syncFolder = disk.syncFolder.bind(disk);
  const read = disk.read.bind(disk);
  let armed = false;
  let blind = false;
  disk.rename = (from, to) => {
    rename(from, to);
    if (to === files.secrets) armed = true;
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
    if (blind && path === files.secrets) throw new Error('The file could not be read.');
    return read(path);
  };
  return () => {
    disk.rename = rename;
    disk.syncFolder = syncFolder;
    disk.read = read;
  };
}

describe('a hub that pairs by number', () => {
  it('needs a place for waiting keys', () => {
    const access = new Access({ file: files.access, codeFile: files.code, disk: new CrashDisk() });
    const make = () =>
      new WallHub({
        access,
        timezone: () => 'UTC',
        pairByNumber: true,
        keys: { get: () => undefined, set: () => undefined },
      });
    expect(make).toThrow(/waiting keys/);
  });

  it('removes a waiting wall under secrets folder-sync and read-back faults without breaking later writes or re-pairing', () => {
    const { disk, vault, access, hub, join, numberOn } = setUp();
    const first = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(first.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    expect(vault.waitingWallKey(id)).toBeDefined();

    const restore = faultSecretsSyncAndRead(disk);
    access.removeWall(id);
    restore();

    expect(access.wall(id)).toBeUndefined();
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(hub.list()).toEqual([]);

    expect(() =>
      vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 42 } })),
    ).not.toThrow();

    const again = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(again.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    const sent = keyOn(again.wall);
    expect(sent?.length).toBe(32);

    const after = setUp({ disk: disk.restart('nothing') });
    expect(after.access.wall(id)).toMatchObject({ name: 'Hall', secured: true });
    expect(after.vault.wallKey(id)).toBeUndefined();
    expect(after.vault.waitingWallKey(id)).toBe(sent?.toString('hex'));
  });

  it('removes a paired wall under secrets folder-sync and read-back faults, sends forget-key, and allows later writes and re-pairing', () => {
    const { disk, vault, access, hub, join, numberOn, signed } = paired();
    const restore = faultSecretsSyncAndRead(disk);
    access.removeWall(id);
    restore();

    expect(access.wall(id)).toBeUndefined();
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(signed.wall.of('S')).toContainEqual(seal(signed.keys.session, 'K', new Uint8Array()));

    expect(() =>
      vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 37 } })),
    ).not.toThrow();

    const again = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(again.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    const sent = keyOn(again.wall);
    expect(sent?.length).toBe(32);

    const after = setUp({ disk: disk.restart('nothing') });
    expect(after.access.wall(id)).toMatchObject({ name: 'Hall', secured: true });
    expect(after.vault.wallKey(id)).toBeUndefined();
    expect(after.vault.waitingWallKey(id)).toBe(sent?.toString('hex'));
  });

  it('settles a first signed connection under secrets folder-sync and read-back faults without breaking later writes or pairing another wall', () => {
    const { disk, vault, hub, join, numberOn, sign } = setUp();
    const first = join();
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(first.wall) ?? '', 'Hall', false)).toEqual({ state: 'sent', id });
    const key = keyOn(first.wall) ?? Buffer.alloc(0);
    expect(key.length).toBe(32);

    const restore = faultSecretsSyncAndRead(disk);
    const signed = sign(id, key);
    restore();

    expect(signed).toBeDefined();
    expect(vault.wallKey(id)).toBe(key.toString('hex'));
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(hub.list()).toMatchObject([{ id, secured: true, pairing: null, connected: true }]);

    expect(() =>
      vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 29 } })),
    ).not.toThrow();

    const second = join({ id: other });
    vi.advanceTimersByTime(100);
    expect(hub.pair(numberOn(second.wall) ?? '', 'Study', false)).toEqual({ state: 'sent', id: other });
    const secondKey = keyOn(second.wall);
    expect(secondKey?.length).toBe(32);

    const after = setUp({ disk: disk.restart('nothing') });
    expect(after.vault.wallKey(id)).toBe(key.toString('hex'));
    expect(after.vault.waitingWallKey(other)).toBe(secondKey?.toString('hex'));
  });
});

describe('a hub that does not pair by number', () => {
  it('has no waiting connections and reads a waiting key as no key', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    const access = new Access({ file: files.access, codeFile: files.code, disk });
    const hub = new WallHub({
      access,
      timezone: () => 'UTC',
      keys: {
        get: (wall) => vault.wallKey(wall),
        set: (wall, key) => vault.setWallKey(wall, key),
        waiting: (wall) => vault.waitingWallKey(wall),
        hold: (wall, key) => vault.setWallKey(wall, key, true),
      },
    });
    access.approveWall(id, 'Hall', null, true);
    vault.setWallKey(id, 'a'.repeat(64), true);
    expect(hub.challenge(id)).toBeUndefined();
    expect(hub.pair('000000', 'Hall', true)).toEqual({ state: 'unknown' });
    expect(hub.connect(hello(), new FakeWall())).toBeDefined();
    expect(hub.waiting).toEqual({ total: 0, numbered: 0 });
    expect(hub.list()[0]).toMatchObject({ id, pairing: null });
  });
});
