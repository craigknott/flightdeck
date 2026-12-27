import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Film } from '../../packages/engine/src/film.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import { buildFilmBench, patience } from './build.ts';

const roomy = 64 * 1024 * 1024;

export interface Drawing {
  readonly page: Uint8Array;
  readonly frame: number;
  readonly bare?: boolean;
  readonly isCard?: boolean;
}

export class FilmBench {
  readonly folder = mkdtempSync(join(tmpdir(), 'flightdeck-films-'));
  private readonly program = buildFilmBench(this.folder);

  run(words: readonly string[], input?: Uint8Array) {
    return spawnSync(this.program, words, { maxBuffer: roomy, timeout: patience, ...(input && { input }) });
  }

  draw(film: Film, drawings: readonly Drawing[]): Buffer[] {
    const file = join(this.folder, film.id);
    writeFileSync(file, film.body);
    const input = Buffer.concat(
      drawings.flatMap(({ page, frame, bare = false, isCard = false }) => [
        Buffer.from([frame & 255, frame >> 8, Number(bare) + 2 * Number(isCard)]),
        page,
      ]),
    );
    const out = execFileSync(this.program, ['draw', file], { input, maxBuffer: roomy, timeout: patience });
    return drawings.map((_, index) => out.subarray(index * pictureBytes, (index + 1) * pictureBytes));
  }

  close(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

export function filmOf(body: Buffer): Film {
  const sha256 = createHash('sha256').update(body).digest('hex');
  return { id: sha256.slice(0, 8), sha256, body };
}

export function filmBody(still: Uint8Array, frames: readonly Uint8Array[], rate = 12): Buffer {
  const head = Buffer.from([1, rate, frames.length & 255, frames.length >> 8]);
  const table = Buffer.alloc(4 * (frames.length + 1));
  let at = 0;
  frames.forEach((frame, index) => {
    at += frame.length;
    table.writeUInt32LE(at, 4 * (index + 1));
  });
  return Buffer.concat([head, still, table, ...frames]);
}

export function tinyFilm(seed: number): Buffer {
  const row = Buffer.from([seed % 64, 1, 2, 1, 5, seed, 0, 6, 0, seed, 127, seed, seed, 9, seed, 1]);
  return filmBody(Buffer.alloc(pictureBytes, seed), [Buffer.alloc(0), row, row]);
}

export function liveFilm(seed: number, count: number): Film {
  const still = Buffer.from(Array.from({ length: pictureBytes }, (_, at) => (at * 31 + seed * 7) & 255));
  const frames = Array.from({ length: count }, (_, frame) => {
    const row = (y: number) => [
      y,
      1,
      1,
      0,
      (frame * 3 + y) % 128,
      seed,
      frame,
      (frame * 5 + y) % 128,
      frame,
      seed,
    ];
    return Buffer.from([(frame + seed) % 20, 20 + (frame % 20), 40 + ((frame * 7) % 24)].flatMap(row));
  });
  return filmOf(filmBody(still, frames));
}

export function bigFilm(seed: number): Film {
  const row = (y: number, frame: number) => [
    y,
    1,
    2,
    0,
    y,
    seed,
    frame & 255,
    y,
    y,
    seed,
    y + 9,
    frame >> 2,
    seed,
  ];
  const frames = Array.from({ length: 880 }, (_, frame) =>
    Buffer.from(Array.from({ length: 64 }, (_row, y) => row(y, frame)).flat()),
  );
  return filmOf(filmBody(Buffer.alloc(pictureBytes, seed), frames));
}
