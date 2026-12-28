import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FirmwareStore,
  maxFirmwareOfferBytes,
  minFirmwareOfferBytes,
} from '../../packages/server/src/firmware.ts';
import { PictureLink, taggedPipe } from '../../packages/server/src/link.ts';
import { seal, sessionKeys, streamTag } from '../../packages/server/src/wall-auth.ts';
import {
  cardMessage,
  fadeMessage,
  filmMessage,
  keyMessage,
  lightMessage,
  offerMessage,
  offerText,
  packedPictureMessage,
  pieceMessage,
  pictureBytes,
  pictureMessage,
  proofMessage,
  sealedMessage,
  smallestPictureMessage,
  styleMessage,
  tagMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard } from '../../packages/server/test/support/wall.ts';
import { buildLegacyPictureReader, buildPictureReader } from './build.ts';
import { runWith } from './run.ts';

let folder = '';
const programs = { current: '', legacy: '' };
type Program = keyof typeof programs;
const both: Program[] = ['legacy', 'current'];

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-'));
  programs.current = buildPictureReader(folder);
  programs.legacy = buildLegacyPictureReader(folder);
}, 120_000);
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

interface Told {
  sessions: number;
  broken: number;
  pictures: number;
  epoch: number;
  zone: number;
  light: number;
  offer: boolean;
  version: string;
  sha: string;
  size: number;
  style?: number;
  keys?: number;
  forgets?: number;
  offers?: number;
  proven?: number;
  key?: string;
  each?: number[];
  shaOps?: number;
  wants?: number;
  fades?: number[];
  pieces?: string[];
}

interface Locked {
  readonly proof: Uint8Array;
  readonly session: Uint8Array;
}

let runs = 0;

function readByTheWall(
  sessions: Buffer[],
  seed: number,
  program: Program = 'current',
  locked?: Locked,
  shaFailAt?: number,
  asks?: string,
): { told: Told; shown: Buffer[] } {
  runs += 1;
  const out = join(folder, `shown-${runs}.raw`);
  const input = sessions.flatMap((session) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(session.length);
    return [size, session];
  });
  const keys = locked
    ? [locked.proof, locked.session].map((bytes) => Buffer.from(bytes).toString('hex'))
    : [];
  const env = {
    ...(shaFailAt !== undefined && { SHA_FAIL_AT: String(shaFailAt) }),
    ...(asks !== undefined && { ASKS: asks }),
  };
  const text = runWith(Buffer.concat(input), programs[program], [out, String(seed), ...keys], env).toString();
  const raw = readFileSync(out);
  rmSync(out);
  const shown = Array.from({ length: raw.length / pictureBytes }, (_, index) =>
    Buffer.from(raw.subarray(index * pictureBytes, (index + 1) * pictureBytes)),
  );
  return { told: JSON.parse(text) as Told, shown };
}

function readRangeByTheWall(
  sessions: Buffer[],
  seed: number,
  locked: Locked,
  start: number,
  end: number,
): { tolds: Told[]; shown: Buffer[] } {
  runs += 1;
  const out = join(folder, `shown-${runs}.raw`);
  const input = sessions.flatMap((session) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(session.length);
    return [size, session];
  });
  const keys = [locked.proof, locked.session].map((bytes) => Buffer.from(bytes).toString('hex'));
  const env = { SHA_FAIL_RANGE: `${start}:${end}` };
  const text = runWith(Buffer.concat(input), programs.current, [out, String(seed), ...keys], env).toString();
  const raw = readFileSync(out);
  rmSync(out);
  const shown = Array.from({ length: raw.length / pictureBytes }, (_, index) =>
    Buffer.from(raw.subarray(index * pictureBytes, (index + 1) * pictureBytes)),
  );
  const tolds = text
    .trimEnd()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Told);
  return { tolds, shown };
}

function raw(letter: string, body: Uint8Array | readonly number[]): Buffer {
  const head = Buffer.alloc(3);
  head.write(letter, 0, 'latin1');
  head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, Uint8Array.from(body)]);
}

