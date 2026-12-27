import { createHash } from 'node:crypto';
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
const handOver = 2000;
const settled = 4000;
const longestReturn = 70_000;
const longestWait = 14_000;
const never = Number.POSITIVE_INFINITY;
const pages = ['bell', 'facts', 'often', 'plain', 'calm'] as const;
const ids = { chip: 'a1b2c3', old: '0a0a0a', other: '0b0b0b' } as const;
type Page = (typeof pages)[number];
type Random = (below: number) => number;

interface Taken {
  readonly pages: readonly { readonly until: number }[];
  readonly wasPainting: boolean;
}

interface Mark {
  readonly page: string;
  readonly number: number;
}

const often = { lasts: 13_000, from: 4000 };
const calm = { lasts: 170_000, from: 9000 };
const cycleOf = (page: string) =>
  page === 'often' ? often : page === 'calm' ? calm : { lasts: period, from: 0 };
const numberAt = (page: string, time: number) =>
  Math.floor((time - begun - cycleOf(page).from) / cycleOf(page).lasts) + 1;
const endOf = (page: string, number: number) => begun + number * cycleOf(page).lasts + cycleOf(page).from;
const fromAnEnd = (time: number) =>
  Math.min(
    ...['facts', 'often', 'calm'].map((page) => {
      const end = endOf(page, numberAt(page, time));
      return Math.min(end - time, time - end + cycleOf(page).lasts);
    }),
  );
const hasCard = ({ page, number }: Mark) =>
  page === 'facts' || page === 'calm' || (page === 'often' && number % 2 === 0);

function draw(canvas: Canvas, page: Page, number: number): void {
  canvas.pixel(0, 0, 'white');
  const bits = (value: number, count: number, row: number) => {
    for (let bit = 0; bit < count; bit += 1) if ((value >> bit) & 1) canvas.pixel(bit * 3, row, 'white');
  };
  bits(pages.indexOf(page), 3, 20);
  bits(number, 30, 40);
  const noise = randomNumbers(number * pages.length + pages.indexOf(page));
  for (let dot = 0; dot < 128 * 12; dot += 1)
    canvas.pixel(dot % 128, 50 + Math.floor(dot / 128), [noise(256), noise(256), noise(256)]);
}

function read(picture: Buffer): Mark | undefined {
  const lit = (x: number, y: number) => picture.readUInt16LE((y * 128 + x) * 2) !== 0;
  const bits = (count: number, row: number) =>
    Array.from({ length: count }, (_, bit) => (lit(bit * 3, row) ? 1 << bit : 0)).reduce((a, b) => a | b, 0);
  return lit(0, 0) ? { page: pages[bits(3, 20)] ?? 'bell', number: bits(30, 40) } : undefined;
}

