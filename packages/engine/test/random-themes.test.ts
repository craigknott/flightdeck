import { type Bitmap, bitmap, Canvas, fontNames } from '@flightdeck/canvas';
import type { Mask } from '@flightdeck/sdk';
import { expect, it } from 'vitest';
import { compose, maskOf } from '../src/compositor.ts';
import {
  addedBy,
  columns,
  firstSecond,
  fits,
  frameOf,
  looksLike,
  plainPage,
  rows,
  type Scenery,
  words,
  wornBy,
} from '../src/worn.ts';

const colors = ['#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffb347', '#808080', '#404040', '#202020'];
const seconds = [0, 0.8, 2.3, 5.6, 10.6, 17.9, 26.4];

type Dots = readonly (readonly [x: number, y: number])[];
type Place = readonly [across: number, down: number];

const drawn = (paint: (canvas: Canvas) => void): Bitmap => {
  const canvas = new Canvas(columns, rows);
  paint(canvas);
  return canvas.bitmap;
};

function dice(seed: number) {
  let state = seed * 7919 + 13;
  const below = (end: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % end;
  };
  const pick = <T>(list: readonly T[]): T => list[below(list.length)] as T;
  return { below, pick };
}

type Dice = ReturnType<typeof dice>;

const upTo = (end: number, step = 1, from = 0) =>
  Array.from({ length: Math.ceil((end - from) / step) }, (_, index) => from + index * step);
const wrap = (value: number, size: number) => ((value % size) + size) % size;

function placesWithin(reach: number, shape: string): readonly Place[] {
  const ways = upTo(reach + 1, 1, -reach);
  return ways
    .flatMap((down) => ways.map((across): Place => [across, down]))
    .filter(([across, down]) => {
      if (shape === 'cross') return across === 0 || down === 0;
      if (shape === 'below') return across === 0 && down >= 0;
      return shape === 'all' || down === 0;
    });
}

function lightsOf({ below, pick }: Dice) {
  const [x, y, gap] = [below(columns), below(rows), 1 + below(9)];
  const dots = pick<() => Dots>([
    () => upTo(columns, gap).map((at) => [at, y]),
    () => upTo(rows, gap).map((at) => [x, at]),
    () => [[x, y]],
    () => upTo(40).map((index) => [x + index * 37, y + index * 23]),
    () => [
      ...upTo(columns, gap).map((at) => [at, 0] as const),
      ...upTo(rows, gap).map((at) => [0, at] as const),
    ],
  ])();
  const [color, other, alpha] = [pick(colors), pick(colors), pick([1, 1, 0.5, 0.25])];
  const [move, period] = [pick(['no', 'no', 'no', 'blink', 'travel', 'fall']), pick([0.5, 1, 3, 10])];
  const reach = pick([0, 1, 1, 1, 2, 3]);
  const clear = reach === 0 ? [] : placesWithin(reach, pick(['all', 'all', 'cross', 'sides', 'below']));
  return (canvas: Canvas, t: number, content: Mask) => {
    const turn = Math.floor(t / period);
    for (const dot of dots) {
      const left = wrap(dot[0] + (move === 'travel' ? turn : 0), columns);
      const top = wrap(dot[1] + (move === 'fall' ? turn : 0), rows);
      if (clear.some(([across, down]) => content.has(left + across, top + down))) continue;
      canvas.pixel(left, top, move === 'blink' && turn % 2 ? other : color, { alpha });
    }
  };
}

function backgroundOf({ below, pick }: Dice) {
  const [color, y, height] = [pick(colors), below(rows), 1 + below(20)];
  const [move, period] = [pick(['no', 'no', 'blink', 'travel']), pick([1, 2, 4])];
  const [first, each] = pick([
    [0, rows],
    [y, height],
    [y, height],
  ] as const);
  return (canvas: Canvas, t: number) => {
    const turn = Math.floor(t / period);
    canvas.fill('#101828');
    if (move === 'blink' && turn % 2) return;
    canvas.rect(0, wrap(first + (move === 'travel' ? turn : 0), rows), columns, each, color);
  };
}

function themeOf(seed: number): Scenery {
  const chance = dice(seed);
  const strength = chance.pick([0.55, 0.55, 1, 0.3]);
  const lights = upTo(1 + chance.below(2)).map(() => lightsOf(chance));
  const paintBackground = chance.below(3) === 0 ? undefined : backgroundOf(chance);
  const empty = bitmap(columns, rows);
  const background = (t: number) => paintBackground && drawn((canvas) => paintBackground(canvas, t));
  const decorate = (t: number, content: Bitmap = empty) =>
    drawn((canvas) => {
      for (const light of lights) light(canvas, t, maskOf(content));
    });
  const paint = (t: number) => {
    const [behind, decoration] = [background(t), decorate(t)];
    return {
      behind: compose({ content: empty, strength, background: behind }),
      dressed: compose({ content: empty, strength, background: behind, decoration }),
      bare: compose({ content: empty, strength: 0, decoration }),
    };
  };
  return { strength, background, decorate, paint };
}

function pageOf(seed: number): Bitmap {
  const { below, pick } = dice(seed);
  return drawn((canvas) => {
    for (const _ of upTo(1 + below(4))) {
      const [x, y, color] = [below(columns), below(rows), pick(colors)];
      pick<() => void>([
        () =>
          void canvas.text(pick(['12:45', 'SETTLED', 'Hi.', '-7°']), x, y, { font: pick(fontNames), color }),
        () => void canvas.rect(x, y, 1 + below(50), 1 + below(20), color),
      ])();
    }
  });
}

function isKept(scenery: Scenery): boolean {
  const steps = fits(scenery);
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

function strangePages(scenery: Scenery, pages: readonly Bitmap[]): readonly string[] {
  const sights = seconds.map((moment) => {
    const t = firstSecond + moment;
    return { t, background: scenery.background(t), frame: frameOf(scenery.paint(t)) };
  });
  return pages.flatMap((content, index) => {
    const added = addedBy(content, scenery, firstSecond);
    return [scenery.strength, 0].flatMap((strength) => {
      const plain = plainPage({ content, background: sights[0]?.background, decoration: added, strength });
      const worn = wornBy(plain, strength === 0);
      return sights.flatMap(({ t, background, frame }) => {
        const live = compose({ content, strength, background, decoration: scenery.decorate(t, content) });
        const isLike = looksLike(words(live), worn(frame));
        return isLike ? [] : [`page ${index} at ${t} with strength ${strength}`];
      });
    });
  });
}

it('themes made up at random look on every page as the server draws them, if a wall may keep them', () => {
  const pages = upTo(20).map(pageOf);
  const kept = upTo(40).filter((seed) => isKept(themeOf(seed)));
  const strange = kept.flatMap((seed) =>
    strangePages(themeOf(seed), pages).map((where) => `theme ${seed}, ${where}`),
  );
  expect(strange).toEqual([]);
  expect(kept.length).toBeGreaterThan(5);
}, 120_000);
