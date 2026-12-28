import type { Film, WallCard, Wears } from '@flightdeck/engine';
import { type Rgb, weatherLooks } from '@flightdeck/sdk';

export const [columns, rows] = [128, 64];
const rowBytes = columns * 2;
export const pictureBytes = rows * rowBytes;

function message(letter: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(3);
  head.write(letter, 0, 'latin1');
  head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function pictureMessage(before: Uint8Array | undefined, after: Uint8Array): Buffer | undefined {
  if (after.length !== pictureBytes) throw new Error(`A picture has ${pictureBytes} bytes.`);
  const changed: Uint8Array[] = [];
  let mask = 0n;
  for (let row = 0; row < rows; row += 1) {
    const line = after.subarray(row * rowBytes, (row + 1) * rowBytes);
    if (before && Buffer.compare(before.subarray(row * rowBytes, (row + 1) * rowBytes), line) === 0) continue;
    mask |= 1n << BigInt(row);
    changed.push(line);
  }
  if (changed.length === 0) return undefined;
  const head = Buffer.alloc(8);
  head.writeBigUInt64LE(mask);
  return message('F', Buffer.concat([head, ...changed]));
}

export function timeMessage(now: number, timezone: string): Buffer {
  const when = Temporal.Instant.fromEpochMilliseconds(Math.floor(now)).toZonedDateTimeISO(timezone);
  const body = Buffer.alloc(8);
  body.writeUInt32LE(Math.floor(now / 1000), 0);
  body.writeInt32LE(Math.round(when.offsetNanoseconds / 1e9), 4);
  return message('T', body);
}

export const lightMessage = (percent: number): Buffer =>
  message('L', Uint8Array.of(Math.min(100, Math.max(0, Math.round(percent)))));

const cardVersion = 1;
const cardKinds = { clock: 1, weather: 2 } as const;

const bits = (...flags: readonly boolean[]) =>
  flags.reduce((sum, flag, index) => sum | (flag ? 1 << index : 0), 0);

const rgb565 = ([red, green, blue]: Rgb) => ((red & 0xf8) << 8) | ((green & 0xfc) << 3) | (blue >> 3);

function cardBody(card: WallCard['card']): Buffer {
  if (card.kind === 'clock') {
    return Buffer.from([bits(card.hour12, card.seconds)]);
  }
  const { feels, high, low } = card;
  const body = Buffer.alloc(10);
  body.writeUInt8(weatherLooks.indexOf(card.look), 0);
  body.writeUInt8(bits(feels !== null, high !== null && low !== null), 1);
  [card.temperature, feels, high, low].forEach((degrees, index) =>
    body.writeInt16LE(degrees ?? 0, 2 + index * 2),
  );
  return body;
}

export function cardMessage({ card, palette }: WallCard): Buffer {
  const head = Buffer.alloc(14);
  head.writeUInt8(cardVersion, 0);
  head.writeUInt8(cardKinds[card.kind], 1);
  head.writeUInt32LE(Math.floor(card.until / 1000), 2);
  [palette.text, palette.accent, palette.second, palette.soft].forEach((color, index) =>
    head.writeUInt16LE(rgb565(color), 6 + index * 2),
  );
  const labels = card.kind === 'clock' ? [card.weekday, card.date] : [card.words, card.wind];
  const texts = Buffer.from(labels.map((label) => `${label}\0`).join(''), 'latin1');
  return message('P', Buffer.concat([head, cardBody(card), texts]));
}

export function filmMessage({ sha256, body }: Film): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return message('N', Buffer.concat([Buffer.from(sha256, 'hex'), size]));
}

export const pieceBytes = 2048;

export function pieceMessage(film: string, from: number, body: Uint8Array): Buffer {
  const start = Buffer.alloc(4);
  start.writeUInt32LE(from);
  return message(
    'G',
    Buffer.concat([Buffer.from(film, 'hex'), start, body.subarray(from, from + pieceBytes)]),
  );
}