function randomNumbers(seed: number) {
  let state = seed + 1;
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

function changedPictures(seed: number, count: number): Buffer[] {
  const random = randomNumbers(seed);
  const picture = Buffer.from(Array.from({ length: pictureBytes }, () => random(256)));
  const pictures = [Buffer.from(picture)];
  while (pictures.length < count) {
    if (pictures.length % 4 === 3) {
      pictures.at(random(pictures.length - 1))?.copy(picture);
      pictures.push(Buffer.from(picture));
      continue;
    }
    const rows = [1, 1, 5, 64][random(4)] ?? 1;
    for (let change = 0; change < rows; change += 1) {
      const at = random(64) * 256 + random(256);
      picture.writeUInt8(picture.readUInt8(at) ^ (1 + random(255)), at);
    }
    pictures.push(Buffer.from(picture));
  }
  return pictures;
}

function drawnPictures(seed: number, count: number): Buffer[] {
  const random = randomNumbers(seed);
  const picture = Buffer.alloc(pictureBytes);
  const pictures: Buffer[] = [];
  while (pictures.length < count) {
    for (let box = 0; box < 1 + random(4); box += 1) {
      const [left, top] = [random(128), random(64)];
      const [wide, high] = [1 + random(128 - left), 1 + random(Math.min(12, 64 - top))];
      const color = random(4) === 0 ? 0 : random(65_536);
      for (let y = top; y < top + high; y += 1) {
        for (let x = left; x < left + wide; x += 1) picture.writeUInt16LE(color, (y * 128 + x) * 2);
      }
    }
    for (let dot = 0; dot < random(40); dot += 1) picture.writeUInt16LE(random(65_536), random(8192) * 2);
    pictures.push(Buffer.from(picture));
  }
  return pictures;
}

function streamOf(
  pictures: readonly Uint8Array[],
  between: (index: number, link: PictureLink) => void,
  packed = false,
  session?: Uint8Array,
) {
  const parts: Buffer[] = [];
  const pipe = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
  const link = new PictureLink(session ? taggedPipe(pipe, session) : pipe, { gap: 0, packed });
  pictures.forEach((picture, index) => {
    between(index, link);
    link.show(picture);
  });
  link.end();
  return Buffer.concat(parts);
}

const seeds = Array.from({ length: 12 }, (_, seed) => seed);
const cases = both.flatMap((program) => seeds.map((seed) => [program, seed] as const));

describe("the wall's own program", () => {
  it.each(cases)(
    'shows every picture that the server sends, however the network cuts the stream (%s, seed %i)',
    (program, seed) => {
      const pictures = changedPictures(seed, 25);
      const now = Date.parse('2026-12-25T18:00:00Z');
      const stream = streamOf(pictures, (index, link) => {
        if (index % 3 === 0) link.tell('light', lightMessage(index * 4));
        if (index % 4 === 0) link.tell('time', timeMessage(now + index * 1000, 'America/Chicago'));
      });
      const { told, shown } = readByTheWall([stream], seed, program);
      expect(told).toMatchObject({
        broken: 0,
        pictures: 25,
        epoch: now / 1000 + 24,
        zone: -21_600,
        light: 96,
      });
      expect(shown).toHaveLength(pictures.length);
      expect(shown.every((picture, index) => picture.equals(pictures[index] ?? Buffer.alloc(0)))).toBe(true);
    },
  );

  it.each(cases)(
    'shows whole pictures again after a connection that broke in the middle of a row (%s, seed %i)',
    (program, seed) => {
      const quiet = () => undefined;
      const before = streamOf(changedPictures(seed, 6), quiet);
      const cut = before.subarray(0, 1 + (randomNumbers(seed + 99)(before.length - 2) || 1));
      const pictures = changedPictures(seed + 1000, 6);
      const { told, shown } = readByTheWall([cut, streamOf(pictures, quiet)], seed, program);
      expect(told).toMatchObject({ sessions: 2, broken: 0 });
      const after = shown.slice(-pictures.length);
      expect(after.every((picture, index) => picture.equals(pictures[index] ?? Buffer.alloc(0)))).toBe(true);
    },
  );

  it.each(both)('understands an offer of new firmware (%s)', (program) => {
    const offer = { version: '0.2.0', sha256: 'ab'.repeat(32), size: 987_654 };
    const { told } = readByTheWall([offerMessage(offer)], 1, program);
    expect(told).toMatchObject({ offer: true, version: '0.2.0', sha: offer.sha256, size: 987_654 });
  });

  it.each(both)('matches FirmwareStore boundaries against the wall readOffer parser (%s)', (program) => {
    const fwDir = mkdtempSync(join(tmpdir(), 'flightdeck-offer-'));
    try {
      const store = new FirmwareStore(fwDir);
      const maxVersion = 'v'.repeat(23);
      const minImage = Buffer.alloc(minFirmwareOfferBytes, 0x11);
      minImage[0] = 0xe9;
      writeFileSync(join(fwDir, 'VERSION'), `${maxVersion}\n`);
      writeFileSync(join(fwDir, 'firmware.bin'), minImage);
      const minOffer = store.current();
      expect(minOffer).toBeDefined();
      if (minOffer) {
        const { told } = readByTheWall([offerMessage(minOffer)], 3, program);
        expect(told).toMatchObject({
          offer: true,
          version: maxVersion,
          sha: minOffer.sha256,
          size: minFirmwareOfferBytes,
        });
      }

      const maxImage = Buffer.alloc(maxFirmwareOfferBytes, 0x22);
      maxImage[0] = 0xe9;
      writeFileSync(join(fwDir, 'firmware.bin'), maxImage);
      const maxOffer = store.current();
      expect(maxOffer).toBeDefined();
      if (maxOffer) {
        const { told } = readByTheWall([offerMessage(maxOffer)], 4, program);
        expect(told).toMatchObject({
          offer: true,
          version: maxVersion,
          sha: maxOffer.sha256,
          size: maxFirmwareOfferBytes,
        });
      }

      writeFileSync(join(fwDir, 'firmware.bin'), Buffer.alloc(minFirmwareOfferBytes - 1, 0xe9));
      expect(store.current()).toBeUndefined();
      writeFileSync(join(fwDir, 'VERSION'), `${'v'.repeat(24)}\n`);
      writeFileSync(join(fwDir, 'firmware.bin'), minImage);
      expect(store.current()).toBeUndefined();
    } finally {
      rmSync(fwDir, { recursive: true, force: true });
    }
  });

  it.each(both)('skips messages that only a newer program knows (%s)', (program) => {
    const picture = changedPictures(5, 1)[0] ?? Buffer.alloc(0);
    const newer = Buffer.concat([
      Buffer.from('Z\u0005\u0000hello', 'latin1'),
      Buffer.from('Y\0\0', 'latin1'),
    ]);
    const stream = Buffer.concat([newer, pictureMessage(undefined, picture) ?? newer, newer]);
    const { told, shown } = readByTheWall([stream], 2, program);
    expect(told).toMatchObject({ broken: 0, pictures: 1 });
    expect(shown[0]?.equals(picture)).toBe(true);
  });
});

const quiet = () => undefined;
const letter = (text: string) => text.charCodeAt(0);
const withoutRepeats = (pictures: readonly Buffer[]) =>
  pictures.filter((picture, index) => index === 0 || !picture.equals(pictures[index - 1] ?? Buffer.alloc(0)));
const [keep, plain, same] = [0x00, 0x40, 0x80];
const flat = (color: number) => [same | 63, color & 255, color >> 8, same | 63, color & 255, color >> 8];
const everyRow = (1n << 64n) - 1n;

function packedOf(mask: bigint, rowsOf: readonly (readonly number[])[]): Buffer {
  const head = Buffer.alloc(8);
  head.writeBigUInt64LE(mask);
  return raw('R', [...head, ...rowsOf.flat()]);
}

const flatPicture = (color: number) =>
  packedOf(
    everyRow,
    Array.from({ length: 64 }, () => flat(color)),
  );

function pictureOf(color: number): Buffer {
  const picture = Buffer.alloc(pictureBytes);
  for (let at = 0; at < pictureBytes; at += 2) picture.writeUInt16LE(color, at);
  return picture;
}

describe('packed pictures for a wall that asks for them', () => {
  it.each(seeds)('show exactly what the plain stream shows (seed %i)', (seed) => {
    const pictures = withoutRepeats([...drawnPictures(seed, 20), ...changedPictures(seed, 10)]);
    const packed = streamOf(pictures, quiet, true);
    const { told, shown } = readByTheWall([packed], seed);
    expect(told).toMatchObject({ broken: 0, pictures: pictures.length });
    expect(shown.every((picture, index) => picture.equals(pictures[index] ?? Buffer.alloc(0)))).toBe(true);
    expect(packed.length).toBeLessThanOrEqual(streamOf(pictures, quiet).length);
  });

  it('take less than a third of the plain stream for drawn pictures', () => {
    const pictures = withoutRepeats(drawnPictures(7, 60));
    expect(streamOf(pictures, quiet, true).length * 3).toBeLessThan(streamOf(pictures, quiet).length);
  });

  it('fall back to the plain message when packing would make it larger', () => {
    const noise = changedPictures(3, 1)[0] ?? Buffer.alloc(0);
    expect(smallestPictureMessage(undefined, noise)?.[0]).toBe(letter('F'));
    expect(smallestPictureMessage(undefined, pictureOf(0x07e0))?.[0]).toBe(letter('R'));
    expect(smallestPictureMessage(noise, noise)).toBeUndefined();
    expect(packedPictureMessage(noise, noise)).toBeUndefined();
  });

  it('never reach a wall that did not ask: its stream is the plain messages, byte for byte', () => {
    const pictures = withoutRepeats(drawnPictures(11, 12));
    const expected = pictures.map((picture, index) => pictureMessage(pictures[index - 1], picture));
    expect(
      streamOf(pictures, quiet).equals(Buffer.concat(expected.filter((part) => part !== undefined))),
    ).toBe(true);
  });

  it('are skipped by the 0.1.7 program, like every letter it does not know', () => {
    const picture = pictureOf(0x1234);
    const stream = Buffer.concat([
      styleMessage({ hour24: true, dayFirst: true }, false),
      proofMessage(Buffer.alloc(32, 1)),
      keyMessage(Buffer.alloc(32, 2)),
      sealedMessage(seal(Buffer.alloc(32, 3), 'U', Buffer.from('0.2.0'))),
      raw('F', [...Buffer.alloc(8, 0xff), ...picture]),
      flatPicture(0xffff),
    ]);
    const { told, shown } = readByTheWall([stream], 4, 'legacy');
    expect(told).toMatchObject({ broken: 0, pictures: 1, offer: false });
    expect(shown[0]?.equals(picture)).toBe(true);
  });

  it('draw literal dots, repeated dots, and kept dots', () => {
    const second = Array.from({ length: 128 }, (_, index) => index * 257);
    const literal = (dots: readonly number[]) => [
      plain | (dots.length - 1),
      ...dots.flatMap((dot) => [dot & 255, dot >> 8]),
    ];
    const rowsOf = [
      [...literal(second.slice(0, 64)), ...literal(second.slice(64))],
      [keep | 9, same | 0, 0xcd, 0xab, keep | 63, keep | 52],
    ];
    const stream = Buffer.concat([flatPicture(0x0421), packedOf((1n << 5n) | (1n << 63n), rowsOf)]);
    const { told, shown } = readByTheWall([stream], 6);
    expect(told).toMatchObject({ broken: 0, pictures: 2 });
    const expected = pictureOf(0x0421);
    second.forEach((dot, x) => expected.writeUInt16LE(dot, (5 * 128 + x) * 2));
    expected.writeUInt16LE(0xabcd, (63 * 128 + 10) * 2);
    expect(shown[1]?.equals(expected)).toBe(true);
  });

  const good = Array.from({ length: 64 }, () => flat(0x0f0f));
  const oneRow = (row: readonly number[]) => [...good.slice(0, 63), row];
  const broken: [string, Buffer][] = [
    ['a command that does not exist', packedOf(everyRow, oneRow([0xc0, 0, 0, ...flat(1).slice(3)]))],
    [
      'a run past the end of the row',
      packedOf(everyRow, oneRow([same | 63, 1, 0, same | 62, 1, 0, same | 1, 1, 0])),
    ],
    ['dots after the last row', packedOf(everyRow, oneRow([...flat(1), same | 0, 1, 0]))],
    ['a row that ends too early', packedOf(everyRow, oneRow([same | 63, 1, 0, same | 62, 1, 0]))],
    ['a message that ends inside a dot', packedOf(everyRow, oneRow([same | 63, 1, 0, same | 63, 1]))],
    ['kept dots before any whole picture', packedOf(everyRow, oneRow([keep | 63, same | 63, 1, 0]))],
    ['some rows before any whole picture', packedOf(1n, [flat(1)])],
    ['no rows, but dots', packedOf(0n, [flat(1)])],
    ['no rows before any whole picture', packedOf(0n, [])],
    ['fewer rows than it says', packedOf(everyRow, good.slice(0, 63))],
    ['less than its own start', raw('R', [1, 2, 3])],
  ];

  it.each(broken)('are refused with %s, and the next connection works again', (_, bad) => {
    const picture = pictureOf(0x8001);
    const next = pictureMessage(undefined, picture) ?? bad;
    const { told, shown } = readByTheWall([bad, next], 8);
    expect(told).toMatchObject({ sessions: 2, broken: 1 });
    expect(shown.at(-1)?.equals(picture)).toBe(true);
  });

  it('accept a whole picture, then one with no rows', () => {
    const { told } = readByTheWall([Buffer.concat([flatPicture(5), packedOf(0n, [])])], 9);
    expect(told).toMatchObject({ broken: 0, pictures: 2 });
  });

  it.each(seeds)(
    'survive any damage to the stream without reading or writing out of bounds (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 500);
      const pictures = withoutRepeats(drawnPictures(seed + 40, 6));
      const whole = [streamOf(pictures, quiet, true), streamOf(pictures, quiet)];
      const damaged = Array.from({ length: 80 }, (_, index) => {
        const stream = Buffer.from(whole[index % 2] ?? Buffer.alloc(0));
        const kind = random(4);
        if (kind === 0) return stream.subarray(0, random(stream.length));
        for (let change = 0; change <= random(kind === 1 ? 1 : 12); change += 1) {
          const at = kind === 3 ? random(Math.min(stream.length, 64)) : random(stream.length);
          stream.writeUInt8(random(256), at);
        }
        return stream;
      });
      const last = pictures.at(-1) ?? Buffer.alloc(0);
      const { told, shown } = readByTheWall([...damaged, streamOf([last], quiet, true)], seed);
      expect(told.sessions).toBe(81);
      expect(told.broken).toBeLessThanOrEqual(80);
      expect(shown.at(-1)?.equals(last)).toBe(true);
    },
  );
});

