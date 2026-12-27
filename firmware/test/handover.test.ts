import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PictureLink, taggedPipe } from '../../packages/server/src/link.ts';
import { cardMessage, proofMessage, timeMessage } from '../../packages/server/src/wire.ts';
import { clockCard, plainPicture, weatherCard } from '../../packages/server/test/support/wall.ts';
import { Script, type Seen, VirtualWall, wallSession } from './wall.ts';

const start = Date.parse('2026-12-25T18:00:00Z');
const zone = 'America/Chicago';
const never = Number.POSITIVE_INFINITY;
const handOver = 2000;
const watched = 9000;
const [first, second] = [plainPicture(7), plainPicture(8)];

type Panel = 'its first page' | 'the next card' | 'its own screen' | 'the picture';

interface Before {
  readonly name: string;
  readonly isServed: boolean;
  readonly ends?: number;
}

interface Case {
  readonly before: Before;
  readonly phase: number;
  readonly cardEnds: number | undefined;
  readonly startsAfter: number;
  readonly takes: number;
  readonly isSilent: boolean;
  readonly isPaired: boolean;
  readonly isPacked: boolean;
}

interface Expected {
  readonly at: number;
  readonly panel: Panel;
  readonly isKept: boolean;
}

const befores: readonly Before[] = [
  { name: 'a picture', isServed: true },
  { name: 'a clock', isServed: true, ends: 3_600_000 },
  { name: 'weather that ran out a second ago', isServed: true, ends: -1000 },
  { name: 'weather that just ran out', isServed: true, ends: 0 },
  { name: 'weather that runs out within a second', isServed: true, ends: 1000 },
  { name: 'weather that lasts', isServed: true, ends: 30_000 },
  { name: 'its own clock after a card', isServed: false },
  { name: 'its own clock after a break', isServed: false },
  { name: 'its setup screen', isServed: false },
];

function rule({ before, phase, cardEnds, startsAfter, takes }: Case): Expected[] {
  const [starts, done] = [phase + startsAfter, phase + startsAfter + takes];
  const isLate = cardEnds !== undefined && cardEnds <= phase;
  const isDrawn = cardEnds !== undefined && !isLate;
  const pageGoes = isDrawn || before.ends === undefined ? never : before.ends + handOver;
  const cardGoes = cardEnds === undefined ? never : Math.max(cardEnds, isLate ? phase : cardEnds) + handOver;
  const goes = before.isServed || isDrawn ? Math.min(pageGoes, cardGoes) : never;
  const page: Panel = isDrawn ? 'the next card' : before.isServed ? 'its first page' : 'its own screen';
  const last = phase + watched;
  if (done < goes)
    return [
      { at: done - 5, panel: page, isKept: true },
      { at: done, panel: 'the picture', isKept: true },
      { at: last, panel: 'the picture', isKept: true },
    ];
  if (goes > last) return [{ at: last, panel: page, isKept: true }];
  const isKept = starts > goes;
  return [
    { at: goes - 5, panel: page, isKept: true },
    { at: goes + 15, panel: 'its own screen', isKept },
    { at: last, panel: isKept && done < last ? 'the picture' : 'its own screen', isKept },
  ];
}

const cases = (before: Before): Case[] =>
  [10, 500, 990].flatMap((phase) =>
    [undefined, -30_000, -1000, 0, 1000, 5000].flatMap((cardEnds) =>
      [0, 305, never].flatMap((startsAfter) =>
        (startsAfter === never ? [never] : [105, 1005, 1985, 2015, 3505, never]).flatMap((takes) =>
          (before.isServed && (cardEnds ?? before.ends ?? never) <= 1000 ? [false, true] : [false]).flatMap(
            (isSilent) =>
              [false, true].map((isPaired, index) => ({
                ...{ before, phase, cardEnds, startsAfter, takes, isSilent, isPaired },
                isPacked: (index + Math.min(takes, 5000) / 5) % 2 === 0,
              })),
          ),
        ),
      ),
    ),
  );

