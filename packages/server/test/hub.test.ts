import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { WallHub, type WallHello, pairingPicture } from '../src/hub.ts';
import type { PictureLink } from '../src/link.ts';
import { sessionKeys } from '../src/wall-auth.ts';
import { cardMessage, type FirmwareOffer } from '../src/wire.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { clockCard, FakeWall, plainPicture, rowsIn, weatherCard } from './support/wall.ts';

const id = '0a1b2c';
const offer: FirmwareOffer = { version: '0.2.0', sha256: 'c'.repeat(64), size: 900_000 };

const hello = (changes: Partial<WallHello> = {}): WallHello => ({
  id,
  address: '192.168.7.20',
  version: '0.1.7',
  signal: -60,
  heap: 120_000,
  starts: '',
  ...changes,
});

function setUp(firmware?: FirmwareOffer, streamOnly = false) {
  const access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
  const notes: string[] = [];
  const hub = new WallHub({
    access,
    timezone: () => 'America/Chicago',
    firmware: () => firmware,
    streamOnly,
    note: (message) => notes.push(message),
  });
  hub.start();
  const join = (changes: Partial<WallHello> = {}) => {
    const wall = new FakeWall();
    const link = hub.connect(hello(changes), wall);
    return { wall, link: link as PictureLink };
  };
  return { access, hub, notes, join };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a wall that nobody approved', () => {
  it('sees its number and never the live picture', () => {
    const { hub, join } = setUp();
    hub.show(plainPicture(9));
    const { wall } = join();
    hub.show(plainPicture(10));
    vi.advanceTimersByTime(60_000);
    const number = hub.list()[0]?.number ?? '';
    expect(number).toMatch(/^\d{3} \d{3}$/);
    expect(wall.of('F')).toHaveLength(1);
    expect(wall.picture).toEqual(Buffer.from(pairingPicture(number)));
    expect(wall.lights).toEqual([40]);
  });

  it('keeps its number when it connects again', () => {
    const { hub, join } = setUp();
    const { link } = join();
    const before = hub.list()[0]?.number;
    hub.gone(id, link);
    join();
    expect(hub.list()).toHaveLength(1);
    expect(hub.list()[0]?.number).toBe(before);
  });

  it('gets the live picture, the light and the time as soon as it is approved', () => {
    const { access, hub, join } = setUp();
    hub.show(plainPicture(9));
    hub.setLight({ on: true, brightness: 55, alert: false });
    const { wall } = join();
    access.approveWall(id, 'Hall', '192.168.7.20');
    vi.advanceTimersByTime(100);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(9)));
    expect(wall.lights).toEqual([40, 55]);
    expect(hub.list()[0]).toMatchObject({
      id,
      name: 'Hall',
      approved: true,
      moved: false,
      number: null,
      connected: true,
    });
  });

  it('is forgotten after a quarter of an hour without a connection', () => {
    const { hub, join } = setUp();
    const { link } = join();
    vi.advanceTimersByTime(60 * 60_000);
    expect(hub.list()).toHaveLength(1);
    hub.gone(id, link);
    vi.advanceTimersByTime(14 * 60_000);
    expect(hub.list()).toHaveLength(1);
    vi.advanceTimersByTime(2 * 60_000);
    expect(hub.list()).toHaveLength(0);
  });

  it('cannot crowd out others: eight may wait at once, and approved walls always get in', () => {
    const { access, hub, join } = setUp();
    access.approveWall('ffffff', 'Kitchen', '192.168.7.30');
    const strangers = Array.from({ length: 8 }, (_, index) => join({ id: `00000${index}` }));
    expect(strangers.every(({ link }) => link !== undefined)).toBe(true);
    expect(join({ id: '000009' }).link).toBeUndefined();
    expect(join({ id: 'ffffff', address: '192.168.7.30' }).link).toBeDefined();
    const [first] = strangers;
    hub.gone('000000', first?.link as PictureLink);
    expect(join({ id: '000009' }).link).toBeDefined();
    expect(hub.list().map((wall) => wall.id)).not.toContain('000000');
  });
});

