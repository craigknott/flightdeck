import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Film, WallCard, Wears } from '../../packages/engine/src/index.ts';
import { type Pipe, PictureLink, taggedPipe } from '../../packages/server/src/link.ts';
import {
  cardMessage,
  dressMessage,
  filmMessage,
  offerMessage,
  pictureMessage,
  proofMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard, plainPicture, weatherCard, withRow } from '../../packages/server/test/support/wall.ts';
import { type Drawing, FilmBench, liveFilm } from './film.ts';
import { Script, type Seen, VirtualWall, wallSession } from './wall.ts';

const zone = 'America/Chicago';
const start = Date.parse('2026-12-25T18:00:00Z');
const later = start + 3_600_000;
const [snow, hearts, lost] = [liveFilm(3, 30), liveFilm(8, 50), liveFilm(11, 5)];
const scene = withRow(withRow(Buffer.alloc(128 * 64 * 2), 9, 0xe7), 40, 0x21);

let wall: VirtualWall;
let bench: FilmBench;

beforeAll(() => {
  wall = new VirtualWall();
  bench = new FilmBench();
}, 120_000);
afterAll(() => {
  wall.close();
  bench.close();
});

function randomNumbers(seed: number) {
  let state = seed + 1;
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

class Server {
  private readonly parts: Buffer[] = [];
  private readonly pipe: Pipe;
  readonly link: PictureLink;

  constructor(at = 0, packed = true) {
    const raw: Pipe = {
      write: (data) => this.parts.push(Buffer.from(data)) > 0,
      close: () => undefined,
    };
    this.pipe = taggedPipe(raw, wallSession.session);
    raw.write(proofMessage(wallSession.proof));
    this.pipe.write(timeMessage(start + at, zone));
    this.link = new PictureLink(this.pipe, { gap: 0, packed });
  }

  tell(message: Uint8Array): Buffer {
    this.pipe.write(message);
    return this.said();
  }

  show(picture: Uint8Array, film?: Film, wears: Wears = 'theme'): Buffer {
    this.link.show(picture, dressMessage(film, wears));
    return this.said();
  }

  play(card: WallCard, film?: Film, wears: Wears = 'theme'): Buffer {
    this.link.play([cardMessage(card)], dressMessage(film, wears));
    return this.said();
  }

  said(): Buffer {
    return Buffer.concat(this.parts.splice(0));
  }
}

const stocked = () => new Script().hold(0, snow.body).hold(0, hearts.body).open(0);

const draw = (film: Film, page: Uint8Array, frame: number, how: Partial<Drawing> = {}): Buffer =>
  bench.draw(film, [{ page, frame, ...how }])[0] ?? Buffer.alloc(0);

const cardPage = (card: WallCard, at: number): Buffer => {
  const plain = new Script().open(0).bytes(0, timeMessage(start, zone)).bytes(at, cardMessage(card)).look(at);
  return wall.play(plain)[0]?.panel ?? Buffer.alloc(0);
};

const same = (one: Seen | undefined, two: Uint8Array | undefined) =>
  expect(one?.panel.equals(two ?? Buffer.alloc(0))).toBe(true);

describe('a theme on the wall', () => {
  it('tells the server which themes it has, and moves at the speed of the theme', () => {
    const server = new Server();
    const script = stocked().bytes(0, server.show(scene, snow));
    const times = Array.from({ length: 501 }, (_, index) => index * 10);
    for (const time of times) script.look(time);
    const seen = wall.play(script, true);
    const asked = new URLSearchParams(seen[0]?.asked.split('?')[1]);
    expect(asked.get('film')?.split(',').sort()).toEqual([snow.id, hearts.id].sort());
    expect(asked.get('caps')?.split(',')).toContain('film');
    const frames = seen.map(({ frame }) => frame);
    const moves = frames.filter((frame, index) => index > 0 && frame !== frames[index - 1]);
    expect(moves).toHaveLength(60);
    expect(moves.every((frame, index) => frame === ((moves[0] ?? 0) + index) % 30)).toBe(true);
    const drawn = bench.draw(
      snow,
      frames.map((frame) => ({ page: scene, frame })),
    );
    seen.forEach((each, index) => same(each, drawn[index]));
  });

  it.each([true, false])('puts on another theme only together with its page (packed: %s)', (packed) => {
    const server = new Server(0, packed);
    const next = plainPicture(3);
    const script = stocked().bytes(0, server.show(scene, snow)).look(0);
    const change = server.show(next, hearts);
    for (let at = 0; at < change.length; at += 700) script.bytes(10, change.subarray(at, at + 700)).look(10);
    script.look(11).look(5000);
    const seen = wall.play(script, true);
    const [first] = seen;
    const before = draw(snow, scene, first?.frame ?? 0);
    for (const each of seen.slice(0, -3)) same(each, before);
    for (const each of seen.slice(-3)) same(each, draw(hearts, next, each.frame));
    expect(seen.at(-3)?.frame).toBeLessThanOrEqual(1);
  });

  it('holds the theme still while a page is on its way, and after the link broke in the middle of it', () => {
    const server = new Server(0, false);
    const half = server.show(scene, snow);
    const other = server.show(plainPicture(200), snow);
    const script = stocked().bytes(0, half).look(1000).bytes(1000, other.subarray(0, 700));
    script.look(1100).look(3000).cut(3000).look(6000).look(11_900);
    const again = new Server(20_000);
    script.look(16_000).open(20_000).bytes(20_000, again.show(scene, snow)).look(20_000).look(20_100);
    const [moving, waiting, longer, broken, still, own, back, on] = wall.play(script, true);
    same(moving, draw(snow, scene, moving?.frame ?? 0));
    [waiting, longer, broken, still].forEach((each, index) =>
      expect(each?.panel.equals(moving?.panel ?? scene), `look ${index}`).toBe(true),
    );
    expect(own?.source).toBe('wall');
    same(back, draw(snow, scene, back?.frame ?? 0));
    same(on, draw(snow, scene, on?.frame ?? 0));
    expect(on?.frame).not.toBe(back?.frame);
  });

  it('goes on moving while the server is away for a moment, or for as long as a card is right', () => {
    const page = new Server();
    const short = stocked().bytes(0, page.show(scene, snow)).cut(100).look(1000).look(2000).look(12_200);
    const [one, two, own] = wall.play(short, true);
    expect(one?.frame).not.toBe(two?.frame);
    same(two, draw(snow, scene, two?.frame ?? 0));
    expect(own?.source).toBe('wall');
    const card = weatherCard({ until: start + 60_000 });
    const long = stocked().bytes(0, new Server().play(card, snow)).cut(100).look(30_000).look(31_000);
    const [early, late, over] = wall.play(long.look(61_000), true);
    expect(early?.frame).not.toBe(late?.frame);
    same(late, draw(snow, cardPage(card, 0), late?.frame ?? 0, { isCard: true }));
    expect(over?.source).toBe('wall');
  });

  it('shows its own clock and an update without a theme', () => {
    const card = weatherCard({ until: start + 6000 });
    const run = (script: Script) => wall.play(script, true);
    const server = () => new Server().play(card, snow);
    const plain = () => new Server().play(card);
    const late = (page: () => Buffer) => run(stocked().bytes(0, page()).cut(100).look(20_000).look(20_100));
    const [dressed, bare] = [late(server), late(plain)];
    expect(dressed.map(({ source }) => source)).toEqual(['wall', 'wall']);
    dressed.forEach((each, index) => same(each, bare[index]?.panel));
    const offer = offerMessage({ version: '0.2.0', sha256: 'c'.repeat(64), size: 900_000 });
    const update = (film?: Film) =>
      wall.play(
        stocked()
          .bytes(
            0,
            Buffer.concat([timeMessage(start, zone), film ? dressMessage(film, 'theme') : Buffer.alloc(0)]),
          )
          .bytes(0, pictureMessage(undefined, scene) ?? Buffer.alloc(0))
          .bytes(10, offer)
          .look(10),
      );
    same(update(snow)[0], update()[0]?.panel);
  });

  it('takes no theme from a server that did not prove who it is', () => {
    const picture = pictureMessage(undefined, scene) ?? Buffer.alloc(0);
    const told = Buffer.concat([
      timeMessage(start, zone),
      dressMessage(snow, 'theme'),
      filmMessage(lost),
      picture,
    ]);
    const [seen] = wall.play(stocked().bytes(0, told).look(0));
    expect(seen).toMatchObject({ source: 'server', proven: false, frame: -1 });
    same(seen, scene);
  });

  it('shows a page plainly when it does not have the theme, and leaves the background out when told', () => {
    const server = new Server();
    const script = stocked().bytes(0, server.show(scene, lost)).look(0);
    script.bytes(10, server.show(scene, snow, 'decoration')).look(10);
    script.bytes(20, server.show(scene, snow, 'none')).look(20);
    const [unknown, dim, none] = wall.play(script, true);
    expect(unknown?.frame).toBe(-1);
    same(unknown, scene);
    same(dim, draw(snow, scene, dim?.frame ?? 0, { bare: true }));
    expect(none?.frame).toBe(-1);
    same(none, scene);
  });

  it.each([true, false])(
    'moves on under the page that is up when the next card comes too late, and under the one after it (card: %s)',
    (isCard) => {
      const server = new Server();
      const [next, old] = [plainPicture(3), weatherCard({ until: later, words: 'Before' })];
      const page = isCard ? cardPage(old, 0) : scene;
      const script = stocked()
        .bytes(0, isCard ? server.play(old, snow, 'decoration') : server.show(scene, snow, 'decoration'))
        .look(6010)
        .bytes(6010, server.play(weatherCard({ until: start + 6000 }), hearts))
        .look(6010)
        .look(7000)
        .bytes(7100, server.show(next, hearts))
        .look(7100)
        .look(7500);
      const seen = wall.play(script, true);
      expect(seen).toHaveLength(5);
      seen.forEach((each, index) => {
        const { frame } = each;
        same(each, index < 3 ? draw(snow, page, frame, { bare: true, isCard }) : draw(hearts, next, frame));
      });
      expect(seen[2]?.frame).not.toBe(seen[1]?.frame);
      expect(seen[4]?.frame).not.toBe(seen[3]?.frame);
    },
  );

  it('does not put on a theme whose message has a wrong tag', () => {
    const server = new Server();
    const lead = server.show(scene, snow);
    const change = server.tell(dressMessage(hearts, 'theme'));
    const page = server.show(plainPicture(3), hearts);
    const forged = Buffer.from(change);
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1;
    const seen = wall.play(stocked().bytes(0, lead).bytes(0, forged).bytes(0, page).look(0), true);
    expect(seen[0]?.linked).toBe(false);
    same(seen[0], draw(snow, scene, seen[0]?.frame ?? 0));
  });

  it('asks for a theme only when a message with the right tag named it on this connection', () => {
    const fetches = (change: (name: Buffer) => Buffer, isCut = false) => {
      const server = new Server();
      const script = stocked().bytes(0, server.show(scene, snow));
      script.bytes(0, change(server.tell(filmMessage(lost))));
      if (!isCut) return wall.play(script.look(100).look(200), true).at(-1);
      script.cut(200).open(4000).bytes(4000, new Server(4000).show(scene, snow));
      return wall.play(script.look(4100).look(4200), true).at(-1);
    };
    expect(fetches((name) => name)).toMatchObject({ linked: true, fetched: 1 });
    expect(fetches((name) => name.subarray(0, 3 + 36))).toMatchObject({ linked: true, fetched: 0 });
    const forged = fetches((name) => {
      const bytes = Buffer.from(name);
      bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
      return bytes;
    });
    expect(forged).toMatchObject({ linked: false, fetched: 0 });
    expect(fetches((name) => name.subarray(0, 3 + 36), true)).toMatchObject({ linked: true, fetched: 0 });
  });

  it('does not wear the theme of the last connection on the first page of the next one', () => {
    const plain = Buffer.concat([
      new Server(4000).tell(pictureMessage(undefined, plainPicture(4)) ?? Buffer.alloc(0)),
    ]);
    const server = new Server();
    const script = stocked()
      .bytes(0, server.show(scene, snow))
      .bytes(0, server.tell(dressMessage(hearts, 'theme')));
    const [seen] = wall.play(script.cut(3000).open(4000).bytes(4000, plain).look(4000), true);
    expect(seen?.frame).toBe(-1);
    same(seen, plainPicture(4));
  });

  it.each(Array.from({ length: 24 }, (_, seed) => seed))(
    'is always the theme of the page that is up, whatever comes in whatever pieces (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 40);
      const server = new Server(0, seed % 3 > 0);
      const script = stocked().bytes(0, server.said());
      const steps: { page: () => Uint8Array; film: Film | undefined; bare: boolean; isCard: boolean }[] = [];
      let picture = scene;
      let [now, isLate] = [0, false];
      for (let step = 0; step < 25; step += 1) {
        const film = [snow, hearts, lost, undefined][random(4)];
        const wears = (['theme', 'decoration'] as const)[random(2)] ?? 'theme';
        const card = random(2) === 0 ? clockCard({ until: later }) : weatherCard({ until: later });
        const drawn = random(5) < 2;
        if (!drawn) picture = withRow(picture, random(64), random(256));
        const shown = picture;
        const bytes = drawn ? server.play(card, film, wears) : server.show(shown, film, wears);
        for (let at = 0; at < bytes.length;) {
          const piece = 1 + random(random(2) === 0 ? 2048 : 60);
          now += isLate ? 0 : random(150);
          script.bytes(now, bytes.subarray(at, at + piece));
          at += piece;
        }
        const time = now;
        script.look(now);
        const worn = {
          film: film === lost ? undefined : film,
          bare: wears === 'decoration',
          isCard: drawn,
        };
        steps.push({ ...worn, page: () => (drawn ? cardPage(card, time) : shown) });
        isLate = random(4) === 0;
        if (!isLate) continue;
        const came = (now += 20 + random(900));
        const other = [snow, hearts, undefined][random(3)];
        script
          .bytes(now, server.play(weatherCard({ until: start - 5000 }), other))
          .look((now += random(100)));
        steps.push({ ...worn, page: () => (drawn ? cardPage(card, came) : shown) });
      }
      const seen = wall.play(script, true);
      expect(seen).toHaveLength(steps.length);
      steps.forEach(({ page, film, bare, isCard }, index) => {
        const each = seen[index];
        expect(each?.linked).toBe(true);
        expect((each?.frame ?? -1) >= 0).toBe(film !== undefined);
        const wanted = film ? draw(film, page(), each?.frame ?? 0, { bare, isCard }) : page();
        expect(each?.panel.equals(wanted), `step ${index}`).toBe(true);
      });
    },
  );
});