function speaker(isPaired: boolean, isPacked: boolean) {
  let parts: Buffer[] = [];
  const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
  const pipe = isPaired ? taggedPipe(raw, wallSession.session) : raw;
  const link = new PictureLink(pipe, { gap: 0, packed: isPacked });
  const said = (say: () => void) => {
    parts = [];
    say();
    return Buffer.concat(parts);
  };
  return {
    hello: (at: number) =>
      said(() => {
        if (isPaired) raw.write(proofMessage(wallSession.proof));
        pipe.write(timeMessage(start + at, zone));
      }),
    time: (at: number) => said(() => pipe.write(timeMessage(start + at, zone))),
    card: (until: number, words: string) =>
      said(() => link.play([cardMessage(weatherCard({ until: start + until, words }))])),
    clock: (until: number) =>
      said(() => link.play([cardMessage(clockCard({ until: start + until, seconds: false }))])),
    picture: (picture: Uint8Array) => said(() => void link.show(picture)),
    end: () => link.end(),
  };
}

function prepare(script: Script, zero: number, { before, phase, isPaired, isPacked }: Case) {
  const [came, opens] = [zero + phase, zero + phase - 2990];
  const server = speaker(isPaired, isPacked);
  script.cut(zero - 300_000).server(zero - 300_000, 'refuse');
  const old = speaker(isPaired, isPacked);
  if (before.name === 'its own clock after a break') {
    script.open(zero - 60_000).bytes(zero - 60_000, old.hello(zero - 60_000));
    script
      .bytes(zero - 60_000, old.picture(first))
      .cut(zero - 50_000)
      .walk(zero - 30_000);
  }
  if (before.name === 'its setup screen') {
    script.open(zero - 295_000).bytes(zero - 295_000, old.hello(zero - 295_000));
    script.bytes(zero - 295_000, old.clock(zero + 3_600_000));
    script.wifi(zero - 290_000, false).walk(zero - 160_000);
    script.wifi(opens - 20, true).walk(opens - 10);
  }
  old.end();
  const opened = before.name === 'its own clock after a card' ? zero - 9000 : opens;
  script.open(opened).bytes(opened, server.hello(opened));
  if (before.name === 'a picture') script.bytes(opened, server.picture(first));
  if (before.name === 'a clock') script.bytes(opened, server.clock(zero + (before.ends ?? 0)));
  else if (before.ends !== undefined) script.bytes(opened, server.card(zero + before.ends, 'Before'));
  if (before.name === 'its own clock after a card') script.bytes(opened, server.card(zero - 5000, 'Before'));
  script.walk(zero - 2000).bytes(zero - 2000, server.time(zero - 2000));
  script.walk(came - 10).look(came - 10);
  return server;
}

function play(script: Script, zero: number, one: Case): Expected[] {
  const server = prepare(script, zero, one);
  const came = zero + one.phase;
  if (one.isSilent) script.server(came - 10, 'stay silent');
  const card = one.cardEnds === undefined ? Buffer.alloc(0) : server.card(zero + one.cardEnds, 'Next');
  const picture = server.picture(second);
  server.end();
  const events: { at: number; run: (at: number) => void }[] = [];
  const send = (at: number, bytes: Uint8Array) => events.push({ at, run: () => script.bytes(at, bytes) });
  if (one.startsAfter === 0) send(came, Buffer.concat([card, picture.subarray(0, 100)]));
  else send(came, card);
  if (one.startsAfter > 0 && one.startsAfter < never) send(came + one.startsAfter, picture.subarray(0, 100));
  if (one.takes < never && one.startsAfter < never)
    send(came + one.startsAfter + one.takes, picture.subarray(100));
  const expected = rule(one);
  for (const { at } of expected) events.push({ at: zero + at, run: () => script.look(zero + at) });
  for (const { at, run } of events.toSorted((a, b) => a.at - b.at)) {
    script.walk(at);
    run(at);
  }
  return expected;
}

type Shown = { readonly what: 'own' } | { readonly what: 'card' | 'picture'; readonly number: number };

interface Message {
  readonly bytes: Buffer;
  readonly isPicture: boolean;
  readonly counts: (at: number) => void;
}

class Rules {
  shown: Shown = { what: 'own' };
  isLinked = false;
  opens = 0;
  private ends = never;
  private lateSince = never;
  private base = 0;
  private since = 0;
  private lag: { readonly since: number; readonly by: number } | undefined;
  private readonly coming: Message[] = [];
  private begun = 0;

  epoch(at: number): number {
    return this.base + Math.floor((at - this.since) / 1000);
  }

