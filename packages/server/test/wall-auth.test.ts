import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { pairingPicture, WallHub, type WallHello } from '../src/hub.ts';
import type { Pipe } from '../src/link.ts';
import {
  Challenges,
  challengeLife,
  counterOf,
  mac,
  newWallKey,
  seal,
  sessionKeys,
  signedPart,
  signTarget,
  streamTag,
} from '../src/wall-auth.ts';
import { type ClockStyle, type FirmwareOffer, offerText } from '../src/wire.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { FakeWall, messageBytes, plainPicture } from './support/wall.ts';

const id = '0a1b2c';
const address = '192.168.7.20';
const offer: FirmwareOffer = { version: '0.3.0', sha256: 'c'.repeat(64), size: 900_000 };
const allCaps = ['rle', 'state', 'btn', 'hmac'] as const;

const hello = (changes: Partial<WallHello> = {}): WallHello => ({
  id,
  address,
  version: '0.2.0',
  signal: -60,
  heap: 41_000,
  starts: '',
  ...changes,
});

function setUp(firmware?: FirmwareOffer) {
  const disk = new CrashDisk();
  const access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk });
  const notes: string[] = [];
  const book = new Map<string, string>();
  const style: { now: ClockStyle } = { now: { hour24: false, dayFirst: false } };
  const hub = new WallHub({
    access,
    timezone: () => 'America/Chicago',
    firmware: () => firmware,
    note: (message) => notes.push(message),
    keys: {
      get: (wall) => book.get(wall),
      set: (wall, key) => {
        if (key === undefined) book.delete(wall);
        else book.set(wall, key);
      },
    },
    style: () => style.now,
  });
  hub.start();
  const join = (changes: Partial<WallHello> = {}) => {
    const wall = new FakeWall();
    if (changes.keys) wall.expect(changes.keys.session);
    const link = hub.connect(hello(changes), wall);
    return { wall, link };
  };
  const target = (wall = id, key = book.get(wall) ?? '', nonce = hub.challenge(wall) ?? '') =>
    signTarget(
      Buffer.from(key, 'hex'),
      `/wall?id=${wall}&v=0.2.0&caps=rle,state,btn,hmac&n=${nonce}&wn=0123456789abcdef`,
    );
  const enrol = () => {
    access.approveWall(id, 'Office', address);
    const first = join({ caps: allCaps });
    const key = first.wall.of('K')[0] ?? Buffer.alloc(0);
    if (first.link) hub.gone(id, first.link);
    return key;
  };
  const signIn = (changes: Partial<WallHello> = {}) => {
    const entry = hub.enter(id, target());
    if (!entry) throw new Error('The hub refused a right signature.');
    return { ...join({ caps: allCaps, keys: entry.keys, ...changes }), keys: entry.keys };
  };
  return { access, hub, notes, book, style, disk, join, target, enrol, signIn };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a signature of the wall', () => {
  const key = Buffer.alloc(32, 3);

  it('covers the whole request before it, and nothing is accepted after it', () => {
    const signed = signTarget(key, '/alive?id=0a1b2c&rssi=-60&c=4');
    expect(signedPart(key, signed)).toBe('/alive?id=0a1b2c&rssi=-60&c=4');
    expect(signedPart(key, `${signed}&rssi=0`)).toBeUndefined();
    expect(signedPart(key, signed.replace('rssi=-60', 'rssi=-61'))).toBeUndefined();
    expect(signedPart(key, signed.replace('/alive', '/button'))).toBeUndefined();
    expect(signedPart(key, '/alive?id=0a1b2c')).toBeUndefined();
    expect(signedPart(key, `/alive?id=0a1b2c&sig=${'0'.repeat(64)}`)).toBeUndefined();
    expect(signedPart(key, `/alive?id=0a1b2c&sig=${'g'.repeat(64)}`)).toBeUndefined();
    expect(signedPart(Buffer.alloc(32, 4), signed)).toBeUndefined();
    expect(() => signTarget(key, `/alive?x=${'1'.repeat(320)}`)).toThrow('too long');
    expect(signedPart(key, `/alive?x=${'1'.repeat(400)}&sig=${'0'.repeat(64)}`)).toBeUndefined();
  });

  it('carries a number that only counts at the very end', () => {
    expect(counterOf('/alive?id=0a1b2c&c=12')).toBe(12);
    expect(counterOf('/alive?c=12&id=0a1b2c')).toBeUndefined();
    expect(counterOf('/alive?id=0a1b2c&c=012')).toBeUndefined();
    expect(counterOf('/alive?id=0a1b2c&c=12345678901')).toBeUndefined();
  });

  it('gives a proof and a connection key that differ from each other and from one connection to the next', () => {
    const one = sessionKeys(key, id, 'a'.repeat(32), 'b'.repeat(16));
    const two = sessionKeys(key, id, 'a'.repeat(32), 'c'.repeat(16));
    const three = sessionKeys(key, 'ffffff', 'a'.repeat(32), 'b'.repeat(16));
    const all = [one, two, three].flatMap(({ proof, session }) => [
      proof.toString('hex'),
      session.toString('hex'),
    ]);
    expect(new Set(all).size).toBe(6);
    expect(seal(one.session, 'U', Buffer.from('x')).subarray(0, 32).equals(mac(one.session, 'Ux'))).toBe(
      true,
    );
    expect(newWallKey()).toMatch(/^[0-9a-f]{64}$/);
    expect(newWallKey()).not.toBe(newWallKey());
  });
});

