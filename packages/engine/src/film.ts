import { createHash } from 'node:crypto';
import type { Bitmap } from '@flightdeck/canvas';
import {
  addedBy,
  columns,
  firstSecond,
  fits,
  type Frame,
  frameOf,
  lettering,
  rows,
  type Scenery,
} from './worn.ts';

export const filmRate = 12;
export const filmFrames = 30 * filmRate;
export const filmRoom = 764 * 1024;

const version = 1;
const seam = filmRate;
const dots = columns * rows;
const tooBig = `is too big to keep on a wall.`;
const minutes = Array.from({ length: 60 }, (_, minute) => {
  const [second, tenth] = [(minute * 37) % 60, (minute * 7) % 10];
  return minute + (second + tenth / 10) / 60;
});

export type Wears = 'none' | 'theme' | 'decoration';

export interface Film {
  readonly id: string;
  readonly sha256: string;
  readonly body: Uint8Array;
}

type Look = readonly (Bitmap | undefined)[];
const isSameLook = (one: Look, two: Look): boolean =>
  one.every((picture, index) => {
    const other = two[index]?.pixels;
    return picture ? picture.pixels.every((value, at) => value === other?.[at]) : !other;
  });

function* differs(count: number, look: (index: number) => Look): Generator<undefined, boolean> {
  const first = look(0);
  yield;
  for (let index = 1; index < count; index += 1) {
    const isSame = isSameLook(first, look(index));
    yield;
    if (!isSame) return true;
  }
  return false;
}

function* trouble(scenery: Scenery): Generator<undefined, string | undefined> {
  const page = lettering();
  for (const [t, some] of [
    [firstSecond + 1.5, minutes],
    [firstSecond + 17.25, minutes.filter((_, minute) => minute % 7 === 0)],
  ] as const) {
    const looks = [
      (index: number) => {
        const { behind, dressed, bare } = scenery.paint(t, some[index]);
        return [behind, dressed, bare];
      },
      (index: number) => [addedBy(page, scenery, t, some[index])],
    ];
    for (const look of looks) if (yield* differs(some.length, look)) return 'changes within the hour.';
  }
  if (!(yield* fits(scenery))) return 'would look different around the letters of a page.';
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