  get waiting(): number {
    return this.coming.reduce((sum, { bytes }) => sum + bytes.length, -this.begun);
  }

  secondsLeft(at: number): number {
    return this.ends - this.epoch(at);
  }

  pass(at: number): void {
    const wait = this.isLinked ? handOver : 0;
    const isOver = this.epoch(at) >= this.ends + wait / 1000 || at - this.lateSince >= wait;
    if (!isOver) return;
    if (this.coming[0]?.isPicture && this.begun > 0) this.cut();
    else this.show({ what: 'own' });
  }

  cut(): void {
    this.isLinked = false;
    this.coming.length = this.begun = 0;
  }

  open(): void {
    this.isLinked = true;
    this.opens += 1;
    this.lag = undefined;
  }

  time(said: number): Message['counts'] {
    return (at) => {
      const behind = this.epoch(at) - said;
      if (behind > 1 && behind <= 60) {
        this.lag = { since: this.lag?.since ?? at, by: Math.min(behind, this.lag?.by ?? behind) };
        if (at - this.lag.since < 30_000) return;
        this.base -= this.lag.by;
      } else if (behind < 0 || behind > 1) [this.base, this.since] = [said, at];
      this.lag = undefined;
    };
  }

  card(number: number, until: number): Message['counts'] {
    return (at) => {
      if (this.epoch(at) < until) this.show({ what: 'card', number }, until);
      else if (this.shown.what !== 'own') this.lateSince = Math.min(this.lateSince, at);
    };
  }

  picture(number: number): Message['counts'] {
    return () => this.show({ what: 'picture', number });
  }

  send(message: Message): void {
    this.coming.push(message);
  }

  receive(at: number, count: number): Buffer {
    const parts: Buffer[] = [];
    let room = count;
    for (let next = this.coming[0]; next && room > 0; next = this.coming[0]) {
      const part = next.bytes.subarray(this.begun, this.begun + room);
      parts.push(part);
      room -= part.length;
      this.begun += part.length;
      if (this.begun < next.bytes.length) break;
      this.coming.shift();
      this.begun = 0;
      next.counts(at);
      this.pass(at);
    }
    return Buffer.concat(parts);
  }

  private show(shown: Shown, ends = never): void {
    [this.shown, this.ends, this.lateSince] = [shown, ends, never];
  }
}