describe('a challenge of the server', () => {
  it('is good once, for its own wall, for half a minute', () => {
    let now = 1_800_000_000_000;
    const challenges = new Challenges(() => now);
    const [first, second, third] = [challenges.issue(id), challenges.issue(id), challenges.issue(id)];
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(first).not.toBe(second);
    expect(challenges.spend('ffffff', first)).toBe(false);
    expect(challenges.spend(id, first)).toBe(true);
    expect(challenges.spend(id, first)).toBe(false);
    expect(challenges.spend(id, `${second.slice(0, 31)}${second.endsWith('0') ? '1' : '0'}`)).toBe(false);
    expect(challenges.spend(id, 'x'.repeat(32))).toBe(false);
    now += challengeLife - 1000;
    expect(challenges.spend(id, second)).toBe(true);
    now += 3000;
    expect(challenges.spend(id, third)).toBe(false);
    expect(new Challenges(() => now).spend(id, challenges.issue(id))).toBe(false);
  });

  it('does not grow in memory for challenges that nobody answers', () => {
    let now = 1_800_000_000_000;
    const challenges = new Challenges(() => now);
    const spent = Array.from({ length: 50 }, () => challenges.issue(id)).map((nonce) =>
      challenges.spend(id, nonce),
    );
    expect(spent.every(Boolean)).toBe(true);
    now += 2 * challengeLife;
    challenges.spend(id, challenges.issue(id));
    expect(Reflect.get(challenges, 'used')).toHaveProperty('size', 1);
  });
});

