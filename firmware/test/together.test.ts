import type { Canvas, Screen } from '@flightdeck/sdk';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Audience, Engine, openStore } from '../../packages/engine/src/index.ts';
import { configurationOf, makePlugin } from '../../packages/engine/test/helpers.ts';
import { Access } from '../../packages/server/src/access.ts';
import { type WallCap, WallHub } from '../../packages/server/src/hub.ts';
import type { PictureLink } from '../../packages/server/src/link.ts';
import { Relay } from '../../packages/server/src/relay.ts';
import { CrashDisk } from '../../packages/server/test/support/crash-disk.ts';
import { FakeWall } from '../../packages/server/test/support/wall.ts';
import { type Host, type LiveWall, Script, type Seen, VirtualWall, wallSession } from './wall.ts';

const zone = 'America/Chicago';
const begun = Date.parse('2026-12-25T18:00:00Z');
const step = 100;
const steps = 3000;
const period = 20_000;
const handOver = 2;
const settled = 4000;
const longestReturn = 70_000;
const pages = ['bell', 'facts', 'often', 'plain'] as const;
const ids = { chip: 'a1b2c3', old: '0a0a0a', other: '0b0b0b' } as const;
type Page = (typeof pages)[number];
type Random = (below: number) => number;

interface Mark {
  readonly page: string;
  readonly number: number;
}

const periodAt = (time: number) => Math.floor(time / period);
const hasCard = ({ page, number }: Mark) => page === 'facts' || (page === 'often' && number % 2 === 0);

function draw(canvas: Canvas, page: Page, number: number): void {
  canvas.pixel(0, 0, 'white');
  const bits = (value: number, count: number, row: number) => {
    for (let bit = 0; bit < count; bit += 1) if ((value >> bit) & 1) canvas.pixel(bit * 3, row, 'white');
  };
  bits(pages.indexOf(page), 2, 20);
  bits(number, 30, 40);
}

function read(picture: Buffer): Mark | undefined {
  const lit = (x: number, y: number) => picture.readUInt16LE((y * 128 + x) * 2) !== 0;
  const bits = (count: number, row: number) =>
    Array.from({ length: count }, (_, bit) => (lit(bit * 3, row) ? 1 << bit : 0)).reduce((a, b) => a | b, 0);
  return lit(0, 0) ? { page: pages[bits(2, 20)] ?? 'bell', number: bits(30, 40) } : undefined;
}