describe('an approved wall', () => {
  it('gets the whole picture again after each new connection', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    hub.show(plainPicture(9));
    const first = join();
    const second = join();
    expect(first.wall.closed).toBe(1);
    expect(rowsIn(second.wall.of('F')[0] ?? Buffer.alloc(8))).toHaveLength(64);
    hub.gone(id, first.link);
    expect(hub.list()[0]?.connected).toBe(true);
    hub.gone(id, second.link);
    expect(hub.list()[0]?.connected).toBe(false);
  });

  it('is cut off at once when it is removed, and starts as a stranger after that', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    hub.show(plainPicture(9));
    const { wall } = join();
    access.removeWall(id);
    expect(wall.closed).toBe(1);
    hub.show(plainPicture(10));
    vi.advanceTimersByTime(1000);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(9)));
    const again = join();
    expect(again.wall.picture).not.toEqual(Buffer.from(plainPicture(10)));
    expect(hub.list()[0]).toMatchObject({ approved: false, name: null });
  });

  it('gets the time every five seconds, also right after the clock steps back', () => {
    const { access, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    const { wall } = join();
    vi.advanceTimersByTime(15_000);
    expect(wall.of('T').length).toBeGreaterThanOrEqual(3);
    const before = wall.of('T').length;
    vi.setSystemTime(Date.parse('2026-12-25T12:00:00Z'));
    vi.advanceTimersByTime(5000);
    expect(wall.of('T').length).toBeGreaterThan(before);
  });

  it('is dark while the display is off, but an urgent alert lights it', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    hub.setLight({ on: true, brightness: 70, alert: false });
    const { wall } = join();
    hub.setLight({ on: false, brightness: 20, alert: false });
    hub.setLight({ on: false, brightness: 20, alert: true });
    hub.setLight({ on: false, brightness: 20, alert: false });
    hub.setLight({ on: true, brightness: 20, alert: false });
    hub.setLight({ on: true, brightness: 20, alert: true });
    expect(wall.lights).toEqual([70, 0, 40, 0, 20]);
  });

  it('reports how it is doing', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    join();
    hub.report(id, { signal: -71, heap: 90_000, lowestHeap: 60_000 });
    hub.report('123456', { signal: -1, heap: 1, lowestHeap: 1 });
    expect(hub.list()).toHaveLength(1);
    expect(hub.list()[0]).toMatchObject({ signal: -71, heap: 90_000, lowestHeap: 60_000, version: '0.1.7' });
  });

  it('is closed when it takes no data for twelve seconds', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    const { wall } = join();
    wall.slow = true;
    hub.show(plainPicture(3));
    vi.advanceTimersByTime(11_000);
    expect(wall.closed).toBe(0);
    vi.advanceTimersByTime(3000);
    expect(wall.closed).toBe(1);
  });

  it('rejects a new address without displacing the connected wall, and trusts it after re-approval', () => {
    const { access, hub, notes, join } = setUp();
    access.approveWall(id, 'Hall', '192.168.7.20');
    hub.show(plainPicture(9));
    const live = join();
    expect(hub.connect(hello({ address: '192.168.7.99' }), new FakeWall())).toBeUndefined();
    expect(live.wall.closed).toBe(0);

    hub.gone(id, live.link);
    const moved = join({ address: '192.168.7.99' });
    expect(moved.link).toBeDefined();
    expect(hub.list()[0]).toMatchObject({
      id,
      name: 'Hall',
      approved: false,
      moved: true,
      connected: true,
    });
    const number = hub.list()[0]?.number ?? '';
    expect(number).toMatch(/^\d{3} \d{3}$/);
    expect(moved.wall.picture).toEqual(Buffer.from(pairingPicture(number)));
    expect(notes.some((message) => message.includes('new address'))).toBe(true);

    access.approveWall(id, 'Hall', '192.168.7.99');
    vi.advanceTimersByTime(100);
    expect(moved.wall.picture).toEqual(Buffer.from(plainPicture(9)));
    expect(hub.list()[0]).toMatchObject({ approved: true, moved: false, number: null });

    access.approveWall(id, 'Hall', '192.168.7.20');
    expect(moved.wall.closed).toBe(1);
  });
});

