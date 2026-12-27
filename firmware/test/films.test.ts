import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, z } from '@flightdeck/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Engine } from '../../packages/engine/src/engine.ts';
import { type Film, filmFrames, filmRate, filmRoom } from '../../packages/engine/src/film.ts';
import { settings } from '../../packages/engine/src/settings.ts';
import type { PlainPage } from '../../packages/engine/src/show.ts';
import { openStore } from '../../packages/engine/src/store.ts';
import { hostPlugin } from '../../packages/engine/src/testing.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import holidays from '../../plugins/holidays/index.ts';
import { type Drawing, FilmBench, tinyFilm } from './film.ts';

const dots = pictureBytes / 2;
const firstSecond = 10;
const now = Date.parse('2026-12-25T18:10:00Z');
const themes = [...hostPlugin(holidays).instance.themes.keys()];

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
        items: () => [{ id: 'one', data: null }],
        render,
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

beforeAll(() => {
  bench = new FilmBench();
}, 60_000);
afterAll(() => bench.close());

function shoot(theme: string, screens: readonly string[], display: Record<string, unknown> = {}) {
  const engine = new Engine({
    library: {
      plugins: [holidays, pages].map((plugin) => ({ plugin, folder: plugin.id, builtIn: true })),
      broken: [],
    },
    store: openStore(':memory:'),
    media: { read: () => Promise.resolve(undefined) },
    now: () => now,
  });
  let film: Film | null = null;
  let page: PlainPage | undefined;
  engine.on('film', (value) => {
    film = value;
  });
  engine.on('page', (value) => {
    page = value;
  });
  engine.setAudience({ pictures: true, cards: false, films: { worn: true } });
  engine.configure({
    settings: settings.parse({
      place: { latitude: 41.88, longitude: -87.63, timezone: 'America/Chicago' },
      display: { theme: `holidays/${theme}`, transition: 'none', brightness: 70, ...display },
      plugins: {
        holidays: { on: true, config: { intensity: 'festive' } },
        pages: { on: true, config: {} },
      },
      playlist: screens.map((screen) => ({ id: screen, screen: `pages/${screen}` })),
    }),
    secrets: {},
    held: {},
  });
  engine.tick();
  engine.shoot(Number.POSITIVE_INFINITY);
  if (!film) throw new Error(`The theme ${theme} is not kept by the wall.`);
  const at = (frame: number) => {
    const picture = engine.tick(now + firstSecond * 1000 + (frame * 1000) / filmRate);
    if (!picture || !page) throw new Error('The engine drew no page.');
    return { live: Buffer.from(picture), page };
  };
  return { film: film as Film, at };
}

type Shot = ReturnType<typeof shoot>;

function onWall({ film, at }: Shot, frames: readonly number[]) {
  const seen = frames.map((frame) => ({ frame, ...at(frame) }));
  const drawings = seen.map(({ frame, page }): Drawing => {
    expect(page.wears).not.toBe('none');
    return { page: page.picture, frame, bare: page.wears === 'decoration' };
  });
  return bench.draw(film, drawings).map((drawn, index) => {
    const live = seen[index]?.live ?? Buffer.alloc(pictureBytes);
    return { drawn, live, strange: strangeDots(drawn, live) };
  });
}

const channels = (value: number) => [value >> 11, (value >> 5) & 63, value & 31];

function strangeDots(one: Buffer, two: Buffer): number {
  let count = 0;
  for (let dot = 0; dot < dots; dot += 1) {
    const [here, there] = [one, two].map((picture) => channels(picture.readUInt16LE(dot * 2)));
    if (here?.some((value, index) => Math.abs(value - (there?.[index] ?? 0)) > 1)) count += 1;
  }
  return count;
}

describe('a theme that the wall keeps', () => {
  const frames = [0, 7, 50, 133, 200, 291, filmFrames - filmRate - 1];

  it.each(themes.flatMap((theme) => [70, 10].map((brightness) => [theme, brightness] as const)))(
    'looks like the pictures that the server draws: %s at brightness %i',
    (theme, brightness) => {
      const empty = shoot(theme, ['empty'], { brightness });
      expect(empty.film.body.length).toBeLessThanOrEqual(filmRoom / 2);
      for (const { drawn, live } of onWall(empty, frames)) expect(drawn.equals(live)).toBe(true);
      const full = shoot(theme, ['full'], { brightness });
      expect(full.film.id).toBe(empty.film.id);
      for (const { strange } of onWall(full, frames)) expect(strange).toBeLessThanOrEqual(dots / 100);
    },
  );

  it('stays close to them while one page fades into the next', () => {
    const fading = shoot('christmas', ['full', 'empty'], { transition: 'auto', seconds: firstSecond });
    const seen = onWall(fading, [...Array(filmRate).keys()]);
    const strange = seen.map((each) => each.strange);
    expect(new Set(seen.map(({ live }) => live.toString('latin1'))).size).toBe(filmRate);
    expect(Math.max(...strange)).toBeLessThanOrEqual(dots / 10);
    expect(Math.max(...strange.slice(-filmRate / 2))).toBeLessThanOrEqual(dots / 100);
  });

  it('starts over without a jump', () => {
    const { film, at } = shoot('christmas', ['empty']);
    const { page } = at(0);
    const all = bench.draw(
      film,
      Array.from({ length: filmFrames }, (_, frame) => ({ page: page.picture, frame })),
    );
    const steps = all.map((drawn, index) => strangeDots(drawn, all[(index + 1) % filmFrames] ?? drawn));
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
