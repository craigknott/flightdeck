import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { definePlugin, type Plugin, z } from '@flightdeck/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine } from '../../packages/engine/src/engine.ts';
import { type Film, filmFrames, filmRate, filmRoom } from '../../packages/engine/src/film.ts';
import { settings } from '../../packages/engine/src/settings.ts';
import type { PlainPage } from '../../packages/engine/src/show.ts';
import { openStore } from '../../packages/engine/src/store.ts';
import { hostPlugin } from '../../packages/engine/src/testing.ts';
import { asWorn, firstSecond } from '../../packages/engine/src/worn.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import holidays from '../../plugins/holidays/index.ts';
import { type Drawing, FilmBench, filmBody, filmOf, frameIn, tinyFilm } from './film.ts';

const dots = pictureBytes / 2;
const now = Date.parse('2026-12-25T18:10:00Z');
const [christmas, lines] = ['holidays/christmas', 'pages/lines'];
const themes = [...[...hostPlugin(holidays).instance.themes.keys()].map((id) => `holidays/${id}`), lines];

const pages = definePlugin({
  sdk: 1,
  id: 'pages',
  name: 'Pages',
  summary: 'Pages that stand still.',
  icon: 'star',
  category: 'tools',
  config: z.object({}),
  setup: (wall) => {
    const page = (id: string, render: Parameters<typeof wall.screen<null>>[1]['render']) =>
      wall.screen(id, {
        name: id,
        samples: [{ name: 'One', data: null }],
        items: () => [],
        render,
      });
    wall.theme('lines', {
      name: 'Lines',
      background: (canvas, { t }) =>
        void canvas.fill('#102040').rect(Math.floor(t * 4) % 128, 14, 4, 12, '#602010'),
      decorate: (canvas) =>
        void canvas.rect(0, 32, 128, 1, 'white').rect(64, 6, 1, 24, 'green', { alpha: 0.5 }),
    });
    page('empty', () => undefined);
    page('full', (canvas) => {
      canvas.text('12:45', 60, 6, { font: '3xl', color: 'white', align: 'center' });
      canvas.text('PARTLY CLOUDY', 4, 38, { font: 'sm', color: 'sky' });
      canvas.rect(4, 50, 40, 10, 'black').text('LIVE', 8, 51, { font: 'sm', color: 'red' });
      canvas.rect(60, 50, 30, 10, 'amber', { alpha: 0.5 }).circle(110, 52, 7, 'green', { alpha: 0.8 });
    });
  },
});

let bench: FilmBench;
let plugins: readonly Plugin[];

beforeAll(async () => {
  bench = new FilmBench();
  const folder = fileURLToPath(new URL('../../plugins', import.meta.url));
  const ids = readdirSync(folder).filter((id) => existsSync(join(folder, id, 'index.ts')));
  const load = async (id: string) =>
    ((await import(join(folder, id, 'index.ts'))) as { default: Plugin }).default;
  plugins = [pages, ...(await Promise.all(ids.map(load)))];
}, 60_000);
afterAll(() => bench.close());

interface Look {
  readonly page: PlainPage;
  readonly live: Buffer;
  readonly frame: number;
}

class Studio {
  readonly film: Film;
  readonly screens: readonly (readonly [screen: string, sample: number])[];
  private readonly engine: Engine;
  private now = now;
  private page: PlainPage | undefined;
  private isCard = false;

  constructor(theme: string, display: Record<string, unknown> = {}) {
    this.engine = new Engine({
      library: {
        plugins: plugins.map((plugin) => ({ plugin, folder: plugin.id, builtIn: true })),
        broken: [],
      },
      store: openStore(':memory:'),
      media: { read: () => Promise.resolve(undefined) },
      request: () => Promise.reject(new Error('There is no network.')),
      now: () => this.now,
    });
    let film: Film | null = null;
    this.engine.on('film', (value) => (film = value));
    this.engine.on('page', (value) => (this.page = value));
    this.engine.on('card', (value) => (this.isCard = value !== null));
    this.engine.setAudience({ pictures: true, cards: false, films: { worn: true } });
    this.engine.configure({
      settings: settings.parse({
        place: { latitude: 41.88, longitude: -87.63, timezone: 'America/Chicago' },
        display: { theme, brightness: 70, ...display },
        plugins: Object.fromEntries(
          plugins.map(({ id }) => [
            id,
            { on: true, config: id === 'holidays' ? { intensity: 'festive' } : {} },
          ]),
        ),
        playlist: [],
      }),
      secrets: {},
      held: {},
    });
    this.engine.tick();
    this.engine.shoot(Number.POSITIVE_INFINITY);
    if (!film) throw new Error(`The theme ${theme} is not kept by the wall.`);
    this.film = film;
    this.screens = this.engine
      .catalogue()
      .flatMap(({ screens }) =>
        screens.flatMap(({ key, samples }) => samples.map((_, sample) => [key, sample] as const)),
      )
      .filter(([key]) => key !== 'pages/empty');
  }