function readCard(body: Buffer): Mark {
  const words = body.toString('latin1');
  const page = pages.find((name) => words.includes(name)) ?? 'nothing';
  return { page, number: numberAt(page, body.readUInt32LE(2) * 1000) - 1 };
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
    const playlist = ['facts', 'plain', 'often', 'calm', 'facts'].map((id, index) => ({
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
          items: () => (id === 'bell' ? [] : [{ id: 'now', data: numberAt(id, Date.now()) }]),
          render: (canvas, { data }) => draw(canvas, id, data),
          ...(id !== 'plain' && {
            card: ({ data }) =>
              hasCard({ page: id, number: data })
                ? {
                    kind: 'weather',
                    until: endOf(id, data),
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
      this.ring = () => bell?.alert(numberAt('bell', Date.now()), { id: `${Date.now()}`, seconds: 3 });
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
    this.past.push({ at: now, page, number: keepsItem ? undefined : numberAt(page, now) });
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

class Reader {
  private bytes = Buffer.alloc(0);
  private held: { kind: string; body: Buffer } | undefined;
  private readonly signed: boolean;

  constructor(signed: boolean) {
    this.signed = signed;
  }

  read(bytes: Buffer): { kind: string; body: Buffer }[] {
    this.bytes = Buffer.concat([this.bytes, bytes]);
    const whole: { kind: string; body: Buffer }[] = [];
    while (this.bytes.length >= 3 && this.bytes.length >= 3 + this.bytes.readUInt16LE(1)) {
      const end = 3 + this.bytes.readUInt16LE(1);
      const message = { kind: String.fromCharCode(this.bytes[0] ?? 0), body: this.bytes.subarray(3, end) };
      this.bytes = this.bytes.subarray(end);
      if (this.signed && message.kind !== 'M') this.held = message;
      else {
        whole.push(this.held ?? message);
        this.held = undefined;
      }
    }
    return whole;
  }

  get isPainting(): boolean {
    const kind = this.held?.kind ?? String.fromCharCode(this.bytes[0] ?? 0);
    return kind === 'F' || kind === 'R';
  }
}

class Chip {
  readonly lane = new Lane();
  readonly latency: number;
  host: Host = 'answer';
  openedAt = 0;
  leftAt = 0;
  reachableSince = Date.now();
  rate = Number.POSITIVE_INFINITY;
  longestLag = 0;
  waitsSince = 0;
  private pressed = false;
  private opens = 0;
  private link: PictureLink | undefined;
  private coming: { sent: number; bytes: Buffer }[] = [];
  private broken = false;
  private reader = new Reader(false);
  private given = Buffer.alloc(0);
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

  press(): void {
    this.pressed = true;
  }

  get isBehind(): boolean {
    return this.coming.length > 0;
  }

  private receive(): Buffer {
    const parts: Buffer[] = [];
    let room = this.rate;
    if (!this.isBehind) this.waitsSince = Date.now();
    for (let next = this.coming[0]; next && room > 0; next = this.coming[0]) {
      const part = next.bytes.subarray(0, room);
      parts.push(part);
      room -= part.length;
      next.bytes = next.bytes.subarray(part.length);
      this.longestLag = Math.max(this.longestLag, Date.now() - next.sent);
      if (next.bytes.length === 0) this.coming.shift();
    }
    return Buffer.concat(parts);
  }

  private leave(): void {
    const { link } = this;
    this.link = undefined;
    this.leftAt = Date.now();
    if (link) setTimeout(() => this.hub.gone(ids.chip, link), this.random(2000));
  }

  private arrive(): void {
    const coming: { sent: number; bytes: Buffer }[] = [];
    this.coming = coming;
    this.reader = new Reader(this.paired);
    this.given = Buffer.alloc(0);
    this.openedAt = this.waitsSince = Date.now();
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
          const next = { sent: Date.now(), bytes: Buffer.from(data) };
          this.lane.post(this.latency, () => coming.push(next));
          return true;
        },
        close: () => this.lane.post(this.latency, () => this.coming === coming && this.cut()),
      },
    );
  }

  private taken(unread: number): Taken {
    const read = this.given.subarray(0, this.given.length - unread);
    this.given = this.given.subarray(read.length);
    const wasPainting = this.reader.isPainting;
    const pages = this.reader.read(read).flatMap(({ kind, body }) => {
      if (kind === 'P') return [{ until: body.readUInt32LE(2) * 1000 }];
      return kind === 'F' || kind === 'R' ? [{ until: never }] : [];
    });
    return { pages, wasPainting };
  }

  async step(): Promise<Seen & Taken & { readonly gaveUp: boolean }> {
    const at = Date.now() - begun;
    if (this.host !== 'answer') this.reachableSince = Date.now();
    const script = new Script().server(at, this.host);
    if (this.broken) {
      this.broken = false;
      script.cut(at);
      if (this.link) this.leave();
    } else if (this.link) {
      const bytes = this.receive();
      this.given = Buffer.concat([this.given, bytes]);
      script.bytes(at, bytes);
    }
    if (this.pressed) script.press(at);
    this.pressed = false;
    const seen = await this.wall.play(script.look(at));
    const gaveUp = this.link !== undefined && (!seen.linked || seen.opens !== this.opens);
    const taken = this.taken(gaveUp || !this.link ? this.given.length : seen.unread);
    if (gaveUp) this.leave();
    if (seen.opens !== this.opens) this.arrive();
    this.opens = seen.opens;
    return { ...seen, ...taken, gaveUp };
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

  shown(id: string): { readonly mark: Mark | undefined; readonly isCard: boolean } | undefined {
    const wall = this.present.get(id)?.wall;
    if (!wall) return undefined;
    const last = wall.heard.findLast(({ kind }) => kind === 'F' || kind === 'P');
    const isCard = last?.kind === 'P';
    return { mark: isCard ? readCard(last.body) : last && read(wall.picture), isCard };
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

  let [disturbedUntil, slowUntil] = [Date.now(), Date.now()];
  const disturb = (time = 0) => {
    disturbedUntil = Math.max(disturbedUntil, Date.now() + time);
    if (time > 1000) slowUntil = Math.max(slowUntil, Date.now() + time);
  };
  const slow = (most: number) => {
    const time = random(random(4) === 0 ? most : 900);
    disturb(time);
    return time;
  };
  const events: Readonly<Record<string, () => void>> = {
    outage: () => {
      if (chip.host !== 'answer') return;
      chip.host = random(2) === 0 ? 'refuse' : 'stay silent';
      if (random(3) > 0) chip.cut();
      setTimeout(() => (chip.host = 'answer'), 500 + random(random(3) === 0 ? 70_000 : 12_000));
    },
    hiccup: () => chip.cut(),
    'old wall': () => guests.comeOrGo(ids.old, []),
    'other wall': () => guests.comeOrGo(ids.other, ['state', 'card']),
    viewer: () => server.look(1 - server.viewers),
    ask: () => {
      const screen = `demo/${pages[1 + random(4)] ?? 'facts'}`;
      const seconds = 1 + random(60);
      orders.push(() => engine.showNow(screen, { seconds }));
    },
    skip: () => orders.push(() => engine.skip()),
    ring: () => orders.push(() => server.ring()),
    stall: () => (server.stalledUntil = Date.now() + slow(6000)),
    lag: () => {
      chip.lane.hold(slow(4000));
    },
    trickle: () => {
      chip.rate = 10 + random(1500);
      setTimeout(() => (chip.rate = Number.POSITIVE_INFINITY), random(8000));
    },
    'late page': () => {
      const now = Date.now();
      const next = numberAt('often', now);
      const ends = endOf('often', next + (next % 2));
      const before = (time: number, run: () => void) => setTimeout(run, Math.max(0, ends - now - time));
      const show = (page: Page, seconds: number) =>
        orders.push(() => engine.showNow(`demo/${page}`, { seconds }));
      if (random(2) === 0) before(2000 + random(9000), () => show('calm', 60));
      if (random(3) === 0) {
        before(16_000, () => {
          chip.host = 'refuse';
          chip.cut();
        });
        before(random(3500), () => (chip.host = 'answer'));
      }
      before(random(500), () => show('often', 1 + random(60)));
      before(300, () => {
        const held = 300 + random(1300);
        disturb(held);
        chip.lane.hold(held);
      });
      before(0, () => (chip.rate = 60 + random(400)));
      before(-1000 - random(6000), () => (chip.rate = Number.POSITIVE_INFINITY));
    },
    press: () => chip.press(),
  };
  const names = Object.keys(events);
  const story: string[] = [];
  const happen = () => {
    const name = names[random(names.length)] ?? 'skip';
    story.push(`${name} at ${(Date.now() - begun) / 1000}`);
    disturb();
    events[name]?.();
  };

  const known = new Map<string, Mark & { readonly until: number }>();
  let [cards, behind, before, overdue] = [0, 0, '', 0];
  let lateSince: number | undefined;
  let last: (Seen & { readonly shown: number }) | undefined;
  const judge = (seen: Seen & Taken & { readonly gaveUp: boolean }): string | undefined => {
    const now = Date.now();
    if (seen.busy || chip.isBehind) disturb(1001);
    const wasBehind = behind;
    if (!seen.busy) behind = now - seen.epoch * 1000;
    const calmFor = now - Math.max(disturbedUntil, chip.openedAt, chip.leftAt);
    const quickFor = now - Math.max(slowUntil, chip.openedAt);
    const over = (until: number) => now - behind - until;
    const patience = seen.linked ? handOver : 0;

    const panel = createHash('sha256').update(seen.panel).digest('hex');
    const ends = seen.card.until * 1000;
    if (seen.drawn)
      known.set(panel, { page: seen.card.left, number: numberAt(seen.card.left, ends) - 1, until: ends });
    const card = known.get(panel);
    const isNew = card !== undefined && panel !== before;
    before = panel;
    if (isNew) cards += 1;
    if (isNew && now - Math.max(behind, wasBehind) >= card.until) return 'draws a card that had ended';
    const mayGiveUp =
      seen.busy ||
      last?.busy === true ||
      now - chip.waitsSince > longestWait ||
      (last?.source === 'server' && over(last.shown) >= handOver) ||
      (lateSince !== undefined && now - lateSince >= handOver);
    const gaveUpEarly = seen.gaveUp && seen.wasPainting && !mayGiveUp;
    last = { ...seen, shown: card?.until ?? never };
    if (gaveUpEarly) return 'gave up a picture that was in time';
    const isUp = card?.page === seen.card.left && card.until === ends;
    const isLate = (until: number) => now - Math.min(behind, wasBehind) >= until;
    for (const { until } of seen.pages) lateSince = isLate(until) ? (lateSince ?? now) : undefined;
    const newest = seen.pages.at(-1)?.until ?? never;
    if (newest < never && !isLate(newest) && !seen.busy && !isUp) return 'leaves out a card that was in time';
    if (seen.source === 'wall' || isUp) lateSince = undefined;
    const isOverdue =
      (card && over(card.until) >= patience) || (lateSince !== undefined && now - lateSince >= patience);
    overdue = isOverdue ? overdue + 1 : 0;
    if (overdue > 1) return 'keeps a card that ended';
    if (card && now - card.until > 1000 + chip.latency + chip.longestLag + step + patience)
      return 'has the wrong time';

    const picture = !card && seen.source === 'server' ? read(seen.panel) : undefined;
    const isWrong = (mark: Mark | undefined) => mark && mark.page !== 'bell' && hasCard(mark);
    if (isWrong(picture)) return `got a picture of ${picture?.page}`;
    const other = guests.shown(ids.other);
    if (other && !other.isCard && isWrong(other.mark)) return 'let the other wall get a picture';

    const isRight = (mark: Mark | undefined, within = 1500) => mark && server.showed(mark, within);
    if (now - disturbedUntil > settled) {
      const old = guests.shown(ids.old);
      if (old && !isRight(old.mark)) return `let the old wall show ${JSON.stringify(old.mark)}`;
      if (other && !isRight(other.mark)) return `let the other wall show ${JSON.stringify(other.mark)}`;
      if (server.viewers > 0 && !isRight(server.frame && read(server.frame)))
        return 'let viewers see another page';
    }

    if (!seen.linked && now - Math.max(chip.reachableSince, chip.leftAt) > longestReturn) return 'stays away';
    if (seen.gaveUp && quickFor > settled) return 'gave up a good connection';
    if (seen.linked && quickFor > settled && seen.source !== 'server') return 'has no page';
    if (!seen.linked || lateSince !== undefined || calmFor <= settled) return undefined;
    const shown = card ?? picture;
    return isRight(shown, 1500 + chip.latency) ? undefined : `shows ${JSON.stringify(shown)}`;
  };

  try {
    for (let index = 0; index < steps; index += 1) {
      vi.advanceTimersByTime(step);
      if (random(fromAnEnd(Date.now()) < 1500 ? 12 : 80) === 0)
        for (let more = random(4); more >= 0; more -= 1) happen();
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
      expect(cards).toBeGreaterThan(0);
    },
    60_000,
  );
});
