import { createHash } from 'node:crypto';
import { type Audience, Engine, type Film, openStore } from '@flightdeck/engine';
import type { ThemeSpec } from '@flightdeck/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as films from '../../engine/src/film.ts';
import { configurationOf, makePlugin } from '../../engine/test/helpers.ts';
import { Access } from '../src/access.ts';
import { WallHub, type WallCap } from '../src/hub.ts';
import type { PictureLink } from '../src/link.ts';
import { Relay } from '../src/relay.ts';
import { sessionKeys } from '../src/wall-auth.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { FakeWall } from './support/wall.ts';

vi.mock('../../engine/src/film.ts', async (original) => {
  const real = await original<typeof films>();
  return {
    ...real,
    *makeFilm({ paint }: Parameters<typeof real.makeFilm>[0]) {
      yield;
      yield;
      const body = Buffer.from(paint(10).dressed.pixels);
      const sha256 = createHash('sha256').update(body).digest('hex');
      return { id: sha256.slice(0, 8), sha256, body } satisfies Film;
    },
  };
});

const begun = Date.parse('2026-12-25T18:00:00Z');
const colours = { red: 0xf800, green: 0x07e0, blue: 0x001f } as const;
type Look = keyof typeof colours;

const themeOf = (text: readonly [number, number, number], sky: string): ThemeSpec => ({
  name: 'A theme',
  palette: { text },
  background: (canvas) => void canvas.fill(sky),
  decorate: (canvas) => void canvas.pixel(127, 63, 'white'),
});

const plugin = makePlugin('demo', (wall) => {
  const samples = [{ name: 'One', data: null }];
  const items = () => [{ id: 'one', data: null }];
  const page = (id: string, column: number, background: 'theme' | 'none') =>
    wall.screen(id, {
      name: id,
      samples,
      items,
      background,
      render: (canvas, { theme }) => void canvas.rect(0, 0, 9, 9, theme.text).pixel(column, 30, 'white'),
    });
  page('one', 40, 'theme');
  page('two', 50, 'theme');
  page('bare', 60, 'none');
  wall.screen('clock', {
    name: 'Clock',
    samples,
    items,
    render: (canvas, { theme }) => void canvas.rect(0, 0, 9, 9, theme.text),
    card: ({ now }) => ({
      kind: 'clock',
      until: Math.floor(now.getTime() / 3_600_000) * 3_600_000 + 7_200_000,
      weekday: 'FRIDAY',
      date: 'DEC 25',
      hour12: true,
      seconds: true,
    }),
  });
  wall.theme('red', themeOf([255, 0, 0], '#000080'));
  wall.theme('green', themeOf([0, 255, 0], '#400040'));
  wall.theme('blue', themeOf([0, 0, 255], '#404000'));
});

const dot = (picture: Uint8Array, x: number, y: number) =>
  Buffer.from(picture).readUInt16LE((y * 128 + x) * 2);

class ModelWall {
  readonly id: string;
  readonly caps: readonly WallCap[];
  readonly signed: boolean;
  readonly faults: string[] = [];
  readonly looks: Map<string, Look>;
  shelves: string[] = [];
  wall = new FakeWall();
  link: PictureLink | undefined;
  private read = 0;
  private wanted: string | undefined;
  private next = '';
  shown = { kind: '', dress: '' };

  constructor(id: string, caps: readonly WallCap[], signed: boolean, looks: Map<string, Look>) {
    [this.id, this.caps, this.signed, this.looks] = [id, caps, signed, looks];
  }

  connect(hub: WallHub, count: number): void {
    this.wall = new FakeWall();
    this.read = 0;
    this.wanted = undefined;
    this.next = '';
    const keys = sessionKeys(Buffer.alloc(32, 7), this.id, '0'.repeat(32), String(count).padStart(16, '0'));
    if (this.signed) this.wall.expect(keys.session);
    this.link = hub.connect(
      {
        id: this.id,
        address: '192.168.7.20',
        version: '0.4.0',
        signal: -60,
        heap: 120_000,
        starts: '',
        caps: this.caps,
        films: [...this.shelves],
        ...(this.signed && { keys }),
      },
      this.wall,
    );
  }

