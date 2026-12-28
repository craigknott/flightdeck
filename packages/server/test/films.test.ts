import { createHash } from 'node:crypto';
import type { Film } from '@flightdeck/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Access } from '../src/access.ts';
import { WallHub, type WallCap, type WallHello } from '../src/hub.ts';
import type { PictureLink } from '../src/link.ts';
import { sessionKeys } from '../src/wall-auth.ts';
import { dressMessage, filmMessage } from '../src/wire.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { clockCard, FakeWall, plainPicture, rowsIn, withRow } from './support/wall.ts';

const [id, other] = ['0a1b2c', '0d0e0f'];
const able: readonly WallCap[] = ['state', 'btn', 'hmac', 'card', 'film'];
const quiet = { signal: -60, heap: 100_000, lowestHeap: 90_000 };
const nothing = '00000000 00';

function filmOf(value: number): Film {
  const body = Buffer.alloc(20_000, value);
  const sha256 = createHash('sha256').update(body).digest('hex');
  return { id: sha256.slice(0, 8), sha256, body };
}

const [snow, hearts] = [filmOf(1), filmOf(2)];

function setUp(streamOnly = false) {
  const access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
  const hub = new WallHub({ access, timezone: () => 'America/Chicago', streamOnly });
  hub.start();
  let calls = 0;
  const join = (changes: Partial<WallHello> = {}, isSigned = true) => {
    const wall = new FakeWall();
    calls += 1;
    const keys = sessionKeys(Buffer.alloc(32, 7), changes.id ?? id, '0'.repeat(32), `${calls}`.repeat(16));
    if (isSigned) wall.expect(keys.session);
    const hello: WallHello = {
      ...{
        id,
        address: '192.168.7.20',
        version: '0.4.0',
        signal: -60,
        heap: 120_000,
        starts: '',
        caps: able,
      },
      ...(isSigned && { keys }),
      ...changes,
    };
    const link = hub.connect(hello, wall) as PictureLink;
    hub.answer(hub.audience);
    return { wall, link };
  };
  access.approveWall(id, 'Hall', null, true);
  access.approveWall(other, 'Attic', null);
  return { access, hub, join };
}

const pass = (ms = 100) => vi.advanceTimersByTime(ms);
const kinds = (wall: FakeWall) => wall.heard.map(({ kind }) => kind).filter((kind) => !'ATLC'.includes(kind));
const dresses = (wall: FakeWall) =>
  wall.of('D').map((body) => `${body.toString('hex', 0, 4)} ${body.toString('hex', 4)}`);
