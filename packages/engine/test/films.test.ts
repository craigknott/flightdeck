import type { Mask, Plugin, ScreenSpec, ThemeSpec } from '@flightdeck/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { maskOf } from '../src/compositor.ts';
import { Engine } from '../src/engine.ts';
import type { Film } from '../src/film.ts';
import type { Audience, PlainPage, WallCard } from '../src/show.ts';
import { openStore } from '../src/store.ts';
import { testPages } from '../src/worn.ts';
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
  void canvas.fill('#000040').rect(Math.floor(t * 4) % 128, 40, 4, 4, '#ff0000');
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
  const set = (
    change: Record<string, unknown>,
    automations: readonly unknown[] = [],
    more: Record<string, unknown> = {},
  ) =>
    engine.configure(
      configurationOf({
        ...more,
        automations,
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
  const wear = (audience: Audience = worn) => {
    engine.setAudience(wanted);
    const film = shoot();
    engine.setAudience(audience);
    pages.length = cards.length = count.frames = 0;
    return film;
  };
  return { engine, clock, logs, films, pages, cards, count, set, at, shoot, wear };
}

const dot = (picture: Uint8Array | undefined, x: number, y: number) =>
  Buffer.from(picture ?? []).readUInt16LE((y * 128 + x) * 2);

const isBeside = (content: Mask, x: number, y: number, reach: number) => {
  const ways = Array.from({ length: 2 * reach + 1 }, (_, index) => index - reach);
  return ways.some((down) => ways.some((across) => content.has(x + across, y + down)));
};

const hasBlock = (content: Mask, x = 3, y = 4) => content.has(x, y) && content.has(x + 1, y);

const blinking =
  (columns: readonly number[], row: number): ThemeSpec['decorate'] =>
  (canvas, { t }) => {
    for (const x of columns) canvas.pixel(x, row, Math.floor(t) % 2 === 0 ? '#ffffff' : '#ff0000');
  };

const shyLine =
  (color: string): ThemeSpec['decorate'] =>
  (canvas, { content }) => {
    for (let y = 3; y < 60; y += 1) if (!isBeside(content, 1, y, 2)) canvas.pixel(1, y, color);
  };

describe('the pages that a theme is tried on', () => {
  it('have a letter at each of the 24 places around every clear place on the panel', () => {
    const masks = testPages().map(maskOf);
    const ways = [-2, -1, 0, 1, 2];
    const around = ways
      .flatMap((down) => ways.map((across) => [across, down] as const))
      .filter(([across, down]) => across !== 0 || down !== 0);
    const left: string[] = [];
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 128; x += 1) {
        const clear = masks.filter((mask) => !mask.has(x, y));
        for (const [across, down] of around) {
          const [column, row] = [x + across, y + down];
          const isOnPanel = column >= 0 && column < 128 && row >= 0 && row < 64;
          if (isOnPanel && !clear.some((mask) => mask.has(column, row)))
            left.push(`${x},${y} ${across},${down}`);
        }
      }
    }
    expect(left).toEqual([]);
  });
});

