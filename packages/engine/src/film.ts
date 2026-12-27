import { createHash } from 'node:crypto';
import { type Bitmap, bitmap, Canvas, toRgb565 } from '@flightdeck/canvas';
import { compose, isNear, type Layers, maskOf } from './compositor.ts';

export const filmRate = 12;
export const filmFrames = 30 * filmRate;
export const filmRoom = 764 * 1024;

const version = 1;
const seam = filmRate;
const loose = 0x20;
const [columns, rows] = [128, 64];
const dots = columns * rows;
const tooBig = `is too big to keep on a wall.`;
const minutes = Array.from({ length: 60 }, (_, minute) => minute);
const moments = [0, 0.1, 0.35, 0.8, 1.7, 3.1, 4.9, 7.3, 10.6, 14.2, 19.4, 24.7, 29.9];

export const firstSecond = 10;

export type Wears = 'none' | 'theme' | 'decoration';

export interface Film {
  readonly id: string;
  readonly sha256: string;
  readonly body: Uint8Array;
}

export interface Scenery {
  readonly background: (t: number) => Bitmap | undefined;
  readonly paint: (t: number, minute?: number) => Sight;
  readonly decorate: (t: number, content?: Bitmap, minute?: number) => Bitmap | undefined;
}

export interface Sight {
  readonly behind: Bitmap;
  readonly dressed: Bitmap;
  readonly bare: Bitmap;
}

type Values = Uint8Array | Uint8ClampedArray;
type Frame = Readonly<Record<keyof Sight, Uint16Array>>;

const words = (picture: Bitmap): Uint16Array => new Uint16Array(toRgb565(picture).buffer);

const frameOf = ({ behind, dressed, bare }: Sight): Frame => ({
  behind: words(behind),
  dressed: words(dressed),
  bare: words(bare),
});

const same = (one: Values, two: Values): boolean =>
  one.length === two.length && Array.prototype.every.call(one, (value, index) => value === two[index]);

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
    if (isContent) page[dot] = value & ~loose || 1;
    else page[dot] = isAdded ? value | loose : 0;
  });
  return new Uint8Array(page.buffer);
}

function lettering(): Bitmap {
  const canvas = new Canvas(columns, rows);
  canvas.text('12:45', 64, 12, { font: '3xl', color: 'white', align: 'center' });
  canvas.text('SETTLED', 64, 46, { font: 'md', color: 'white', align: 'center' });
  return canvas.bitmap;
}

function lettersEverywhere(): Bitmap {
  const canvas = new Canvas(columns, rows);
  for (let y = 1; y < rows; y += 3) for (let x = 1; x < columns; x += 3) canvas.pixel(x, y, 'white');
  return canvas.bitmap;
}

function* differs(count: number, look: (index: number) => Values): Generator<undefined, boolean> {
  const first = look(0);
  yield;
  for (let index = 1; index < count; index += 1) {
    const isSame = same(first, look(index));
    yield;
    if (!isSame) return true;
  }
  return false;
}

function* trouble(scenery: Scenery): Generator<undefined, string | undefined> {
  const [letters, everywhere] = [lettering(), lettersEverywhere()];
  const onLetters = (t: number, minute?: number, page = letters) =>
    addedBy(page, scenery, t, minute)?.pixels ?? new Uint8Array();
  for (const [t, some] of [
    [firstSecond + 1.5, minutes],
    [firstSecond + 17.25, minutes.filter((minute) => minute % 7 === 0)],
  ] as const) {
    const looks = [
      (index: number) => scenery.paint(t, some[index]).dressed.pixels,
      (index: number) => onLetters(t, some[index]),
    ];
    for (const look of looks) if (yield* differs(some.length, look)) return 'changes with the minute.';
  }
  for (const page of [letters, everywhere]) {
    const look = (index: number) => onLetters(firstSecond + (moments[index] ?? 0), undefined, page);
    if (yield* differs(moments.length, look)) return 'moves around the letters of a page.';
  }
  return undefined;
}