  leave(hub: WallHub): void {
    if (this.link) hub.gone(this.id, this.link);
    this.link = undefined;
  }

  listen(): void {
    for (const { kind, body } of this.wall.heard.slice(this.read)) {
      if (kind === 'N') this.wanted = body.toString('hex', 0, 4);
      if (kind === 'D') this.next = body.toString('hex');
      if (kind !== 'F' && kind !== 'P') continue;
      this.shown = { kind, dress: this.next };
      const look = this.looks.get(this.next.slice(0, 8));
      if (kind === 'F' && look && dot(this.wall.picture, 4, 4) !== colours[look])
        this.faults.push(`A page in another look came with the theme "${look}".`);
    }
    this.read = this.wall.heard.length;
  }

  load(hub: WallHub): void {
    const { wanted } = this;
    if (!wanted) return;
    const worn = this.shown.dress.slice(0, 8);
    if (hub.filmFor(this.id, wanted) && !this.shelves.includes(wanted))
      this.shelves = [...this.shelves.filter((film) => film === worn).slice(0, 1), wanted];
    this.wanted = undefined;
  }

  report(hub: WallHub): void {
    if (this.link) hub.report(this.id, { signal: -60, heap: 1, lowestHeap: 1, films: [...this.shelves] });
  }
}

function setUp(seed: number) {
  let state = seed * 7919 + 1;
  const random = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
  const hub = new WallHub({ access, timezone: () => 'America/Chicago' });
  const toHub: (() => void)[] = [];
  const toEngine: Audience[] = [];
  const drawer = {
    audience: { pictures: true, cards: false } as Audience,
    setAudience(audience: Audience) {
      drawer.audience = audience;
      toEngine.push(audience);
    },
  };
  const relay = new Relay(drawer, hub);
  const looks = new Map<string, Look>();
  const display = { theme: 'demo/red', transition: 'none', brightness: 70, on: true, seconds: 5 };
  const configuration = () =>
    configurationOf({
      plugins: { demo: { on: true } },
      playlist: ['one', 'clock', 'bare', 'two'].map((id) => ({ id, screen: `demo/${id}` })),
      display,
    });
  const launch = () => {
    toHub.length = toEngine.length = 0;
    const engine = new Engine({
      library: { plugins: [{ plugin, folder: '', builtIn: true }], broken: [] },
      store: openStore(':memory:'),
      media: { read: async () => undefined },
    });
    engine.on('card', (card) => toHub.push(() => relay.takeCard(card)));
    engine.on('film', (film) => {
      if (film) looks.set(film.id, display.theme.slice(5) as Look);
      toHub.push(() => relay.takeFilm(film));
    });
    engine.on('page', (page) => toHub.push(() => relay.takePage(page)));
    engine.on('frame', (frame) => toHub.push(() => relay.takeFrame(frame)));
    engine.setAudience(drawer.audience);
    engine.configure(configuration());
    return engine;
  };
  const live = { engine: launch(), viewers: 0, joins: 0 };
  const walls = [
    new ModelWall('0a0a0a', [], false, looks),
    new ModelWall('0b0b0b', ['state', 'card'], false, looks),
    new ModelWall('0c0c0c', ['state', 'hmac', 'card', 'film'], true, looks),
    new ModelWall('0d0d0d', ['state', 'hmac', 'card', 'film'], true, looks),
  ];
  for (const { id, signed } of walls) access.approveWall(id, id, null, signed);

  const hear = (most: number) => {
    for (const event of toHub.splice(0, most)) event();
  };
  const obey = (most: number) => {
    for (const audience of toEngine.splice(0, most)) live.engine.setAudience(audience);
  };
  const draw = () => {
    live.engine.tick();
    live.engine.shoot(0);
  };
  const pick = () => walls[random(walls.length)] ?? walls[0]!;
  const steps: Readonly<Record<string, () => void>> = {
    draw,
    drawAgain: draw,
    hear: () => hear(1 + random(3)),
    hearAll: () => hear(Number.POSITIVE_INFINITY),
    obey: () => obey(1),
    obeyAll: () => obey(Number.POSITIVE_INFINITY),
    wait: () => vi.advanceTimersByTime(1 + random(200)),
    turn: () => vi.advanceTimersByTime(5000),
    hour: () => {
      if (random(4) === 0) vi.advanceTimersByTime(3_600_000);
    },
    theme: () => {
      display.theme = ['demo/red', 'demo/green', 'demo/blue', 'none', 'demo/gone'][random(5)] ?? 'none';
      live.engine.configure(configuration());
    },
    dim: () => {
      display.brightness = [70, 10][random(2)] ?? 70;
      live.engine.configure(configuration());
    },
    power: () => {
      display.on = random(3) > 0;
      live.engine.configure(configuration());
    },
    viewers: () => {
      live.viewers = random(2);
      relay.setViewers(live.viewers);
    },
    restart: () => {
      if (random(3) > 0) return;
      void live.engine.stop();
      live.engine = launch();
    },
    join: () => {
      live.joins += 1;
      const wall = pick();
      if (!wall.link) wall.connect(hub, live.joins);
    },
    joinAlso: () => steps['join']?.(),
    leave: () => pick().leave(hub),
    load: () => pick().load(hub),
    report: () => pick().report(hub),
  };
  const names = Object.keys(steps);
  const done: string[] = [];
  const step = () => {
    const name = names[random(names.length)] ?? 'draw';
    done.push(name);
    steps[name]?.();
    for (const wall of walls) wall.listen();
  };
  const settle = () => {
    for (let round = 0; round < 16; round += 1) {
      obey(Number.POSITIVE_INFINITY);
      draw();
      hear(Number.POSITIVE_INFINITY);
      vi.advanceTimersByTime(80);
      for (const wall of walls) {
        wall.listen();
        if (round % 5 !== 0) continue;
        wall.load(hub);
        wall.report(hub);
      }
    }
  };
  return { live, display, relay, hub, walls, done, step, settle };
}

