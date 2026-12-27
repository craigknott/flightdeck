import type { Plugin, ScreenSpec, ThemeSpec } from '@flightdeck/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.ts';
import type { Film } from '../src/film.ts';
import type { PlainPage, WallCard } from '../src/show.ts';
import { openStore } from '../src/store.ts';
import { configurationOf, makePlugin, wordScreen } from './helpers.ts';

const start = Date.parse('2026-12-25T18:00:30Z');
const hour = 3600;
const worn = { pictures: false, cards: false, films: { worn: true } };
const wanted = { pictures: true, cards: false, films: { worn: false } };
const engines: Engine[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
});

const drift: ThemeSpec['background'] = (canvas, { t }) =>
  void canvas.fill('#000040').rect(Math.floor(t * 4) % 128, 40, 6, 6, '#ff0000');
const corner: ThemeSpec['decorate'] = (canvas) => void canvas.pixel(127, 63, '#00ff00');

const themes = (specs: Readonly<Record<string, Partial<ThemeSpec>>>): Plugin =>
  makePlugin('look', (wall) => {
    for (const [id, spec] of Object.entries(specs)) wall.theme(id, { name: `The ${id}`, ...spec });
  });

const word = (
  items: () => readonly { id: string; data: unknown }[],
  extra: Partial<ScreenSpec<unknown>> = {},
) =>
  makePlugin('one', (wall) => {
    wall.screen('word', { ...wordScreen(items), ...extra });
  });

const always = () => [{ id: 'a', data: 'a' }];

function build(plugins: readonly Plugin[], display: Record<string, unknown> = {}) {
  const clock = { now: start };
  const logs: string[] = [];
  const films: (Film | null)[] = [];
  const pages: PlainPage[] = [];
  const cards: (WallCard | null)[] = [];
  const count = { frames: 0 };
  const engine = new Engine({
    library: { plugins: plugins.map((plugin) => ({ plugin, folder: '', builtIn: true })), broken: [] },
    store: openStore(':memory:'),
    media: { read: async () => undefined },
    now: () => clock.now,
  });
  engines.push(engine);
  engine.on('log', ({ plugin, level, message }) => logs.push(`${level} ${plugin}: ${message}`));
  engine.on('film', (film) => films.push(film));
  engine.on('page', (page) => pages.push(page));
  engine.on('card', (card) => cards.push(card));
  engine.on('frame', () => (count.frames += 1));
  const set = (change: Record<string, unknown>) =>
    engine.configure(
      configurationOf({
        plugins: Object.fromEntries(plugins.map(({ id }) => [id, { on: true }])),
        playlist: [{ id: 'one', screen: 'one/word' }],
        display: { theme: 'look/drift', transition: 'none', ...change },
      }),
    );
  set(display);
  const at = (seconds: number) => {
    clock.now = start + seconds * 1000;
    return engine.tick();
  };
  const shoot = (seconds = 0) => {
    at(seconds);
    engine.shoot(Number.POSITIVE_INFINITY);
    return films.at(-1);
  };
  return { engine, clock, logs, films, pages, cards, count, set, at, shoot };
}

const dot = (picture: Uint8Array | undefined, x: number, y: number) =>
  Buffer.from(picture ?? []).readUInt16LE((y * 128 + x) * 2);