  show(screen: string, sample: number, frame: number, age = 7000): void {
    this.now = now + (firstSecond + frame / filmRate) * 1000 - age;
    this.engine.showNow(screen, { sample, seconds: 60 });
    this.engine.tick();
  }

  look(frame: number): Look | undefined {
    this.now = now + (firstSecond + frame / filmRate) * 1000;
    const live = Buffer.from(this.engine.tick() ?? []);
    const { page } = this;
    return page && page.wears !== 'none' && !this.isCard ? { page, live, frame } : undefined;
  }

  compare(looks: readonly (Look | undefined)[]) {
    const seen = looks.filter((look) => look !== undefined);
    const drawings = seen.map(({ frame, page }): Drawing => {
      return { page: page.picture, frame, bare: page.wears === 'decoration' };
    });
    return bench.draw(this.film, drawings).map((drawn, index) => {
      const { live = drawn, page, frame = 0 } = seen[index] ?? {};
      const worn =
        page?.wears === 'theme'
          ? Buffer.from(asWorn(page.picture, frameIn(this.film, frame)).buffer)
          : undefined;
      return { drawn, live, worn, ...difference(drawn, live, page?.picture ?? drawn) };
    });
  }
}

const channels = (value: number) => [(value >> 11) * 2, (value >> 5) & 63, (value & 31) * 2];

function difference(one: Buffer, two: Buffer, page: Uint8Array = one) {
  const sent = Buffer.from(page);
  let [strange, wrong, most] = [0, 0, 0];
  for (let dot = 0; dot < dots; dot += 1) {
    const [here, there] = [one, two].map((picture) => channels(picture.readUInt16LE(dot * 2)));
    const off = Math.max(...(here ?? []).map((value, index) => Math.abs(value - (there?.[index] ?? 0))));
    if (off > 2) strange += 1;
    if (off > 2 && sent.readUInt16LE(dot * 2) !== 0) wrong += 1;
    most = Math.max(most, off);
  }
  return { strange, wrong, most: most / 63 };
}

function dissolve(studio: Studio) {
  const seam = Array.from({ length: filmRate }, (_, step) => filmFrames - filmRate + step);
  const earlier = seam.map((frame) => studio.look(frame - filmFrames)?.live);
  const turned = new Set<number>();
  let [strange, back, left] = [0, 0, 0];
  studio.compare(seam.map((frame) => studio.look(frame))).forEach(({ drawn, live }, step) => {
    for (let dot = 0; dot < dots; dot += 1) {
      const [is, now, then] = [drawn, live, earlier[step]].map((picture) => picture?.readUInt16LE(dot * 2));
      if (is !== now && is !== then) strange += 1;
      if (now === then) continue;
      if (is === then) turned.add(dot);
      else if (turned.has(dot)) back += 1;
      else if (step === filmRate - 1) left += 1;
    }
  });
  return { strange, back, left };
}

const barely = 0.13;
const [blackDot, looseDot] = [1, 0x20];

