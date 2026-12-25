import { DatabaseSync } from 'node:sqlite';

export class AlreadyRunningError extends Error {
  override readonly name = 'AlreadyRunningError';

  constructor(folder: string) {
    super(`Flightdeck is already running with the data folder ${folder}. Stop it first.`);
  }
}

export function lockFolder(folder: string, file: string): () => void {
  const database = new DatabaseSync(file);
  try {
    database.exec('PRAGMA busy_timeout = 0');
    database.exec('BEGIN EXCLUSIVE');
  } catch (cause) {
    database.close();
    const busy = cause instanceof Error && /locked|busy/i.test(cause.message);
    throw busy ? new AlreadyRunningError(folder) : cause;
  }
  return () => database.close();
}