describe('new firmware', () => {
  it('is offered only after the owner approved this version for this wall', () => {
    const { access, hub, join } = setUp(offer);
    access.approveWall(id, 'Hall', '192.168.7.20');
    const { wall } = join();
    expect(wall.offers).toEqual([]);
    expect(hub.mayFetchFirmware('192.168.7.20')).toBe(false);
    access.changeWall(id, { update: '0.1.9' });
    expect(wall.offers).toEqual([]);
    access.changeWall(id, { update: '0.2.0' });
    expect(wall.offers).toEqual([`0.2.0 ${offer.sha256} 900000`]);
    expect(hub.mayFetchFirmware('192.168.7.20')).toBe(true);
    expect(hub.mayFetchFirmware('192.168.7.21')).toBe(false);
  });

  it('is never offered to a stranger or to a wall that has it', () => {
    const { access, hub, join } = setUp(offer);
    const { wall } = join();
    access.approveWall('ffffff', 'Kitchen', '192.168.7.30');
    access.changeWall('ffffff', { update: '0.2.0' });
    const kitchen = join({ id: 'ffffff', version: '0.2.0', address: '192.168.7.30' });
    expect([...wall.offers, ...kitchen.wall.offers]).toEqual([]);
    expect(hub.mayFetchFirmware('192.168.7.20')).toBe(false);
    expect(hub.mayFetchFirmware('192.168.7.30')).toBe(false);
  });

  it('can be fetched for ten minutes after the wall closed its picture stream', () => {
    const { access, hub, join } = setUp(offer);
    access.approveWall(id, 'Hall', '192.168.7.20');
    access.changeWall(id, { update: '0.2.0' });
    const { link } = join();
    hub.gone(id, link);
    vi.advanceTimersByTime(9 * 60_000);
    expect(hub.mayFetchFirmware('192.168.7.20')).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);
    expect(hub.mayFetchFirmware('192.168.7.20')).toBe(false);
  });
});