describe('a theme that the wall keeps', () => {
  const frames = [0, 7, 50, 133, 200, 291, filmFrames - filmRate - 1];

  it.each(themes.flatMap((theme) => [70, 10].map((brightness) => [theme, brightness] as const)))(
    'looks like the pictures that the server draws: %s at brightness %i',
    (theme, brightness) => {
      const studio = new Studio(theme, { brightness });
      expect(studio.film.body.length).toBeLessThanOrEqual(filmRoom / 2);
      studio.show('pages/empty', 0, 0);
      const empty = studio.compare(frames.map((frame) => studio.look(frame)));
      expect(empty.map(({ most }) => most)).toEqual(frames.map(() => 0));
      expect(dissolve(studio)).toEqual({ strange: 0, back: 0, left: 0 });
      const turn = themes.indexOf(theme);
      const chosen = studio.screens.filter(
        ([screen], index) =>
          [christmas, lines].includes(theme) || screen === 'pages/full' || (index + turn) % 9 === 0,
      );
      const looks = chosen.map(([screen, sample], index) => {
        const frame = (index * 37 + turn) % (filmFrames - filmRate);
        studio.show(screen, sample, frame);
        return studio.look(frame);
      });
      const full = studio.compare(looks);
      const foreseen = full.flatMap(({ drawn, worn }) => (worn ? [worn.equals(drawn)] : []));
      expect(foreseen).toEqual(Array.from({ length: brightness > 50 ? full.length : 0 }, () => true));
      expect(full.length).toBeGreaterThan(chosen.length / 2);
      expect(Math.max(...full.map(({ strange }) => strange))).toBeLessThanOrEqual(dots / 200);
      expect(Math.max(...full.map(({ most }) => most))).toBeLessThanOrEqual(barely);
    },
  );

  it.each([
    ['guest-wifi/code', 'word-clock/grid'],
    ['pages/full', 'weather/hours'],
    ['weather/warning', 'markets/symbol'],
  ])('leaves out only what is nearly dark while %s fades into %s', (from, to) => {
    const studio = new Studio(christmas, { transition: 'auto' });
    const looks = Array.from({ length: 60 }, (_, index) => {
      const frame = index * 3;
      studio.show(from, 0, frame);
      studio.show(to, 0, frame, 2 + index * 10);
      return studio.look(frame);
    });
    const seen = studio.compare(looks);
    expect(new Set(looks.map((look) => look?.live.toString('latin1'))).size).toBe(looks.length);
    expect(seen).toHaveLength(looks.length);
    expect(Math.max(...seen.map(({ wrong }) => wrong))).toBeLessThanOrEqual(3);
    expect(Math.max(...seen.map(({ most }) => most))).toBeLessThanOrEqual(barely);
    expect(Math.max(...seen.slice(-10).map(({ strange }) => strange))).toBeLessThanOrEqual(dots / 200);
  });

  it('dims the theme next to the dots of a page, but not next to snow on it or for black that is not there', () => {
    const [red, green, blue] = [0xf800, 0x07e0, 0x001f];
    const film = filmOf(
      filmBody(Buffer.alloc(pictureBytes, 0xff), [
        Buffer.from([11, 0, 3, 0, 21, red & 255, red >> 8, 41, red & 255, red >> 8, 61, red & 255, red >> 8]),
      ]),
    );
    const page = Buffer.alloc(pictureBytes);
    const at = (x: number, y: number) => (y * 128 + x) * 2;
    page.writeUInt16LE(blue & ~looseDot, at(20, 10));
    page.writeUInt16LE(green | looseDot, at(40, 10));
    page.writeUInt16LE(blackDot, at(60, 10));
    const [sent, drawn] = bench.draw(film, [
      { page, frame: 0 },
      { page, frame: 0, isCard: true },
    ]);
    const dotsOf = (picture: Buffer | undefined, x: number) =>
      [picture?.readUInt16LE(at(x, 10)), picture?.readUInt16LE(at(x + 1, 11))].map((value) => value ?? -1);
    const shaded = 0x18e3;
    expect([20, 40, 60].map((x) => dotsOf(sent, x))).toEqual([
      [blue, shaded],
      [green | looseDot, red],
      [0, shaded],
    ]);
    expect([20, 40, 60].map((x) => dotsOf(drawn, x))).toEqual([
      [blue, shaded],
      [green | looseDot, shaded],
      [0, shaded],
    ]);
  });

  it('starts over without a jump', () => {
    const studio = new Studio(christmas);
    studio.show('pages/empty', 0, 0);
    const picture = studio.look(0)?.page.picture ?? Buffer.alloc(pictureBytes);
    const all = bench.draw(
      studio.film,
      Array.from({ length: filmFrames }, (_, frame) => ({ page: picture, frame })),
    );
    const steps = all.map(
      (drawn, index) => difference(drawn, all[(index + 1) % filmFrames] ?? drawn).strange,
    );
    const usual = Math.max(...steps.slice(0, filmFrames - filmRate - 1));
    expect(Math.max(...steps.slice(filmFrames - filmRate - 1))).toBeLessThanOrEqual(usual * 1.25);
  });
});