describe('a theme that a wall can keep', () => {
  it('is made only while a wall wants it, in small steps', () => {
    const { engine, films, at } = build([word(always), themes({ drift: { background: drift } })]);
    at(0);
    for (let step = 0; step < 1000; step += 1) engine.shoot(0);
    expect(films).toEqual([null]);
    engine.setAudience(wanted);
    let steps = 0;
    while (films.length === 1) {
      engine.shoot(0);
      steps += 1;
    }
    expect(steps).toBeGreaterThan(360);
    expect(films[1]?.id).toBe(films[1]?.sha256.slice(0, 8));
    for (let step = 0; step < 1000; step += 1) engine.shoot(0);
    expect(films).toHaveLength(2);
  });

  it('is made again every hour, and told only when it became another one', () => {
    const steady = build([word(always), themes({ drift: { background: drift } })]);
    const hourly = build([
      word(always),
      themes({
        drift: { background: (canvas, { now }) => void canvas.rect(0, 0, now.getUTCHours(), 3, '#ff0000') },
      }),
    ]);
    for (const { engine, shoot } of [steady, hourly]) {
      engine.setAudience(wanted);
      for (const seconds of [0, 60, hour, hour + 60, 2 * hour]) shoot(seconds);
    }
    expect(steady.films).toHaveLength(2);
    expect(new Set(hourly.films.map((film) => film?.id)).size).toBe(4);
    hourly.at(3 * hour);
    hourly.engine.shoot(0);
    expect(hourly.films).toHaveLength(4);
    expect(hourly.films.at(-1)).not.toBeNull();
  });

  it('is given up at once when the theme changes, even while no wall is there', () => {
    const plugins = [word(always), themes({ drift: { background: drift }, still: { decorate: corner } })];
    const { engine, films, set, shoot, at } = build(plugins);
    engine.setAudience(wanted);
    const first = shoot();
    set({ theme: 'look/still' });
    at(1);
    engine.shoot(0);
    expect(films).toEqual([null, first, null]);
    const second = shoot(1);
    expect(second?.id).not.toBe(first?.id);
    engine.setAudience({ pictures: true, cards: false });
    set({ theme: 'look/drift' });
    at(2);
    engine.shoot(0);
    expect(films).toEqual([null, first, null, second, null]);
    engine.setAudience(wanted);
    expect(shoot(2)?.id).toBe(first?.id);
    set({ theme: 'none' });
    at(3);
    expect(shoot(3)).toBeNull();
  });

  it('looks different at another strength', () => {
    const { engine, set, shoot } = build([word(always), themes({ drift: { background: drift } })]);
    engine.setAudience(wanted);
    const [full, half] = [1, 0.5].map((themeStrength) => {
      set({ themeStrength });
      return shoot();
    });
    expect(dot(full?.body.subarray(4), 0, 0)).toBeGreaterThan(dot(half?.body.subarray(4), 0, 0));
  });

  const falling: ThemeSpec['decorate'] = (canvas, { t, content }) => {
    for (let x = 0; x < 128; x += 1) {
      for (let y = 1; y < 64; y += 1)
        if (content.has(x, y) && !content.has(x, y - 1))
          canvas.pixel(x, y - 1 - (Math.floor(t) % 3), '#ffffff');
    }
  };
  const noise: ThemeSpec['background'] = (canvas, { t }) => {
    let seed = 1 + Math.floor(t * 100);
    for (let at = 0; at < 128 * 64; at += 1) {
      seed = (seed * 48_271) % 2_147_483_647;
      canvas.pixel(at % 128, Math.floor(at / 128), [seed & 255, (seed >> 8) & 255, (seed >> 16) & 255]);
    }
  };
  const broken: ThemeSpec['background'] = () => {
    throw new Error('no paint');
  };
  const minutely: ThemeSpec['background'] = (canvas, { now }) =>
    void canvas.rect(0, 0, now.getUTCMinutes() + 1, 1, '#ff0000');

  it.each<[string, Partial<ThemeSpec>, string]>([
    [
      'follows the minute',
      { background: minutely },
      'info look: The theme "The drift" changes with the minute.',
    ],
    ['moves on the letters', { decorate: falling }, 'moves around the letters of a page.'],
    ['is too big', { background: noise }, 'is too big to keep on a wall.'],
    ['fails', { background: broken }, 'warn look: The theme "The drift" failed: no paint'],
  ])('is streamed when it %s, and says so once an hour', (_what, spec, message) => {
    const { engine, films, logs, shoot, at } = build([word(always), themes({ drift: spec })]);
    engine.setAudience(wanted);
    shoot();
    shoot(5);
    const said = () => logs.filter((line) => line.endsWith('Walls get it as pictures.'));
    expect(films).toEqual([null]);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain(message);
    expect(at(6)).toHaveLength(128 * 64 * 2);
    shoot(hour);
    expect(said()).toHaveLength(2);
  });
});