describe('a wall that holds a key', () => {
  const key = Buffer.alloc(32, 7);
  const locked = sessionKeys(key, 'a1b2c3', '0123456789abcdef'.repeat(2), 'fedcba9876543210');
  const picture = pictureOf(0x7bef);
  const pictureNow = pictureMessage(undefined, picture) ?? Buffer.alloc(0);
  const offer = { version: '0.3.0', sha256: 'cd'.repeat(32), size: 1_234_567 };
  const proof = proofMessage(locked.proof);
  const tagOf = (message: Uint8Array, number: number, session: Uint8Array = locked.session) =>
    tagMessage(streamTag(session, number, message));
  const tagged = (messages: readonly Uint8Array[], first = 0) =>
    Buffer.concat(messages.flatMap((message, index) => [message, tagOf(message, first + index)]));
  const light = lightMessage(30);
  const oneBitOff = (bytes: Uint8Array, at: number) => {
    const changed = Buffer.from(bytes);
    changed.writeUInt8(changed.readUInt8(at) ^ 1, at);
    return changed;
  };

  it('shows pictures once the server has proved that it holds the key too', () => {
    const stream = Buffer.concat([proof, tagged([light, pictureNow])]);
    const { told, shown } = readByTheWall([stream], 1, 'current', locked);
    expect(told).toMatchObject({ broken: 0, proven: 1, pictures: 1, light: 30 });
    expect(shown[0]?.equals(picture)).toBe(true);
  });

  it.each([
    ['says nothing about the key', Buffer.concat([light, pictureNow])],
    ['proves another key', Buffer.concat([proofMessage(Buffer.alloc(32, 9)), tagged([pictureNow])])],
    ['sends a proof of the wrong size', Buffer.concat([raw('A', Buffer.alloc(31, 1)), tagged([pictureNow])])],
    [
      'sends a command before its proof',
      Buffer.concat([sealedMessage(seal(locked.session, 'K', Buffer.alloc(0))), proof]),
    ],
  ])('shows nothing from a server that %s', (_, stream) => {
    const { told, shown } = readByTheWall([stream], 2, 'current', locked);
    expect(told).toMatchObject({ broken: 1, proven: 0, pictures: 0, forgets: 0, light: 70 });
    expect(shown).toHaveLength(0);
  });

  const changed = Buffer.from(pictureNow);
  changed.writeUInt8(changed.readUInt8(5000) ^ 1, 5000);
  const flipped = tagOf(pictureNow, 1);
  flipped.writeUInt8(flipped.readUInt8(18) ^ 0x80, 18);
  const other = pictureMessage(undefined, pictureOf(0x1111)) ?? Buffer.alloc(0);
  const unsigned: [string, Buffer, number][] = [
    ['has no tag', Buffer.concat([light, tagOf(light, 0), pictureNow, light]), 30],
    ['has a tag with one bit changed', Buffer.concat([tagged([light]), pictureNow, flipped]), 30],
    ['was changed after it was tagged', Buffer.concat([tagged([light]), changed, tagOf(pictureNow, 1)]), 30],
    [
      'has the tag of another place in the stream',
      Buffer.concat([tagged([light]), pictureNow, tagOf(pictureNow, 0)]),
      30,
    ],
    ['has the tag of another message', Buffer.concat([tagged([light]), pictureNow, tagOf(other, 1)]), 30],
    [
      'has a tag made with the long key',
      Buffer.concat([tagged([light]), pictureNow, tagOf(pictureNow, 1, key)]),
      30,
    ],
    [
      'has a tag that is one byte short',
      Buffer.concat([
        tagged([light]),
        pictureNow,
        raw('M', streamTag(locked.session, 1, pictureNow).subarray(0, 15)),
      ]),
      30,
    ],
    [
      'has a tag that is one byte long',
      Buffer.concat([
        tagged([light]),
        pictureNow,
        raw('M', [...streamTag(locked.session, 1, pictureNow), 0]),
      ]),
      30,
    ],
    ['comes after a tag that tags nothing', Buffer.concat([tagOf(light, 0), tagged([pictureNow])]), 70],
    [
      'comes after two tags in a row',
      Buffer.concat([tagged([light]), tagOf(light, 1), tagged([pictureNow], 1)]),
      30,
    ],
    ['comes after a second proof', Buffer.concat([proof, tagOf(proof, 0), tagged([pictureNow], 1)]), 70],
  ];

  it.each(unsigned)('shows nothing of a picture that %s', (_, rest, lit) => {
    const { told, shown } = readByTheWall([Buffer.concat([proof, rest])], 6, 'current', locked);
    expect(told).toMatchObject({ broken: 1, proven: 1, pictures: 0, light: lit });
    expect(shown).toHaveLength(0);
  });

  it('shows nothing and takes no command when the chip fails at any step of making a tag', () => {
    const sealedOffer = sealedMessage(seal(locked.session, 'U', offerText(offer)));
    const stream = Buffer.concat([proof, tagged([sealedOffer, pictureNow])]);
    const whole = readByTheWall([stream], 9, 'current', locked);
    expect(whole.told).toMatchObject({ broken: 0, pictures: 1, offers: 1 });
    const steps = whole.told.shaOps ?? 0;
    expect(steps).toBeGreaterThanOrEqual(10);
    const offerSteps = readByTheWall([Buffer.concat([proof, tagged([sealedOffer])])], 9, 'current', locked)
      .told.shaOps;
    const streamRun = readRangeByTheWall([stream], 9, locked, 0, steps - 1);
    expect(streamRun.tolds).toHaveLength(steps);
    expect(streamRun.shown).toHaveLength(0);
    streamRun.tolds.forEach((told, step) => {
      expect(told).toMatchObject({ broken: 1, pictures: 0 });
      if (step < (offerSteps ?? 0)) expect(told).toMatchObject({ offers: 0, offer: false });
    });
    const outerPad = Buffer.from(locked.session.map((byte) => byte ^ 0x5c));
    const ofNothing = createHash('sha256')
      .update(Buffer.concat([outerPad, Buffer.alloc(32, 0x5c), Buffer.alloc(32)]))
      .digest()
      .subarray(0, 16);
    for (const guess of [Buffer.alloc(16), ofNothing]) {
      const guessed = Buffer.concat([proof, pictureNow, tagMessage(guess)]);
      const most = readByTheWall([guessed], 9, 'current', locked).told.shaOps ?? 0;
      expect(most).toBeGreaterThanOrEqual(5);
      const guessRun = readRangeByTheWall([guessed], 9, locked, 0, most);
      expect(guessRun.tolds).toHaveLength(most + 1);
      expect(guessRun.shown).toHaveLength(0);
      for (const told of guessRun.tolds) expect(told).toMatchObject({ broken: 1, pictures: 0 });
    }
    expect(readByTheWall([stream], 9, 'current', locked, steps).told).toMatchObject({
      broken: 0,
      pictures: 1,
    });
  });

  it('holds a picture back until its tag has come', () => {
    const whole = Buffer.concat([proof, tagged([pictureNow])]);
    for (const missing of [1, 8, 16, 19, 20]) {
      const { told, shown } = readByTheWall(
        [whole.subarray(0, whole.length - missing)],
        7,
        'current',
        locked,
      );
      expect(told).toMatchObject({ broken: 0, proven: 1, pictures: 0 });
      expect(shown).toHaveLength(0);
    }
    expect(readByTheWall([whole], 7, 'current', locked).shown).toHaveLength(1);
  });

  it('takes nothing that was sent again or moved to another place in the stream', () => {
    const dim = lightMessage(10);
    const again = Buffer.concat([proof, tagged([light, dim]), light, tagOf(light, 0)]);
    expect(readByTheWall([again], 8, 'current', locked).told).toMatchObject({ broken: 1, light: 10 });
    const swapped = Buffer.concat([proof, dim, tagOf(dim, 1), light, tagOf(light, 0)]);
    expect(readByTheWall([swapped], 8, 'current', locked).told).toMatchObject({ broken: 1, light: 70 });
    const fromBefore = sessionKeys(key, 'a1b2c3', 'f'.repeat(32), 'fedcba9876543210');
    const replayed = Buffer.concat([proof, light, tagOf(light, 0, fromBefore.session)]);
    expect(readByTheWall([replayed], 8, 'current', locked).told).toMatchObject({ broken: 1, light: 70 });
  });

  it('breaks off at a message without a letter, which no tag covers', () => {
    const dim = lightMessage(10);
    for (const nameless of [
      [0, 1, 0],
      [0, 0xff, 0xff],
      [0, 0, 0],
    ]) {
      const slipped = Buffer.concat([proof, Buffer.from(nameless), tagged([dim])]);
      expect(readByTheWall([slipped], 8, 'current', locked).told).toMatchObject({ broken: 1, light: 70 });
      const later = Buffer.concat([proof, tagged([light]), Buffer.from(nameless), dim, tagOf(dim, 1)]);
      expect(readByTheWall([later], 8, 'current', locked).told).toMatchObject({ broken: 1, light: 30 });
    }
    const open = Buffer.concat([Buffer.from([0, 4, 0, 65, 66, 67, 68]), dim]);
    expect(readByTheWall([open], 8, 'current').told).toMatchObject({ broken: 1, light: 70 });
    expect(readByTheWall([dim], 8, 'current').told).toMatchObject({ broken: 0, light: 10 });
  });

  it('takes an offer or the word to forget its key only when sealed with the key of this connection', () => {
    const sealedOffer = sealedMessage(seal(locked.session, 'U', offerText(offer)));
    const forget = sealedMessage(seal(locked.session, 'K', Buffer.alloc(0)));
    const taken = readByTheWall(
      [Buffer.concat([proof, tagged([sealedOffer, forget])])],
      3,
      'current',
      locked,
    ).told;
    expect(taken).toMatchObject({
      broken: 0,
      offers: 1,
      forgets: 1,
      keys: 0,
      version: '0.3.0',
      size: 1_234_567,
    });
    const bare = Buffer.concat([
      proof,
      tagged([offerMessage(offer), keyMessage(Buffer.alloc(32, 5)), pictureNow]),
    ]);
    expect(readByTheWall([bare], 3, 'current', locked).told).toMatchObject({
      broken: 0,
      offers: 0,
      keys: 0,
      forgets: 0,
      offer: false,
      pictures: 1,
    });
    const untagged = Buffer.concat([proof, sealedOffer, forget]);
    expect(readByTheWall([untagged], 3, 'current', locked).told).toMatchObject({
      broken: 1,
      offers: 0,
      forgets: 0,
      offer: false,
    });
  });

  it.each([
    ['another key', sealedMessage(seal(Buffer.alloc(32, 8), 'U', offerText(offer)))],
    ['the long key instead of the one of this connection', sealedMessage(seal(key, 'U', offerText(offer)))],
    [
      'a changed offer',
      sealedMessage(
        Buffer.concat([seal(locked.session, 'U', offerText(offer)).subarray(0, 40), Buffer.from('9')]),
      ),
    ],
    [
      'a seal whose last byte is wrong',
      sealedMessage(oneBitOff(seal(locked.session, 'U', offerText(offer)), 31)),
    ],
    [
      'a seal whose seventeenth byte is wrong',
      sealedMessage(oneBitOff(seal(locked.session, 'U', offerText(offer)), 16)),
    ],
  ])('ends the connection on a command sealed with %s', (_, bad) => {
    const { told } = readByTheWall([Buffer.concat([proof, tagged([bad, pictureNow])])], 4, 'current', locked);
    expect(told).toMatchObject({ broken: 1, proven: 1, offers: 0, pictures: 0, offer: false });
  });

  it('takes the word to forget its key only when it comes with nothing else', () => {
    const wordy = sealedMessage(seal(locked.session, 'K', Buffer.from([1])));
    const whole = sealedMessage(seal(locked.session, 'K', Buffer.alloc(32, 5)));
    const { told } = readByTheWall(
      [Buffer.concat([proof, tagged([wordy, whole, pictureNow])])],
      6,
      'current',
      locked,
    );
    expect(told).toMatchObject({ broken: 0, forgets: 0, keys: 0, pictures: 1 });
  });

  const themeOf = (length: number, step: number) => {
    const body = Buffer.from(Array.from({ length }, (_, at) => (at * step + (at >> 8)) & 255));
    const sha256 = createHash('sha256').update(body).digest('hex');
    return { id: sha256.slice(0, 8), sha256, body };
  };
  type Theme = ReturnType<typeof themeOf>;
  type Ask = { at: number; theme?: Theme; from?: number };
  const [snow, hearts] = [themeOf(5000, 7), themeOf(6100, 11)];
  const gone = ({ id: of }: Theme, from: number) => pieceMessage(of, from, Buffer.alloc(0));
  const bodyOf = (message: Uint8Array) => Buffer.from(message.subarray(3)).toString('hex');
  const ends = (messages: readonly Uint8Array[]) =>
    messages.map((_, last) => proof.length + tagged(messages.slice(0, last + 1)).length);
  const hear = (messages: readonly Uint8Array[], asks: readonly Ask[], seed = 9) =>
    readByTheWall(
      [Buffer.concat([proof, tagged(messages)])],
      seed,
      'current',
      locked,
      undefined,
      asks.map(({ at, theme, from = 0 }) => `${at}:${theme ? `${theme.id}:${from}` : '-'};`).join(''),
    ).told;

  it.each(seeds)(
    'takes the pieces of a theme as it asks for them, wherever the stream is cut (seed %i)',
    (seed) => {
      const froms = [0, 2048, 4096];
      const sent = [
        filmMessage(snow),
        ...froms.map((from) => pieceMessage(snow.id, from, snow.body)),
        pictureNow,
      ];
      const asks = froms.map((from, index) => ({ at: ends(sent)[index] ?? 0, theme: snow, from }));
      expect(hear(sent, asks, seed)).toMatchObject({
        broken: 0,
        pictures: 1,
        wants: 5000,
        pieces: sent.slice(1, 4).map(bodyOf),
      });
    },
  );

  it.each(Array.from({ length: 150 }, (_, seed) => seed))(
    'takes the one answer to its open question and nothing else (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 5000);
      const themes = [snow, hearts];
      const places = [0, 0, 0, 2048, 4096, 4_294_967_295];
      const theme = () => themes[random(2)] ?? snow;
      const place = () => places[random(places.length)] ?? 0;
      const sent = Array.from({ length: 30 }, () => {
        const [of, from] = [theme(), place()];
        const kind = random(10);
        if (kind < 2) return { message: filmMessage(of), names: of };
        if (kind < 3) return { message: pictureNow };
        if (kind < 5) return { message: gone(of, from), of, from, isEmpty: true };
        return { message: pieceMessage(of.id, from, of.body), of, from, isEmpty: from > of.body.length };
      });
      const messages = sent.map(({ message }) => message);
      const until = ends(messages);
      const asks: Ask[] = Array.from({ length: 25 }, () => random((until.at(-1) ?? 0) + 1))
        .sort((one, two) => one - two)
        .map((at) => (random(4) ? { at, theme: theme(), from: place() } : { at }));

      let question: Ask | undefined;
      let pending: string | undefined;
      let wanted: Theme | undefined;
      const taken: string[] = [];
      let next = 0;
      const askUntil = (at: number) => {
        let isNew = false;
        for (; (asks[next]?.at ?? Infinity) < at; next += 1) {
          if (pending) taken.push(pending);
          pending = undefined;
          question = asks[next]?.theme ? asks[next] : undefined;
          isNew = true;
        }
        return isNew;
      };
      sent.forEach(({ message, names, of, from, isEmpty }, index) => {
        askUntil((until[index - 1] ?? proof.length) + 3);
        const before = question;
        const isLate = askUntil(until[index] ?? 0);
        if (names) wanted = names;
        if (!of || isLate || !before || before.theme !== of || before.from !== from) return;
        question = undefined;
        if (!isEmpty) pending = bodyOf(message);
        else if (wanted === of) wanted = undefined;
      });
      askUntil(Infinity);
      if (pending) taken.push(pending);
      expect(hear(messages, asks, seed)).toMatchObject({
        broken: 0,
        wants: wanted?.body.length ?? 0,
        pieces: taken,
      });
    },
  );

  it('skips a piece of a theme that is too short or too long to be one, and reads on', () => {
    for (const size of [0, 4, 7, 2057, 9000, 65_535]) {
      const sent = [raw('G', Buffer.alloc(size, 0x41)), pieceMessage(snow.id, 0, snow.body), pictureNow];
      expect(hear(sent, [{ at: 0, theme: snow }])).toMatchObject({
        broken: 0,
        pictures: 1,
        pieces: [bodyOf(sent[1] ?? Buffer.alloc(0))],
      });
    }
  });

  it('takes no piece of a theme whose tag is wrong, or that a server without a key sends', () => {
    const piece = pieceMessage(snow.id, 0, snow.body);
    const asks = `0:${snow.id}:0;`;
    for (const at of [3, 7, 11, piece.length - 1]) {
      const changed = Buffer.concat([proof, oneBitOff(piece, at), tagOf(piece, 0)]);
      const { told } = readByTheWall([changed], 9, 'current', locked, undefined, asks);
      expect(told).toMatchObject({ broken: 1, pieces: [] });
    }
    const plain = readByTheWall(
      [Buffer.concat([piece, pictureNow])],
      9,
      'current',
      undefined,
      undefined,
      asks,
    );
    expect(plain.told).toMatchObject({ broken: 0, pictures: 1, pieces: [] });
  });

  it('skips a sealed command that is too long to hold, and reads on', () => {
    const long = raw('S', Buffer.alloc(300, 0x41));
    const { told } = readByTheWall(
      [Buffer.concat([proof, tagged([long, pictureNow])])],
      5,
      'current',
      locked,
    );
    expect(told).toMatchObject({ broken: 0, offers: 0, pictures: 1 });
  });

  it.each(seeds)(
    'shows only pictures the server sent, in order, whatever happens to the stream (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 900);
      const pictures = withoutRepeats(drawnPictures(seed + 70, 6));
      const whole = [true, false].map((packed) =>
        Buffer.concat([proof, streamOf(pictures, quiet, packed, locked.session)]),
      );
      const damaged = Array.from({ length: 80 }, (_, index) => {
        const stream = Buffer.from(whole[index % 2] ?? Buffer.alloc(0));
        const kind = random(5);
        if (kind === 0) return stream.subarray(0, random(stream.length));
        if (kind === 4) {
          const from = 35 + random(stream.length - 35);
          return Buffer.concat([stream.subarray(0, from), stream.subarray(from + 1 + random(40))]);
        }
        for (let change = 0; change <= random(kind === 1 ? 1 : 12); change += 1) {
          const at = kind === 3 ? random(Math.min(stream.length, 96)) : random(stream.length);
          stream.writeUInt8(stream.readUInt8(at) ^ (1 + random(255)), at);
        }
        return stream;
      });
      const { told, shown } = readByTheWall([...damaged, whole[0] ?? proof], seed, 'current', locked);
      expect(told.sessions).toBe(81);
      expect(told.each).toHaveLength(81);
      expect(told.each?.at(-1)).toBe(pictures.length);
      let at = 0;
      let most = 0;
      for (const count of told.each ?? []) {
        for (let index = 0; index < count; index += 1) {
          expect(shown[at + index]?.equals(pictures[index] ?? Buffer.alloc(0))).toBe(true);
        }
        at += count;
        most = Math.max(most, count);
      }
      expect(at).toBe(shown.length);
      expect(most).toBe(pictures.length);
      expect(told.broken).toBeGreaterThan(40);
    },
  );
});