describe('a page that the wall draws itself', () => {
  const other = '0d0e0f';

  it('reaches a wall that can draw it as a card, and any other wall as pictures', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    access.approveWall(other, 'Attic', null);
    const { wall: able } = join({ caps: ['card'] });
    const { wall: older } = join({ id: other });
    hub.answer(hub.audience);
    hub.showCard(clockCard());
    hub.show(plainPicture(1));
    vi.advanceTimersByTime(100);
    expect(able.of('P')).toHaveLength(1);
    expect(able.of('F')).toHaveLength(0);
    expect(older.of('P')).toHaveLength(0);
    expect(older.picture).toEqual(Buffer.from(plainPicture(1)));
    hub.showCard(null);
    hub.show(plainPicture(2));
    vi.advanceTimersByTime(100);
    expect(rowsIn(able.of('F')[0] ?? Buffer.alloc(8))).toHaveLength(64);
    expect(able.picture).toEqual(Buffer.from(plainPicture(2)));
    expect(older.picture).toEqual(Buffer.from(plainPicture(2)));
    expect(hub.list().map(({ cards }) => cards)).toEqual([1, null]);
  });

  it('comes back after the wall connects again, and after it was approved', () => {
    const { access, hub, join } = setUp();
    hub.showCard(weatherCard());
    const { wall: stranger } = join({ caps: ['card'] });
    expect(stranger.of('P')).toHaveLength(0);
    expect(stranger.of('F')).toHaveLength(1);
    access.approveWall(id, 'Hall', null);
    vi.advanceTimersByTime(100);
    expect(stranger.of('P')).toHaveLength(1);
    const { wall } = join({ caps: ['card'] });
    expect(wall.heard.map(({ kind }) => kind)).toEqual(['T', 'L', 'T', 'P']);
    vi.advanceTimersByTime(100);
    hub.showCard(clockCard());
    expect(wall.heard.map(({ kind }) => kind)).toEqual(['T', 'L', 'T', 'P', 'T', 'P']);
  });

  it('does not come once it ran out, also when no other page is there yet', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    access.approveWall(other, 'Attic', null);
    join({ id: other, caps: ['card'] });
    hub.answer(hub.audience);
    hub.showCard(weatherCard({ until: Date.now() + 1000 }));
    vi.advanceTimersByTime(999);
    expect(join({ caps: ['card'] }).wall.of('P')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    const { wall } = join({ caps: ['card'] });
    vi.advanceTimersByTime(100);
    expect(wall.of('P')).toHaveLength(0);
    hub.showCard(clockCard());
    vi.advanceTimersByTime(100);
    expect(wall.of('P')).toHaveLength(1);
  });

  it.each([500, 3000, 9000])('comes with the right time to a wall that was busy for %i ms', (busy) => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    const { wall, link } = join({ caps: ['card'] });
    hub.answer(hub.audience);
    vi.advanceTimersByTime(1000);
    wall.slow = true;
    hub.show(plainPicture(1));
    hub.showCard(clockCard());
    vi.advanceTimersByTime(busy);
    const before = wall.heard.length;
    wall.slow = false;
    link.drained();
    const late = wall.heard.slice(before);
    expect(late.slice(-2).map(({ kind }) => kind)).toEqual(['T', 'P']);
    for (const { kind, body } of late) {
      if (kind === 'T') expect(body.readUInt32LE(0)).toBe(Math.floor(Date.now() / 1000));
    }
  });

  it('never leaves late, after the server went on to a picture', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    const { wall, link } = join({ caps: ['card'] });
    hub.answer(hub.audience);
    vi.advanceTimersByTime(1000);
    wall.slow = true;
    hub.show(plainPicture(1));
    hub.showCard(clockCard());
    hub.showCard(null);
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(100);
    expect(wall.of('P')).toHaveLength(0);
    hub.show(plainPicture(2));
    vi.advanceTimersByTime(100);
    expect(wall.of('P')).toHaveLength(0);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });

  it('asks for pictures only while somebody needs them', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    access.approveWall(other, 'Attic', null);
    expect(hub.audience).toEqual({ pictures: true, cards: false });
    const able = join({ caps: ['card'] });
    expect(hub.audience).toEqual({ pictures: false, cards: true });
    const older = join({ id: other });
    expect(hub.audience).toEqual({ pictures: true, cards: true });
    hub.gone(other, older.link);
    expect(hub.audience).toEqual({ pictures: false, cards: true });
    hub.gone(id, able.link);
    expect(hub.audience).toEqual({ pictures: true, cards: false });
  });

  it('never greets a wall with a picture from a time when no wall needed pictures', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    access.approveWall(other, 'Attic', null);
    join({ caps: ['card'] });
    hub.showCard(clockCard());
    hub.show(plainPicture(1));
    const first = join({ id: other });
    expect(first.wall.of('F')).toHaveLength(0);
    hub.show(plainPicture(2));
    expect(first.wall.picture).toEqual(Buffer.from(plainPicture(2)));
    hub.gone(other, first.link);
    const second = join({ id: other });
    expect(second.wall.of('F')).toHaveLength(0);
    hub.show(plainPicture(3));
    expect(second.wall.picture).toEqual(Buffer.from(plainPicture(3)));
  });

  it.each([
    ['as a card', 'P'],
    ['as a picture', 'F'],
  ])('is the first thing that walls see that arrive together, %s', (_way, letter) => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    access.approveWall(other, 'Attic', null);
    access.approveWall('aabbcc', 'Shed', null);
    hub.show(plainPicture(1));
    const older = join({ id: 'aabbcc' });
    expect(older.wall.picture).toEqual(Buffer.from(plainPicture(1)));
    const walls = [id, other].map((each) => join({ id: each, caps: ['card'] }).wall);
    hub.show(plainPicture(2));
    vi.advanceTimersByTime(100);
    hub.answer(hub.audience);
    walls.push(join({ caps: ['card'] }).wall);
    if (letter === 'P') hub.showCard(clockCard());
    hub.show(plainPicture(3));
    vi.advanceTimersByTime(100);
    for (const wall of walls.slice(1)) {
      expect(wall.heard.map(({ kind }) => kind).filter((kind) => 'FRP'.includes(kind))).toEqual([letter]);
      if (letter === 'F') expect(wall.picture).toEqual(Buffer.from(plainPicture(3)));
    }
    expect(older.wall.picture).toEqual(Buffer.from(plainPicture(3)));
    expect(hub.isStarved).toBe(false);
  });

  it('shows the picture at once when its wall connects again before the old link is gone', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    join({ caps: ['card'] });
    hub.answer(hub.audience);
    hub.showCard(null);
    hub.show(plainPicture(1));
    const { wall } = join({ caps: ['card'] });
    expect(wall.picture).toEqual(Buffer.from(plainPicture(1)));
    expect(hub.isStarved).toBe(false);
  });

  it('changes nothing in the time that a busy old wall is told', () => {
    const { access, hub, join } = setUp();
    access.approveWall(id, 'Hall', null);
    const { wall, link } = join();
    hub.start();
    vi.advanceTimersByTime(1100);
    wall.slow = true;
    hub.show(plainPicture(1));
    vi.advanceTimersByTime(4900);
    const told = Math.floor(Date.now() / 1000);
    vi.advanceTimersByTime(2000);
    const before = wall.of('T').length;
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(100);
    expect(
      wall
        .of('T')
        .slice(before)
        .map((body) => body.readUInt32LE(0)),
    ).toEqual([told]);
    hub.stop();
  });

  it('tells an old wall that was just approved the time of its approval', () => {
    const { access, hub, join } = setUp();
    const { wall, link } = join();
    vi.advanceTimersByTime(1000);
    wall.slow = true;
    hub.dismiss('ffffff');
    link.show(plainPicture(4));
    access.approveWall(id, 'Hall', '192.168.7.20');
    const told = Math.floor(Date.now() / 1000);
    vi.advanceTimersByTime(2000);
    const before = wall.of('T').length;
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(100);
    expect(
      wall
        .of('T')
        .slice(before)
        .map((body) => body.readUInt32LE(0)),
    ).toEqual([told]);
  });

  it('reaches a wall that signs its stream as messages with one tag each', () => {
    const { access, hub } = setUp();
    access.approveWall(id, 'Hall', null, true);
    const keys = sessionKeys(Buffer.alloc(32, 7), id, '0'.repeat(32), '1'.repeat(16));
    const wall = new FakeWall();
    wall.expect(keys.session);
    hub.connect(hello({ caps: ['rle', 'state', 'btn', 'hmac', 'card'], keys }), wall);
    hub.showCard(clockCard());
    vi.advanceTimersByTime(6000);
    hub.showCard(weatherCard());
    vi.advanceTimersByTime(100);
    expect(wall.of('P')).toEqual([clockCard(), weatherCard()].map((card) => cardMessage(card).subarray(3)));
    expect(wall.check).toMatchObject({ wrong: 0, waiting: false });
    expect(hub.list()[0]).toMatchObject({ secured: true, cards: 2 });
  });

  it('does not count a wall that nobody approved', () => {
    const { hub, join } = setUp();
    join({ caps: ['card'] });
    expect(hub.audience).toEqual({ pictures: true, cards: false });
  });

  it('can be switched off, so that every wall gets pictures', () => {
    const { access, hub, join } = setUp(undefined, true);
    access.approveWall(id, 'Hall', null);
    const { wall } = join({ caps: ['card'] });
    expect(hub.audience).toEqual({ pictures: true, cards: false });
    hub.show(plainPicture(3));
    expect(wall.picture).toEqual(Buffer.from(plainPicture(3)));
    expect(hub.list()[0]?.cards).toBeNull();
  });
});