function randomNumbers(seed: number): (below: number) => number {
  let state = seed * 7919 + 1;
  return (below) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

const different = 60;

function wander(seed: number, isPaired: boolean) {
  const random = randomNumbers(seed);
  const pick = <T>(all: readonly T[]): T => all[random(all.length)] as T;
  const [script, rules] = [new Script().server(0, 'refuse'), new Rules()];
  const looks: (Pick<Rules, 'shown' | 'isLinked' | 'opens'> & {
    at: number;
    epoch: number;
    story: string;
  })[] = [];
  const story: string[] = [];
  let [at, ahead, number, lastWord] = [0, 0, 0, 0];
  let server = speaker(isPaired, false);

  const look = () => {
    const { shown, isLinked, opens } = rules;
    script.look(at);
    looks.push({ at, epoch: rules.epoch(at), shown, isLinked, opens, story: story.slice(-9).join(', ') });
  };
  const go = (time: number) => {
    const until = at + time;
    script.walk(until - 10);
    while (at < until) {
      at += 10;
      rules.pass(at);
      if (at === until - 10) look();
    }
    script.walk(at);
  };
  const deliver = (count: number) => {
    const bytes = rules.receive(at, count);
    if (bytes.length === 0) return;
    script.bytes(at, bytes);
    if (rules.waiting === 0) lastWord = at;
  };
  const said = () => Math.floor((start + at + ahead) / 1000);
  const tellTime = () =>
    rules.send({ bytes: server.time(at + ahead), isPicture: false, counts: rules.time(said()) });
  const connect = () => {
    server.end();
    server = speaker(isPaired, random(2) === 0);
    script.open(at);
    rules.open();
    rules.send({ bytes: server.hello(at + ahead), isPicture: false, counts: rules.time(said()) });
    deliver(never);
  };
  const say: Readonly<Record<string, () => void>> = {
    card: () => {
      const until = said() + pick([-30, -2, -1, 0, 1, 2, 3, 5, 20, 40]);
      number = (number + 1) % different;
      story.push(`card ${number} for ${until - said()} s`);
      const bytes = server.card(until * 1000 - start, `W${number}`);
      rules.send({ bytes, isPicture: false, counts: rules.card(number, until) });
    },
    picture: () => {
      number = (number + 1) % different;
      story.push(`picture ${number}`);
      const bytes = server.picture(plainPicture(number));
      rules.send({ bytes, isPicture: true, counts: rules.picture(number) });
    },
    time: () => {
      if (random(3) === 0) ahead += pick([1000, 3000, 40_000, -5000, -40_000, -90_000]);
      story.push(`time ${ahead / 1000}`);
      tellTime();
    },
  };

  for (let turn = 0; turn < 500; turn += 1) {
    go(pick([10, 20, 50, 500, 980, 1000, 1010, 1980, 1990, 2000, 2010, 10 + random(300) * 10]));
    if (!rules.isLinked) {
      const isFree = rules.shown.what !== 'card' || rules.secondsLeft(at) > 13;
      if (isFree) story.push(`open at ${at}`);
      if (isFree) connect();
    } else if (random(25) === 0) {
      story.push(`cut at ${at}`);
      script.cut(at);
      rules.cut();
      rules.pass(at);
    } else {
      if (at - lastWord > 4000) tellTime();
      for (let more = random(4); more > 0; more -= 1) say[pick(['card', 'card', 'picture', 'time'])]?.();
      const { waiting } = rules;
      const some = pick([0, 1, 2, 3, 3 + random(200), random(waiting + 1), waiting - 1, waiting, waiting]);
      const count = at - lastWord > 4000 ? waiting : Math.max(0, some);
      if (count > 0) story.push(`${count} of ${waiting} bytes at ${at}`);
      deliver(count);
    }
    look();
  }
  server.end();
  return { script, looks };
}

let wall: VirtualWall;
let card: Buffer | undefined;
let cards: Buffer[];

beforeAll(() => {
  wall = new VirtualWall();
  const server = speaker(false, false);
  const script = new Script().open(0).bytes(0, Buffer.concat([server.hello(0), server.card(60_000, 'Next')]));
  server.end();
  card = wall.play(script.look(0))[0]?.panel;
  const all = new Script();
  for (let number = 0; number < different; number += 1) {
    const other = speaker(false, false);
    const lead = Buffer.concat([other.hello(0), other.card(60_000, `W${number}`)]);
    other.end();
    all.cut(number).open(number).bytes(number, lead).look(number);
  }
  cards = wall.play(all).map(({ panel }) => panel);
}, 60_000);
afterAll(() => wall.close());

const isOn = (panel: Panel, seen: Seen, up: Seen): boolean => {
  if (panel === 'its own screen') return seen.source === 'wall';
  if (seen.source !== 'server') return false;
  if (panel === 'the picture') return seen.panel.equals(second);
  return seen.panel.equals((panel === 'the next card' ? card : up.panel) ?? Buffer.alloc(0));
};

describe('the change from one page to the next', () => {
  it.each(befores.flatMap((before) => [false, true].map((isPaired) => ({ ...before, before, isPaired }))))(
    'waits two seconds for the next page, and never longer, on a wall that shows $name (paired: $isPaired)',
    ({ before, isPaired }) => {
      const faults: string[] = [];
      const all = cases(before).filter((one) => one.isPaired === isPaired);
      const script = new Script();
      const plans = all.map((one, index) => ({
        one,
        expected: play(script, index * 600_000 + 330_000, one),
      }));
      const seen = wall.play(script, isPaired);
      for (const { one, expected } of plans) {
        const up = seen.shift();
        if (!up || (up.source === 'server') !== before.isServed || !up.linked)
          throw new Error(`The test did not get the wall to show ${before.name}.`);
        for (const { at, panel, isKept } of expected) {
          const now = seen.shift();
          if (!now) throw new Error('The wall said too little.');
          const { before: _before, ...rest } = one;
          const story = `${JSON.stringify(rest)} at ${at}: `;
          if (!isOn(panel, now, up)) faults.push(`${story}not ${panel}`);
          if ((now.linked && now.opens === up.opens) !== isKept)
            faults.push(`${story}${isKept ? 'gave up its connection' : 'kept its connection'}`);
        }
      }
      expect(seen).toHaveLength(0);
      expect({ count: faults.length, some: faults.slice(0, 5) }).toEqual({ count: 0, some: [] });
    },
    60_000,
  );

  const kinds = [
    'an old card',
    'a card for a second',
    'a card for long',
    'a picture',
    'half a picture',
  ] as const;
  type Kind = (typeof kinds)[number];
  const sequences = (length: number): Kind[][] =>
    length === 0
      ? [[]]
      : sequences(length - 1).flatMap((before) =>
          kinds.filter(() => before.at(-1) !== 'half a picture').map((kind) => [...before, kind]),
        );

  it.each(befores.flatMap((before) => [false, true].map((isPaired) => ({ ...before, before, isPaired }))))(
    'does the same whether messages come one by one or in one piece, on a wall that shows $name (paired: $isPaired)',
    ({ before, isPaired }) => {
      const all = [2, 3].flatMap(sequences).filter((kinds_) => kinds_.length > 1);
      const script = new Script();
      const rest = { cardEnds: undefined, startsAfter: 0, takes: 0, isSilent: false };
      const plans = all.flatMap((sequence, index) =>
        [false, true].map((isWhole, way) => {
          const zero = (index * 2 + way) * 600_000 + 330_000;
          const one: Case = { ...rest, before, phase: 510, isPaired, isPacked: index % 2 === 0 };
          const server = prepare(script, zero, one);
          const at = zero + one.phase;
          const parts = sequence.map((kind, turn) => {
            if (kind === 'a picture') return server.picture(plainPicture(40 + turn));
            if (kind === 'half a picture') return server.picture(second).subarray(0, 100);
            const lasts = { 'an old card': -1000, 'a card for a second': 1000, 'a card for long': 60_000 }[
              kind
            ];
            return server.card(zero + lasts, `${kind} ${turn}`);
          });
          server.end();
          script.walk(at);
          for (const part of isWhole ? [Buffer.concat(parts)] : parts) script.bytes(at, part);
          const looks = [0, 1000, 1990, 2005, 2480, 2500, 8000];
          for (const after of looks) script.walk(at + after).look(at + after);
          return { sequence, looks: looks.length };
        }),
      );
      const seen = wall.play(script, isPaired);
      const told = plans.map(({ sequence, looks }) => {
        const [up, ...then] = seen.splice(0, looks + 1);
        const ways = then.map(({ source, linked, opens, panel }) => {
          const sum = createHash('sha256').update(panel).digest('hex').slice(0, 8);
          const what = source === 'wall' ? '' : panel.equals(up?.panel ?? first) ? 'the same page' : sum;
          return `${source} ${linked && opens === up?.opens} ${what}`;
        });
        return { sequence: sequence.join(', '), ways: ways.join(' | ') };
      });
      const pairs = all.map((_, index) => told.slice(index * 2, index * 2 + 2));
      expect(seen).toHaveLength(0);
      expect(pairs.filter(([one, two]) => one?.ways !== two?.ways).slice(0, 3)).toEqual([]);
    },
    60_000,
  );

  it.each(Array.from({ length: 40 }, (_, seed) => seed))(
    'follows the rules for any row of messages, cut anywhere, with breaks and other times between them (seed %i)',
    (seed) => {
      const isPaired = seed % 2 === 1;
      const { script, looks } = wander(seed, isPaired);
      const seen = wall.play(script, isPaired);
      const page = (shown: Shown) => (shown.what === 'card' ? cards[shown.number] : undefined);
      const fault = looks.find(({ epoch, shown, isLinked, opens }, index) => {
        const now = seen[index];
        if (!now || now.linked !== isLinked || now.opens !== opens || now.epoch !== epoch) return true;
        if (shown.what === 'own') return now.source !== 'wall';
        return now.source !== 'server' || !now.panel.equals(page(shown) ?? plainPicture(shown.number));
      });
      const index = fault ? looks.indexOf(fault) : 0;
      const { source, epoch, linked, opens, card: held } = seen[index] ?? {};
      expect(fault && { ...fault, seen: { source, epoch, linked, opens, held: held?.left } }).toBeUndefined();
      expect(seen).toHaveLength(looks.length);
    },
    60_000,
  );
});