describe('a wall without a key', () => {
  const picture = pictureMessage(undefined, pictureOf(0x0660)) ?? Buffer.alloc(0);

  it('takes a key of 32 bytes, and nothing else as one', () => {
    const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index * 7 + 1));
    const { told } = readByTheWall([Buffer.concat([keyMessage(key), picture])], 1);
    expect(told).toMatchObject({ broken: 0, keys: 1, forgets: 0, key: key.toString('hex'), pictures: 1 });
    for (const size of [0, 31, 33, 64]) {
      const wrong = readByTheWall([Buffer.concat([raw('K', Buffer.alloc(size, 1)), picture])], 1).told;
      expect(wrong).toMatchObject({ broken: 0, keys: 0, pictures: 1 });
    }
  });

  it('ignores proofs and sealed commands, which mean nothing without a key', () => {
    const sealed = sealedMessage(seal(Buffer.alloc(32, 1), 'K', Buffer.alloc(0)));
    const stream = Buffer.concat([proofMessage(Buffer.alloc(32, 1)), sealed, picture]);
    expect(readByTheWall([stream], 2).told).toMatchObject({ broken: 0, forgets: 0, offers: 0, pictures: 1 });
  });

  it.each([
    [{ hour24: false, dayFirst: false }, false, 0],
    [{ hour24: true, dayFirst: false }, false, 1],
    [{ hour24: false, dayFirst: true }, false, 2],
    [{ hour24: true, dayFirst: true }, true, 7],
  ])('learns how to write the time from %o (not approved yet: %s)', (style, pending, expected) => {
    expect(readByTheWall([styleMessage(style, pending)], 3).told.style).toBe(expected);
  });
});