const isWhole = (body: Buffer | undefined) => rowsIn(body ?? Buffer.alloc(8)).length === 64;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a theme that a wall keeps', () => {
  it('is named to the wall, streamed until the wall has it, and then put on its pages', () => {
    const { hub, join } = setUp();
    const { wall } = join();
    expect(hub.audience).toEqual({ pictures: false, cards: true, films: { worn: false } });
    hub.setFilm(snow);
    hub.show(plainPicture(1));
    pass();
    expect(kinds(wall)).toEqual(['N', 'D', 'F']);
    expect(wall.of('N')[0]?.toString('hex')).toBe(`${snow.sha256}204e0000`);
    expect(dresses(wall)).toEqual([nothing]);
    expect(hub.list()[0]).toMatchObject({ theme: 'streamed' });

    hub.report(id, { ...quiet, films: [snow.id], slowest: 31 });
    expect(hub.audience).toEqual({ pictures: false, cards: false, films: { worn: true } });
    expect(hub.list()[0]).toMatchObject({ theme: 'stored', slowest: 31 });
    hub.show(plainPicture(9));
    pass();
    expect(kinds(wall)).toEqual(['N', 'D', 'F']);
    hub.showPage({ picture: plainPicture(1), wears: 'theme' });
    hub.showPage({ picture: withRow(plainPicture(1), 3, 5), wears: 'theme' });
    pass();
    expect(kinds(wall)).toEqual(['N', 'D', 'F', 'D', 'F', 'F']);
    expect(dresses(wall)).toEqual([nothing, `${snow.id} 00`]);
    expect(isWhole(wall.of('F').at(-2))).toBe(true);
    expect(rowsIn(wall.of('F').at(-1) ?? Buffer.alloc(8))).toEqual([3]);
    hub.showPage({ picture: withRow(plainPicture(1), 3, 6), wears: 'theme' });
    pass();
    expect(rowsIn(wall.of('F').at(-1) ?? Buffer.alloc(8))).toEqual([3]);
    hub.showPage({ picture: withRow(plainPicture(1), 3, 6), wears: 'decoration' });
    pass();
    hub.showPage({ picture: withRow(plainPicture(1), 3, 6), wears: 'none' });
    pass();
    expect(dresses(wall)).toEqual([nothing, `${snow.id} 00`, `${snow.id} 01`, nothing]);
    expect(isWhole(wall.of('F').at(-1))).toBe(true);
    expect(wall.check).toMatchObject({ wrong: 0, waiting: false });
  });

  it('is on the first page of a wall that comes back with it', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const first = join({ films: [snow.id] });
    hub.showPage({ picture: plainPicture(4), wears: 'theme' });
    pass();
    first.link.close();
    const { wall } = join({ films: [hearts.id, snow.id] });
    expect(kinds(wall)).toEqual(['D', 'F']);
    expect(dresses(wall)).toEqual([`${snow.id} 00`]);
  });

  it('waits for the next page when the wall has the new one already', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const { wall } = join({ films: [snow.id, hearts.id] });
    hub.showPage({ picture: plainPicture(4), wears: 'theme' });
    pass();
    hub.setFilm(hearts);
    pass();
    expect(dresses(wall)).toEqual([`${snow.id} 00`]);
    expect(kinds(wall)).toEqual(['D', 'F']);
    hub.showPage({ picture: plainPicture(4), wears: 'theme' });
    pass();
    expect(dresses(wall)).toEqual([`${snow.id} 00`, `${hearts.id} 00`]);
    expect(kinds(wall)).toEqual(['D', 'F', 'D', 'F']);
  });

  it('gives way to pictures when it changes, and when the wall lost it', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const { wall } = join({ films: [snow.id] });
    hub.showPage({ picture: plainPicture(4), wears: 'theme' });
    pass();
    hub.setFilm(null);
    expect(hub.audience).toEqual({ pictures: false, cards: true, films: { worn: false } });
    hub.show(plainPicture(5));
    pass();
    expect(dresses(wall)).toEqual([`${snow.id} 00`, nothing]);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(5)));
    hub.setFilm(hearts);
    hub.report(id, { ...quiet, films: [snow.id] });
    expect(hub.audience.films).toEqual({ worn: false });
    hub.report(id, { ...quiet, films: [snow.id, hearts.id] });
    expect(hub.audience.films).toEqual({ worn: true });
    hub.showPage({ picture: plainPicture(6), wears: 'theme' });
    pass();
    expect(dresses(wall).at(-1)).toBe(`${hearts.id} 00`);
    hub.report(id, { ...quiet, films: [] });
    expect(hub.audience.films).toEqual({ worn: false });
    hub.show(plainPicture(7));
    pass();
    expect(dresses(wall).at(-1)).toBe(nothing);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(7)));
  });

  it('is on the pages that the wall draws itself as well', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const { wall } = join({ films: [snow.id] });
    hub.showCard({ ...clockCard(), wears: 'theme' });
    pass();
    hub.showCard({ ...clockCard({ date: 'DEC 26' }), wears: 'theme' });
    pass();
    hub.showCard({ ...clockCard(), wears: 'decoration' });
    pass();
    expect(wall.heard.map(({ kind }) => kind).slice(-8)).toEqual(['D', 'T', 'P', 'T', 'P', 'D', 'T', 'P']);
    expect(dresses(wall)).toEqual([`${snow.id} 00`, `${snow.id} 01`]);
  });

  it('is taken off a card together with the colours that it gave the card', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const { wall } = join({ films: [snow.id] });
    hub.showCard({ ...clockCard(), wears: 'theme' });
    pass();
    const [red] = wall.of('P');
    hub.setFilm(null);
    pass();
    expect(wall.of('P')).toHaveLength(1);
    const blue = { ...clockCard(), palette: { ...clockCard().palette, text: [0, 0, 255] as const } };
    hub.showCard({ ...blue, wears: 'none' });
    pass();
    expect(kinds(wall)).toEqual(['D', 'P', 'D', 'P']);
    expect(dresses(wall)).toEqual([`${snow.id} 00`, nothing]);
    expect(wall.of('P')[1]?.equals(red ?? Buffer.alloc(0))).toBe(false);
  });

  it('never puts a card in its colours on a wall that comes back after it was withdrawn', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const kept = join({ films: [snow.id] });
    const drawing = { id: other, caps: ['state', 'card'] as const };
    const plain = join(drawing, false);
    const card = { ...clockCard(), wears: 'theme' as const };
    hub.showCard(card);
    pass();
    kept.link.close();
    plain.link.close();
    hub.setFilm(null);
    const again = [join({ films: [snow.id] }), join(drawing, false)];
    pass();
    expect(again.map(({ wall }) => kinds(wall))).toEqual([[], []]);
    hub.showCard({ ...card, wears: 'none' });
    pass();
    expect(again.map(({ wall }) => kinds(wall))).toEqual([['D', 'P'], ['P']]);
    expect(join(drawing, false).wall.of('P')).toHaveLength(1);
  });

  it('is not on the next page of a wall that just fetched another one, until the wall says what it has', () => {
    const { hub, join } = setUp();
    hub.setFilm(hearts);
    const { wall } = join({ films: [snow.id] });
    hub.show(plainPicture(1));
    pass();
    expect(hub.giveFilm(id, hearts.id)).toBe(hearts.body);
    hub.setFilm(snow);
    expect(hub.audience.films).toEqual({ worn: false });
    hub.show(plainPicture(2));
    pass();
    expect(dresses(wall)).toEqual([nothing]);
    expect(wall.of('N').at(-1)?.toString('hex')).toContain(snow.sha256);
    hub.report(id, { ...quiet, films: [snow.id] });
    hub.showPage({ picture: plainPicture(3), wears: 'theme' });
    pass();
    expect(dresses(wall)).toEqual([nothing, `${snow.id} 00`]);
  });

  it('is asked for as pictures as soon as a wall fetches the theme that it was thought to have', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    join({ films: [snow.id] });
    const asked: unknown[] = [];
    hub.on('changed', () => asked.push(hub.audience.films));
    expect(hub.audience.films).toEqual({ worn: true });
    expect(hub.giveFilm(id, snow.id)).toBe(snow.body);
    expect(asked).toEqual([{ worn: false }]);
  });

  it('never delays or changes what a wall gets that cannot keep it', () => {
    const run = (film: Film | null, hello: Partial<WallHello>, isSigned: boolean, streamOnly = false) => {
      vi.setSystemTime(Date.parse('2026-12-25T18:00:00Z'));
      const { hub, join } = setUp(streamOnly);
      const { wall } = join(hello, isSigned);
      hub.setFilm(film);
      for (let step = 1; step < 40; step += 1) {
        hub.report(hello.id ?? id, { ...quiet, films: [snow.id] });
        if (step === 20) hub.showCard({ ...clockCard(), wears: film ? 'theme' : 'none' });
        if (step === 22 && film) hub.showCard({ ...clockCard(), wears: 'decoration' });
        if (step === 25) hub.showCard(null);
        if (step === 30) hub.setFilm(film && hearts);
        if (film) hub.showPage({ picture: plainPicture(99), wears: 'theme' });
        hub.show(withRow(plainPicture(1), step, step));
        pass(400);
      }
      return Buffer.concat(
        wall.raw.map(({ kind, body }) => Buffer.concat([Buffer.from(kind, 'latin1'), body])),
      );
    };
    const old = { id: other };
    for (const [hello, isSigned, streamOnly] of [
      [{ ...old, caps: [] }, false, false],
      [{ ...old, caps: ['state', 'card'] }, false, false],
      [{ ...old, caps: able, films: [snow.id] }, false, false],
      [{ caps: ['state', 'btn', 'hmac', 'card'] }, true, false],
      [{ caps: able, films: [snow.id] }, true, true],
    ] as const) {
      const plain = run(null, hello, isSigned, streamOnly);
      expect(plain.length).toBeGreaterThan(16_384);
      expect(run(snow, hello, isSigned, streamOnly).equals(plain)).toBe(true);
    }
  });

  it('is only for the walls that have it when several are there', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    const { wall } = join({ films: [snow.id] });
    const { wall: old } = join({ id: other, caps: [] }, false);
    expect(hub.audience).toEqual({ pictures: true, cards: false, films: { worn: true } });
    hub.showPage({ picture: plainPicture(1), wears: 'theme' });
    hub.show(plainPicture(2));
    pass();
    expect(wall.picture).toEqual(Buffer.from(plainPicture(1)));
    expect(old.picture).toEqual(Buffer.from(plainPicture(2)));
    expect(old.of('D')).toEqual([]);
  });

  it('is handed only to a wall that signed, is connected, and asks for the one in use', () => {
    const { hub, join } = setUp();
    hub.setFilm(snow);
    expect(hub.giveFilm(id, snow.id)).toBeUndefined();
    const { link } = join();
    join({ id: other, caps: able }, false);
    expect(hub.giveFilm(id, snow.id)).toBe(snow.body);
    expect(hub.giveFilm(id, hearts.id)).toBeUndefined();
    expect(hub.giveFilm(other, snow.id)).toBeUndefined();
    hub.setFilm(hearts);
    expect(hub.giveFilm(id, snow.id)).toBeUndefined();
    hub.gone(id, link);
    expect(hub.giveFilm(id, hearts.id)).toBeUndefined();
  });

  it('leaves no late name behind when it changes while the wall is busy', () => {
    const { hub, join } = setUp();
    const { wall, link } = join();
    pass();
    wall.slow = true;
    hub.show(plainPicture(1));
    hub.setFilm(snow);
    hub.setFilm(hearts);
    hub.setFilm(null);
    wall.slow = false;
    link.drained();
    pass();
    expect(wall.of('N')).toEqual([]);
    hub.setFilm(hearts);
    expect(wall.of('N')).toHaveLength(1);
  });

  it.each([
    ['another one', hearts],
    ['none', null],
  ])('is named again after the word that it was gone, when it was %s for a moment', (_what, between) => {
    const { hub, join } = setUp();
    const { wall, link } = join();
    hub.setFilm(snow);
    pass();
    wall.slow = true;
    hub.show(plainPicture(1));
    pass();
    const before = wall.heard.length;
    hub.setFilm(between);
    hub.sendPiece(id, snow.id, 0);
    hub.setFilm(snow);
    expect(wall.heard).toHaveLength(before);
    wall.slow = false;
    link.drained();
    pass();
    const [gone, named] = wall.heard.slice(before);
    expect(gone).toMatchObject({ kind: 'G', body: Buffer.from(`${snow.id}00000000`, 'hex') });
    expect(named).toMatchObject({ kind: 'N' });
    expect(named?.body.toString('hex')).toBe(`${snow.sha256}204e0000`);
  });

  it('fits in the few bytes that a wall reads of such a message', () => {
    expect(filmMessage(snow)).toHaveLength(3 + 36);
    expect(dressMessage(snow, 'theme')).toHaveLength(3 + 5);
    expect(dressMessage(undefined, 'theme')).toEqual(dressMessage(snow, 'none'));
  });
});
