import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FirmwareStore,
  maxFirmwareOfferBytes,
  minFirmwareOfferBytes,
} from '../../packages/server/src/firmware.ts';
import { PictureLink } from '../../packages/server/src/link.ts';
import {
  lightMessage,
  offerMessage,
  pictureBytes,
  pictureMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { buildPictureReader } from './build.ts';

let folder = '';
let program = '';

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-wall-'));
  program = buildPictureReader(folder);
}, 60_000);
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
}

function readByTheWall(sessions: Buffer[], seed: number): { told: Told; shown: Buffer[] } {
  const out = join(folder, `shown-${seed}.raw`);
  const input = sessions.flatMap((session) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(session.length);
    return [size, session];
  });
  const text = execFileSync(program, [out, String(seed)], { input: Buffer.concat(input), encoding: 'utf8' });
  const raw = readFileSync(out);
  const shown = Array.from({ length: raw.length / pictureBytes }, (_, index) =>
    raw.subarray(index * pictureBytes, (index + 1) * pictureBytes),
  );
  return { told: JSON.parse(text) as Told, shown };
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

function streamOf(pictures: readonly Uint8Array[], between: (index: number, link: PictureLink) => void) {
  const parts: Buffer[] = [];
  const pipe = { write: (data: Uint8Array) => parts.push(Buffer.from(data)) > 0, close: () => undefined };
  const link = new PictureLink(pipe, { gap: 0 });
  pictures.forEach((picture, index) => {
    between(index, link);
    link.show(picture);
  });
  link.end();
  return Buffer.concat(parts);
}

describe("the wall's own program", () => {
  it.each(Array.from({ length: 12 }, (_, seed) => seed))(
    'shows every picture that the server sends, however the network cuts the stream (seed %i)',
    (seed) => {
      const pictures = changedPictures(seed, 25);
      const now = Date.parse('2026-12-25T18:00:00Z');
      const stream = streamOf(pictures, (index, link) => {
        if (index % 3 === 0) link.tell('light', lightMessage(index * 4));
        if (index % 4 === 0) link.tell('time', timeMessage(now + index * 1000, 'America/Chicago'));
      });
      const { told, shown } = readByTheWall([stream], seed);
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

  it.each(Array.from({ length: 12 }, (_, seed) => seed))(
    'shows whole pictures again after a connection that broke in the middle of a row (seed %i)',
    (seed) => {
      const quiet = () => undefined;
      const before = streamOf(changedPictures(seed, 6), quiet);
      const cut = before.subarray(0, 1 + (randomNumbers(seed + 99)(before.length - 2) || 1));
      const pictures = changedPictures(seed + 1000, 6);
      const { told, shown } = readByTheWall([cut, streamOf(pictures, quiet)], seed);
      expect(told).toMatchObject({ sessions: 2, broken: 0 });
      const after = shown.slice(-pictures.length);
      expect(after.every((picture, index) => picture.equals(pictures[index] ?? Buffer.alloc(0)))).toBe(true);
    },
  );

  it('understands an offer of new firmware', () => {
    const offer = { version: '0.2.0', sha256: 'ab'.repeat(32), size: 987_654 };
    const { told } = readByTheWall([offerMessage(offer)], 1);
    expect(told).toMatchObject({ offer: true, version: '0.2.0', sha: offer.sha256, size: 987_654 });
  });

  it('matches FirmwareStore boundaries against the wall readOffer parser', () => {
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
        const { told } = readByTheWall([offerMessage(minOffer)], 3);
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
        const { told } = readByTheWall([offerMessage(maxOffer)], 4);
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

  it('skips messages that only a newer program knows', () => {
    const picture = changedPictures(5, 1)[0] ?? Buffer.alloc(0);
    const newer = Buffer.concat([
      Buffer.from('Z\u0005\u0000hello', 'latin1'),
      Buffer.from('Y\0\0', 'latin1'),
    ]);
    const stream = Buffer.concat([newer, pictureMessage(undefined, picture) ?? newer, newer]);
    const { told, shown } = readByTheWall([stream], 2);
    expect(told).toMatchObject({ broken: 0, pictures: 1 });
    expect(shown[0]?.equals(picture)).toBe(true);
  });
});
