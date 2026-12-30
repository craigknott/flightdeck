import { Engine, type Film, openStore, settings as settingsShape, type Store } from '@flightdeck/engine';
import { definePlugin, z } from '@flightdeck/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PictureLink, taggedPipe } from '../src/link.ts';
import { dressMessage, pictureBytes } from '../src/wire.ts';
import { FakeWall, plainPicture, rowsIn, withRow } from './support/wall.ts';

const note = (kind: string, value: number) => Buffer.from([kind.charCodeAt(0), 1, 0, value]);

describe('the link to a wall', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first picture at once and in full', () => {
    const wall = new FakeWall();
    new PictureLink(wall).show(plainPicture(5));
    expect(rowsIn(wall.of('F')[0] ?? Buffer.alloc(8))).toHaveLength(64);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(5)));
  });

  it('waits between pictures and sends only the newest one', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall, { gap: 75 });
    for (const value of [1, 2, 3, 4]) link.show(plainPicture(value));
    expect(wall.of('F')).toHaveLength(1);
    vi.advanceTimersByTime(74);
    expect(wall.of('F')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(wall.of('F')).toHaveLength(2);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(4)));
    vi.advanceTimersByTime(10_000);
    expect(wall.of('F')).toHaveLength(2);
  });

  it('keeps showing pictures when the clock of the computer steps back', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    link.show(plainPicture(1));
    vi.setSystemTime(Date.parse('2026-12-25T17:00:00Z'));
    link.show(plainPicture(2));
    vi.advanceTimersByTime(100);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });

  it('sends nothing to a wall that is still busy, then only the newest picture and the newest notes', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const first = plainPicture(1);
    wall.slow = true;
    link.show(first);
    for (const value of [10, 20, 30]) {
      link.tell('light', note('L', value));
      link.show(withRow(first, 9, value));
      vi.advanceTimersByTime(500);
    }
    expect(wall.heard).toHaveLength(1);
    wall.slow = false;
    link.drained();
    expect(wall.lights).toEqual([30]);
    expect(wall.of('F').map(rowsIn)).toEqual([expect.any(Array), [9]]);
    expect(wall.picture).toEqual(Buffer.from(withRow(first, 9, 30)));
  });

  it('makes a note and a card when they leave, not when they were asked for', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    let value = 1;
    wall.slow = true;
    link.show(plainPicture(1));
    link.tell('light', () => note('L', value));
    link.play([() => note('P', value)]);
    vi.advanceTimersByTime(500);
    value = 2;
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(500);
    expect(wall.lights).toEqual([2]);
    expect(wall.of('P')).toEqual([Buffer.from([2])]);
  });

  it('counts from the picture that the wall really has, not from the ones it never got', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const first = plainPicture(1);
    wall.slow = true;
    link.show(first);
    link.show(withRow(first, 3, 50));
    link.show(withRow(first, 4, 60));
    vi.advanceTimersByTime(500);
    expect(wall.of('F')).toHaveLength(1);
    wall.slow = false;
    link.drained();
    expect(wall.picture).toEqual(Buffer.from(withRow(first, 4, 60)));
  });

  it('gives up on a wall that takes nothing for 12 seconds', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    wall.slow = true;
    link.show(plainPicture(1));
    vi.advanceTimersByTime(12_000);
    link.check();
    expect(wall.closed).toBe(0);
    vi.advanceTimersByTime(1);
    link.check();
    link.check();
    expect(wall.closed).toBe(1);
  });

  it('does not give up on a wall that is slow but still takes data', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    wall.slow = true;
    for (let round = 0; round < 10; round += 1) {
      link.show(plainPicture(round));
      vi.advanceTimersByTime(8000);
      link.check();
      link.drained();
    }
    expect(wall.closed).toBe(0);
  });

  it('sends nothing after its end', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    link.show(plainPicture(1));
    link.show(plainPicture(2));
    link.end();
    expect(vi.getTimerCount()).toBe(0);
    link.tell('light', note('L', 1));
    link.drained();
    vi.advanceTimersByTime(1000);
    link.close();
    expect(wall.heard).toHaveLength(1);
    expect(wall.closed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps its own copy of the picture that it sent', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const shared = plainPicture(1);
    link.show(shared);
    shared.fill(2);
    link.show(shared);
    vi.advanceTimersByTime(100);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });

  it('sends the whole picture after a card, because the wall drew over the old one', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const picture = plainPicture(1);
    link.show(picture);
    vi.advanceTimersByTime(100);
    link.play([() => note('P', 9)]);
    vi.advanceTimersByTime(100);
    wall.picture.fill(0xaa);
    link.show(picture);
    expect(wall.heard.map(({ kind }) => kind)).toEqual(['F', 'P', 'F']);
    expect(rowsIn(wall.of('F')[1] ?? Buffer.alloc(8))).toHaveLength(64);
    expect(wall.picture).toEqual(Buffer.from(picture));
    expect(link).toMatchObject({ pictures: 2, cards: 1 });
  });

  it('sends only the newest of a card and a picture to a wall that was busy', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    wall.slow = true;
    link.show(plainPicture(1));
    link.play([() => note('P', 1)]);
    link.show(plainPicture(2));
    link.play([() => note('P', 2)]);
    vi.advanceTimersByTime(500);
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(500);
    expect(wall.heard.map(({ kind }) => kind)).toEqual(['F', 'P']);
    expect(wall.of('P')).toEqual([Buffer.from([2])]);
    link.play([() => note('P', 3)]);
    link.show(plainPicture(3));
    vi.advanceTimersByTime(500);
    expect(wall.heard.at(-1)?.kind).toBe('F');
    expect(wall.picture).toEqual(Buffer.from(plainPicture(3)));
  });
});