describe('a page for a wall that keeps the theme', () => {
  const plugins = (extra: Partial<ScreenSpec<unknown>> = {}, items = always) => [
    word(items, extra),
    themes({ drift: { background: drift, decorate: corner } }),
  ];

  it('is sent once, without the theme, however much the theme moves', () => {
    const { engine, pages, count, at } = build(plugins());
    engine.setAudience(worn);
    for (let time = 0; time < 5; time += 0.1) expect(at(time)).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0]?.wears).toBe('theme');
    expect(dot(pages[0]?.picture, 127, 63)).toBe(0);
    expect(dot(pages[0]?.picture, 0, 0)).toBe(0);
    expect(Buffer.from(pages[0]?.picture ?? []).includes(Buffer.from([0xff, 0xff]))).toBe(true);
    expect(count.frames).toBe(0);
  });

  it('comes next to the finished picture while somebody else needs that', () => {
    const { engine, pages, count, at } = build(plugins());
    engine.setAudience({ ...worn, pictures: true });
    const picture = at(0);
    at(1);
    expect(dot(picture, 127, 63)).toBe(0x07e0);
    expect(pages).toHaveLength(1);
    expect(count.frames).toBe(2);
    engine.setAudience({ pictures: false, cards: false, films: { worn: false } });
    at(2);
    expect(count.frames).toBe(3);
    expect(pages).toHaveLength(1);
    engine.setAudience(worn);
    at(3);
    expect(pages).toHaveLength(2);
    expect(count.frames).toBe(3);
  });

  it('says what it wears: all of it, only the decoration on a dim display, or nothing', () => {
    const wears = (extra: Partial<ScreenSpec<unknown>>, display: Record<string, unknown>) => {
      const { engine, pages, at } = build(plugins(extra), display);
      engine.setAudience(worn);
      at(0);
      return pages.map((page) => page.wears);
    };
    expect(wears({}, {})).toEqual(['theme']);
    expect(wears({}, { brightness: 10 })).toEqual(['decoration']);
    expect(wears({ background: 'none' }, {})).toEqual(['none']);
    expect(wears({}, { theme: 'none' })).toEqual(['none']);
  });

  it('keeps black parts black, and brings along what the theme puts on its letters', () => {
    const snowy: ThemeSpec['decorate'] = (canvas, { content }) => {
      canvas.pixel(100, 2, '#0000ff');
      if (content.has(20, 30)) canvas.pixel(20, 29, '#ffffff');
    };
    const { engine, pages, at } = build([
      word(always, { render: (canvas) => void canvas.rect(20, 30, 10, 10, 'black').pixel(40, 40, 'white') }),
      themes({ drift: { background: drift, decorate: snowy } }),
    ]);
    engine.setAudience(worn);
    at(0);
    const picture = pages[0]?.picture;
    expect([dot(picture, 25, 35), dot(picture, 40, 40), dot(picture, 20, 29)]).toEqual([1, 0xffff, 0xffff]);
    expect([dot(picture, 100, 2), dot(picture, 0, 0), dot(picture, 21, 29)]).toEqual([0, 0, 0]);
  });

  it('fades to the next page as pages', () => {
    const list = [{ id: 'a', data: 'WWWW', seconds: 5 }];
    const { engine, pages, count, at } = build(
      plugins({}, () => list),
      { transition: 'auto' },
    );
    engine.setAudience(worn);
    at(0);
    list.splice(0, 1, { id: 'b', data: 'i', seconds: 5 });
    for (let time = 5; time < 7; time += 0.1) at(time);
    expect(pages.length).toBeGreaterThan(3);
    expect(count.frames).toBe(0);
    expect(new Set(pages.map((page) => page.wears))).toEqual(new Set(['theme']));
  });

  it('is a card when the wall can draw it, with the same theme on it', () => {
    const card: ScreenSpec<unknown>['card'] = () => ({
      kind: 'clock',
      until: start + 3_600_000,
      weekday: 'FRIDAY',
      date: 'DEC 25',
      hour12: true,
      seconds: true,
    });
    const { engine, pages, cards, count, set, at } = build(plugins({ card }));
    engine.setAudience(worn);
    at(0);
    set({ brightness: 10 });
    at(1);
    expect(cards.map((each) => each?.wears)).toEqual(['theme', 'decoration']);
    expect(pages).toEqual([]);
    expect(count.frames).toBe(0);
  });

  it('is black and bare while the display is off', () => {
    const { engine, pages, at } = build(plugins(), { on: false });
    engine.setAudience(worn);
    at(0);
    expect(pages.map(({ wears, picture }) => [wears, new Set(picture).size])).toEqual([['none', 1]]);
  });

  it('goes on when the decoration fails', () => {
    const fails: ThemeSpec['decorate'] = () => {
      throw new Error('no snow');
    };
    const { engine, pages, logs, at } = build([word(always), themes({ drift: { decorate: fails } })]);
    engine.setAudience(worn);
    at(0);
    at(1);
    expect(pages).toHaveLength(1);
    expect(logs.join()).toContain('no snow');
  });
});