describe('a theme that a wall can keep', () => {
  it('is painted at most twice in one step', () => {
    const count = { calls: 0 };
    const counted: Partial<ThemeSpec> = {
      background: (canvas, scene) => {
        count.calls += 1;
        drift(canvas, scene);
      },
      decorate: (canvas, scene) => {
        count.calls += 1;
        corner(canvas, scene);
      },
    };
    const { engine, films, at } = build([word(always), themes({ drift: counted })]);
    engine.setAudience(wanted);
    at(0);
    const steps: number[] = [];
    while (!films.at(-1) && steps.length < 3000) {
      count.calls = 0;
      engine.shoot(0);
      steps.push(count.calls);
    }
    expect(films.at(-1)).toBeTruthy();
    expect(Math.max(...steps)).toBe(2);
  });

  it('is made only while a wall wants it, in small steps', () => {
    const { engine, films, at } = build([word(always), themes({ drift: { background: drift } })]);
    at(0);
    for (let step = 0; step < 1000; step += 1) engine.shoot(0);
    expect(films).toEqual([null]);
    engine.setAudience(wanted);
    let steps = 0;
    while (films.length === 1 && steps < 3000) {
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
  }, 120_000);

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

  it('is given up at once when the place changes, also when the theme is one lasting object', () => {
    const daily: ThemeSpec['background'] = (canvas, { format, now }) =>
      void canvas.fill(format.local(now).hour === 12 ? '#ff0000' : '#0000ff');
    const place = (timezone: string) => ({ place: { timezone } });
    const shared: ThemeSpec = { name: 'The drift', background: daily };
    const drifting = makePlugin('look', (wall) => void wall.theme('drift', shared));
    const { engine, films, set, shoot, at } = build([word(always), drifting]);
    set({}, [], place('America/Chicago'));
    engine.setAudience(wanted);
    const first = shoot();
    expect(first).toBeTruthy();
    set({}, [], place('America/Chicago'));
    at(1);
    expect(films).toEqual([null, first]);
    set({}, [], place('America/New_York'));
    at(1);
    expect(films).toEqual([null, first, null]);
    expect(shoot(1)?.id).not.toBe(first?.id);
  });

  it('is made again in the hour that comes twice when the clocks go back', () => {
    const { engine, clock, films } = build(
      [
        word(always),
        themes({
          drift: { background: (canvas, { now }) => void canvas.rect(0, 0, now.getUTCHours(), 3, '#ff0000') },
        }),
      ],
      {},
    );
    engine.setAudience(wanted);
    for (const at of ['2026-11-01T06:10:00Z', '2026-11-01T06:50:00Z', '2026-11-01T07:10:00Z']) {
      clock.now = Date.parse(at);
      engine.tick();
      engine.shoot(Number.POSITIVE_INFINITY);
    }
    expect(films).toHaveLength(3);
  });

  it('tells at its first picture that there is no film yet, whatever the theme', () => {
    for (const theme of ['none', 'look/gone', 'look/drift']) {
      const { films, at } = build([word(always), themes({ drift: { background: drift } })], { theme });
      at(0);
      at(1);
      expect(films).toEqual([null]);
    }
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
      canvas.pixel(at % 128, Math.floor(at / 128), [8 + (seed % 12), 0, 8 + ((seed >> 8) % 12)]);
    }
  };
  const broken: ThemeSpec['background'] = () => {
    throw new Error('no paint');
  };
  const minutely: ThemeSpec['background'] = (canvas, { now }) =>
    void canvas.rect(0, 0, now.getUTCMinutes() + 1, 1, '#ff0000');

  const halfPast: ThemeSpec['background'] = (canvas, { now }) =>
    void canvas.fill(now.getUTCMinutes() === 30 ? '#ff0000' : '#0000ff');
  const hasWords = (content: Mask) => Array.from({ length: 128 }, (_, x) => content.has(x, 20)).some(Boolean);
  const lettersBy =
    (pick: (scene: { t: number; now: Date }) => number): ThemeSpec['decorate'] =>
    (canvas, scene) => {
      if (hasWords(scene.content)) canvas.pixel(1, 1, pick(scene) % 2 ? '#ff0000' : '#00ff00');
    };

  it.each<[string, Partial<ThemeSpec>, string]>([
    [
      'follows the minute',
      { background: minutely },
      'info look: The theme "The drift" changes within the hour.',
    ],
    ['looks different at half past', { background: halfPast }, 'changes within the hour.'],
    [
      'follows the seconds of the clock',
      { background: (canvas, { now }) => void canvas.rect(now.getUTCSeconds(), 0, 1, 1, '#ff0000') },
      'changes within the hour.',
    ],
    [
      'follows the tenths of a second of the clock',
      {
        background: (canvas, { now }) =>
          void canvas.rect(Math.floor(now.getUTCMilliseconds() / 100), 0, 1, 1, '#ff0000'),
      },
      'changes within the hour.',
    ],
    [
      'looks different in one minute of the hour',
      {
        background: (canvas, { now }) => void canvas.fill(now.getUTCMinutes() === 10 ? '#ff0000' : '#0000ff'),
      },
      'changes within the hour.',
    ],
    [
      'blinks on the letters ten times a second',
      { decorate: lettersBy(({ t }) => Math.round(t * 10)) },
      'would look different around the letters of a page.',
    ],
    [
      'colours letters by the minute',
      { decorate: lettersBy(({ now }) => now.getUTCMinutes()) },
      'changes within the hour.',
    ],
    [
      'blinks on the letters',
      { decorate: lettersBy(({ t }) => Math.floor(t)) },
      'would look different around the letters of a page.',
    ],
    [
      'marks letters in one minute of the hour',
      {
        decorate: (canvas, { content, now }) => {
          if (now.getUTCMinutes() === 10 && hasWords(content)) canvas.pixel(1, 1, '#ff0000');
        },
      },
      'changes within the hour.',
    ],
    ['moves on the letters', { decorate: falling }, 'would look different around the letters of a page.'],
    ...Object.entries<Partial<ThemeSpec>>({
      'moves where other pages have letters, and does not keep clear of them': {
        decorate: (canvas, { t }) => void canvas.pixel(Math.floor(t) % 9, 1, '#ffffff'),
      },
      'blinks along the last row': { decorate: blinking([...Array(128).keys()], 63) },
      'has lights that blink on every third dot': { decorate: blinking([1, 4, 7, 10, 13], 1) },
      'has lights that blink on every fifth dot': { decorate: blinking([2, 7, 12, 17], 2) },
      'has a single light that blinks': { decorate: blinking([5], 2) },
      'blinks above letters that are two dots wide': {
        decorate: (canvas, { t, content }) => {
          for (let x = 0; x < 128; x += 1)
            for (let y = 1; y < 64; y += 1)
              if (hasBlock(content, x, y) && !content.has(x, y - 1))
                canvas.pixel(x, y - 1, Math.floor(t) % 2 === 0 ? '#ffffff' : '#ff0000');
        },
      },
      'has a light that blinks in the last corner': { decorate: blinking([0], 63) },
      'keeps still lights along the edge two dots away from letters': {
        decorate: (canvas, { content }) => {
          for (let x = 1; x < 128; x += 5) if (!isBeside(content, x, 1, 2)) canvas.pixel(x, 1, '#ffffff');
        },
      },
      'is right only on a bright display': {
        background: (canvas) => void canvas.rect(0, 20, 128, 1, '#e8e8e8'),
        decorate: (canvas, { content }) => {
          for (let x = 0; x < 128; x += 1) if (!isBeside(content, x, 20, 2)) canvas.pixel(x, 20, '#808080');
        },
      },
      'keeps a still line two dots away from letters': {
        decorate: (canvas, { content }) => {
          for (let x = 0; x < 128; x += 1) if (!isBeside(content, x, 32, 2)) canvas.pixel(x, 32, '#ffffff');
        },
      },
      'keeps a still line at the edge two dots away from letters': { decorate: shyLine('#ffffff') },
      'keeps a line of the darkest red two dots away from letters': { decorate: shyLine('#100000') },
      'keeps a line of the darkest green two dots away from letters': { decorate: shyLine('#000c00') },
      'keeps a line of the darkest blue two dots away from letters': { decorate: shyLine('#000010') },
      'moves a dark green band behind faint letters': {
        background: (canvas, { t }) => void canvas.rect(0, Math.floor(t * 5) % 64, 128, 13, '#007000'),
      },
      'flashes behind faint letters': {
        background: (canvas, { t }) =>
          void canvas.rect(0, 22, 128, 8, Math.floor(t) % 2 === 0 ? '#ffffff' : '#000000'),
      },
    }).map(([what, spec]): [string, Partial<ThemeSpec>, string] => {
      return [what, spec, 'would look different around the letters of a page.'];
    }),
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

it.each<[string, Partial<ThemeSpec>]>([
  [
    'a bright display',
    {
      background: (canvas) => void canvas.rect(4, 60, 120, 1, '#00ffff'),
      decorate: (canvas, { now }) => void canvas.rect(4, 60, now.getUTCMinutes() * 2, 1, 'black'),
    },
  ],
  [
    'a dim display',
    {
      background: (canvas) => void canvas.rect(4, 60, 120, 1, '#00ffff'),
      decorate: (canvas, { now }) => void canvas.rect(4, 60, now.getUTCMinutes() * 2, 1, '#00ffff'),
    },
  ],
  [
    'the edge of letters',
    {
      background: (canvas, { now }) => void canvas.rect(4, 60, now.getUTCMinutes() * 2, 1, '#00ffff'),
      decorate: (canvas, { content }) => {
        for (let x = 4; x < 124; x += 1) if (!isBeside(content, x, 60, 1)) canvas.pixel(x, 60, '#ff0000');
      },
    },
  ],
])('is streamed when it follows the minute in a way that shows only on %s', (_where, spec) => {
  const { engine, films, logs, shoot } = build([word(always), themes({ drift: spec })], { themeStrength: 1 });
  engine.setAudience(wanted);
  shoot();
  expect(films).toEqual([null]);
  expect(logs.join()).toContain('changes within the hour.');
});

it('is kept when what moves stays clear of letters by itself', () => {
  const shy: ThemeSpec['decorate'] = (canvas, { t, content }) => {
    const x = Math.floor(t) % 9;
    if (!isBeside(content, x, 1, 1)) canvas.pixel(x, 1, '#ffffff');
  };
  const { engine, shoot, logs } = build([word(always), themes({ drift: { decorate: shy } })]);
  engine.setAudience(wanted);
  expect(shoot()?.id).toMatch(/^[0-9a-f]{8}$/);
  expect(logs).toEqual([]);
});

describe('a page for a wall that keeps the theme', () => {
  const plugins = (extra: Partial<ScreenSpec<unknown>> = {}, items = always) => [
    word(items, extra),
    themes({ drift: { background: drift, decorate: corner } }),
  ];

  it('is sent once, without the theme, however much the theme moves', () => {
    const { pages, count, at, wear } = build(plugins());
    wear();
    for (let time = 0; time < 5; time += 0.1) expect(at(time)).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0]?.wears).toBe('theme');
    expect(dot(pages[0]?.picture, 127, 63)).toBe(0);
    expect(dot(pages[0]?.picture, 0, 0)).toBe(0);
    expect(Buffer.from(pages[0]?.picture ?? []).includes(Buffer.from([0xdf, 0xff]))).toBe(true);
    expect(count.frames).toBe(0);
  });

  it('comes next to the finished picture while somebody else needs that', () => {
    const { engine, pages, count, at, wear } = build(plugins());
    wear({ ...worn, pictures: true });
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
      const { pages, at, wear } = build(plugins(extra), display);
      wear();
      at(0);
      return pages.map((page) => page.wears);
    };
    expect(wears({}, {})).toEqual(['theme']);
    expect(wears({}, { brightness: 10 })).toEqual(['decoration']);
    expect(wears({ background: 'none' }, {})).toEqual(['none']);
  });

  it('keeps black parts black, and brings along what the theme puts on its letters', () => {
    const snowy: ThemeSpec['decorate'] = (canvas, { content }) => {
      canvas.pixel(100, 2, '#0000ff');
      if (content.has(20, 30)) canvas.pixel(20, 29, '#ffffff');
    };
    const { pages, at, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(20, 30, 10, 10, 'black').pixel(40, 40, 'white') }),
      themes({ drift: { background: drift, decorate: snowy } }),
    ]);
    wear();
    at(0);
    const picture = pages[0]?.picture;
    expect([dot(picture, 25, 35), dot(picture, 40, 40), dot(picture, 20, 29)]).toEqual([1, 0xffdf, 0xffff]);
    expect([dot(picture, 100, 2), dot(picture, 0, 0), dot(picture, 21, 29)]).toEqual([0, 0, 0]);
  });

  it('brings along what the theme draws right beside its letters, and nothing that is further away', () => {
    const line: ThemeSpec['decorate'] = (canvas) => void canvas.rect(0, 29, 128, 1, '#ffffff');
    const { pages, at, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(20, 30, 10, 10, 'white') }),
      themes({ drift: { background: drift, decorate: line } }),
    ]);
    expect(wear()).toBeTruthy();
    at(0);
    const sent = Array.from({ length: 128 }, (_, x) => dot(pages[0]?.picture, x, 29));
    expect(sent).toEqual(sent.map((_, x) => (x >= 19 && x <= 30 ? 0xffff : 0)));
  });

  it('fades to the next page as pages', () => {
    const list = [{ id: 'a', data: 'WWWW', seconds: 5 }];
    const { pages, count, at, wear } = build(
      plugins({}, () => list),
      { transition: 'auto' },
    );
    wear();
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
    const { pages, cards, count, set, at, wear } = build(plugins({ card }));
    wear();
    at(0);
    set({ brightness: 10 });
    at(1);
    expect(cards.map((each) => each?.wears)).toEqual(['theme', 'decoration']);
    expect(pages).toEqual([]);
    expect(count.frames).toBe(0);
  });

  it('is black and bare while the display is off', () => {
    const { pages, at, wear } = build(plugins(), { on: false });
    wear();
    at(0);
    expect(pages.map(({ wears, picture }) => [wears, new Set(picture).size])).toEqual([['none', 1]]);
  });

  it.each([
    ['for walls that keep the theme', worn],
    ['for all walls', { ...worn, pictures: true }],
    ['for walls that get pictures', { pictures: true, cards: false }],
  ])('loses a theme whose decoration fails on it three times, %s', (_who, audience) => {
    const decorate: ThemeSpec['decorate'] = (canvas, { content }) => {
      if (hasBlock(content)) throw new Error('no snow');
      canvas.pixel(127, 63, '#00ff00');
    };
    const { films, pages, logs, at, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(0, 0, 9, 9, 'white') }),
      themes({ drift: { background: drift, decorate } }),
    ]);
    expect(wear(audience)).toBeTruthy();
    for (let time = 0; time < 30; time += 1) at(time);
    expect(films.at(-1)).toBeNull();
    expect(pages.length).toBeLessThanOrEqual(1);
    const failures = logs.filter((line) => line.includes('no snow'));
    expect(failures).toHaveLength(3);
    expect(failures[2]).toContain('It rests for 10 minutes.');
    expect(dot(at(30), 100, 50)).toBe(0);
  });

  it.each([
    ['for walls that keep the theme', worn],
    ['for all walls', { ...worn, pictures: true }],
    ['for walls that get pictures', { pictures: true, cards: false }],
  ])('keeps a theme whose decoration fails only now and then, %s', (_who, audience) => {
    const text = { x: 0 };
    const { films, logs, at, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(text.x, 0, 9, 9, 'white') }),
      themes({
        drift: {
          background: drift,
          decorate: (canvas, { content }) => {
            if (hasBlock(content, 20, 1)) throw new Error('no snow');
            canvas.pixel(127, 63, '#00ff00');
          },
        },
      }),
    ]);
    expect(wear(audience)).toBeTruthy();
    for (let time = 1; time < 30; time += 1) {
      text.x = time % 3 === 0 ? 0 : 15;
      at(time);
    }
    expect(logs.filter((line) => line.includes('no snow'))).toHaveLength(20);
    expect(logs.filter((line) => line.includes('It rests'))).toEqual([]);
    expect(films.at(-1)).toBeTruthy();
  });

  it('loses a theme that fails only on the pages of the walls that keep it, whoever else is there', () => {
    const { films, logs, at, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(0, 0, 9, 9, 'white') }),
      themes({
        drift: {
          background: drift,
          decorate: (canvas, { t, content }) => {
            if (t === 10 && hasBlock(content)) throw new Error('no snow');
            canvas.pixel(127, 63, '#00ff00');
          },
        },
      }),
    ]);
    expect(wear({ ...worn, pictures: true })).toBeTruthy();
    for (let time = 11; time < 30; time += 1) at(time);
    const failures = logs.filter((line) => line.includes('no snow'));
    expect(failures).toHaveLength(3);
    expect(failures[2]).toContain('It rests for 10 minutes.');
    expect(films.at(-1)).toBeNull();
  });

  it('is the finished picture where a screen wants no theme, down to its faintest dots', () => {
    const faint: Partial<ScreenSpec<unknown>> = {
      background: 'none',
      render: (canvas) =>
        void canvas.rect(0, 0, 20, 20, 'white', { alpha: 0.08 }).rect(30, 30, 9, 9, 'black'),
    };
    const { pages, at, wear } = build(plugins(faint));
    wear({ ...worn, pictures: true });
    const picture = at(0);
    expect(pages[0]?.wears).toBe('none');
    expect(Buffer.from(pages[0]?.picture ?? []).equals(Buffer.from(picture ?? []))).toBe(true);
    expect(dot(picture, 5, 5)).toBeGreaterThan(0);
  });

  it('follows a transition that paints on the page that leaves, also when that page stands still', () => {
    const first = { colour: '#00ff00' };
    const colours = () => [
      { id: 'first', data: first.colour, seconds: 3 },
      { id: 'blue', data: '#0000ff', seconds: 30 },
    ];
    const copies = makePlugin('mix', (wall) => {
      wall.transition('copy', {
        name: 'Copy',
        seconds: 0.5,
        render: (canvas, { from, to, part }) => {
          if (part >= 0.5) from.pixels.set(to.pixels);
          canvas.draw(from, 0, 0);
        },
      });
    });
    const page: Partial<ScreenSpec<unknown>> = {
      still: true,
      render: (canvas, { data }) => void canvas.fill(String(data)),
    };
    const { engine, at, wear } = build(
      [word(colours, page), themes({ drift: { background: drift } }), copies],
      { transition: 'mix/copy' },
    );
    wear();
    const seen = { page: 0 };
    engine.on('page', ({ picture }) => (seen.page = dot(picture, 4, 4)));
    for (let frame = 0; frame <= 60; frame += 1) {
      if (frame === 24) first.colour = '#ff0000';
      at(frame / 12);
      if (frame === 30) expect(seen.page).toBe(0xf800);
    }
    expect(seen.page).toBe(0x001f);
  });

  it('keeps the page it sent when somebody who listens gives the picture away', () => {
    const red = word(always, { still: true, render: (canvas) => void canvas.fill('#ff0000') });
    const { engine, at, wear, pages } = build([red, themes({ drift: { background: drift } })]);
    wear();
    at(1);
    expect(pages).toHaveLength(1);
    const first = pages[0]?.picture;
    structuredClone(first, { transfer: [first?.buffer as ArrayBuffer] });
    engine.setAudience(worn);
    at(1.1);
    expect(pages).toHaveLength(2);
    expect(pages[1]?.picture).toHaveLength(128 * 64 * 2);
    expect(dot(pages[1]?.picture, 4, 4)).toBe(0xf800);
  });

  it.each(['first', 'latest'] as const)(
    'follows a page whose plugin painted the %s canvas it got in the colour that the page takes next',
    (which) => {
      const look = { colour: '#ff0000' };
      const canvases: { fill: (colour: string) => unknown }[] = [];
      const page = word(always, {
        still: { after: 1 },
        render: (canvas) => {
          canvases.push(canvas);
          canvas.fill(look.colour);
        },
      });
      const { at, wear, pages } = build([page, themes({ drift: { background: drift } })]);
      wear();
      canvases.length = 0;
      at(0.1);
      at(0.2);
      expect(canvases).toHaveLength(2);
      expect(dot(pages.at(-1)?.picture, 4, 4)).toBe(0xf800);
      look.colour = '#0000ff';
      (which === 'first' ? canvases[0] : canvases.at(-1))?.fill(look.colour);
      for (const seconds of [1, 1.1, 2]) {
        at(seconds);
        expect(dot(pages.at(-1)?.picture, 4, 4)).toBe(0x001f);
      }
    },
  );

  it('compares a page that stands still with the one before only once after it was drawn again', () => {
    const red = word(always, { still: true, render: (canvas) => void canvas.fill('#ff0000') });
    const { at, wear, pages } = build([red, themes({ drift: { background: drift } })]);
    wear();
    at(0.1);
    const compared = vi.spyOn(Uint8ClampedArray.prototype, 'every');
    try {
      at(0.2);
      at(0.3);
      expect(compared).toHaveBeenCalledTimes(0);
      for (const seconds of [1, 1.1, 1.2, 1.3, 1.4]) at(seconds);
      expect(compared).toHaveBeenCalledTimes(1);
    } finally {
      compared.mockRestore();
    }
    expect(pages).toHaveLength(1);
  });

  it('never comes in the look of the next theme while the wall still has the last one', () => {
    const told: string[] = [];
    const { engine, set, at, shoot, wear } = build([
      word(always, { render: (canvas, { theme }) => void canvas.rect(0, 0, 9, 9, theme.text) }),
      themes({
        drift: { background: drift, palette: { text: [255, 0, 0] } },
        still: { decorate: corner, palette: { text: [0, 255, 0] } },
      }),
    ]);
    const first = wear();
    engine.on('film', (film) => told.push(film ? 'film' : 'no film'));
    engine.on('page', ({ picture }) => told.push(`page ${dot(picture, 4, 4).toString(16)}`));
    engine.on('frame', (picture) => told.push(`frame ${dot(picture, 4, 4).toString(16)}`));
    at(1);
    set({ theme: 'look/still' });
    at(2);
    expect(told).toEqual(['page f800', 'no film', 'frame 7e0']);
    expect(shoot(2)?.id).not.toBe(first?.id);
    at(3);
    expect(told.slice(3)).toEqual(['film', 'page 7c0']);
  });

  it.each([
    ['only on the letters', false],
    ['everywhere', true],
  ])('changes with the hour together with the theme that changes %s', (_where, isEverywhere) => {
    const colour = ({ now }: { now: Date }) => (now.getUTCHours() % 2 ? '#ff0000' : '#00ff00');
    const decorate: ThemeSpec['decorate'] = (canvas, scene) => {
      if (scene.content.has(20, 30)) canvas.pixel(20, 29, colour(scene));
    };
    const background: ThemeSpec['background'] = (canvas, scene) =>
      void canvas.rect(0, 0, 3, 3, isEverywhere ? colour(scene) : '#0000ff');
    const { engine, films, pages, at, shoot, wear } = build([
      word(always, { render: (canvas) => void canvas.rect(20, 30, 10, 10, 'white') }),
      themes({ drift: { background, decorate } }),
    ]);
    const first = wear();
    const letters = () => pages.map(({ picture }) => dot(picture, 20, 29));
    for (const seconds of [0, 60, hour, hour + 1]) {
      at(seconds);
      engine.shoot(0);
    }
    expect(films.at(-1)).toBe(first);
    expect(letters()).toEqual([0x07e0]);
    const second = shoot(hour + 2);
    expect(second?.id === first?.id).toBe(!isEverywhere);
    expect(letters()).toEqual([0x07e0]);
    at(hour + 3);
    expect(letters()).toEqual([0x07e0, 0xf820]);
  });

  it('shows the theme through half clear letters as the wall shows it next to them', () => {
    const { pages, set, at, wear } = build(
      [
        word(always, { render: (canvas) => void canvas.rect(20, 30, 10, 10, 'white', { alpha: 0.5 }) }),
        themes({ drift: { background: (canvas) => void canvas.fill('#0000ff') } }),
      ],
      { themeStrength: 1 },
    );
    const dim = { id: 'dim', name: 'Dim', then: [{ type: 'brightness', percent: 10 }] };
    set({ themeStrength: 1 }, [{ ...dim, when: [{ type: 'time', from: '12:01', to: '13:00' }] }]);
    wear();
    at(0);
    at(60);
    const blue = pages.map(({ picture }) => dot(picture, 25, 35) & 31);
    expect(blue).toEqual([17, 16]);
    expect(pages.map(({ picture }) => dot(picture, 2, 2))).toEqual([0, 0]);
  });
});