function commonest(values: Uint16Array): number {
  const seen = new Map<number, number>();
  let best = values[0] ?? 0;
  for (const value of values) {
    const count = (seen.get(value) ?? 0) + 1;
    seen.set(value, count);
    if (count > (seen.get(best) ?? 0)) best = value;
  }
  return best;
}

const turnOf = (dot: number) => (Math.imul(dot + 1, 2_654_435_761) >>> 16) % seam;

function* framesOf(scenery: Scenery): Generator<undefined, Frame[]> {
  const frames: Frame[] = [];
  for (let index = 0; index < filmFrames; index += 1) {
    const t = firstSecond + index / filmRate;
    const frame = frameOf(scenery.paint(t));
    const step = index - (filmFrames - seam);
    if (step >= 0) {
      yield;
      const before = frameOf(scenery.paint(t - filmFrames / filmRate));
      for (let dot = 0; dot < dots; dot += 1) {
        if (turnOf(dot) > step) continue;
        for (const layer of ['behind', 'dressed', 'bare'] as const)
          frame[layer][dot] = before[layer][dot] ?? 0;
      }
    }
    frames.push(frame);
    yield;
  }
  return frames;
}

function* stillOf(frames: readonly Frame[]): Generator<undefined, Uint16Array> {
  const still = new Uint16Array(dots);
  const values = new Uint16Array(frames.length);
  for (let dot = 0; dot < dots; dot += 1) {
    frames.forEach(({ behind }, index) => {
      values[index] = behind[dot] ?? 0;
    });
    still[dot] = values.every((value) => value === values[0]) ? (values[0] ?? 0) : commonest(values);
    if (dot % columns === columns - 1) yield;
  }
  return still;
}

function packFrame({ behind, dressed, bare }: Frame, still: Uint16Array): number[] {
  const packed: number[] = [];
  for (let row = 0; row < rows; row += 1) {
    const [back, front, dim]: [number[], number[], number[]] = [[], [], []];
    for (let column = 0; column < columns; column += 1) {
      const dot = row * columns + column;
      const [under, over, alone] = [behind[dot] ?? 0, dressed[dot] ?? 0, bare[dot] ?? 0];
      if (under !== still[dot]) back.push(column, under & 255, under >> 8);
      if (over !== under) front.push(column, over & 255, over >> 8);
      if (alone !== (over === under ? 0 : over)) dim.push(column, alone & 255, alone >> 8);
    }
    const parts = [back, front, dim];
    if (parts.some(({ length }) => length > 0))
      packed.push(row, ...parts.map(({ length }) => length / 3), ...parts.flat());
  }
  return packed;
}

export function* makeFilm(scenery: Scenery): Generator<undefined, Film | string> {
  const reason = yield* trouble(scenery);
  if (reason !== undefined) return reason;
  const frames = yield* framesOf(scenery);
  const still = yield* stillOf(frames);
  const head = Buffer.alloc(4 + dots * 2 + (frames.length + 1) * 4);
  head.writeUInt8(version, 0);
  head.writeUInt8(filmRate, 1);
  head.writeUInt16LE(frames.length, 2);
  still.forEach((value, dot) => head.writeUInt16LE(value, 4 + dot * 2));
  const packed: Buffer[] = [];
  let size = 0;
  for (const [index, frame] of frames.entries()) {
    const bytes = Buffer.from(packFrame(frame, still));
    packed.push(bytes);
    size += bytes.length;
    head.writeUInt32LE(size, 4 + dots * 2 + (index + 1) * 4);
    if (head.length + size > filmRoom) return tooBig;
    yield;
  }
  const body = Buffer.concat([head, ...packed]);
  const sha256 = createHash('sha256').update(body).digest('hex');
  return { id: sha256.slice(0, 8), sha256, body };
}