describe('a wall of the old firmware next to the new one', () => {
  it('hears byte for byte what it heard before, whatever the server can do now', () => {
    const plainAccess = new Access({ file: '/a.json', codeFile: '/c.txt', disk: new CrashDisk() });
    const plainHub = new WallHub({
      access: plainAccess,
      timezone: () => 'America/Chicago',
      firmware: () => offer,
    });
    const { access, hub, join, style } = setUp(offer);
    style.now = { hour24: true, dayFirst: true };
    const old = new FakeWall();
    plainHub.connect(hello({ version: '0.1.7' }), old);
    const { wall } = join({ version: '0.1.7' });
    for (const [each, list] of [
      [plainHub, plainAccess],
      [hub, access],
    ] as const) {
      each.show(plainPicture(1));
      list.approveWall(id, 'Office', address);
      list.changeWall(id, { update: offer.version });
      each.show(plainPicture(2));
      each.setLight({ on: false, brightness: 30, alert: false });
    }
    expect(wall.heard.map(({ kind }) => kind).join('')).toBe(old.heard.map(({ kind }) => kind).join(''));
    const pairing = wall.heard.findIndex(({ kind }) => kind === 'F');
    const afterPairing = (heard: typeof wall.heard) => heard.filter((_, index) => index !== pairing);
    expect(afterPairing(wall.heard)).toEqual(afterPairing(old.heard));
    expect(wall.heard[pairing]?.body.length).toBe(old.heard[pairing]?.body.length);
    expect(new Set(wall.heard.map(({ kind }) => kind))).toEqual(new Set(['T', 'L', 'F', 'U']));
    expect(hub.list()[0]).toMatchObject({ approved: true, secured: false, caps: [] });
    expect(hub.expectedFirmware(address)).toEqual(offer);
  });

  it('hears nothing more when another wall signs in for the first time, even with an update on offer', () => {
    const { access, hub, join, target } = setUp(offer);
    const other = 'ffee01';
    const elsewhere = '192.168.7.21';
    access.approveWall(id, 'Office', address);
    access.changeWall(id, { update: offer.version });
    const { wall } = join({ version: '0.1.7' });
    access.approveWall(other, 'Den', elsewhere);
    const first = new FakeWall();
    const unsigned = hub.connect(hello({ id: other, address: elsewhere, caps: allCaps }), first);
    expect(first.of('K')).toHaveLength(1);
    if (unsigned) hub.gone(other, unsigned);
    const heard = wall.raw.map(({ kind }) => kind).join('');
    expect(heard).toContain('U');
    const entry = hub.enter(other, target(other));
    if (!entry) throw new Error('The hub refused a right signature.');
    const signed = new FakeWall();
    signed.expect(entry.keys.session);
    hub.connect(hello({ id: other, address: elsewhere, caps: allCaps, keys: entry.keys }), signed);
    expect(access.wall(other)).toMatchObject({ secured: true });
    expect(hub.list().find((each) => each.id === other)).toMatchObject({ secured: true });
    expect(wall.raw.map(({ kind }) => kind).join('')).toBe(heard);
  });

  it('counts every byte it sends, the tags of a signed stream too', () => {
    const { enrol, signIn, join, hub } = setUp(offer);
    const sent = ({ raw }: FakeWall) => raw.reduce((total, { body }) => total + 3 + body.length, 0);
    const plain = join({ version: '0.1.7' });
    hub.show(plainPicture(1));
    expect(plain.link?.bytes).toBe(sent(plain.wall));
    if (plain.link) hub.gone(id, plain.link);
    enrol();
    const signed = signIn();
    hub.show(plainPicture(2));
    expect(signed.wall.raw.filter(({ kind }) => kind === 'M').length).toBeGreaterThan(2);
    expect(signed.link?.bytes).toBe(sent(signed.wall));
  });

  it('hears exactly the bytes that the server before firmware 0.2.0 sent for the same events', () => {
    const fixed = Date.parse('2026-12-25T18:00:00Z');
    const picture = (seed: number) => {
      const bytes = Buffer.alloc(128 * 64 * 2);
      for (let at = 0; at < bytes.length; at += 1) {
        bytes[at] = (at * 31 + seed * 97 + (at >> 8) * seed) & 0xff;
      }
      return bytes;
    };
    const access = new Access({ file: '/a.json', codeFile: '/c.txt', disk: new CrashDisk() });
    access.approveWall(id, 'Office', address);
    const hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => offer,
      now: () => fixed,
      keys: { get: () => undefined, set: () => undefined },
      style: () => ({ hour24: true, dayFirst: true }),
    });
    const chunks: Buffer[] = [];
    const pipe: Pipe = { write: (data) => chunks.push(Buffer.from(data)) > 0, close: () => undefined };
    hub.show(picture(1));
    hub.connect(hello({ version: '0.1.7' }), pipe);
    vi.advanceTimersByTime(120);
    access.changeWall(id, { update: offer.version });
    hub.show(picture(2));
    vi.advanceTimersByTime(120);
    hub.setLight({ on: true, brightness: 30, alert: false });
    hub.show(picture(2));
    vi.advanceTimersByTime(120);
    hub.setLight({ on: false, brightness: 30, alert: false });
    vi.advanceTimersByTime(120);
    const stream = Buffer.concat(chunks);
    expect(stream.length).toBe(32_893);
    expect(createHash('sha256').update(stream).digest('hex')).toBe(
      '189a880502729cfedc4cb16727d2971420fe6a349008917bb9e2617ff346ea13',
    );
  });

  it('is never given a key, also when it is approved for any address', () => {
    const { access, join, book } = setUp();
    access.approveWall(id, 'Office', address);
    expect(join({ version: '0.1.7' }).wall.of('K')).toEqual([]);
    expect(join({ caps: ['rle', 'state'] }).wall.of('K')).toEqual([]);
    access.approveWall(id, 'Office', null);
    expect(join({ caps: allCaps }).wall.of('K')).toEqual([]);
    expect(book.size).toBe(0);
  });
});