export const dressMessage = (film: Film | undefined, wears: Wears): Buffer =>
  message(
    'D',
    film && wears !== 'none'
      ? Buffer.concat([Buffer.from(film.id, 'hex'), Buffer.from([bits(wears === 'decoration')])])
      : Buffer.alloc(5),
  );

export interface FirmwareOffer {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export const offerMessage = (offer: FirmwareOffer): Buffer => message('U', offerText(offer));

const longestRun = 64;
const [keepRun, plainRun, sameRun] = [0x00, 0x40, 0x80];

function packRow(before: Uint8Array | undefined, after: Uint8Array, out: number[]): void {
  const dot = (row: Uint8Array, at: number) => (row[at * 2] ?? 0) | ((row[at * 2 + 1] ?? 0) << 8);
  let plainFrom = 0;
  let plain = 0;
  const endPlain = () => {
    if (plain === 0) return;
    out.push(plainRun | (plain - 1), ...after.subarray(plainFrom * 2, (plainFrom + plain) * 2));
    plain = 0;
  };
  for (let at = 0; at < columns;) {
    const room = Math.min(longestRun, columns - at);
    let kept = 0;
    while (before && kept < room && dot(before, at + kept) === dot(after, at + kept)) kept += 1;
    let same = 1;
    while (same < room && dot(after, at + same) === dot(after, at)) same += 1;
    if (kept >= (plain > 0 ? 2 : 1)) {
      endPlain();
      out.push(keepRun | (kept - 1));
      at += kept;
    } else if (same >= (plain > 0 ? 3 : 2)) {
      endPlain();
      out.push(sameRun | (same - 1), after[at * 2] ?? 0, after[at * 2 + 1] ?? 0);
      at += same;
    } else {
      if (plain === 0) plainFrom = at;
      plain += 1;
      at += 1;
      if (plain === longestRun) endPlain();
    }
  }
  endPlain();
}

export function packedPictureMessage(before: Uint8Array | undefined, after: Uint8Array): Buffer | undefined {
  if (after.length !== pictureBytes) throw new Error(`A picture has ${pictureBytes} bytes.`);
  const packed: number[] = [];
  let mask = 0n;
  for (let row = 0; row < rows; row += 1) {
    const line = after.subarray(row * rowBytes, (row + 1) * rowBytes);
    const old = before?.subarray(row * rowBytes, (row + 1) * rowBytes);
    if (old && Buffer.compare(old, line) === 0) continue;
    mask |= 1n << BigInt(row);
    packRow(old, line, packed);
  }
  if (mask === 0n) return undefined;
  const head = Buffer.alloc(8);
  head.writeBigUInt64LE(mask);
  return message('R', Buffer.concat([head, Uint8Array.from(packed)]));
}

export function smallestPictureMessage(
  before: Uint8Array | undefined,
  after: Uint8Array,
): Buffer | undefined {
  const plain = pictureMessage(before, after);
  const packed = packedPictureMessage(before, after);
  if (!plain || !packed) return plain;
  return packed.length < plain.length ? packed : plain;
}

export interface ClockStyle {
  readonly hour24: boolean;
  readonly dayFirst: boolean;
}

export const styleMessage = ({ hour24, dayFirst }: ClockStyle, pending: boolean): Buffer =>
  message('C', Uint8Array.of((hour24 ? 1 : 0) | (dayFirst ? 2 : 0) | (pending ? 4 : 0)));

const mostFade = 100;

export const fadeMessage = (seconds: number): Buffer =>
  message('V', Buffer.from([Math.min(mostFade, Math.max(1, Math.round(seconds * 100)))]));

export const proofMessage = (proof: Uint8Array): Buffer => message('A', proof);

export const tagMessage = (tag: Uint8Array): Buffer => message('M', tag);

export const keyMessage = (key: Uint8Array): Buffer => message('K', key);

export const sealedMessage = (sealed: Uint8Array): Buffer => message('S', sealed);

export const offerText = ({ version, sha256, size }: FirmwareOffer): Buffer =>
  Buffer.from(`${version} ${sha256} ${size}`, 'latin1');
