import { cardShape, weatherLooks } from '@flightdeck/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WallCard } from '../../packages/engine/src/index.ts';
import { PictureLink, taggedPipe } from '../../packages/server/src/link.ts';
import {
  cardMessage,
  lightMessage,
  offerMessage,
  pictureMessage,
  proofMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard, plainPicture, weatherCard, withRow } from '../../packages/server/test/support/wall.ts';
import { Script, type Seen, VirtualWall, wallSession } from './wall.ts';

const zone = 'America/Chicago';
const start = Date.parse('2026-12-25T18:00:00Z');
const later = start + 3_600_000;

let wall: VirtualWall;
let untouched: Buffer;

beforeAll(() => {
  wall = new VirtualWall();
  untouched = only(wall.play(new Script().open(0).look(0))).panel;
}, 60_000);
afterAll(() => wall.close());

function randomNumbers(seed: number) {
  let state = seed + 1;
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

const only = (seen: Seen[]): Seen => {
  const [first] = seen;
  if (!first || seen.length !== 1) throw new Error(`Looked ${seen.length} times.`);
  return first;
};

const whole = (picture: Uint8Array): Buffer => pictureMessage(undefined, picture) ?? Buffer.alloc(0);

const alone = (card: WallCard, at = 0): Buffer =>
  only(
    wall.play(new Script().open(0).bytes(0, timeMessage(start, zone)).bytes(at, cardMessage(card)).look(at)),
  ).panel;

const cardAt = (random: (below: number) => number): WallCard =>
  random(2) === 0
    ? clockCard({
        until: later,
        hour12: random(2) === 0,
        seconds: random(2) === 0,
        weekday: ['MONDAY', 'WEDNESDAY', ''][random(3)] ?? '',
      })
    : weatherCard({
        until: later,
        look: weatherLooks[random(weatherLooks.length)] ?? 'sun',
        temperature: random(240) - 120,
        feels: random(3) === 0 ? null : random(240) - 120,
        high: random(3) === 0 ? null : random(240) - 120,
        words: ['Clear', 'Thunderstorm, hail', 'W'.repeat(24), ''][random(4)] ?? '',
        wind: ['', 'NW 73 mph', 'W'.repeat(24)][random(3)] ?? '',
      });

interface Step {
  readonly bytes: Buffer;
  readonly picture?: Uint8Array;
  readonly card?: WallCard;
}

interface Program {
  readonly lead: Buffer;
  readonly steps: Step[];
}

function program(seed: number, count: number, paired: boolean, at = 0): Program {
  const random = randomNumbers(seed);
  let picture = plainPicture(random(256));
  let parts: Buffer[] = [];
  const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
  const pipe = paired ? taggedPipe(raw, wallSession.session) : raw;
  if (paired) raw.write(proofMessage(wallSession.proof));
  pipe.write(timeMessage(start + at, zone));
  const lead = Buffer.concat(parts);
  const link = new PictureLink(pipe, { gap: 0, packed: random(4) > 0 });
  const steps = Array.from({ length: count }, (): Step => {
    parts = [];
    if (random(5) < 2) {
      const card = cardAt(random);
      link.play([cardMessage(card)]);
      return { bytes: Buffer.concat(parts), card };
    }
    picture = withRow(picture, random(64), random(256));
    link.show(picture);
    return { bytes: Buffer.concat(parts), picture };
  });
  link.end();
  return { lead, steps };
}

describe('cards on the wall', () => {
  it('reads every field of a card as the server wrote it', () => {
    const looks = weatherLooks.map((look) => weatherCard({ look, until: later }));
    const cards = [clockCard({ until: later }), ...looks, weatherCard({ feels: null, high: null })];
    for (const card of cards) {
      expect(cardShape.safeParse(card.card).success).toBe(true);
      const seen = only(wall.play(new Script().open(0).bytes(0, cardMessage(card)).look(0)));
      expect(seen.linked).toBe(true);
      expect(seen.card).toMatchObject({
        until: card.card.until / 1000,
        colors: [0xffff, 0xf800, 0x07e0, 0x001f],
        ...(card.card.kind === 'clock'
          ? { kind: 1, hour12: true, seconds: true, left: 'FRIDAY', right: 'DEC 25' }
          : {
              kind: 2,
              look: weatherLooks.indexOf(card.card.look),
              degrees: [-18, card.card.feels ?? 0, card.card.high ?? 0, -25],
              feels: card.card.feels !== null,
              range: card.card.high !== null,
              left: 'Heavy snow',
              right: 'NW 73 mph',
            }),
      });
    }
  });

  it.each(Array.from({ length: 24 }, (_, seed) => seed))(
    'leaves nothing behind when pages change between cards and pictures (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 500);
      const paired = seed % 2 === 1;
      const { lead, steps } = program(seed, 30, paired);
      const script = new Script().open(0).bytes(0, lead);
      const times: number[] = [];
      let now = 0;
      for (const { bytes } of steps) {
        for (let at = 0; at < bytes.length;) {
          const piece = 1 + random(random(2) === 0 ? 2048 : 40);
          now += random(400);
          script.bytes(now, bytes.subarray(at, at + piece));
          at += piece;
        }
        script.look(now);
        times.push(now);
      }
      const seen = wall.play(script, paired);
      expect(seen).toHaveLength(steps.length);
      expect(seen.every(({ proven }) => proven === paired)).toBe(true);
      steps.forEach(({ picture, card }, index) => {
        const wanted = card ? alone(card, times[index]) : Buffer.from(picture ?? []);
        expect(seen[index]?.panel.equals(wanted), `step ${index}`).toBe(true);
        expect(seen[index]?.linked).toBe(true);
      });
    },
  );

  it.each(Array.from({ length: 24 }, (_, seed) => seed))(
    'recovers from a link that breaks in the middle of a message (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 900);
      const paired = seed % 2 === 1;
      const { lead, steps: before } = program(seed, 6, paired);
      const stream = Buffer.concat(before.map(({ bytes }) => bytes));
      const { lead: again, steps: after } = program(seed + 77, 6, paired, 14_000);
      const size = 1 + random(stream.length - 1);
      let end = 0;
      const last = before.filter(({ bytes }) => (end += bytes.length) <= size).at(-1);
      const kept = (at: number) =>
        last?.card ? alone(last.card, at) : Buffer.from(last?.picture ?? untouched);
      const script = new Script().open(0).bytes(0, lead);
      let sent = 0;
      for (const { bytes } of before) {
        script.bytes(0, stream.subarray(sent, Math.min(size, (sent += bytes.length))));
        if (sent >= size) break;
      }
      script.look(0);
      script.cut(0).look(500).look(11_000).look(14_000);
      script.open(14_000).bytes(14_000, again);
      for (const { bytes } of after) script.bytes(14_000, bytes).look(14_000);
      const [broken, waiting, longer, away, ...rest] = wall.play(script, paired);
      expect(broken?.panel.equals(kept(0))).toBe(true);
      expect(waiting?.panel.equals(kept(500))).toBe(true);
      expect(longer?.panel.equals(kept(11_000))).toBe(true);
      expect(away?.source).toBe(last?.card ? 'server' : 'wall');
      if (last?.card) expect(away?.panel.equals(kept(14_000))).toBe(true);
      after.forEach(({ picture, card }, index) => {
        const wanted = card ? alone(card, 14_000) : Buffer.from(picture ?? []);
        expect(rest[index]?.panel.equals(wanted), `step ${index}`).toBe(true);
      });
    },
  );

  it('goes on with the clock when the picture after it never arrives', () => {
    const card = clockCard({ until: later });
    const picture = whole(plainPicture(5));
    const script = new Script()
      .open(0)
      .bytes(0, timeMessage(start, zone))
      .bytes(0, cardMessage(card))
      .bytes(2000, picture.subarray(0, 600))
      .look(3000)
      .cut(4000)
      .look(20_000)
      .open(21_000)
      .bytes(21_000, picture)
      .look(21_000);
    const [half, resumed, complete] = wall.play(script);
    expect(half?.panel.equals(alone(card, 2000))).toBe(true);
    expect(resumed?.source).toBe('server');
    expect(resumed?.panel.equals(alone(card, 20_000))).toBe(true);
    expect(complete?.panel.equals(plainPicture(5))).toBe(true);
  });

  it.each([true, false])('tells the server that it draws cards (paired: %s)', (paired) => {
    const { asked } = only(wall.play(new Script().open(0).look(0), paired));
    expect(asked).toMatch(/^\/wall\?id=[0-9a-f]{6}&v=[^& ]+&/);
    expect(new URLSearchParams(asked.split('?')[1]).get('caps')?.split(',')).toContain('card');
  });

  it('draws no card that a paired wall cannot check', () => {
    const parts: Buffer[] = [];
    const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
    const pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    pipe.write(timeMessage(start, zone));
    pipe.write(cardMessage(clockCard({ until: later })));
    const stream = Buffer.concat(parts);
    const good = only(wall.play(new Script().open(0).bytes(0, stream).look(0), true));
    expect(good).toMatchObject({ source: 'server', linked: true });
    const untagged = stream.subarray(0, stream.length - 19);
    const held = only(wall.play(new Script().open(0).bytes(0, untagged).look(0), true));
    expect(held).toMatchObject({ source: 'wall', linked: true, card: { kind: 0 } });
    for (const at of [stream.length - 1, stream.length - 25]) {
      const forged = Buffer.from(stream);
      forged[at] = (forged[at] ?? 0) ^ 1;
      const seen = only(wall.play(new Script().open(0).bytes(0, forged).look(0), true));
      expect(seen).toMatchObject({ source: 'wall', linked: false, card: { kind: 0 } });
    }
    const plain = Buffer.concat([timeMessage(start, zone), cardMessage(clockCard({ until: later }))]);
    const bare = only(wall.play(new Script().open(0).bytes(0, plain).look(0), true));
    expect(bare).toMatchObject({ source: 'wall', linked: false, card: { kind: 0 } });
  });

  it('goes back to the card when the picture after it has a wrong tag', () => {
    const parts: Buffer[] = [];
    const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
    const pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    pipe.write(timeMessage(start, zone));
    pipe.write(cardMessage(clockCard({ until: later })));
    const lead = Buffer.concat(parts.splice(0));
    pipe.write(whole(plainPicture(9)));
    const picture = Buffer.concat(parts);
    const shown = only(wall.play(new Script().open(0).bytes(0, lead).look(0), true));
    const forged = Buffer.from(picture);
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1;
    const script = new Script().open(0).bytes(0, lead).bytes(0, forged).look(0);
    const seen = only(wall.play(script, true));
    expect(seen).toMatchObject({ source: 'server', linked: false });
    expect(seen.panel.equals(shown.panel)).toBe(true);
    const right = only(wall.play(new Script().open(0).bytes(0, lead).bytes(0, picture).look(0), true));
    expect(right.panel.equals(plainPicture(9))).toBe(true);
  });

  it('counts for new firmware only while the server is heard and its page is up', () => {
    const clock = cardMessage(clockCard({ until: later }));
    const picture = whole(plainPicture(5));
    const time = (at: number) => timeMessage(start + at, zone);
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([time(0), clock]))
      .look(0)
      .bytes(5000, time(5000))
      .look(5000)
      .cut(6000)
      .look(291_000)
      .open(292_000)
      .bytes(292_000, Buffer.concat([time(292_000), clock, picture.subarray(0, 600)]))
      .look(292_000)
      .bytes(297_000, Buffer.concat([picture.subarray(600), time(297_000)]))
      .look(297_000);
    expect(wall.play(script).map(({ credits }) => credits)).toEqual([1, 2, 2, 3, 4]);
    const blank = new Script().open(0).bytes(0, time(0)).look(0).bytes(5000, time(5000)).look(5000);
    expect(wall.play(blank).map(({ credits }) => credits)).toEqual([0, 0]);
  });

  it('keeps time when its timer starts over after 49 days', () => {
    const [wrap, hour] = [2 ** 32, 3_600_000];
    const script = new Script().open(0);
    const times = Array.from({ length: 51 * 24 }, (_, index) => index * hour);
    times.push(wrap - 3000, wrap + 1000, wrap + 6000);
    times.sort((one, two) => one - two);
    for (const time of times) {
      script.bytes(time % wrap, timeMessage(start + time, zone));
      script.look(time % wrap).look((time + 4000) % wrap);
    }
    const wanted = times.flatMap((time) => [time, time + 4000].map((at) => Math.floor((start + at) / 1000)));
    expect(wall.play(script).map(({ epoch }) => epoch)).toEqual(wanted);
  });

  it('moves a card on and lets it run out while its timer starts over', () => {
    const [wrap, hour] = [2 ** 32, 3_600_000];
    const [sent, until] = [wrap - 30_000, start + wrap + 90_000];
    const script = new Script().open(0);
    for (let time = 0; time < sent; time += hour) script.bytes(time, timeMessage(start + time, zone));
    script
      .bytes(sent, timeMessage(start + sent, zone))
      .bytes(sent, cardMessage(clockCard({ until, seconds: false })));
    script.look(sent).cut(sent + 1000);
    for (const after of [40_000, 80_000, 89_000, 91_000]) script.look(after);
    const seen = wall.play(script);
    expect(seen.map(({ source }) => source)).toEqual(['server', 'server', 'server', 'server', 'wall']);
    const minutes = [sent, wrap + 40_000, wrap + 80_000, wrap + 89_000].map((time) =>
      Math.floor((start + time) / 60_000),
    );
    seen.slice(1, 4).forEach(({ panel }, index) => {
      const same = minutes[index + 1] === minutes[index];
      expect(panel.equals(seen[index]?.panel ?? Buffer.alloc(0))).toBe(same);
    });
    expect(new Set(minutes).size).toBeGreaterThan(1);
  });

  it('keeps time when the server is away for longer than its timer lasts', () => {
    const [wrap, hour] = [2 ** 32, 3_600_000];
    const script = new Script().open(0).bytes(0, timeMessage(start, zone)).cut(0);
    const times = Array.from({ length: 101 * 24 }, (_, index) => index * hour);
    for (const time of times) script.look(time % wrap);
    const wanted = times.map((time) => (start + time) / 1000);
    expect(wall.play(script).map(({ epoch }) => epoch)).toEqual(wanted);
  });

  it('keeps time on its setup screen for longer than its timer lasts', () => {
    const [wrap, hour] = [2 ** 32, 3_600_000];
    const script = new Script().open(0).bytes(0, timeMessage(start, zone)).wifi(1000, false);
    const times = Array.from({ length: 51 * 24 }, (_, index) => index * hour + 1000);
    for (const time of times) script.look(time % wrap);
    const back = 51 * 24 * hour;
    script
      .wifi(back % wrap, true)
      .look((back + 1000) % wrap)
      .look((back + 20_000) % wrap);
    const wanted = [...times, back + 1000, back + 20_000].map((time) => Math.floor((start + time) / 1000));
    expect(wall.play(script).map(({ epoch }) => epoch)).toEqual(wanted);
  });

  it('keeps a card on the wall while the server is away, then shows its own clock', () => {
    const until = start + 90_000;
    const script = new Script()
      .open(0)
      .bytes(0, timeMessage(start, zone))
      .bytes(0, cardMessage(weatherCard({ until })))
      .look(0)
      .cut(1000)
      .look(60_000)
      .look(89_000)
      .look(90_000)
      .look(150_000);
    const seen = wall.play(script);
    expect(seen.map(({ source }) => source)).toEqual(['server', 'server', 'server', 'wall', 'wall']);
    expect(seen[2]?.panel.equals(seen[0]?.panel ?? Buffer.alloc(0))).toBe(true);
    expect(seen[3]?.panel.equals(seen[0]?.panel ?? Buffer.alloc(0))).toBe(false);
    expect(seen[4]?.panel.equals(seen[3]?.panel ?? Buffer.alloc(0))).toBe(false);
  });

  it('shows its own clock when a card runs out even though the link is up', () => {
    const script = new Script()
      .open(0)
      .bytes(0, timeMessage(start, zone))
      .bytes(0, cardMessage(weatherCard({ until: start + 6000 })))
      .look(5000)
      .bytes(5000, timeMessage(start + 5000, zone))
      .look(7999)
      .look(8000)
      .bytes(9000, whole(plainPicture(7)))
      .look(9000);
    const seen = wall.play(script);
    expect(seen.map(({ source }) => source)).toEqual(['server', 'server', 'wall', 'server']);
    expect(seen[3]?.panel.equals(plainPicture(7))).toBe(true);
  });

  it.each([
    ['a card', (at: number) => cardMessage(weatherCard({ until: start + at + 60_000, temperature: 3 }))],
    ['a picture', () => whole(plainPicture(7))],
  ])('goes from a card that ran out straight to %s when the server is a moment late', (_what, next) => {
    for (const late of [0, 40, 900, 1900]) {
      const at = 6000 + late;
      const script = new Script()
        .open(0)
        .bytes(
          0,
          Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 6000 }))]),
        );
      const times = Array.from({ length: 40 }, (_, index) => 5000 + index * 100);
      for (const time of times) {
        if (time > at && time - 100 <= at) script.bytes(at, next(at));
        script.look(time);
      }
      const seen = wall.play(script);
      expect(seen.every(({ source, linked }) => source === 'server' && linked)).toBe(true);
      expect(seen.at(-1)?.panel.equals(seen[0]?.panel ?? Buffer.alloc(0))).toBe(false);
    }
  });

  it('lets a clock go on while it waits for the next page', () => {
    const clock = clockCard({ until: start + 6000, seconds: true });
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(clock)]));
    const [before, ...after] = wall.play(script.look(5000).look(6000).look(7000).look(7990).look(8000));
    const running = [6000, 7000].map((at) => alone(clockCard({ until: later, seconds: true }), at));
    expect(before?.panel.equals(alone(clock, 5000))).toBe(true);
    expect(after.map(({ source }) => source)).toEqual(['server', 'server', 'server', 'wall']);
    expect(after.slice(0, 2).map(({ panel }, index) => panel.equals(running[index] ?? panel))).toEqual([
      true,
      true,
    ]);
  });

  it.each([
    ['its own clock', undefined, 31_500],
    ['a picture', whole(plainPicture(7)), 33_500],
  ])(
    'never draws a card that came too late, also when its clock is set back later, over %s',
    (_what, page, at) => {
      const parts = [timeMessage(start, zone), page ?? cardMessage(weatherCard({ until: start + 1000 }))];
      const script = new Script().open(0).bytes(0, Buffer.concat(parts));
      const late = cardMessage(weatherCard({ until: start + at - 500, words: 'Late' }));
      for (let time = 5000; time <= 60_000; time += 500) {
        if (time === at) script.bytes(time, late);
        if (time % 5000 === 0) script.bytes(time, timeMessage(start + time - 5000, zone));
        script.look(time);
      }
      const seen = wall.play(script);
      expect(seen.at(-1)?.epoch).toBe((start + 55_000) / 1000);
      expect(seen.filter(({ drawn }) => drawn)).toEqual([]);
      expect(seen.every(({ linked, opens }) => linked && opens === 1)).toBe(true);
      expect(seen.at(-1)?.source).toBe('wall');
    },
  );

  it.each([1990, 2000, 2010])(
    'draws a card that comes %i ms after a late one, over its own clock',
    (after) => {
      const next = clockCard({ until: later });
      const late = cardMessage(weatherCard({ until: start }));
      const script = new Script().open(0).bytes(0, timeMessage(start, zone)).walk(3000).bytes(3000, late);
      const at = 3000 + after;
      const seen = only(wall.play(script.walk(at).bytes(at, cardMessage(next)).look(at)));
      expect(seen.panel.equals(alone(next, at))).toBe(true);
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'holds a report back again for a late card that comes when the last one stops counting (paired: %s, in one piece: %s)',
    (paired, isWhole) => {
      const parts: Buffer[] = [];
      const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
      const pipe = paired ? taggedPipe(raw, wallSession.session) : raw;
      if (paired) raw.write(proofMessage(wallSession.proof));
      const say = (...messages: Uint8Array[]) => {
        for (const message of messages) pipe.write(message);
        return Buffer.concat(parts.splice(0));
      };
      const until = (time: number) => cardMessage(weatherCard({ until: start + time }));
      const script = new Script().open(0).bytes(0, say(timeMessage(start, zone), until(1000)));
      script
        .walk(2900)
        .server(2900, 'stay silent')
        .walk(3000)
        .bytes(3000, say(until(1000)));
      script.walk(4990).bytes(4990, say(timeMessage(start + 4000, zone)));
      const late = say(until(1000));
      script.walk(5000);
      for (const part of isWhole ? [late] : [late.subarray(0, 1), late.subarray(1)]) script.bytes(5000, part);
      script.walk(5100).bytes(5100, say(until(6000)));
      const seen = only(wall.play(script.look(5100), paired));
      expect(seen).toMatchObject({ source: 'server', drawn: true, unread: 0 });
    },
  );

  it('counts from the first card that came too late, however many follow', () => {
    const late = cardMessage(weatherCard({ until: start + 1000 }));
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), whole(plainPicture(7))]));
    for (const at of [3000, 4000, 4900]) script.bytes(at, late);
    const seen = wall.play(script.look(4990).look(5000));
    expect(seen.map(({ source }) => source)).toEqual(['server', 'wall']);
  });

  it('sends no report while a card that came too late waits on its own clock', () => {
    const next = whole(plainPicture(8));
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start - 5000 }))]))
      .walk(2500)
      .bytes(2500, cardMessage(weatherCard({ until: start + 2000 })))
      .server(2600, 'stay silent')
      .walk(3100)
      .bytes(3100, next)
      .look(3100);
    const seen = only(wall.play(script));
    expect(seen.panel.equals(plainPicture(8))).toBe(true);
  });

  it.each([
    [4999, true],
    [5000, false],
    [5001, false],
  ])('takes a picture whose last byte comes at %i ms, or gives it up (in time: %s)', (at, isInTime) => {
    const lead = Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 3000 }))]);
    const picture = whole(plainPicture(7));
    const script = new Script().open(0).bytes(0, lead).bytes(4500, picture.subarray(0, -1)).look(4998);
    const [before, after, later_] = wall.play(
      script
        .bytes(at, picture.subarray(-1))
        .look(at)
        .look(at + 10),
    );
    expect(before).toMatchObject({ source: 'server', linked: true });
    expect([after?.linked, later_?.source]).toEqual([isInTime, isInTime ? 'server' : 'wall']);
    expect(later_?.panel.equals(plainPicture(7))).toBe(isInTime);
  });

  it.each([1, 2, 3, 11])('gives up on a picture of which only the first %i bytes came', (count) => {
    const lead = Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 3000 }))]);
    const picture = whole(plainPicture(7));
    const script = new Script().open(0).bytes(0, lead).bytes(4500, picture.subarray(0, count)).look(4990);
    const [before, after] = wall.play(script.look(5000));
    expect([before?.linked, after?.linked]).toEqual([true, false]);
  });

  it('lets its own clock go on while a server is there that sends no page', () => {
    const lead = Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 6000 }))]);
    const script = new Script().open(0).bytes(0, lead);
    for (let at = 5000; at <= 75_000; at += 5000) script.bytes(at, timeMessage(start + at, zone)).look(at);
    const seen = wall.play(script).slice(1);
    expect(seen.every(({ source, linked, opens }) => source === 'wall' && linked && opens === 1)).toBe(true);
    expect(new Set(seen.map(({ panel }) => panel.toString('latin1'))).size).toBe(2);
  });

  it('takes a card down on its last second once the link is gone', () => {
    const lead = Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 6000 }))]);
    const script = () => new Script().open(0).bytes(0, lead);
    const early = wall.play(script().cut(5000).look(5999).look(6000));
    expect(early.map(({ source }) => source)).toEqual(['server', 'wall']);
    const late = wall.play(script().look(7000).cut(7000).look(7000));
    expect(late.map(({ source }) => source)).toEqual(['server', 'wall']);
  });

  it('never shows a card that arrives after it ran out', () => {
    const old = cardMessage(weatherCard({ until: start + 6000 }));
    const lead = Buffer.concat([timeMessage(start, zone), old]);
    const back = Buffer.concat([timeMessage(start + 6020, zone), old]);
    const again = new Script().open(0).bytes(0, lead).cut(5000).look(6000);
    const seen = wall.play(again.open(6020).bytes(6020, back).look(6020).look(7000).look(9000));
    expect(seen.map(({ source, linked }) => [source, linked])).toEqual([
      ['wall', false],
      ...Array.from({ length: 3 }, () => ['wall', true]),
    ]);
    const late = new Script()
      .open(0)
      .bytes(0, timeMessage(start + 6000, zone))
      .bytes(0, old);
    expect(only(wall.play(late.look(0))).source).toBe('wall');
  });

  it.each([
    ['a picture', whole(plainPicture(7)), 8010],
    ['a card', cardMessage(weatherCard({ until: start + 6000, words: 'Before' })), 8000],
  ])('keeps %s up when the next card arrives right after its end, for two seconds', (_what, page, goes) => {
    const next = cardMessage(weatherCard({ until: start + 6000, words: 'Late' }));
    const late = () =>
      new Script()
        .open(0)
        .bytes(0, Buffer.concat([timeMessage(start, zone), page]))
        .look(5990)
        .bytes(6010, next)
        .look(6010);
    const replaced = clockCard({ until: later });
    const [up, kept, after] = wall.play(late().bytes(7000, cardMessage(replaced)).look(7000));
    expect([up, kept, after].map((seen) => seen?.source)).toEqual(['server', 'server', 'server']);
    expect(kept?.panel.equals(up?.panel ?? Buffer.alloc(0))).toBe(true);
    expect(after?.panel.equals(alone(replaced, 7000))).toBe(true);
    const [, , last, gone] = wall.play(
      late()
        .look(goes - 10)
        .look(goes),
    );
    expect(last?.panel.equals(up?.panel ?? Buffer.alloc(0))).toBe(true);
    expect(gone?.source).toBe('wall');
    const [, , cut] = wall.play(late().cut(6020).look(6020));
    expect(cut?.source).toBe('wall');
  });

  it('gives up on a picture that stops halfway, and never goes back to weather that ran out', () => {
    const card = weatherCard({ until: start + 6000 });
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(card)]))
      .bytes(5000, whole(plainPicture(7)).subarray(0, 600))
      .look(7999)
      .look(8000)
      .look(8010)
      .look(20_000);
    const seen = wall.play(script);
    expect(seen.map(({ source }) => source)).toEqual(['server', 'server', 'wall', 'wall']);
    expect(seen.map(({ linked }) => linked)).toEqual([true, false, false, false]);
    expect(seen[0]?.panel.equals(alone(card))).toBe(true);
  });

  it.each([1000, 14_000])(
    'gives up on a picture that trickles in every %i ms once its weather ran out',
    (gap) => {
      const card = weatherCard({ until: start + 6000 });
      const picture = whole(plainPicture(7));
      const script = new Script()
        .open(0)
        .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(card)]))
        .bytes(5000, picture.subarray(0, 600));
      const times = Array.from({ length: 120 }, (_, index) => 6000 + index * 500);
      for (const time of times) {
        if (time % gap === 0) script.bytes(time, picture.subarray(600 + time / gap, 601 + time / gap));
        script.look(time);
      }
      const seen = wall.play(script);
      const own = times.filter((_, index) => seen[index]?.source === 'wall');
      expect(own[0]).toBeLessThanOrEqual(8500);
      expect(own).toHaveLength(times.length - times.indexOf(own[0] ?? 0));
    },
  );

  it.each([
    ['F', false],
    ['R', true],
  ])('gives up on a signed picture (%s) whose tag never came whole', (letter, packed) => {
    const parts: Buffer[] = [];
    const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
    const pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    pipe.write(timeMessage(start, zone));
    pipe.write(cardMessage(weatherCard({ until: start + 6000 })));
    const lead = Buffer.concat(parts.splice(0));
    const link = new PictureLink(pipe, { gap: 0, packed });
    link.show(plainPicture(7));
    link.end();
    const picture = Buffer.concat(parts);
    expect(picture.toString('latin1', 0, 1)).toBe(letter);
    for (const missing of [19, 12, 1]) {
      const script = new Script().open(0).bytes(0, lead).bytes(5000, picture.subarray(0, -missing));
      const [before, ...after] = wall.play(script.look(7999).look(8000).look(8010).look(9000), true);
      expect(before).toMatchObject({ source: 'server', linked: true });
      expect(after.map(({ source }) => source)).toEqual(['server', 'wall', 'wall']);
      const cut = new Script().open(0).bytes(0, lead).bytes(5000, picture.subarray(0, -missing));
      const gone = wall.play(cut.cut(5500).look(5999).look(6000).look(6010), true);
      expect(gone.map(({ source }) => source)).toEqual(['server', 'wall', 'wall']);
    }
  });

  it.each([false, true])('takes a slow picture after a card that ran out (paired: %s)', (paired) => {
    const parts: Buffer[] = [];
    const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
    const pipe = paired ? taggedPipe(raw, wallSession.session) : raw;
    if (paired) raw.write(proofMessage(wallSession.proof));
    pipe.write(timeMessage(start, zone));
    pipe.write(cardMessage(weatherCard({ until: start + 6000 })));
    const lead = Buffer.concat(parts.splice(0));
    pipe.write(whole(plainPicture(7)));
    const picture = Buffer.concat(parts);
    const script = new Script().open(0).bytes(0, lead).look(8000);
    const cuts = [0, 2000, 4000, 6000, 8000, 10_000, 12_000, 14_000, 16_000, paired ? 16_395 : 16_394];
    cuts.forEach((from, part) => {
      script.bytes(9000 + part * 1500, picture.subarray(from, cuts[part + 1]));
      script.look(9000 + part * 1500);
    });
    const seen = wall.play(script, paired);
    expect(seen.map(({ source }) => source)).toEqual([...Array.from({ length: 10 }, () => 'wall'), 'server']);
    expect(seen.every(({ linked }) => linked)).toBe(true);
    expect(seen.at(-1)?.panel.equals(plainPicture(7))).toBe(true);
  });

  it('sends no report while a card that came too late waits, because the answer could take too long', () => {
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), whole(plainPicture(7))]))
      .server(1000, 'stay silent')
      .bytes(2010, cardMessage(weatherCard({ until: start + 2000 })));
    const seen = wall.play(script.look(3100).look(4000).look(4010));
    expect(seen.map(({ source }) => source)).toEqual(['server', 'server', 'wall']);
  });

  it.each([false, true])(
    'gives up on a picture that stops halfway after a card that came too late (paired: %s)',
    (paired) => {
      const parts: Buffer[] = [];
      const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
      const pipe = paired ? taggedPipe(raw, wallSession.session) : raw;
      if (paired) raw.write(proofMessage(wallSession.proof));
      pipe.write(timeMessage(start, zone));
      pipe.write(whole(plainPicture(7)));
      const lead = Buffer.concat(parts.splice(0));
      pipe.write(cardMessage(weatherCard({ until: start + 2000 })));
      const late = Buffer.concat(parts.splice(0));
      pipe.write(whole(plainPicture(8)));
      const half = Buffer.concat(parts).subarray(0, 600);
      for (const pause of [0, 500]) {
        const script = new Script().open(0).bytes(0, lead).server(1000, 'stay silent');
        if (pause)
          script
            .bytes(2010, late)
            .look(2010)
            .bytes(2010 + pause, half);
        else script.bytes(2010, Buffer.concat([late, half])).look(2010);
        script.look(3100).look(4000).look(4010).look(4020).server(4020, 'answer');
        const seen = wall.play(script.look(20_000).look(24_000), paired);
        expect(seen.slice(0, 5).map(({ source }) => source)).toEqual([
          ...Array.from({ length: 4 }, () => 'server'),
          'wall',
        ]);
        expect(seen[2]?.panel.equals(plainPicture(7))).toBe(true);
        expect([seen[2]?.linked, seen[3]?.linked]).toEqual([true, false]);
        expect(seen.at(-1)?.opens).toBe(2);
      }
    },
  );

  it.each([
    ['the page before it', undefined, 0],
    ['its own clock', cardMessage(weatherCard({ until: start + 1000, words: 'Before' })), 0],
    ['its own clock and the picture is slow', cardMessage(weatherCard({ until: start + 1000 })), 3000],
  ])('keeps its connection when a break ends while it shows %s', (_what, before, slow) => {
    const lead = Buffer.concat([timeMessage(start, zone), before ?? whole(plainPicture(7))]);
    const next = whole(plainPicture(8));
    const missed = cardMessage(weatherCard({ until: start + 3000, words: 'Missed' }));
    const script = new Script()
      .open(0)
      .bytes(0, lead)
      .look(7900)
      .bytes(8000, Buffer.concat([missed, next.subarray(0, 600)]))
      .look(8000);
    for (let at = 8010; at < 8050 + slow; at += 10) script.look(at);
    const seen = wall.play(script.bytes(8050 + slow, next.subarray(600)).look(8050 + slow));
    expect(seen[0]?.source).toBe(before ? 'wall' : 'server');
    expect(seen.every(({ linked }) => linked)).toBe(true);
    expect(seen.at(-1)?.panel.equals(plainPicture(8))).toBe(true);
  });

  it('connects again after a picture took the place of a card that came too late', () => {
    const lead = Buffer.concat([timeMessage(start, zone), whole(plainPicture(7))]);
    const script = new Script()
      .open(0)
      .bytes(0, lead)
      .bytes(6010, cardMessage(weatherCard({ until: start + 6000 })))
      .bytes(6500, whole(plainPicture(8)))
      .look(6500)
      .server(6600, 'answer')
      .cut(6600);
    for (let at = 6700; at < 12_000; at += 100) script.look(at);
    const seen = wall.play(script);
    expect(seen[0]?.panel.equals(plainPicture(8))).toBe(true);
    expect([seen[0]?.opens, seen.at(-1)?.opens]).toEqual([1, 2]);
  });

  it('does not look for another server when that could take longer than its card lasts', () => {
    const parts: Buffer[] = [];
    const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
    const pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    pipe.write(timeMessage(start, zone));
    pipe.write(cardMessage(weatherCard({ until: start + 90_000 })));
    for (const silentFrom of [20_000, 45_000, 60_000, 72_000]) {
      const script = new Script().open(0).bytes(0, Buffer.concat(parts)).cut(1000);
      for (let at = 1000; at < 91_000; at += 500) {
        script.server(at, at < silentFrom ? 'refuse' : 'stay silent');
        if (at === 89_500 || at === 90_000) script.look(at);
      }
      const seen = wall.play(script, true);
      expect(seen.map(({ source }) => source)).toEqual(['server', 'wall']);
    }
  });

  it.each([false, true])(
    'draws a card at once, also when a part of the next picture came with it (paired: %s)',
    (paired) => {
      const parts: Buffer[] = [];
      const raw = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
      const pipe = paired ? taggedPipe(raw, wallSession.session) : raw;
      if (paired) raw.write(proofMessage(wallSession.proof));
      const old = weatherCard({ until: start + 6000, words: 'Before' });
      pipe.write(timeMessage(start, zone));
      pipe.write(cardMessage(old));
      const lead = Buffer.concat(parts.splice(0));
      const next = clockCard({ until: later });
      pipe.write(cardMessage(next));
      pipe.write(whole(plainPicture(7)));
      const both = Buffer.concat(parts).subarray(0, 700);
      const script = new Script().open(0).bytes(0, lead).bytes(6100, both);
      const seen = wall.play(script.look(6100).look(8010).look(20_000), paired);
      expect(seen.map(({ panel }) => panel.equals(alone(next, 6100)))).toEqual([true, true, true]);
      expect(seen.every(({ linked, opens }) => linked && opens === 1)).toBe(true);
    },
  );

  it('takes a card down at its own end, also when the next card came too late', () => {
    const old = weatherCard({ until: start + 6000, words: 'Before' });
    const late = cardMessage(weatherCard({ until: start + 7000, words: 'Late' }));
    const [still, off] = wall.play(
      new Script()
        .open(0)
        .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(old)]))
        .bytes(7500, late)
        .look(7900)
        .look(8010),
    );
    expect(still?.panel.equals(alone(old))).toBe(true);
    expect(off?.source).toBe('wall');
  });

  it('takes nothing but a whole picture after a card', () => {
    const card = cardMessage(weatherCard({ until: later }));
    const none =
      pictureMessage(plainPicture(7), plainPicture(7)) ?? Buffer.from([70, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const row = pictureMessage(plainPicture(7), withRow(plainPicture(7), 3, 200)) ?? Buffer.alloc(0);
    for (const part of [none, row]) {
      const lead = Buffer.concat([timeMessage(start, zone), card]);
      const [before, after] = wall.play(new Script().open(0).bytes(0, lead).look(0).bytes(10, part).look(10));
      expect(before?.linked).toBe(true);
      expect(after?.linked).toBe(false);
      expect(after?.panel.equals(before?.panel ?? Buffer.alloc(0))).toBe(true);
    }
  });

  it('waits for a slow picture as long as the card before it is still right', () => {
    const picture = whole(plainPicture(7));
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: later }))]));
    for (let part = 0; part < 17; part += 1)
      script.bytes(1000 + part * 2000, picture.subarray(part * 1000, (part + 1) * 1000));
    const seen = only(wall.play(script.look(34_000)));
    expect(seen.linked).toBe(true);
    expect(seen.panel.equals(plainPicture(7))).toBe(true);
  });

  it('gives a picture its full time after a long time without a server', () => {
    const picture = whole(plainPicture(7));
    const hour = 3_600_000;
    const script = new Script()
      .open(0)
      .bytes(0, Buffer.concat([timeMessage(start, zone), cardMessage(weatherCard({ until: start + 6000 }))]))
      .cut(1000)
      .look(hour)
      .open(hour)
      .bytes(hour, Buffer.concat([timeMessage(start + hour, zone), picture.subarray(0, 600)]))
      .bytes(hour + 14_000, picture.subarray(600))
      .look(hour + 14_000);
    const [, seen] = wall.play(script);
    expect(seen?.linked).toBe(true);
    expect(seen?.panel.equals(plainPicture(7))).toBe(true);
  });

  it('forgets the card when the setup screen or an update takes the wall', () => {
    const card = clockCard({ until: later });
    const lead = (at: number) => Buffer.concat([timeMessage(start + at, zone), cardMessage(card)]);
    const offer = offerMessage({ version: '0.2.0', sha256: 'c'.repeat(64), size: 900_000 });
    const lost = new Script().open(0).bytes(0, lead(0)).wifi(1000, false).look(120_000).look(121_001);
    lost.wifi(130_000, true).look(181_002).look(181_100).open(182_000).bytes(182_000, lead(182_000));
    const setup = wall.play(lost.look(182_000));
    expect(setup.map(({ source }) => source)).toEqual(['server', 'wall', 'wall', 'wall', 'server']);
    expect(setup[2]?.panel.equals(setup[1]?.panel ?? Buffer.alloc(0))).toBe(true);
    expect(setup[4]?.panel.equals(alone(card, 182_000))).toBe(true);
    const failed = new Script().open(0).bytes(0, lead(0)).bytes(1000, offer).look(1000).look(5000);
    const update = wall.play(failed.open(6000).bytes(6000, lead(6000)).look(6000));
    expect(update.map(({ source }) => source)).toEqual(['wall', 'wall', 'server']);
    expect(update[2]?.panel.equals(alone(card, 6000))).toBe(true);
  });

  it('leaves the last picture up for twelve seconds without a server, as before', () => {
    const script = new Script()
      .open(0)
      .bytes(0, timeMessage(start, zone))
      .bytes(0, whole(plainPicture(9)))
      .cut(0)
      .look(12_000)
      .look(12_001);
    expect(wall.play(script).map(({ source }) => source)).toEqual(['server', 'wall']);
  });

  it.each(Array.from({ length: 12 }, (_, seed) => seed))(
    'never runs its clock backwards when the time arrives late (seed %i)',
    (seed) => {
      const random = randomNumbers(seed);
      const [drift, delay] = seed % 2 === 0 ? [1, 1400] : [20, 950];
      const script = new Script().open(0);
      const times: number[] = [];
      let heard = 0;
      for (let sent = random(1000); sent < 600_000; sent += 5000 + random(drift)) {
        heard = Math.max(heard, sent + random(delay));
        for (let at = times.at(-1) ?? heard; at < heard; at += 250) {
          script.look(at);
          times.push(at);
        }
        script.bytes(heard, timeMessage(start + sent, zone)).look(heard);
        times.push(heard);
      }
      const seen = wall.play(script);
      seen.forEach(({ epoch }, index) => {
        const right = Math.floor((start + (times[index] ?? 0)) / 1000);
        expect(epoch).toBeGreaterThanOrEqual(seen[index - 1]?.epoch ?? 0);
        expect(Math.abs(epoch - right)).toBeLessThanOrEqual(3);
      });
    },
  );

  it.each([0, 2 ** 32 - 30_000])(
    'does not run backwards when the time comes late on two connections (from %i ms)',
    (from) => {
      const at = (time: number) => (from + time) % 2 ** 32;
      const script = new Script()
        .open(from)
        .bytes(from, timeMessage(start, zone))
        .bytes(at(8000), timeMessage(start + 5000, zone))
        .look(at(8000))
        .cut(at(9000))
        .open(at(60_000))
        .look(at(62_000))
        .bytes(at(63_000), timeMessage(start + 60_000, zone))
        .look(at(63_000));
      const epochs = wall.play(script).map(({ epoch }) => epoch - start / 1000);
      expect(epochs).toEqual([8, 62, 63]);
    },
  );

  it.each([2500, 9000, 14_000])(
    'neither runs backwards nor brings old weather back when one time message is %i ms late',
    (late) => {
      const script = new Script()
        .open(0)
        .bytes(0, timeMessage(start, zone))
        .bytes(0, cardMessage(weatherCard({ until: start + 6000 })));
      const times = Array.from({ length: 80 }, (_, index) => index * 250);
      for (const time of times) {
        if (time === 10_000) script.bytes(time, lightMessage(70));
        if (time === 5000 + late) script.bytes(time, timeMessage(start + 5000, zone));
        script.look(time);
      }
      const seen = wall.play(script);
      expect(seen.every(({ linked }) => linked)).toBe(true);
      expect(seen.map(({ epoch }) => epoch)).toEqual(times.map((time) => Math.floor((start + time) / 1000)));
      expect(seen.map(({ source }) => source)).toEqual(
        times.map((time) => (time < 8000 ? 'server' : 'wall')),
      );
    },
  );

  it.each([3000, 45_000])(
    'follows the server within a minute when its clock is set back by %i ms',
    (back) => {
      const script = new Script().open(0).bytes(0, timeMessage(start, zone));
      for (let time = 5000; time <= 120_000; time += 5000) {
        script
          .bytes(time, timeMessage(start + time - back + ((time / 5000) % 3 === 0 ? 0 : -4000), zone))
          .look(time);
      }
      const seen = wall.play(script);
      const off = seen.map(({ epoch }, index) => epoch - (start + (index + 1) * 5000) / 1000);
      expect(off.slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
      expect(Math.min(...off)).toBeGreaterThanOrEqual(-back / 1000 - 1);
      off.slice(11).forEach((each) => expect(Math.abs(each + back / 1000)).toBeLessThanOrEqual(1));
    },
  );

  it('follows the server when its clock is set', () => {
    const script = new Script()
      .open(0)
      .bytes(0, timeMessage(start, zone))
      .bytes(5000, timeMessage(start - 3_600_000, zone))
      .look(5000)
      .bytes(10_000, timeMessage(start + 7_200_000, zone))
      .look(10_000);
    expect(wall.play(script).map(({ epoch }) => epoch)).toEqual([start / 1000 - 3600, start / 1000 + 7200]);
  });

  it('ignores a card that it cannot read and keeps what it shows', () => {
    const picture = plainPicture(3);
    const lead = Buffer.concat([timeMessage(start, zone), whole(picture)]);
    const message = (body: Uint8Array) => {
      const head = Buffer.from('P\0\0', 'latin1');
      head.writeUInt16LE(body.length, 1);
      return Buffer.concat([head, body]);
    };
    const bad: Buffer[] = [];
    for (const card of [clockCard({ until: later }), weatherCard({ until: later })]) {
      const body = cardMessage(card).subarray(3);
      const change = (at: number, value: number) => {
        const next = Buffer.from(body);
        next.writeUInt8(value, at);
        return next;
      };
      for (let size = 0; size < body.length; size += 1) bad.push(message(body.subarray(0, size)));
      bad.push(message(Buffer.concat([body, Buffer.from('x\0', 'latin1')])));
      bad.push(message(change(0, 2)), message(change(1, 0)), message(change(1, 3)));
      bad.push(message(change(body.length - 1, 65)), message(change(body.length - 2, 7)));
      bad.push(message(Buffer.concat([body, Buffer.alloc(400, 65)])));
    }
    bad.push(
      message(
        cardMessage(weatherCard({ until: later }))
          .subarray(3)
          .fill(11, 14, 15),
      ),
    );
    const script = new Script().open(0).bytes(0, lead);
    for (const bytes of bad) script.bytes(0, bytes).look(0);
    const seen = wall.play(script);
    expect(seen).toHaveLength(bad.length);
    expect(
      seen.every(({ source, linked, panel }) => source === 'server' && linked && panel.equals(picture)),
    ).toBe(true);
  });

  it('draws the seconds and the minute as they pass', () => {
    const card = clockCard({ until: later, seconds: true });
    const quiet = clockCard({ until: later, seconds: false });
    expect(alone(card, 0).equals(alone(card, 1000))).toBe(false);
    expect(alone(quiet, 0).equals(alone(quiet, 1000))).toBe(true);
    expect(alone(quiet, 0).equals(alone(quiet, 60_000))).toBe(false);
  });
});