function randomNumbers(seed: number): Random {
  let state = seed * 7919 + 1;
  return (below) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

class Lane {
  private free = 0;

  post(delay: number, run: () => void): void {
    this.free = Math.max(this.free, Date.now() + delay);
    setTimeout(run, this.free - Date.now());
  }

  hold(time: number): void {
    this.free = Math.max(this.free, Date.now() + time);
  }
}

class Server {
  readonly hub: WallHub;
  readonly engine: Engine;
  readonly orders: (() => void)[] = [];
  ring: () => void = () => undefined;
  stalledUntil = 0;
  viewers = 0;
  private readonly relay: Relay;
  private readonly past: { at: number; page: string; number: number | undefined }[] = [];

  constructor(random: Random, paired: boolean) {
    const access = new Access({ file: '/access.json', codeFile: '/code.txt', disk: new CrashDisk() });
    this.hub = new WallHub({ access, timezone: () => zone });
    access.approveWall(ids.chip, 'Chip', null, paired);
    access.approveWall(ids.old, 'Old', null);
    access.approveWall(ids.other, 'Other', null);
    this.engine = new Engine({
      library: { plugins: [{ plugin: this.plugin(), folder: '', builtIn: true }], broken: [] },
      store: openStore(':memory:'),
      media: { read: () => Promise.resolve(undefined) },
    });
    const [toHub, toEngine] = [new Lane(), new Lane()];
    const soon = () => random(3) * 40;
    const { hub, engine, orders } = this;
    const drawer = {
      audience: { pictures: true, cards: false } as Audience,
      setAudience(audience: Audience) {
        drawer.audience = audience;
        toEngine.post(soon(), () => orders.push(() => engine.setAudience(audience)));
      },
    };
    const relay = new Relay(drawer, hub);
    this.relay = relay;
    engine.on('audience', (audience) => toHub.post(soon(), () => relay.takeAudience(audience)));
    engine.on('card', (card) => toHub.post(soon(), () => relay.takeCard(card)));
    engine.on('film', (film) => toHub.post(soon(), () => relay.takeFilm(film)));
    engine.on('page', (page) => toHub.post(soon(), () => relay.takePage(page)));
    engine.on('frame', (frame) => toHub.post(soon(), () => relay.takeFrame(Buffer.from(frame))));
    const playlist = ['facts', 'plain', 'often', 'facts'].map((id, index) => ({
      id: `${id}${index}`,
      screen: `demo/${id}`,
      seconds: 7 + random(30),
    }));
    const display = { theme: 'none', transition: 'none' };
    this.engine.configure(configurationOf({ plugins: { demo: { on: true } }, playlist, display }));
    this.hub.start();
  }

  private plugin() {
    return makePlugin('demo', (wall) => {
      const page = (id: Page): Screen<number> =>
        wall.screen<number>(id, {
          name: id,
          samples: [{ name: 'One', data: 0 }],
          items: () => (id === 'bell' ? [] : [{ id: 'now', data: periodAt(Date.now()) }]),
          render: (canvas, { data }) => draw(canvas, id, data),
          ...(id !== 'plain' && {
            card: ({ data }) =>
              hasCard({ page: id, number: data })
                ? {
                    kind: 'weather',
                    until: (data + 1) * period,
                    look: 'snow',
                    temperature: data % 100,
                    feels: null,
                    high: null,
                    low: null,
                    words: id,
                    wind: '',
                  }
                : undefined,
          }),
        });
      const [bell] = pages.map(page);
      this.ring = () => bell?.alert(periodAt(Date.now()), { id: `${Date.now()}`, seconds: 3 });
    });
  }

  look(count: number): void {
    this.viewers = count;
    this.relay.setViewers(count);
  }

  get frame(): Buffer | undefined {
    const { liveFrame } = this.relay;
    return liveFrame && Buffer.from(liveFrame);
  }

  step(): void {
    const now = Date.now();
    if (now < this.stalledUntil) return;
    for (const order of this.orders.splice(0)) order();
    this.engine.tick();
    const { screen, kind } = this.engine.state().showing;
    const page = screen?.slice('demo/'.length) ?? '';
    const keepsItem = page === 'bell' || (page === 'plain' && kind === 'asked');
    this.past.push({ at: now, page, number: keepsItem ? undefined : periodAt(now) });
    if (this.past.length > 100) this.past.shift();
  }

  showed({ page, number }: Mark, within: number): boolean {
    const since = Date.now() - within;
    return this.past.some(
      (then) => then.at >= since && then.page === page && (then.number ?? number) === number,
    );
  }

  get now(): string {
    return JSON.stringify(this.past.at(-1));
  }
}

class Chip {
  readonly lane = new Lane();
  readonly latency: number;
  host: Host = 'answer';
  openedAt = 0;
  leftAt = 0;
  reachableSince = Date.now();
  private opens = 0;
  private link: PictureLink | undefined;
  private coming: Buffer[] = [];
  private broken = false;
  private readonly wall: LiveWall;
  private readonly hub: WallHub;
  private readonly random: Random;
  private readonly paired: boolean;

  constructor(wall: LiveWall, hub: WallHub, random: Random, paired: boolean, latency: number) {
    [this.wall, this.hub, this.random, this.paired, this.latency] = [wall, hub, random, paired, latency];
  }

  cut(): void {
    this.broken = true;
  }

  private leave(): void {
    const { link } = this;
    this.link = undefined;
    this.leftAt = Date.now();
    if (link) setTimeout(() => this.hub.gone(ids.chip, link), this.random(2000));
  }

  private arrive(): void {
    const coming: Buffer[] = [];
    this.coming = coming;
    this.openedAt = Date.now();
    this.link = this.hub.connect(
      {
        id: ids.chip,
        address: '192.168.7.20',
        version: '0.4.0',
        signal: -60,
        heap: 120_000,
        starts: '',
        caps: ['rle', 'state', 'btn', 'hmac', 'card'],
        ...(this.paired && { keys: wallSession }),
      },
      {
        write: (data) => {
          const bytes = Buffer.from(data);
          this.lane.post(this.latency, () => coming.push(bytes));
          return true;
        },
        close: () => this.lane.post(this.latency, () => this.coming === coming && this.cut()),
      },
    );
  }

  async step(): Promise<Seen & { readonly gaveUp: boolean }> {
    const at = Date.now() - begun;
    if (this.host !== 'answer') this.reachableSince = Date.now();
    const script = new Script().server(at, this.host);
    if (this.broken) {
      this.broken = false;
      script.cut(at);
      if (this.link) this.leave();
    } else if (this.link) script.bytes(at, Buffer.concat(this.coming.splice(0)));
    const seen = await this.wall.play(script.look(at));
    const gaveUp = this.link !== undefined && (!seen.linked || seen.opens !== this.opens);
    if (gaveUp) this.leave();
    if (seen.opens !== this.opens) this.arrive();
    this.opens = seen.opens;
    return { ...seen, gaveUp };
  }
}

class Guests {
  private readonly present = new Map<string, { wall: FakeWall; link: PictureLink | undefined }>();
  private readonly hub: WallHub;

  constructor(hub: WallHub) {
    this.hub = hub;
  }

  comeOrGo(id: string, caps: readonly WallCap[]): void {
    const guest = this.present.get(id);
    if (guest) {
      this.present.delete(id);
      if (guest.link) this.hub.gone(id, guest.link);
      return;
    }
    const wall = new FakeWall();
    const hello = { id, address: '192.168.7.21', version: '0.4.0', signal: -60, heap: 1, starts: '', caps };
    this.present.set(id, { wall, link: this.hub.connect(hello, wall) });
  }

  picture(id: string): Buffer | undefined {
    const wall = this.present.get(id)?.wall;
    const last = wall?.heard.findLast(({ kind }) => kind === 'F' || kind === 'P');
    return last?.kind === 'F' ? wall?.picture : undefined;
  }

  has(id: string): boolean {
    return this.present.has(id);
  }
}

let walls: VirtualWall;
let live: LiveWall;

beforeAll(() => {
  walls = new VirtualWall();
}, 60_000);
afterAll(() => walls.close());
beforeEach(() => {
  vi.useFakeTimers({
    now: begun,
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await live.close();
});

async function run(seed: number): Promise<{ fault?: string; cards: number }> {
  const random = randomNumbers(seed);
  const paired = seed % 2 === 1;
  const server = new Server(random, paired);
  const { hub, engine, orders } = server;
  live = walls.start(paired);
  const chip = new Chip(live, hub, random, paired, [0, 60, 300][seed % 3] ?? 0);
  const guests = new Guests(hub);

  let [disturbedUntil, slowUntil, longestLag] = [Date.now(), Date.now(), 0];
  const slow = (most: number) => {
    const time = random(random(4) === 0 ? most : 900);
    disturbedUntil = Math.max(disturbedUntil, Date.now() + time);
    if (time > 1000) slowUntil = Math.max(slowUntil, Date.now() + time);
    return time;
  };
  const events: Readonly<Record<string, () => void>> = {
    outage: () => {
      if (chip.host !== 'answer') return;
      chip.host = random(2) === 0 ? 'refuse' : 'stay silent';
      chip.cut();
      setTimeout(() => (chip.host = 'answer'), 500 + random(random(3) === 0 ? 70_000 : 12_000));
    },
    hiccup: () => chip.cut(),
    'old wall': () => guests.comeOrGo(ids.old, []),
    'other wall': () => guests.comeOrGo(ids.other, ['state', 'card']),
    viewer: () => server.look(1 - server.viewers),
    ask: () => {
      const screen = `demo/${pages[1 + random(3)] ?? 'facts'}`;
      const seconds = 1 + random(60);
      orders.push(() => engine.showNow(screen, { seconds }));
    },
    skip: () => orders.push(() => engine.skip()),
    ring: () => orders.push(() => server.ring()),
    stall: () => (server.stalledUntil = Date.now() + slow(6000)),
    lag: () => {
      const time = slow(4000);
      longestLag = Math.max(longestLag, time);
      chip.lane.hold(time);
    },
  };
  const names = Object.keys(events);
  const story: string[] = [];
  const happen = () => {
    const name = names[random(names.length)] ?? 'skip';
    story.push(`${name} at ${(Date.now() - begun) / 1000}`);
    disturbedUntil = Math.max(disturbedUntil, Date.now());
    events[name]?.();
  };

  let [cards, behind, card] = [0, 0, ''];
  const judge = (seen: Seen & { readonly gaveUp: boolean }): string | undefined => {
    const now = Date.now();
    const calmFor = now - Math.max(disturbedUntil, chip.openedAt, chip.leftAt);
    const quickFor = now - Math.max(slowUntil, chip.openedAt);
    if (!seen.busy) behind = now - seen.epoch * 1000;
    const left = seen.card.until * 1000 - (now - behind);
    const allowed = seen.linked ? -handOver * 1000 : 0;
    const latest = seen.linked ? handOver * 1000 : 0;
    const name = seen.drawn ? `${seen.card.left} ${seen.card.until}` : '';
    const isNew = name !== '' && name !== card;
    card = name;
    if (isNew) cards += 1;
    if (isNew && left <= 0) return 'draws a card that had ended';
    if ((seen.drawn || seen.late) && left <= allowed) return 'keeps a card that ended';
    if (seen.drawn && now - seen.card.until * 1000 > 1000 + chip.latency + longestLag + step + latest)
      return 'has the wrong time';

    const shown: Mark | undefined = seen.drawn
      ? { page: seen.card.left, number: periodAt(seen.card.until * 1000) - 1 }
      : seen.source === 'server'
        ? read(seen.panel)
        : undefined;
    const other = guests.picture(ids.other);
    const otherShown = other && read(other);
    if (!seen.drawn && shown && shown.page !== 'bell' && hasCard(shown))
      return `got a picture of ${shown.page}`;
    if (otherShown && otherShown.page !== 'bell' && hasCard(otherShown))
      return 'let the other wall get a picture';

    if (!seen.linked && now - Math.max(chip.reachableSince, chip.leftAt) > longestReturn) return 'stays away';
    if (seen.gaveUp && quickFor > settled) return 'gave up a good connection';
    if (seen.linked && quickFor > settled && seen.source !== 'server') return 'has no page';
    if (!seen.linked || calmFor <= settled) return undefined;
    const isRight = (mark: Mark | undefined) => mark && server.showed(mark, 1500 + chip.latency);
    if (!seen.late && !isRight(shown)) return `shows ${JSON.stringify(shown)}`;
    if (guests.has(ids.old) && !isRight(read(guests.picture(ids.old) ?? Buffer.alloc(32_768))))
      return 'let the old wall show another page';
    if (server.viewers > 0 && !isRight(server.frame && read(server.frame)))
      return 'let viewers see another page';
    return undefined;
  };

  try {
    for (let index = 0; index < steps; index += 1) {
      vi.advanceTimersByTime(step);
      const fromEnd = Math.abs(((Date.now() + period / 2) % period) - period / 2);
      if (random(fromEnd < 1500 ? 12 : 80) === 0) happen();
      server.step();
      const fault = judge(await chip.step());
      const when = (Date.now() - begun) / 1000;
      if (fault)
        return {
          cards,
          fault: `${when}: the wall ${fault}, not ${server.now}, after ${story.slice(-12).join(', ')}`,
        };
    }
  } finally {
    hub.stop();
    await engine.stop();
  }
  return { cards };
}

describe('the engine, the server and a wall together', () => {
  it.each(Array.from({ length: 24 }, (_, seed) => seed))(
    'keep the current page on the wall, whatever happens to them (seed %i)',
    async (seed) => {
      const { fault, cards } = await run(seed);
      expect(fault).toBeUndefined();
      expect(cards).toBeGreaterThan(3);
    },
    60_000,
  );
});
