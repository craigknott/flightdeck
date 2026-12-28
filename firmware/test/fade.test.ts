import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Film, Turn } from '../../packages/engine/src/index.ts';
import { type Pipe, PictureLink, taggedPipe } from '../../packages/server/src/link.ts';
import {
  cardMessage,
  dressMessage,
  fadeMessage,
  filmMessage,
  lightMessage,
  offerMessage,
  pictureMessage,
  proofMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard, plainPicture, withRow } from '../../packages/server/test/support/wall.ts';
import { FilmBench, liveFilm } from './film.ts';
import { Script, type Seen, VirtualWall, wallSession } from './wall.ts';

const zone = 'America/Chicago';
const start = Date.parse('2026-12-25T18:00:00Z');
const snow = liveFilm(3, 30);
const [first, second, third] = [plainPicture(1), plainPicture(2), withRow(plainPicture(3), 9, 0xe7)];
const half = 225;
const fading = (turn: number): Turn => ({ turn, fade: 0.45 });

let wall: VirtualWall;
let bench: FilmBench;

beforeAll(() => {
  wall = new VirtualWall();
  bench = new FilmBench();
}, 120_000);
afterAll(() => {
  wall.close();
  bench.close();
});

class Server {
  private readonly parts: Buffer[] = [];
  private readonly pipe: Pipe;
  readonly link: PictureLink;

  constructor(packed = true) {
    const raw: Pipe = {
      write: (data) => this.parts.push(Buffer.from(data)) > 0,
      close: () => undefined,
    };
    this.pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    this.pipe.write(timeMessage(start, zone));
    this.link = new PictureLink(this.pipe, { gap: 0, packed });
  }

  tell(message: Uint8Array): Buffer {
    this.pipe.write(message);
    return this.said();
  }

  show(picture: Uint8Array, turn: Turn, film?: Film): Buffer {
    this.link.show(picture, dressMessage(film, 'theme'), turn);
    return this.said();
  }

  said(): Buffer {
    return Buffer.concat(this.parts.splice(0));
  }
}

interface Event {
  readonly kind: 'veil' | 'show';
  readonly value: number;
  readonly at: number;
}

function sumOf(panel: Uint8Array): number {
  let sum = 2_166_136_261;
  for (const byte of panel) sum = Math.imul(sum ^ byte, 16_777_619) >>> 0;
  return sum;
}

const eventsOf = (seen: readonly (Seen | undefined)[]): Event[] =>
  seen.flatMap((each) =>
    (each?.seen ?? '')
      .split(' ')
      .filter((text) => text !== '')
      .map((text) => {
        const [, kind = '', value = '', at = ''] = /^([vs])(\d+)@(\d+)$/.exec(text) ?? [];
        return { kind: kind === 'v' ? 'veil' : 'show', value: Number(value), at: Number(at) } as const;
      }),
  );

const veils = (events: readonly Event[]) => events.filter(({ kind }) => kind === 'veil');
const shows = (events: readonly Event[]) => events.filter(({ kind }) => kind === 'show');
const levelAt = (events: readonly Event[], index: number) =>
  veils(events.slice(0, index)).at(-1)?.value ?? 256;
const same = (seen: Seen | undefined, picture: Uint8Array) =>
  expect(seen?.panel.equals(Buffer.from(picture))).toBe(true);

function begun(server = new Server()) {
  const script = new Script()
    .open(0)
    .bytes(0, server.show(first, { turn: 1 }))
    .look(1000);
  return { server, script };
}

function onlyDarkShows(events: readonly Event[], picture: Uint8Array): void {
  const shown = shows(events);
  expect(shown.map(({ value }) => value)).toEqual([sumOf(picture)]);
  expect(levelAt(events, events.indexOf(shown[0] ?? events[0]!))).toBe(0);
}

