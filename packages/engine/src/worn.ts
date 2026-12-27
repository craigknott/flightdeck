import { type Bitmap, bitmap, Canvas, toRgb565 } from '@flightdeck/canvas';
import type { Mask } from '@flightdeck/sdk';
import { compose, isNear, type Layers, maskOf } from './compositor.ts';

export interface Scenery {
  readonly strength: number;
  readonly background: (t: number) => Bitmap | undefined;
  readonly paint: (t: number, minute?: number) => Sight;
  readonly decorate: (t: number, content?: Bitmap, minute?: number) => Bitmap | undefined;
}

export interface Sight {
  readonly behind: Bitmap;
  readonly dressed: Bitmap;
  readonly bare: Bitmap;
}

export type Frame = Readonly<Record<keyof Sight, Uint16Array>>;

export const firstSecond = 10;
export const [columns, rows] = [128, 64];
const moments = [0, 0.1, 0.35, 0.8, 1.7, 3.1, 4.9, 7.3, 10.6, 14.2, 19.4, 24.7, 29.9];

const loose = 0x20;
const black = 1;
const mostOff = (columns * rows) / 200;
const apart = 5;
const seenChange = [8, 4, 8] as const;

export const words = (picture: Bitmap): Uint16Array => new Uint16Array(toRgb565(picture).buffer);

export const frameOf = ({ behind, dressed, bare }: Sight): Frame => ({
  behind: words(behind),
  dressed: words(dressed),
  bare: words(bare),
});

export function addedBy(content: Bitmap, scenery: Scenery, t: number, minute?: number): Bitmap | undefined {
  const [with_, without] = [scenery.decorate(t, content, minute), scenery.decorate(t, undefined, minute)];
  if (!with_ || !without) return undefined;
  const mask = maskOf(content);
  const added = bitmap(content.width, content.height);
  let count = 0;
  for (let dot = 0; dot < content.width * content.height; dot += 1) {
    const at = dot * 4;
    const color = with_.pixels.subarray(at, at + 4);
    const [x, y] = [dot % content.width, Math.floor(dot / content.width)];
    if ((color[3] ?? 0) === 0 || mask.has(x, y)) continue;
    const isInFilm = color.every((value, channel) => value === without.pixels[at + channel]);
    if (isInFilm && !isNear(mask, x, y)) continue;
    added.pixels.set(color, at);
    count += 1;
  }
  return count > 0 ? added : undefined;
}

export function plainPage(layers: Layers): Uint8Array {
  const { content, decoration } = layers;
  const mask = maskOf(content);
  const page = words(compose(layers));
  page.forEach((value, dot) => {
    const isContent = mask.has(dot % content.width, Math.floor(dot / content.width));
    const isAdded = !isContent && (decoration?.pixels[dot * 4 + 3] ?? 0) > 0;
    if (isContent) page[dot] = value & ~loose || black;
    else page[dot] = isAdded ? value | loose : 0;
  });
  return new Uint8Array(page.buffer);
}

const channels = (color: number) => [color >> 11, (color >> 5) & 63, color & 31] as const;

function shaded(color: number): number {
  const [red, green, blue] = channels(color);
  const dim = (value: number) => (value * 31) >> 8;
  const [r, g, b] = [(red << 3) | (red >> 2), (green << 2) | (green >> 4), (blue << 3) | (blue >> 2)].map(
    dim,
  );
  return (((r ?? 0) >> 3) << 11) | (((g ?? 0) >> 2) << 5) | ((b ?? 0) >> 3);
}

export function wornBy(page: Uint8Array, isDim: boolean): (frame: Frame) => Uint16Array {
  const own = new Uint16Array(page.slice().buffer);
  const letters: Mask = {
    width: columns,
    height: rows,
    has: (x, y) => {
      const color = x >= 0 && y >= 0 && x < columns && y < rows ? (own[y * columns + x] ?? 0) : 0;
      return color !== 0 && (color & loose) === 0;
    },
  };
  const beside = own.map((_, dot) => Number(isNear(letters, dot % columns, Math.floor(dot / columns))));
  return ({ behind, dressed, bare }) =>
    own.map((color, dot) => {
      if (color !== 0) return color === black ? 0 : color;
      if (isDim) return beside[dot] ? 0 : (bare[dot] ?? 0);
      return beside[dot] ? shaded(behind[dot] ?? 0) : (dressed[dot] ?? 0);
    });
}

export function looksLike(one: Uint16Array, two: Uint16Array): boolean {
  return one.every((color, dot) => {
    if (color === two[dot]) return true;
    const [red, green, blue] = channels(color);
    const [red2, green2, blue2] = channels(two[dot] ?? 0);
    return Math.abs(red - red2) <= 1 && Math.abs(green - green2) <= 2 && Math.abs(blue - blue2) <= 1;
  });
}

function shinesThrough(one: Bitmap, two: Bitmap): boolean {
  let changed = 0;
  for (let at = 0; at < one.pixels.length; at += 4) {
    const isSeen = seenChange.some(
      (least, way) => Math.abs((one.pixels[at + way] ?? 0) - (two.pixels[at + way] ?? 0)) >= least,
    );
    if (isSeen) changed += 1;
  }
  return changed > mostOff;
}

const drawn = (paint: (canvas: Canvas) => void): Bitmap => {
  const canvas = new Canvas(columns, rows);
  paint(canvas);
  return canvas.bitmap;
};

export const lettering = (): Bitmap =>
  drawn((canvas) => {
    canvas.text('12:45', 64, 12, { font: '3xl', color: 'white', align: 'center' });
    canvas.text('SETTLED', 64, 46, { font: 'md', color: 'white', align: 'center' });
  });

const veil = (): Bitmap => drawn((canvas) => void canvas.rect(0, 0, columns, rows, 'white', { alpha: 0.11 }));

const dotsFrom = (left: number, top: number): Bitmap =>
  drawn((canvas) => {
    for (let y = top; y < rows; y += apart)
      for (let x = left; x < columns; x += apart) canvas.pixel(x, y, 'white');
  });

const shifts = Array.from({ length: apart }, (_, shift) => shift);

export const testPages = (): readonly Bitmap[] => [
  lettering(),
  ...shifts.flatMap((top) => shifts.map((left) => dotsFrom(left, top))),
];

export function* fits(scenery: Scenery): Generator<undefined, boolean> {
  const { strength: light } = scenery;
  const sights: (readonly [t: number, background: Bitmap | undefined, frame: Frame])[] = [];
  const content = veil();
  let first: Bitmap | undefined;
  for (const moment of moments) {
    const t = firstSecond + moment;
    const background = scenery.background(t);
    const seen = compose({ content, strength: light, background });
    first ??= seen;
    if (shinesThrough(first, seen)) return false;
    yield;
    sights.push([t, background, frameOf(scenery.paint(t))]);
    yield;
  }
  const displays = [
    { strength: light, isDim: false },
    { strength: 0, isDim: true },
  ];
  for (const content of testPages()) {
    const added = addedBy(content, scenery, firstSecond);
    const looks = displays.map(({ strength, isDim }) => {
      const page = plainPage({ content, background: sights[0]?.[1], decoration: added, strength });
      return { strength, worn: wornBy(page, isDim) };
    });
    yield;
    for (const [t, background, frame] of sights) {
      const decoration = scenery.decorate(t, content);
      const isLike = looks.every(({ strength, worn }) => {
        const live = words(compose({ content, strength, background, decoration }));
        return looksLike(live, worn(frame));
      });
      yield;
      if (!isLike) return false;
    }
  }
  return true;
}