beforeEach(() => {
  vi.useFakeTimers({ now: begun });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('what everybody sees', () => {
  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    'is the current page in the current theme, whatever happened in whatever order (seed %i)',
    (seed) => {
      const { live, display, relay, hub, walls, done, step, settle } = setUp(seed);
      for (let round = 0; round < 25; round += 1) {
        for (let count = 1 + (round % 8); count > 0; count -= 1) step();
        settle();
        done.push('|');
        const story = done.join(' ');
        const { screen } = live.engine.state().showing;
        const finished = Buffer.from(live.engine.picture());
        const isKept = ['demo/red', 'demo/green', 'demo/blue'].includes(display.theme);
        const isBare = !isKept || !display.on || screen === 'demo/bare';
        if (live.viewers > 0) expect(finished.equals(relay.liveFrame ?? Buffer.alloc(0)), story).toBe(true);
        for (const { id, caps, signed, link, wall, shown, faults } of walls) {
          const where = `${id}: ${story}`;
          expect(faults, where).toEqual([]);
          if (!link) continue;
          expect(shown.kind, where).toBe(caps.includes('card') && screen === 'demo/clock' ? 'P' : 'F');
          if (signed) {
            expect(hub.list().find((each) => each.id === id)?.theme, where).toBe(isKept ? 'stored' : null);
            const flags = display.brightness < 15 ? '01' : '00';
            const kept = new RegExp(`^(?!0{8})[0-9a-f]{8}${flags}$`);
            expect(shown.dress, where).toMatch(isBare ? /^0{10}$/ : kept);
          }
          if (shown.kind === 'P') continue;
          expect(dot(wall.picture, 4, 4), where).toBe(dot(finished, 4, 4));
          if (!signed || isBare) expect(wall.picture.equals(finished), where).toBe(true);
        }
      }
    },
  );
});