describe('the fade that the wall does itself', () => {
  it('dims the page, changes it in the dark, and brings the next one up, in the time the server said', () => {
    const { server, script } = begun();
    script
      .bytes(2000, server.show(second, fading(2)))
      .walk(2100)
      .look(2100);
    script.walk(2300).look(2300).walk(2700).look(2700);
    const [before, dimming, rising, after] = wall.play(script, true);
    same(before, first);
    expect(before?.veil).toBe(256);
    same(dimming, first);
    expect(dimming?.veil).toBeGreaterThan(0);
    expect(dimming?.veil).toBeLessThan(256);
    same(rising, second);
    same(after, second);
    expect(after?.veil).toBe(256);
    const events = eventsOf([dimming, rising, after]);
    onlyDarkShows(events, second);
    const levels = veils(events);
    const dark = levels.findIndex(({ value }) => value === 0);
    const down = levels.slice(0, dark + 1).map(({ value }) => value);
    const up = levels.slice(dark).map(({ value }) => value);
    expect(down.length).toBeGreaterThan(8);
    expect(up.length).toBeGreaterThan(8);
    expect(down).toEqual(down.toSorted((one, two) => two - one));
    expect(up).toEqual(up.toSorted((one, two) => one - two));
    expect(levels[0]?.at).toBeGreaterThanOrEqual(2010);
    expect(levels[dark]?.at).toBeGreaterThanOrEqual(2000 + half);
    expect(levels[dark]?.at).toBeLessThanOrEqual(2000 + half + 10);
    expect(levels.at(-1)).toMatchObject({ value: 256 });
    expect(levels.at(-1)?.at).toBeLessThanOrEqual(2000 + 2 * half + 20);
  });

  it.each([true, false])('changes the page at once without the word (with a key: %s)', (paired) => {
    const server = new Server();
    const page = (picture: Uint8Array, turn: number) =>
      paired ? server.show(picture, { turn }) : (pictureMessage(undefined, picture) ?? Buffer.alloc(0));
    const script = new Script().open(0).bytes(0, page(first, 1)).look(1000);
    script.bytes(2000, page(second, 2)).look(2000).walk(2600).look(2600);
    const [, changed, later] = wall.play(script, paired);
    same(changed, second);
    const events = eventsOf([changed, later]);
    expect(veils(events)).toEqual([]);
    expect(shows(events)).toEqual([{ kind: 'show', value: sumOf(second), at: 2000 }]);
  });

  it('fades for a server without a key too, once however often the word came', () => {
    const picture = (value: Uint8Array) => pictureMessage(undefined, value) ?? Buffer.alloc(0);
    const flood = Buffer.concat(Array.from({ length: 1000 }, () => fadeMessage(0.45)));
    const script = new Script().open(0).bytes(0, picture(first)).look(1000);
    script
      .bytes(2000, Buffer.concat([flood, picture(second)]))
      .walk(2700)
      .look(2700);
    script.bytes(3000, picture(third)).look(3000);
    const [, faded, plain] = wall.play(script);
    same(faded, second);
    onlyDarkShows(eventsOf([faded]), second);
    expect(faded?.veil).toBe(256);
    same(plain, third);
    expect(veils(eventsOf([plain]))).toEqual([]);
  });

  it('shows the first picture of a connection at once, also when the word came with it', () => {
    const picture = pictureMessage(undefined, first) ?? Buffer.alloc(0);
    const script = new Script()
      .look(0)
      .open(0)
      .bytes(0, Buffer.concat([fadeMessage(0.45), picture]))
      .look(0);
    const [, shown] = wall.play(script.walk(600).look(600));
    same(shown, first);
    expect(shown?.veil).toBe(256);
  });

  it('keeps what comes while it dims, and shows the newest whole picture in the dark', () => {
    const { server, script } = begun();
    script.bytes(2000, server.show(second, fading(2))).bytes(2100, server.show(third, { turn: 2 }));
    const [, after] = wall.play(script.walk(2700).look(2700), true);
    same(after, third);
    onlyDarkShows(eventsOf([after]), third);
  });

  it('takes two pictures that came in one piece with the word as one change', () => {
    const { server, script } = begun();
    const both = Buffer.concat([server.show(second, fading(2)), server.show(third, { turn: 2 })]);
    const [, after] = wall.play(script.bytes(2000, both).walk(2700).look(2700), true);
    same(after, third);
    onlyDarkShows(eventsOf([after]), third);
  });

  it('waits in the dark for a picture that is on its way, and shows nothing half', () => {
    const { server, script } = begun(new Server(false));
    const faded = server.show(second, fading(2));
    const next = server.show(third, { turn: 2 });
    script.bytes(2000, faded).bytes(2200, next.subarray(0, 700));
    script.walk(2500).look(2500).bytes(2600, next.subarray(700)).walk(3000).look(3000);
    const [, waiting, after] = wall.play(script, true);
    same(waiting, first);
    expect(waiting?.veil).toBe(0);
    expect(shows(eventsOf([waiting]))).toEqual([]);
    same(after, third);
    expect(after?.veil).toBe(256);
    const events = eventsOf([waiting, after]);
    onlyDarkShows(events, third);
    expect(shows(events)[0]?.at).toBeGreaterThanOrEqual(2600);
    expect(shows(events)[0]?.at).toBeLessThanOrEqual(2610);
  });

  it('comes back with the page it had when the picture on its way never ends', () => {
    const { server, script } = begun(new Server(false));
    const faded = server.show(second, fading(2));
    const next = server.show(third, { turn: 2 });
    script.bytes(2000, faded).bytes(2200, next.subarray(0, 700));
    script.walk(4200).look(4200).walk(4500).look(4500).bytes(5000, next.subarray(700)).look(5000);
    const [, dark, back, late] = wall.play(script, true);
    expect(dark?.veil).toBe(0);
    same(back, first);
    expect(back?.veil).toBe(256);
    expect(shows(eventsOf([dark, back]))).toEqual([]);
    const rise = veils(eventsOf([back]));
    expect(rise[0]?.at).toBeGreaterThanOrEqual(2000 + half + 2000);
    same(late, third);
    expect(eventsOf([late])).toEqual([{ kind: 'show', value: sumOf(third), at: 5000 }]);
  });

  it.each([
    ['while it dims', 2100],
    ['in the dark', 2400],
  ])('shows the whole picture it has at once when the link goes %s', (_name, at) => {
    const { server, script } = begun(new Server(false));
    script.bytes(2000, server.show(second, fading(2)));
    if (at > 2000 + half) script.bytes(2100, server.show(third, { turn: 2 }).subarray(0, 700));
    script
      .walk(at)
      .cut(at)
      .look(at)
      .look(at + 500);
    const [, cut, later] = wall.play(script, true);
    const whole = at > 2000 + half ? first : second;
    same(cut, whole);
    same(later, whole);
    expect(cut?.veil).toBe(256);
    const events = eventsOf([cut]);
    expect(shows(events).map(({ value }) => value)).toEqual(at > 2000 + half ? [] : [sumOf(second)]);
    expect(events.at(-1)).toEqual({ kind: 'veil', value: 256, at });
  });

  it('keeps the page it shows when a third picture breaks the stream, and is bright again', () => {
    const { server, script } = begun(new Server(false));
    const faded = server.show(second, fading(2));
    const next = Buffer.from(server.show(third, { turn: 2 }));
    next.writeUInt8(next.readUInt8(next.length - 1) ^ 1, next.length - 1);
    script.bytes(2000, faded).bytes(2100, next).look(2100).look(2600);
    const [, broken, later] = wall.play(script, true);
    same(broken, first);
    same(later, first);
    expect(broken).toMatchObject({ veil: 256, linked: false });
    expect(shows(eventsOf([broken, later]))).toEqual([]);
  });

  it('does not start when the picture after the word has a wrong tag', () => {
    const { server, script } = begun();
    const next = Buffer.from(server.show(second, fading(2)));
    next.writeUInt8(next.readUInt8(next.length - 1) ^ 1, next.length - 1);
    const [, broken] = wall.play(script.bytes(2000, next).walk(2600).look(2600), true);
    same(broken, first);
    expect(eventsOf([broken])).toEqual([]);
    expect(broken?.linked).toBe(false);
  });

  it('shows a card at once and bright, also in the middle of a fade', () => {
    const { server, script } = begun();
    const card = cardMessage(clockCard({ until: start + 60_000 }));
    script
      .bytes(2000, server.show(second, fading(2)))
      .walk(2100)
      .bytes(2100, server.tell(card));
    const [, played, later] = wall.play(script.look(2100).walk(2700).look(2700), true);
    expect(played).toMatchObject({ drawn: true, veil: 256 });
    expect(later).toMatchObject({ drawn: true, veil: 256 });
    expect(veils(eventsOf([later]))).toEqual([]);
  });

  it('is bright for its setup page when somebody holds the button in the middle of a fade', () => {
    const { server, script } = begun();
    script
      .bytes(2000, server.show(second, fading(2)))
      .walk(2100)
      .pressLong(2100)
      .look(2100);
    const [, setup] = wall.play(script, true);
    expect(setup).toMatchObject({ source: 'wall', veil: 256, light: 30 });
    const events = eventsOf([setup]);
    expect(shows(events).map(({ value }) => value)).not.toContain(sumOf(second));
    expect(events.at(-1)?.kind).toBe('show');
  });

  it('starts no second fade while the first one comes up', () => {
    const { server, script } = begun();
    script.bytes(2000, server.show(second, fading(2))).walk(2300);
    script.bytes(2300, Buffer.concat([server.tell(fadeMessage(0.45)), server.show(third, { turn: 3 })]));
    const [, rising, after] = wall.play(script.look(2300).walk(2700).look(2700), true);
    same(rising, third);
    same(after, third);
    const levels = veils(eventsOf([after])).map(({ value }) => value);
    expect(levels).toEqual(levels.toSorted((one, two) => one - two));
    expect(after?.veil).toBe(256);
  });

  it('takes a new brightness in the middle of a fade without ending it', () => {
    const { server, script } = begun();
    script
      .bytes(2000, server.show(second, fading(2)))
      .walk(2100)
      .bytes(2100, server.tell(lightMessage(40)));
    const [before, dimming, after] = wall.play(script.look(2100).walk(2700).look(2700), true);
    expect(before?.light).toBe(70);
    expect(dimming?.light).toBe(40);
    expect(dimming?.veil).toBeLessThan(256);
    expect(after).toMatchObject({ light: 40, veil: 256 });
    onlyDarkShows(eventsOf([dimming, after]), second);
  });

  it('asks the server for nothing while it fades, and asks after', () => {
    const { server, script } = begun();
    script.bytes(2000, server.show(second, fading(2), snow)).bytes(2050, server.tell(filmMessage(snow)));
    script
      .walk(2000 + half)
      .look(2000 + half)
      .walk(2800)
      .look(2800);
    const [before, dimming, after] = wall.play(script, true);
    expect(before?.fetched).toBe(0);
    expect(dimming?.fetched).toBe(0);
    expect(after?.fetched).toBe(1);
    const calm = begun();
    calm.script.bytes(2000, calm.server.show(second, { turn: 2 }, snow));
    calm.script
      .bytes(2050, calm.server.tell(filmMessage(snow)))
      .walk(2100)
      .look(2100);
    expect(wall.play(calm.script, true)[1]?.fetched).toBe(1);
  });

  it('is bright for an update that comes in the middle of a fade', () => {
    const picture = (value: Uint8Array) => pictureMessage(undefined, value) ?? Buffer.alloc(0);
    const offer = offerMessage({ version: '9.9.9', sha256: 'c'.repeat(64), size: 900_000 });
    const script = new Script().open(0).bytes(0, picture(first)).look(1000);
    script
      .bytes(2000, Buffer.concat([fadeMessage(0.45), picture(second)]))
      .walk(2100)
      .bytes(2100, offer);
    const [, updating] = wall.play(script.look(2100));
    expect(updating?.veil).toBe(256);
    const events = eventsOf([updating]);
    const last = shows(events).at(-1);
    expect(last?.value).not.toBe(sumOf(second));
    expect(last?.value).toBe(sumOf(updating?.panel ?? Buffer.alloc(0)));
    expect(levelAt(events, events.lastIndexOf(last ?? events[0]!))).toBe(256);
  });

  it('holds a stored theme still while the page changes in the dark, and lets it move again after', () => {
    const server = new Server();
    const script = new Script()
      .hold(0, snow.body)
      .open(0)
      .bytes(0, server.show(first, { turn: 1 }, snow));
    script
      .walk(1900)
      .look(1900)
      .bytes(2000, server.show(second, fading(2), snow));
    script
      .walk(2000 + half - 10)
      .look(2000 + half - 10)
      .walk(2700)
      .look(2700)
      .walk(3200)
      .look(3200);
    const [moving, dimming, after, later] = wall.play(script, true);
    expect(shows(eventsOf([moving])).length).toBeGreaterThan(15);
    const held = shows(eventsOf([dimming])).at(-1);
    expect(held?.at ?? 2000).toBeLessThanOrEqual(2000);
    expect(veils(eventsOf([dimming])).every(({ at }) => at > 2000)).toBe(true);
    const events = eventsOf([dimming, after]).filter(({ at }) => at > 2000);
    const changed = events.findIndex(({ kind }) => kind === 'show');
    expect(levelAt(events, changed)).toBe(0);
    expect(shows(events).length).toBeGreaterThan(3);
    const drawn = bench.draw(snow, [
      { page: second, frame: after?.frame ?? 0 },
      { page: second, frame: later?.frame ?? 0 },
    ]);
    same(after, drawn[0] ?? first);
    same(later, drawn[1] ?? first);
    expect(later?.frame).not.toBe(after?.frame);
  });
});
