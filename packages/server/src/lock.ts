import { DatabaseSync } from 'node:sqlite';

export class AlreadyRunningError extends Error {
  override readonly name = 'AlreadyRunningError';

  constructor(folder: string) {
    super(`Flightdeck is already running with the data folder ${folder}. Stop it first.`);
  }
}

function closeQuietly(database: DatabaseSync): void {
  try {
    database.close();
  } catch {
    return;
  }
}

function failClaim(database: DatabaseSync, folder: string, cause: unknown): never {
  closeQuietly(database);
  const busy = cause instanceof Error && /locked|busy/i.test(cause.message);
  throw busy ? new AlreadyRunningError(folder) : cause;
}

export function claimFolder(
  folder: string,
  file: string,
  now: () => number = Date.now,
): { readonly start: number; readonly release: () => void } {
  const database = new DatabaseSync(file);
  let start: number;
  try {
    database.exec('PRAGMA busy_timeout = 0');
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
    const floored = Math.floor(now());
    const clock = Number.isFinite(floored) ? floored : 1;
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
    database.exec('BEGIN EXCLUSIVE');
  } catch (cause) {
    return failClaim(database, folder, cause);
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