function verdicts(films: readonly Uint8Array[]): number[] {
  const input = Buffer.concat(
    films.flatMap((film) => {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(film.length);
      return [size, film];
    }),
  );
  const { status, stdout, stderr } = bench.run(['read'], input);
  expect(stderr.toString()).toBe('');
  expect(status).toBe(0);
  return stdout.toString().trim().split('\n').map(Number);
}

describe('a film that is broken', () => {
  const good = tinyFilm(9);
  const table = 4 + pictureBytes;
  const changed = (at: number, value: number) => {
    const film = Buffer.from(good);
    film[at] = value;
    return film;
  };

  it('is refused for every single thing that can be wrong', () => {
    const dotsAt = table + 16;
    const wrong = {
      nothing: Buffer.alloc(0),
      'a new version': changed(0, 2),
      'no speed': changed(1, 0),
      'too fast': changed(1, 31),
      'no frames': changed(2, 0),
      'more frames than it has': changed(2, 4),
      'fewer frames than it has': changed(2, 2),
      'a first frame that starts late': changed(table, 1),
      'a frame that starts after its end': changed(table + 4, 17),
      'an end behind the film': changed(table + 12, 33),
      'a row below the wall': changed(dotsAt, 64),
      'a row without dots': Buffer.concat([
        good.subarray(0, table + 12),
        Buffer.from([36, 0, 0, 0]),
        good.subarray(dotsAt),
        Buffer.from([20, 0, 0, 0]),
      ]),
      'too many dots': changed(dotsAt + 1, 129),
      'too many dots for a dim display': changed(dotsAt + 3, 129),
      'a dot beside the wall': changed(dotsAt + 4, 128),
      'a dot beside the wall on a dim display': changed(dotsAt + 13, 128),
      'dots out of order': changed(dotsAt + 10, 6),
      'a missing last byte': good.subarray(0, -1),
      'one byte too many': Buffer.concat([good, Buffer.alloc(1)]),
    };
    expect(verdicts([good])).toEqual([1]);
    const found = verdicts(Object.values(wrong));
    expect(Object.keys(wrong).filter((_, index) => found[index] !== 0)).toEqual([]);
  });

  it('never makes the wall read outside it, whatever its bytes are', () => {
    let state = 7;
    const random = (below: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
    const films = Array.from({ length: 1500 }, () => {
      const film = Buffer.from(good.subarray(0, random(4) === 0 ? random(good.length) : good.length));
      for (let change = random(4); change >= 0 && film.length > 0; change -= 1) {
        const at = random(3) === 0 ? random(4) : Math.min(film.length - 1, table + random(40));
        film[at] = random(2) === 0 ? random(256) : random(16);
      }
      return film;
    });
    const found = verdicts(films);
    expect(found).toHaveLength(films.length);
    expect(new Set(found)).toEqual(new Set([0, 1]));
  });
});

describe('the place for themes in the flash', () => {
  const files = () =>
    [21, 22, 23].map((seed) => {
      const file = join(bench.folder, `tiny-${seed}`);
      writeFileSync(file, tinyFilm(seed));
      return file;
    });
  const steps = 1 + 5 + 21 + 1;

  it.each([
    ['the power fails', 'cuts'],
    ['the flash fails', 'faults'],
  ])('holds only whole themes when %s at any moment of a load', (_when, job) => {
    const { status, stdout, stderr } = bench.run([job, ...files()]);
    expect(`${stdout.toString()}${stderr.toString()}`).toBe(`${steps}\n${steps}\n`);
    expect(status).toBe(0);
  });

  it.each([
    ['takes no film that is bigger than its shelf, whatever a label says', 'sizes', () => files().slice(1)],
    ['is used only when all of it is there and readable', 'places', () => []],
  ])('%s', (_what, job, names) => {
    const { status, stdout, stderr } = bench.run([job, ...names()]);
    expect(`${stdout.toString()}${stderr.toString()}`).toBe('');
    expect(status).toBe(0);
  });
});
