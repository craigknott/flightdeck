import { DatabaseSync } from 'node:sqlite';
import type { Json } from '@flightdeck/sdk';

export interface CachedAnswer {
  readonly status: number;
  readonly tag: string | null;
  readonly modified: string | null;
  readonly body: Uint8Array;
  readonly fetched: number;
  readonly keepUntil: number;
}

export interface Store {
  read(plugin: string, key: string): unknown;
  write(plugin: string, key: string, value: Json): void;
  remove(plugin: string, key: string): void;
  cached(plugin: string, key: string): CachedAnswer | undefined;
  cache(plugin: string, key: string, answer: CachedAnswer): void;
  clearCache(plugin: string): void;
  forget(plugin: string): void;
  prune(now: number): void;
  close(): void;
}

const largestValue = 2 * 1024 * 1024;
const cacheRoom = 64 * 1024 * 1024;

const schema = `
  CREATE TABLE IF NOT EXISTS saved (
    plugin TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (plugin, key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS answers (
    plugin TEXT NOT NULL,
    key TEXT NOT NULL,
    status INTEGER NOT NULL,
    tag TEXT,
    modified TEXT,
    body BLOB NOT NULL,
    fetched INTEGER NOT NULL,
    keep_until INTEGER NOT NULL,
    PRIMARY KEY (plugin, key)
  );
  CREATE INDEX IF NOT EXISTS answers_by_age ON answers (fetched);
`;

export function openStore(path: string): Store {
  const database = new DatabaseSync(path);
  if (path !== ':memory:') database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  database.exec('PRAGMA busy_timeout = 2000; PRAGMA secure_delete = ON;');
  database.exec(schema);

  const statements = {
    read: database.prepare('SELECT value FROM saved WHERE plugin = ? AND key = ?'),
    write: database.prepare(
      'INSERT INTO saved (plugin, key, value) VALUES (?, ?, ?) ON CONFLICT (plugin, key) DO UPDATE SET value = excluded.value',
    ),
    remove: database.prepare('DELETE FROM saved WHERE plugin = ? AND key = ?'),
    forget: database.prepare('DELETE FROM saved WHERE plugin = ?'),
    cached: database.prepare(
      'SELECT status, tag, modified, body, fetched, keep_until FROM answers WHERE plugin = ? AND key = ?',
    ),
    cache: database.prepare(
      `INSERT INTO answers (plugin, key, status, tag, modified, body, fetched, keep_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (plugin, key) DO UPDATE SET status = excluded.status, tag = excluded.tag, modified = excluded.modified,
       body = excluded.body, fetched = excluded.fetched, keep_until = excluded.keep_until`,
    ),
    clearCache: database.prepare('DELETE FROM answers WHERE plugin = ?'),
    expire: database.prepare('DELETE FROM answers WHERE keep_until < ?'),
    room: database.prepare('SELECT COALESCE(SUM(LENGTH(body)), 0) AS size FROM answers'),
    oldest: database.prepare(
      'DELETE FROM answers WHERE rowid IN (SELECT rowid FROM answers ORDER BY fetched LIMIT 50)',
    ),
  };

  return {
    read: (plugin, key) => {
      const row = statements.read.get(plugin, key);
      return typeof row?.value === 'string' ? (JSON.parse(row.value) as unknown) : undefined;
    },
    write: (plugin, key, value) => {
      const text = JSON.stringify(value);
      if (text.length > largestValue) throw new Error(`"${key}" is too large to save. Keep it under 2 MB.`);
      statements.write.run(plugin, key, text);
    },
    remove: (plugin, key) => {
      statements.remove.run(plugin, key);
    },
    cached: (plugin, key) => {
      const row = statements.cached.get(plugin, key);
      if (!row) return undefined;
      return {
        status: Number(row.status),
        tag: typeof row.tag === 'string' ? row.tag : null,
        modified: typeof row.modified === 'string' ? row.modified : null,
        body: row.body as Uint8Array,
        fetched: Number(row.fetched),
        keepUntil: Number(row.keep_until),
      };
    },
    cache: (plugin, key, { status, tag, modified, body, fetched, keepUntil }) => {
      statements.cache.run(plugin, key, status, tag, modified, body, fetched, keepUntil);
    },
    clearCache: (plugin) => {
      statements.clearCache.run(plugin);
    },
    forget: (plugin) => {
      statements.forget.run(plugin);
      statements.clearCache.run(plugin);
    },
    prune: (now) => {
      statements.expire.run(now);
      for (let round = 0; round < 200 && Number(statements.room.get()?.size ?? 0) > cacheRoom; round += 1) {
        statements.oldest.run();
      }
    },
    close: () => database.close(),
  };
}
