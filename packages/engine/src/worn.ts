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
const [step, steps] = [2, 8];
const mostOff = (columns * rows) / 200;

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

export function undressed(
  content: Bitmap,
  scenery: Scenery,
  background = scenery.background(firstSecond),
): Uint8Array {
  const { strength } = scenery;
  const decoration = addedBy(content, scenery, firstSecond);
  return plainPage({ content, background, decoration, strength });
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

export function asWorn(page: Uint8Array, { behind, dressed }: Frame): Uint16Array {
  const own = new Uint16Array(page.slice().buffer);
  const letters: Mask = {
    width: columns,
    height: rows,
    has: (x, y) => {
      const color = x >= 0 && y >= 0 && x < columns && y < rows ? (own[y * columns + x] ?? 0) : 0;
      return color !== 0 && (color & loose) === 0;
    },
  };
  return own.map((color, dot) => {
    if (color !== 0) return color === black ? 0 : color;
    const isBeside = isNear(letters, dot % columns, Math.floor(dot / columns));
    return isBeside ? shaded(behind[dot] ?? 0) : (dressed[dot] ?? 0);
  });
}

export function looksLike(one: Uint16Array, two: Uint16Array): boolean {
  let off = 0;
  for (let dot = 0; dot < one.length; dot += 1) {
    if (one[dot] === two[dot]) continue;
    const [red, green, blue] = channels(one[dot] ?? 0);
    const [red2, green2, blue2] = channels(two[dot] ?? 0);
    const gap = Math.max(Math.abs(red - red2) * 2, Math.abs(green - green2), Math.abs(blue - blue2) * 2);
    if (gap > steps) return false;
    if (gap > step) off += 1;
  }
  return off <= mostOff;
}

const drawn = (paint: (canvas: Canvas) => void): Bitmap => {
  const canvas = new Canvas(columns, rows);
  paint(canvas);
  return canvas.bitmap;
};

const dotsEvery = (gap: number, from: number): Bitmap =>
  drawn((canvas) => {
    for (let y = from; y < rows; y += gap)
      for (let x = from; x < columns; x += gap) canvas.pixel(x, y, 'white');
  });

export const lettering = (): Bitmap =>
  drawn((canvas) => {
    canvas.text('12:45', 64, 12, { font: '3xl', color: 'white', align: 'center' });
    canvas.text('SETTLED', 64, 46, { font: 'md', color: 'white', align: 'center' });
  });

const faintLetters = (): Bitmap =>
  drawn((canvas) => {
    for (let y = 0; y < rows; y += 8)
      canvas.text('FAINTLETTERSEVERYWHERE', 64, y, {
        font: 'sm',
        color: 'white',
        align: 'center',
        alpha: 0.4,
      });
  });

export const testPages = (): readonly Bitmap[] => [
  lettering(),
  faintLetters(),
  ...[0, 1, 2].map((from) => dotsEvery(3, from)),
  ...[0, 2, 4].map((from) => dotsEvery(5, from)),
];

export function* fits(scenery: Scenery): Generator<undefined, boolean> {
  const { strength } = scenery;
  const sights: (readonly [t: number, background: Bitmap | undefined, frame: Frame])[] = [];
  for (const moment of moments) {
    const t = firstSecond + moment;
    const background = scenery.background(t);
    yield;
    sights.push([t, background, frameOf(scenery.paint(t))]);
    yield;
  }
  for (const content of testPages()) {
    const page = undressed(content, scenery);
    yield;
    for (const [t, background, frame] of sights) {
      const decoration = scenery.decorate(t, content);
      const isLike = looksLike(
        words(compose({ content, strength, background, decoration })),
        asWorn(page, frame),
      );
      yield;
      if (!isLike) return false;
    }
  }
  return true;
}
