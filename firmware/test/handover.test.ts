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
  const isDrawn = cardEnds !== undefined && !isLate && startsAfter > 0;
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
  const isCardStillGood = !isDrawn && cardEnds !== undefined && cardEnds > goes;
  return [
    { at: goes - 5, panel: page, isKept: true },
    { at: goes + 15, panel: isCardStillGood ? 'the next card' : 'its own screen', isKept },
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

let wall: VirtualWall;
let card: Buffer | undefined;

beforeAll(() => {
  wall = new VirtualWall();
  const server = speaker(false, false);
  const script = new Script().open(0).bytes(0, Buffer.concat([server.hello(0), server.card(60_000, 'Next')]));
  server.end();
  card = wall.play(script.look(0))[0]?.panel;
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
});