describe('a wall that can hold a key', () => {
  it('gets one when it is approved at the address it connects from, and a new one each time it asks again', () => {
    const { access, join, book, hub } = setUp();
    const stranger = join({ caps: allCaps });
    expect(stranger.wall.of('K')).toEqual([]);
    access.approveWall(id, 'Office', address);
    const key = stranger.wall.of('K');
    expect(key).toHaveLength(1);
    expect(key[0]?.toString('hex')).toBe(book.get(id));
    access.changeWall(id, { name: 'Den' });
    expect(stranger.wall.of('K')).toHaveLength(1);
    const again = join({ caps: allCaps }).wall.of('K');
    expect(again).toHaveLength(1);
    expect(again[0]?.equals(key[0] ?? Buffer.alloc(0))).toBe(false);
    expect(again[0]?.toString('hex')).toBe(book.get(id));
    expect(access.wall(id)?.secured).toBe(false);
    expect(hub.challenge(id)).toMatch(/^[0-9a-f]{32}$/);
    expect(hub.challenge('ffffff')).toBeUndefined();
  });

  it('is told first of all that the server holds the key, then gets its picture', () => {
    const { enrol, signIn, hub, access, notes } = setUp();
    const key = enrol();
    hub.show(plainPicture(9));
    const { wall, keys } = signIn();
    expect(wall.heard[0]).toEqual({ kind: 'A', body: keys.proof });
    expect(keys.proof.equals(sessionKeys(key, id, '0'.repeat(32), '0'.repeat(16)).proof)).toBe(false);
    expect(wall.of('K')).toEqual([]);
    expect(wall.heard.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['T', 'L', 'C']));
    expect(wall.of('F').length + wall.of('R').length).toBe(1);
    expect(access.wall(id)?.secured).toBe(true);
    expect(hub.list()[0]).toMatchObject({ approved: true, secured: true, connected: true, caps: allCaps });
    expect(notes.join(' ')).not.toContain(key.toString('hex'));
    expect(JSON.stringify(hub.list())).not.toContain(key.toString('hex'));
  });

  it('gets a tag after every message that only the key of this connection can make, in order', () => {
    const { enrol, signIn, hub } = setUp(offer);
    enrol();
    hub.show(plainPicture(9));
    const { wall, keys } = signIn();
    hub.show(plainPicture(10));
    vi.advanceTimersByTime(6000);
    expect(wall.raw[0]?.kind).toBe('A');
    const after = wall.raw.slice(1);
    expect(after.length).toBeGreaterThanOrEqual(10);
    expect(after.map(({ kind }) => kind).join('')).toMatch(/^([^M]M)+$/);
    after.forEach((message, index) => {
      if (index % 2 === 0) return;
      const before = after[index - 1];
      const number = (index - 1) / 2;
      expect(message.body).toHaveLength(16);
      expect(message.body.equals(streamTag(keys.session, number, messageBytes(before ?? message)))).toBe(
        true,
      );
      expect(message.body.equals(streamTag(keys.session, number + 1, messageBytes(before ?? message)))).toBe(
        false,
      );
    });
    expect(wall.check).toMatchObject({ wrong: 0, waiting: false });
    expect(wall.check?.tagged).toBe(after.length / 2);
  });

  it('sends nothing after its proof while the stream is held up, and everything in order once it is free', () => {
    const { enrol, hub, target } = setUp();
    enrol();
    hub.show(plainPicture(9));
    const entry = hub.enter(id, target());
    if (!entry) throw new Error('The hub refused a right signature.');
    const wall = new FakeWall();
    wall.expect(entry.keys.session);
    wall.slow = true;
    const link = hub.connect(hello({ caps: allCaps, keys: entry.keys }), wall);
    expect(wall.raw.map(({ kind }) => kind)).toEqual(['A']);
    vi.advanceTimersByTime(3000);
    expect(wall.raw.map(({ kind }) => kind)).toEqual(['A']);
    wall.slow = false;
    link?.drained();
    expect(wall.raw.length).toBeGreaterThan(4);
    expect(wall.check).toMatchObject({ wrong: 0, waiting: false });
    expect(wall.of('F').length + wall.of('R').length).toBe(1);
  });

  it('is forgotten as connected when greeting it fails, and may come again', () => {
    const { access, hub, join, style } = setUp();
    access.approveWall(id, 'Office', address);
    const working = style.now;
    Object.defineProperty(style, 'now', {
      configurable: true,
      get: () => {
        throw new Error('no settings');
      },
    });
    const wall = new FakeWall();
    expect(() => hub.connect(hello({ caps: allCaps }), wall)).toThrow('could not be greeted');
    expect(wall.raw.length).toBeGreaterThan(0);
    expect(wall.closed).toBe(1);
    expect(hub.list()[0]).toMatchObject({ connected: false });
    Object.defineProperty(style, 'now', { configurable: true, writable: true, value: working });
    const next = join({ caps: allCaps });
    expect(next.link).toBeDefined();
    expect(hub.list()[0]).toMatchObject({ connected: true });
  });

  it('holds no place for walls whose arrival could not be noted or announced', () => {
    const access = new Access({ file: '/a.json', codeFile: '/c.txt', disk: new CrashDisk() });
    let failing = true;
    const hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      note: () => {
        if (failing) throw new Error('no log');
      },
    });
    for (let wall = 0; wall < 12; wall += 1) {
      const stranger = hello({ id: `00000${wall.toString(16)}`, address: `192.168.7.${30 + wall}` });
      expect(() => hub.connect(stranger, new FakeWall())).toThrow('could not be greeted');
    }
    expect(hub.list().every(({ connected }) => !connected)).toBe(true);
    failing = false;
    let deaf = false;
    hub.on('changed', () => {
      if (deaf) throw new Error('no listener');
    });
    expect(hub.connect(hello({ id: 'aaaaaa' }), new FakeWall())).toBeDefined();
    deaf = true;
    const wall = new FakeWall();
    expect(() => hub.connect(hello({ id: 'bbbbbb', address: '192.168.7.90' }), wall)).toThrow(
      'could not be greeted',
    );
    expect(wall.closed).toBe(1);
    deaf = false;
    expect(hub.list().find(({ id: listed }) => listed === 'bbbbbb')).toMatchObject({ connected: false });
    expect(hub.connect(hello({ id: 'cccccc', address: '192.168.7.91' }), new FakeWall())).toBeDefined();
  });

  it('sends no tags to a wall that did not sign', () => {
    const { access, join, hub } = setUp();
    access.approveWall(id, 'Office', address);
    hub.show(plainPicture(9));
    const { wall } = join({ caps: allCaps });
    vi.advanceTimersByTime(6000);
    expect(wall.of('M')).toEqual([]);
    expect(wall.of('A')).toEqual([]);
  });

  it('is turned away, and nothing changes, when its first signature cannot be written down', () => {
    const { enrol, hub, target, access, disk, notes, join } = setUp();
    const key = enrol();
    const entry = hub.enter(id, target());
    disk.crashAfter(0);
    const refused = join({ caps: allCaps, ...(entry ? { keys: entry.keys } : {}) });
    expect(refused.link).toBeUndefined();
    expect(refused.wall.raw).toEqual([]);
    expect(notes.at(-1)).toBe('A wall could not connect: its record could not be saved in access.json.');
    expect(notes.join(' ')).not.toContain(key.toString('hex'));
    disk.crashAfter(Number.POSITIVE_INFINITY);
    expect(access.wall(id)?.secured).toBe(false);
    const later = hub.enter(id, target());
    const { link, wall } = join({ caps: allCaps, ...(later ? { keys: later.keys } : {}) });
    expect(link).toBeDefined();
    expect(wall.raw[0]?.kind).toBe('A');
    expect(access.wall(id)?.secured).toBe(true);
  });

  it('is let in from a new address, because the key says who it is', () => {
    const { enrol, signIn, hub } = setUp();
    enrol();
    const { link } = signIn({ address: '192.168.7.99' });
    expect(link).toBeDefined();
    expect(hub.list()[0]).toMatchObject({ approved: true, moved: false, address: '192.168.7.99' });
  });

  it('is not let in with a signature that was used, is too old, is for another wall, or is from another key', () => {
    const { enrol, hub, target, book, access } = setUp();
    enrol();
    const once = target();
    expect(hub.enter(id, once)).toBeDefined();
    expect(hub.enter(id, once)).toBeUndefined();
    const late = target();
    vi.advanceTimersByTime(challengeLife + 2000);
    expect(hub.enter(id, late)).toBeUndefined();
    expect(hub.enter(id, target(id, newWallKey()))).toBeUndefined();
    expect(
      hub.enter(id, target(id, book.get(id), hub.challenge(id)).replace('caps=rle', 'caps=xle')),
    ).toBeUndefined();
    expect(hub.enter(id, target(id, book.get(id), 'f'.repeat(32)))).toBeUndefined();
    access.approveWall('ffffff', 'Other', '192.168.7.21');
    book.set('ffffff', newWallKey());
    expect(hub.enter(id, target('ffffff'))).toBeUndefined();
    expect(hub.enter('ffffff', target('ffffff', book.get('ffffff'), hub.challenge(id)))).toBeUndefined();
    const short = signTarget(
      Buffer.from(book.get(id) ?? '', 'hex'),
      `/wall?id=${id}&n=${hub.challenge(id) ?? ''}&wn=12`,
    );
    expect(hub.enter(id, short)).toBeUndefined();
    expect(hub.enter(id, target())).toBeDefined();
  });

  it('is a stranger when it comes without its key, and cannot push the real wall away', () => {
    const { enrol, signIn, join, hub, notes, access } = setUp();
    enrol();
    const real = signIn();
    expect(join({ caps: allCaps }).link).toBeUndefined();
    expect(real.wall.closed).toBe(0);
    if (real.link) hub.gone(id, real.link);
    const copy = join({ caps: allCaps.filter((cap) => cap !== 'rle') });
    expect(copy.wall.of('K')).toEqual([]);
    expect(copy.wall.of('C')[0]?.readUInt8(0)).toBe(4);
    expect(hub.list()[0]).toMatchObject({ approved: false, moved: true, secured: false });
    const number = hub.list()[0]?.number ?? '';
    expect(Buffer.from(pairingPicture(number, true)).equals(Buffer.from(pairingPicture(number)))).toBe(false);
    expect(copy.wall.picture).toEqual(Buffer.from(pairingPicture(number, true)));
    expect(notes.at(-1)).toBe('The wall "Office" wants to connect without its key.');
    access.changeWall(id, { name: 'Den' });
    expect(hub.list()[0]).toMatchObject({ approved: false });
    expect(hub.lostKey(id)).toBe(true);
  });

  it('gets a new key after the owner approved it again without the old one', () => {
    const { enrol, signIn, join, hub, access, book } = setUp();
    const old = enrol();
    const real = signIn();
    expect(hub.lostKey(id)).toBe(false);
    if (real.link) hub.gone(id, real.link);
    const copy = join({ caps: allCaps });
    hub.resetKey(id);
    access.approveWall(id, 'Office', address);
    const fresh = copy.wall.of('K');
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toHaveLength(32);
    expect(fresh[0]?.equals(old)).toBe(false);
    expect(fresh[0]?.toString('hex')).toBe(book.get(id));
    expect(hub.list()[0]).toMatchObject({ approved: true, secured: false });
  });

  it('loses its connection at once when its key is reset while it is connected', () => {
    const { enrol, signIn, hub, access, book } = setUp();
    enrol();
    const { wall, keys } = signIn();
    const alive = (count: number) => signTarget(keys.session, `/alive?id=0a1b2c&c=${count}`);
    expect(hub.signedBy(id, alive(1))).toBe('/alive?id=0a1b2c&c=1');
    hub.resetKey(id);
    expect(wall.closed).toBe(1);
    expect(hub.signedBy(id, alive(2))).toBeUndefined();
    expect(book.has(id)).toBe(false);
    expect(hub.challenge(id)).toBeUndefined();
    expect(access.wall(id)?.secured).toBe(true);
    expect(hub.secures(id)).toBe(true);
  });

  it('is told only to forget its key when the owner removes it while an offer still waits to be sent', () => {
    const { enrol, signIn, hub, access, book } = setUp({
      version: '0.3.0',
      sha256: 'ab'.repeat(32),
      size: 200_000,
    });
    enrol();
    const { wall } = signIn();
    wall.slow = true;
    hub.setLight({ on: true, brightness: 12, alert: false });
    expect(wall.of('S')).toEqual([]);
    access.changeWall(id, { update: '0.3.0' });
    expect(wall.of('S')).toEqual([]);
    access.removeWall(id);
    const sealed = wall.of('S');
    expect(sealed).toHaveLength(1);
    expect(sealed[0]?.subarray(32).toString('latin1')).toBe('K');
    expect(book.has(id)).toBe(false);
  });

  it('is told to forget its key when the owner removes it, and the server forgets it too', () => {
    const { enrol, signIn, access, book, hub } = setUp();
    enrol();
    const { wall, keys } = signIn();
    access.removeWall(id);
    const sealed = wall.of('S').at(-1) ?? Buffer.alloc(0);
    expect(sealed.equals(seal(keys.session, 'K', Buffer.alloc(0)))).toBe(true);
    expect(wall.closed).toBe(1);
    expect(book.has(id)).toBe(false);
    expect(hub.challenge(id)).toBeUndefined();
    expect(hub.list()).toEqual([]);
  });

  it('is told to forget its key before the stream ends, also when the stream was held up', () => {
    const { enrol, hub, target, access } = setUp();
    enrol();
    const entry = hub.enter(id, target());
    if (!entry) throw new Error('The hub refused a right signature.');
    const wall = new FakeWall();
    wall.expect(entry.keys.session);
    const order: string[] = [];
    const pipe: Pipe = {
      write: (data) => {
        wall.write(data);
        order.push('write');
        return false;
      },
      close: () => order.push('close'),
      finish: () => order.push('finish'),
    };
    hub.connect(hello({ caps: allCaps, keys: entry.keys }), pipe);
    order.length = 0;
    access.removeWall(id);
    expect(order.at(-1)).toBe('finish');
    expect(order.slice(0, -1).every((step) => step === 'write')).toBe(true);
    expect(wall.heard.at(-1)?.kind).toBe('S');
    const sealed = wall.of('S').at(-1) ?? Buffer.alloc(0);
    expect(sealed.equals(seal(entry.keys.session, 'K', Buffer.alloc(0)))).toBe(true);
    expect(wall.check).toMatchObject({ wrong: 0, waiting: false });
  });
});