describe('the fade that a wall does itself', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const kinds = (wall: FakeWall) => wall.heard.map(({ kind }) => kind).join('');
  const dress = (value: number) => Buffer.from(['D'.charCodeAt(0), 5, 0, value, 0, 0, 0, 0]);
  const started = () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall, { gap: 75 });
    link.show(plainPicture(1), undefined, { turn: 1 });
    vi.advanceTimersByTime(100);
    return { wall, link };
  };

  it('is asked for directly before the picture of a new page, with its length', () => {
    const { wall, link } = started();
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    expect(kinds(wall)).toBe('FVF');
    expect(wall.of('V')).toEqual([Buffer.from([45])]);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });

  it('is not asked for with the first picture of a connection', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    link.show(plainPicture(1), undefined, { turn: 1, fade: 0.45 });
    vi.advanceTimersByTime(100);
    link.show(withRow(plainPicture(1), 3, 9), undefined, { turn: 1 });
    expect(kinds(wall)).toBe('FF');
  });

  it('is not asked for once a picture of that page went out without it', () => {
    const { wall, link } = started();
    link.show(plainPicture(2), undefined, { turn: 2 });
    vi.advanceTimersByTime(100);
    link.show(withRow(plainPicture(2), 3, 9), undefined, { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FFF');
    link.show(plainPicture(3), undefined, { turn: 3, fade: 0.45 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FFFVF');
  });

  it('is not asked for when the wall already shows what the page looks like', () => {
    const { wall, link } = started();
    link.show(plainPicture(1), undefined, { turn: 2 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FF');
  });

  it.each([
    [false, 'FDF'],
    [true, 'RDR'],
  ])('is not asked for when only the theme changes and the picture stays (packed: %s)', (packed, heard) => {
    const wall = new FakeWall();
    const link = new PictureLink(wall, { gap: 75, packed });
    link.show(plainPicture(1), undefined, { turn: 1 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(1), dress(7), { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe(heard);
    link.show(plainPicture(2), dress(8), { turn: 3, fade: 0.45 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe(`${heard}DV${heard[0] ?? ''}`);
  });

  it('comes after the change of theme and before the picture', () => {
    const { wall, link } = started();
    link.show(plainPicture(2), dress(7), { turn: 2, fade: 0.45 });
    expect(kinds(wall)).toBe('FDVF');
  });

  it('is not asked for after a card, which the wall cuts away from', () => {
    const { wall, link } = started();
    link.play([() => note('P', 9)]);
    vi.advanceTimersByTime(100);
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    link.show(withRow(plainPicture(2), 3, 9), undefined, { turn: 2, fade: 0.45 });
    expect(kinds(wall)).toBe('FPFF');
  });

  it('is not asked for when a card went out before the picture', () => {
    const { wall, link } = started();
    wall.slow = true;
    link.show(plainPicture(2), undefined, { turn: 2 });
    link.show(plainPicture(3), undefined, { turn: 3, fade: 0.45 });
    link.play([() => note('P', 9)]);
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(100);
    link.show(plainPicture(4), undefined, { turn: 3 });
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FFPF');
  });

  it('is asked for once when the same change of page comes as a page and as a finished picture', () => {
    const { wall, link } = started();
    link.show(plainPicture(2), dress(7), { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(3), dress(0), { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(4), dress(7), { turn: 2 });
    expect(kinds(wall)).toBe('FDVFDFDF');
  });

  it('stays with its page when a newer picture of that page replaces the one that waits', () => {
    const { wall, link } = started();
    link.show(plainPicture(9), undefined, { turn: 1 });
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    link.show(withRow(plainPicture(2), 3, 9), undefined, { turn: 2 });
    expect(kinds(wall)).toBe('FF');
    vi.advanceTimersByTime(75);
    expect(kinds(wall)).toBe('FFVF');
    expect(wall.picture).toEqual(Buffer.from(withRow(plainPicture(2), 3, 9)));
  });

  it('is dropped when the picture of a later page replaces the one that waits', () => {
    const { wall, link } = started();
    wall.slow = true;
    link.show(plainPicture(9), undefined, { turn: 1 });
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    link.show(plainPicture(3), undefined, { turn: 3 });
    wall.slow = false;
    link.drained();
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FFF');
    expect(wall.picture).toEqual(Buffer.from(plainPicture(3)));
  });

  it('is dropped when a picture without a page replaces the one that waits', () => {
    const { wall, link } = started();
    link.show(plainPicture(9), undefined, { turn: 1 });
    link.show(plainPicture(2), undefined, { turn: 2, fade: 0.45 });
    link.show(plainPicture(3));
    vi.advanceTimersByTime(100);
    expect(kinds(wall)).toBe('FFF');
  });

  it('is used up by a picture that is the same as the one on the wall', () => {
    const { wall, link } = started();
    link.show(plainPicture(1), undefined, { turn: 2, fade: 0.45 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(3), undefined, { turn: 2 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(4), undefined, { turn: 2, fade: 0.45 });
    expect(kinds(wall)).toBe('FFF');
  });

  it('is tagged like every other message on a signed stream', () => {
    const session = new Uint8Array(32).fill(7);
    const wall = new FakeWall();
    const link = new PictureLink(taggedPipe(wall, session, 1), { gap: 75 });
    link.tell('proof', note('A', 1));
    wall.expect(session);
    wall.check?.take({ kind: 'A', body: Buffer.from([1]) });
    link.show(plainPicture(1), dress(7), { turn: 1 });
    vi.advanceTimersByTime(100);
    link.show(plainPicture(2), dress(8), { turn: 2, fade: 0.3 });
    expect(wall.raw.map(({ kind }) => kind).join('')).toBe('ADMFMDMVMFM');
    expect(wall.check).toMatchObject({ wrong: 0, tagged: 5 });
    expect(wall.of('V')).toEqual([Buffer.from([30])]);
  });
});

describe('stored-theme handover with a controlled engine clock', () => {
  const start = Date.parse('2026-12-25T18:00:00Z');
  const blue = Buffer.alloc(pictureBytes);
  blue.fill(Buffer.from([0x1f, 0x00]), 0, 50 * 256);
  const demoPlugin = definePlugin({
    sdk: 1,
    id: 'demo',
    name: 'Demo',
    summary: 'Controlled-clock handover demo plugin.',
    icon: 'clock',
    category: 'tools',
    network: [],
    config: z.object({}),
    setup: (wall) => {
      wall.theme('snow', {
        name: 'Snow',
        background: (canvas, { t }) =>
          canvas.fill('#000040').rect(Math.floor(t * 4) % 128, 60, 4, 4, '#ffffff'),
      });
      wall.screen('chart', {
        name: 'Chart',
        samples: [{ name: 'Default', data: null }],
        items: () => [{ id: 'now', data: null }],
        render: (canvas) => canvas.rect(0, 0, 128, 50, '#0000ff'),
      });
    },
  });
  const engines: Engine[] = [];
  const stores: Store[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ now: start });
  });

  afterEach(async () => {
    await Promise.all(engines.splice(0).map((engine) => engine.stop()));
    for (const store of stores.splice(0)) store.close();
    vi.useRealTimers();
  });

  function setupHandover() {
    let clock = start;
    const store = openStore(':memory:');
    stores.push(store);
    const engine = new Engine({
      library: { plugins: [{ plugin: demoPlugin, folder: '', builtIn: true }], broken: [] },
      store,
      media: { read: async () => undefined },
      now: () => clock,
    });
    engines.push(engine);
    const wall = new FakeWall();
    const link = new PictureLink(wall, { gap: 75 });
    let film: Film | undefined;
    let wearing = false;

    engine.on('film', (next) => {
      film = next ?? undefined;
    });
    engine.on('frame', (picture, turn) => {
      if (!wearing) link.show(picture, dressMessage(undefined, 'none'), turn);
    });
    engine.on('page', (page) => {
      if (wearing) link.show(page.picture, dressMessage(film, page.wears), page.turn);
    });

    engine.configure({
      settings: settingsShape.parse({
        plugins: { demo: { on: true, config: {} } },
        playlist: [{ id: 'only', screen: 'demo/chart', on: true, seconds: null, most: null, when: [] }],
        display: { theme: 'demo/snow', seconds: 10, transition: 'auto' },
      }),
      secrets: {},
      held: {},
    });
    engine.setAudience({ pictures: true, cards: false, films: { worn: false } });

    const stepTo = (ms: number) => {
      const target = start + ms;
      if (target > clock) {
        vi.advanceTimersByTime(target - clock);
        clock = target;
      }
      engine.tick(clock);
    };

    stepTo(0);
    engine.shoot(Number.POSITIVE_INFINITY, clock);
    expect(film).toBeDefined();

    const wear = () => {
      wearing = true;
      engine.setAudience({ pictures: false, cards: false, films: { worn: true } });
    };

    return { wall, film: film!, stepTo, wear };
  }

  it('hands over cleanly before the 10 s turn boundary at 9.9 s, fades across 10.0 s, and stays quiet after settling', () => {
    const { wall, film, stepTo, wear } = setupHandover();

    wear();
    stepTo(9_900);
    expect(wall.of('D').at(-1)).toEqual(dressMessage(film, 'theme').subarray(3));
    expect(rowsIn(wall.of('F').at(-1) ?? Buffer.alloc(8))).toHaveLength(64);
    expect(wall.picture.equals(blue)).toBe(true);

    const beforeFade = wall.of('F').length;
    stepTo(10_000);
    stepTo(10_100);
    expect(wall.of('F').length).toBeGreaterThan(beforeFade);
    expect(wall.picture.equals(blue)).toBe(false);

    stepTo(10_500);
    expect(wall.picture.equals(blue)).toBe(true);

    const settledCount = wall.of('F').length;
    for (const ms of [10_600, 10_800, 11_000, 11_200, 11_500]) {
      stepTo(ms);
    }
    expect(wall.of('F')).toHaveLength(settledCount);
    expect(wall.picture.equals(blue)).toBe(true);
  });

  it('hands over a mid-fade plain page at 10.1 s, finishes with a 50-row delta update, and stays quiet after settling', () => {
    const { wall, film, stepTo, wear } = setupHandover();

    stepTo(10_000);
    wear();
    stepTo(10_100);

    expect(wall.of('D').at(-1)).toEqual(dressMessage(film, 'theme').subarray(3));
    expect(rowsIn(wall.of('F').at(-1) ?? Buffer.alloc(8))).toHaveLength(64);
    expect(wall.picture.equals(blue)).toBe(false);
    expect(wall.picture.subarray(50 * 256).every((byte) => byte === 0)).toBe(true);

    stepTo(10_500);
    expect(rowsIn(wall.of('F').at(-1) ?? Buffer.alloc(8))).toHaveLength(50);
    expect(wall.picture.equals(blue)).toBe(true);

    const settledCount = wall.of('F').length;
    for (const ms of [10_600, 10_800, 11_000, 11_200, 11_500]) {
      stepTo(ms);
    }
    expect(wall.of('F')).toHaveLength(settledCount);
    expect(wall.picture.equals(blue)).toBe(true);
  });
});