describe('the word to fade to the next picture', () => {
  const pictures = [0x1111, 0x2222, 0x3333].map(
    (color) => pictureMessage(undefined, pictureOf(color)) ?? Buffer.alloc(0),
  );
  const [first = Buffer.alloc(0), second = Buffer.alloc(0), third = Buffer.alloc(0)] = pictures;
  const fade = fadeMessage(0.45);
  const fades = (stream: readonly Uint8Array[], seed = 1) => {
    const { told } = readByTheWall([Buffer.concat(stream)], seed);
    expect(told.broken).toBe(0);
    return told.fades;
  };

  it.each([1, 2, 3, 4, 5])('belongs to the one picture that follows it (seed %i)', (seed) => {
    expect(fades([first, fade, second, third], seed)).toEqual([0, 45, 0]);
    expect(fades([fade, first, second, fade, third], seed)).toEqual([45, 0, 45]);
  });

  it('counts once however often it comes, with the length that came last', () => {
    const many = Array.from({ length: 1000 }, () => fade);
    expect(fades([first, ...many, second, third])).toEqual([0, 45, 0]);
    expect(fades([first, fadeMessage(0.1), fadeMessage(1), second])).toEqual([0, 100]);
    expect(fades([first, fade, lightMessage(40), timeMessage(1_798_221_600_000, 'UTC'), second])).toEqual([
      0, 45,
    ]);
  });

  it('means nothing with another length than one byte, or with no time in it', () => {
    for (const body of [[], [45, 45], [0]]) expect(fades([first, raw('V', body), second])).toEqual([0, 0]);
    expect(fades([first, raw('V', [255]), second])).toEqual([0, 255]);
  });

  it('takes back the word before it when it has another length than one byte, or no time in it', () => {
    for (const body of [[], [45, 45], [0]])
      expect(fades([first, fade, raw('V', body), second])).toEqual([0, 0]);
  });

  it('is dropped by a card, before it and after it', () => {
    const card = cardMessage(clockCard());
    expect(fades([first, fade, card, second])).toEqual([0, 0]);
    expect(fades([first, card, fade, second])).toEqual([0, 0]);
    expect(fades([first, card, second, fade, third])).toEqual([0, 0, 45]);
  });

  it('does not outlive its connection', () => {
    const { told } = readByTheWall([Buffer.concat([first, fade]), Buffer.concat([second, third])], 1);
    expect(told).toMatchObject({ broken: 0, sessions: 2, fades: [0, 0, 0] });
    const cut = Buffer.concat([first, fade, second.subarray(0, 700)]);
    expect(readByTheWall([cut, Buffer.concat([second, third])], 1).told.fades).toEqual([0, 0, 0]);
  });

  it('is skipped by the 0.1.7 program', () => {
    const { told, shown } = readByTheWall([Buffer.concat([first, fade, second])], 1, 'legacy');
    expect(told).toMatchObject({ broken: 0, pictures: 2 });
    expect(shown[1]?.equals(pictureOf(0x2222))).toBe(true);
  });

  describe('for a wall that holds a key', () => {
    const locked = sessionKeys(
      Buffer.alloc(32, 7),
      'a1b2c3',
      '0123456789abcdef'.repeat(2),
      'fedcba9876543210',
    );
    const proof = proofMessage(locked.proof);
    const tagOf = (message: Uint8Array, number: number) =>
      tagMessage(streamTag(locked.session, number, message));
    const tagged = (messages: readonly Uint8Array[]) =>
      messages.flatMap((message, index) => [message, tagOf(message, index)]);
    const read = (stream: readonly Uint8Array[]) =>
      readByTheWall([Buffer.concat([proof, ...stream])], 2, 'current', locked).told;

    it('counts after its tag', () => {
      expect(read(tagged([first, fade, second, third]))).toMatchObject({ broken: 0, fades: [0, 45, 0] });
    });

    it('breaks the stream with a wrong tag, and then fades nothing', () => {
      const parts = tagged([first, fade, second]);
      const wrong = Buffer.from(parts[3] ?? Buffer.alloc(0));
      wrong.writeUInt8(wrong.readUInt8(5) ^ 1, 5);
      expect(read([...parts.slice(0, 3), wrong, ...parts.slice(4)])).toMatchObject({
        broken: 1,
        pictures: 1,
        fades: [0],
      });
    });

    it('does not count without its tag', () => {
      const parts = tagged([first, fade]);
      const next = [second, tagOf(second, 1)];
      expect(read([...parts.slice(0, 3), ...next])).toMatchObject({ broken: 1, pictures: 1, fades: [0] });
    });
  });
});