describe('what a wall with a key may ask', () => {
  it('counts its requests, and no request counts twice', () => {
    const { enrol, signIn, hub } = setUp();
    enrol();
    const { keys } = signIn();
    const ask = (counter: number, path = '/alive') =>
      signTarget(keys.session, `${path}?id=${id}&c=${counter}`);
    expect(hub.signedBy(id, ask(1))).toBe(`/alive?id=${id}&c=1`);
    expect(hub.signedBy(id, ask(1))).toBeUndefined();
    expect(hub.signedBy(id, ask(5))).toBeDefined();
    expect(hub.signedBy(id, ask(4))).toBeUndefined();
    expect(hub.signedBy(id, ask(5, '/button'))).toBeUndefined();
    expect(hub.signedBy(id, signTarget(keys.session, `/alive?id=${id}`))).toBeUndefined();
    expect(hub.signedBy(id, signTarget(Buffer.alloc(32, 1), `/alive?id=${id}&c=9`))).toBeUndefined();
    expect(hub.signedBy('ffffff', ask(9))).toBeUndefined();
    expect(hub.signedBy(id, ask(6))).toBeDefined();
    expect(hub.secures(id)).toBe(true);
  });

  it('starts counting again with each connection, under a new key', () => {
    const { enrol, signIn, hub } = setUp();
    enrol();
    const first = signIn();
    const old = signTarget(first.keys.session, `/alive?id=${id}&c=3`);
    const second = signIn();
    expect(second.keys.session.equals(first.keys.session)).toBe(false);
    expect(hub.signedBy(id, old)).toBeUndefined();
    expect(hub.signedBy(id, signTarget(second.keys.session, `/alive?id=${id}&c=1`))).toBeDefined();
  });

  it('gets offers of firmware sealed, and may fetch for ten minutes after it closed the stream', () => {
    const { enrol, signIn, hub, access } = setUp(offer);
    enrol();
    const { wall, keys, link } = signIn();
    expect(wall.of('S')).toEqual([]);
    access.changeWall(id, { update: offer.version });
    expect(wall.of('U')).toEqual([]);
    expect(wall.of('S')[0]?.equals(seal(keys.session, 'U', offerText(offer)))).toBe(true);
    expect(hub.signedFirmware(id)).toEqual(offer);
    expect(hub.expectedFirmware(address)).toBeUndefined();
    if (link) hub.gone(id, link);
    vi.advanceTimersByTime(9 * 60_000);
    expect(hub.signedFirmware(id)).toEqual(offer);
    expect(hub.signedBy(id, signTarget(keys.session, `/firmware.bin?id=${id}&c=1`))).toBeDefined();
    vi.advanceTimersByTime(61_000);
    expect(hub.signedFirmware(id)).toBeUndefined();
    expect(hub.signedBy(id, signTarget(keys.session, `/firmware.bin?id=${id}&c=2`))).toBeUndefined();
  });

  it('gets no offer of the version it runs, and none after the owner took the approval back', () => {
    const { enrol, signIn, hub, access } = setUp(offer);
    enrol();
    access.changeWall(id, { update: offer.version });
    expect(signIn({ version: offer.version }).wall.of('S')).toEqual([]);
    expect(hub.signedFirmware(id)).toBeUndefined();
    const { wall } = signIn();
    expect(wall.of('S')).toHaveLength(1);
    access.changeWall(id, { update: null });
    expect(hub.signedFirmware(id)).toBeUndefined();
  });

  it('may press its button only while it is connected with its key', () => {
    const { signIn, join, hub, access } = setUp();
    const pressed: [string, number][] = [];
    hub.on('button', (wall, presses) => pressed.push([wall, presses]));
    hub.press(id, 1);
    access.approveWall(id, 'Office', address);
    const plain = join({ caps: allCaps });
    hub.press(id, 1);
    expect(pressed).toEqual([]);
    if (plain.link) hub.gone(id, plain.link);
    const { link } = signIn();
    hub.press(id, 2);
    hub.press('ffffff', 1);
    if (link) hub.gone(id, link);
    hub.press(id, 1);
    expect(pressed).toEqual([[id, 2]]);
  });

  it('learns how to write its own clock, and again when the settings change', () => {
    const { access, join, style } = setUp();
    const { wall } = join({ caps: ['state'] });
    expect(wall.of('C').map((body) => body.readUInt8(0))).toEqual([4]);
    access.approveWall(id, 'Office', address);
    style.now = { hour24: true, dayFirst: false };
    vi.advanceTimersByTime(1000);
    style.now = { hour24: true, dayFirst: true };
    vi.advanceTimersByTime(3000);
    expect(wall.of('C').map((body) => body.readUInt8(0))).toEqual([4, 0, 1, 3]);
    expect(join({ caps: ['rle'] }).wall.of('C')).toEqual([]);
  });

  it('reports more about itself, and an old wall still reports what it always did', () => {
    const { access, join, hub } = setUp();
    access.approveWall(id, 'Office', address);
    join();
    hub.report(id, { signal: -70, heap: 30_000, lowestHeap: 20_000 });
    expect(hub.list()[0]).toMatchObject({ signal: -70, lowestHeap: 20_000, channel: null, rejoins: null });
    const report = { largestBlock: 18_000, channel: 11, rejoins: 3, dropReason: 200, uptime: 86_400 };
    hub.report(id, { signal: -71, heap: 29_000, lowestHeap: 19_000, ...report });
    expect(hub.list()[0]).toMatchObject({ signal: -71, heap: 29_000, lowestHeap: 19_000, ...report });
  });
});
