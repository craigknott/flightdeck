import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class AlreadyRunningError extends Error {
  override readonly name = 'AlreadyRunningError';

  constructor(folder: string) {
    super(`Flightdeck is already running with the data folder ${folder}. Stop it first.`);
  }
}

export class LockFileError extends Error {
  override readonly name = 'LockFileError';

  constructor(file: string, cause: unknown) {
    super(
      `Flightdeck cannot write its lock file ${file}. Give the user that runs Flightdeck permission to write that file and its folder ${dirname(file)}.`,
      { cause },
    );
  }
}

const sqliteBusy = 5;
const sqliteLocked = 6;
const sqliteReadOnly = 8;

function sqliteCode(cause: unknown): number | undefined {
  if (!(cause instanceof Error) || !('errcode' in cause)) return undefined;
  const { errcode } = cause;
  return typeof errcode === 'number' ? errcode & 0xff : undefined;
}

function closeQuietly(database: DatabaseSync): void {
  try {
    database.close();
  } catch {
    return;
  }
}

export function claimFolder(
  folder: string,
  file: string,
  now: () => number = Date.now,
): { readonly start: number; readonly release: () => void } {
  const floored = Math.floor(now());
  const clock = Number.isFinite(floored) ? floored : 1;
  const database = new DatabaseSync(file);
  let start: number;
  try {
    database.exec('PRAGMA busy_timeout = 0');
    database.exec('PRAGMA locking_mode = EXCLUSIVE');
    database.exec('BEGIN EXCLUSIVE');
    database.exec('CREATE TABLE IF NOT EXISTS starts (id INTEGER PRIMARY KEY CHECK (id = 1), start INTEGER)');
    const row = database
      .prepare(
        "SELECT CASE WHEN typeof(start) = 'integer' AND start >= 0 AND start <= 9007199254740991 THEN start ELSE 0 END AS start FROM starts WHERE id = 1",
      )
      .get() as { readonly start?: unknown } | undefined;
    const rawPrevious = row?.start;
    const previous =
      typeof rawPrevious === 'number' && Number.isSafeInteger(rawPrevious) && rawPrevious >= 0
        ? rawPrevious
        : 0;
    const next = Math.max(1, previous + 1, clock);
    if (!Number.isSafeInteger(next)) {
      throw new RangeError('The start number exceeded the safe integer range.');
    }
    database.prepare('INSERT OR REPLACE INTO starts (id, start) VALUES (1, ?)').run(next);
    const saved = database.prepare('SELECT start FROM starts WHERE id = 1').get() as
      { readonly start?: unknown } | undefined;
    const readBack = saved?.start;
    if (typeof readBack !== 'number' || !Number.isSafeInteger(readBack) || readBack < 1) {
      throw new Error('Could not read the start number from the lock database.');
    }
    start = readBack;
    database.exec('COMMIT');
  } catch (cause) {
    closeQuietly(database);
    const code = sqliteCode(cause);
    if (code === sqliteBusy || code === sqliteLocked) throw new AlreadyRunningError(folder);
    if (code === sqliteReadOnly) throw new LockFileError(file, cause);
    throw cause;
  }
  let closed = false;
  return {
    start,
    release: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}

export function lockFolder(folder: string, file: string): () => void {
  return claimFolder(folder, file).release;
}
