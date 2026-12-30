import { chmodSync, closeSync, constants, lstatSync, openSync, type Stats, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { drawName } from './names.ts';
import type {
  Account,
  Admission,
  AdmissionLimits,
  Directory,
  Home,
  Person,
  RetiredHome,
  UidRange,
} from './types.ts';

export interface DirectoryOptions {
  readonly draw?: () => string;
  readonly chmod?: (path: string, mode: number) => void;
}

const schemaVersion = 2;
const minHomeUid = 1_000;
const maxHomeUid = 2_147_483_647;
const maxUidRangeCount = 65_535;
const maxEmailLength = 254;
const maxNameAttempts = 20;
const sqliteBusy = 5;
const sqliteLocked = 6;
const busyRetryLimit = 40;
const busyRetryDelayMs = 25;

function isSqliteBusy(cause: unknown): boolean {
  if (!(cause instanceof Error) || !('errcode' in cause)) return false;
  const { errcode } = cause;
  if (typeof errcode !== 'number') return false;
  const primary = errcode & 0xff;
  return primary === sqliteBusy || primary === sqliteLocked;
}

function retryBusy<T>(work: () => T): T {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return work();
    } catch (cause) {
      if (!isSqliteBusy(cause) || attempt >= busyRetryLimit) {
        throw cause;
      }
      Atomics.wait(wait, 0, 0, busyRetryDelayMs);
    }
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    UNIQUE (issuer, subject)
  );
  CREATE TABLE IF NOT EXISTS homes (
    name TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    uid INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS homes_by_uid ON homes (uid) WHERE uid IS NOT NULL;
  CREATE TABLE IF NOT EXISTS memberships (
    home TEXT NOT NULL REFERENCES homes (name),
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    PRIMARY KEY (home, account_id)
  );
  CREATE INDEX IF NOT EXISTS memberships_by_account ON memberships (account_id);
  CREATE TABLE IF NOT EXISTS invitations (
    email TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS retired_homes (
    name TEXT PRIMARY KEY,
    retired_at INTEGER NOT NULL,
    uid INTEGER,
    uid_released INTEGER NOT NULL DEFAULT 1
  );
`;

function trustFolder(folder: string, user: number): void {
  const found = statSync(folder);
  if (!found.isDirectory() || found.uid !== user || (found.mode & 0o022) !== 0) {
    throw new Error(
      `The folder ${basename(folder)} must belong to this user, and nobody else may write to it.`,
    );
  }
}

function plainFile(path: string, user: number): Stats | undefined {
  let found: Stats;
  try {
    found = lstatSync(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw cause;
  }
  if (!found.isFile() || found.uid !== user || found.nlink !== 1) {
    throw new Error(`${basename(path)} must be a plain file of this user under one name.`);
  }
  return found;
}

function ensureFile(file: string, chmod: (path: string, mode: number) => void): void {
  if (file === ':memory:') return;
  const user = process.getuid?.();
  if (user === undefined) {
    throw new Error('The directory needs a system that knows the owner of a file.');
  }
  trustFolder(dirname(file), user);
  const paths = [file, `${file}-wal`, `${file}-shm`];
  const found = paths.map((path) => plainFile(path, user));
  if (found[0] === undefined) {
    try {
      closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    }
    found[0] = plainFile(file, user);
  }
  paths.forEach((path, at) => {
    const mode = found[at]?.mode;
    if (mode !== undefined && (mode & 0o777) !== 0o600) {
      try {
        chmod(path, 0o600);
      } catch (cause) {
        if (at === 0 || (cause as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw cause;
        }
      }
    }
  });
}

function lowerEmail(raw: string): string {
  return raw.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function normalizeEmail(raw: string): string {
  return lowerEmail(raw.trim());
}

function claimedEmail(raw: string): string | undefined {
  const email = lowerEmail(raw);
  return isValidEmail(email) ? email : undefined;
}

function isValidEmail(email: string): boolean {
  if (email.length === 0 || email.length > maxEmailLength) return false;
  for (let index = 0; index < email.length; index += 1) {
    const code = email.charCodeAt(index);
    if (code <= 32 || code >= 127) return false;
  }
  const at = email.indexOf('@');
  if (at <= 0 || at >= email.length - 1) return false;
  return email.indexOf('@', at + 1) === -1;
}

function transact<T>(database: DatabaseSync, work: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (cause) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw cause;
  }
}

function toAccount(row: Record<string, unknown>): Account {
  return {
    id: Number(row['id']),
    issuer: String(row['issuer']),
    subject: String(row['subject']),
    email: String(row['email']),
    createdAt: Number(row['created_at']),
    lastUsedAt: Number(row['last_used_at']),
  };
}

function toHome(row: Record<string, unknown>): Home {
  const uid = row['uid'];
  return {
    name: String(row['name']),
    createdAt: Number(row['created_at']),
    ...(uid !== null && uid !== undefined ? { uid: Number(uid) } : {}),
  };
}

function toRetiredHome(row: Record<string, unknown>): RetiredHome {
  const uid = row['uid'];
  return {
    name: String(row['name']),
    retiredAt: Number(row['retired_at']),
    ...(uid !== null && uid !== undefined ? { uid: Number(uid) } : {}),
    uidReleased: Number(row['uid_released']) !== 0,
  };
}

function isValidUidRange(range: UidRange): boolean {
  return (
    Number.isSafeInteger(range.first) &&
    range.first >= minHomeUid &&
    range.first <= maxHomeUid &&
    Number.isSafeInteger(range.count) &&
    range.count >= 1 &&
    range.count <= maxUidRangeCount &&
    range.first + range.count - 1 <= maxHomeUid
  );
}

export function openDirectory(file: string, options?: DirectoryOptions): Directory {
  const draw = options?.draw ?? (() => drawName());
  const chmod = options?.chmod ?? chmodSync;
  ensureFile(file, chmod);
  const database = new DatabaseSync(file);

  try {
    database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL;');
    const versionRow = retryBusy(() => database.prepare('PRAGMA user_version').get());
    const version = Number(versionRow?.['user_version'] ?? 0);
    if (version > schemaVersion || version < 0) {
      throw new Error(
        `Directory version ${version} is not supported (this program supports version ${schemaVersion}).`,
      );
    }
    if (file !== ':memory:') {
      retryBusy(() => database.exec('PRAGMA journal_mode = WAL;'));
    }
    if (version < schemaVersion) {
      retryBusy(() => {
        transact(database, () => {
          const currentRow = database.prepare('PRAGMA user_version').get();
          const currentVersion = Number(currentRow?.['user_version'] ?? 0);
          if (currentVersion > schemaVersion || currentVersion < 0) {
            throw new Error(
              `Directory version ${currentVersion} is not supported (this program supports version ${schemaVersion}).`,
            );
          }
          if (currentVersion === 0) {
            database.exec(schema);
            database.exec(`PRAGMA user_version = ${schemaVersion};`);
          } else if (currentVersion === 1) {
            database.exec('ALTER TABLE homes ADD COLUMN uid INTEGER;');
            database.exec(
              'CREATE UNIQUE INDEX IF NOT EXISTS homes_by_uid ON homes (uid) WHERE uid IS NOT NULL;',
            );
            database.exec('ALTER TABLE retired_homes ADD COLUMN uid INTEGER;');
            database.exec('ALTER TABLE retired_homes ADD COLUMN uid_released INTEGER NOT NULL DEFAULT 1;');
            database.exec(`PRAGMA user_version = ${schemaVersion};`);
          }
        });
      });
    }
  } catch (cause) {
    database.close();
    throw cause;
  }

  const statements = {
    addInvite: database.prepare(
      'INSERT INTO invitations (email, created_at) VALUES (?, ?) ON CONFLICT (email) DO NOTHING',
    ),
    removeInvite: database.prepare('DELETE FROM invitations WHERE email = ?'),
    hasInvite: database.prepare('SELECT 1 FROM invitations WHERE email = ?'),
    listInvites: database.prepare('SELECT email FROM invitations ORDER BY email ASC'),
    findAccount: database.prepare(
      'SELECT id, issuer, subject, email, created_at, last_used_at FROM accounts WHERE issuer = ? AND subject = ?',
    ),
    updateAccount: database.prepare('UPDATE accounts SET email = ?, last_used_at = ? WHERE id = ?'),
    addAccount: database.prepare(
      'INSERT INTO accounts (issuer, subject, email, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)',
    ),
    homeOf: database.prepare(
      `SELECT h.name, h.created_at, h.uid
       FROM homes h
       JOIN memberships m ON m.home = h.name
       WHERE m.account_id = ?
       ORDER BY h.created_at ASC, h.name ASC
       LIMIT 1`,
    ),
    membersOf: database.prepare(
      `SELECT a.id, a.issuer, a.subject, a.email, a.created_at, a.last_used_at
       FROM accounts a
       JOIN memberships m ON m.account_id = a.id
       WHERE m.home = ?
       ORDER BY a.id ASC`,
    ),
    listHomes: database.prepare('SELECT name, created_at, uid FROM homes ORDER BY created_at ASC, name ASC'),
    countHomes: database.prepare('SELECT COUNT(*) AS count FROM homes'),
    findHome: database.prepare('SELECT name, created_at, uid FROM homes WHERE name = ?'),
    addHome: database.prepare('INSERT INTO homes (name, created_at, uid) VALUES (?, ?, ?)'),
    addMembership: database.prepare('INSERT INTO memberships (home, account_id) VALUES (?, ?)'),
    findRetired: database.prepare('SELECT 1 FROM retired_homes WHERE name = ?'),
    findRetiredHome: database.prepare(
      'SELECT name, retired_at, uid, uid_released FROM retired_homes WHERE name = ?',
    ),
    unreleasedRetiredHomes: database.prepare(
      'SELECT name, retired_at, uid, uid_released FROM retired_homes WHERE uid IS NOT NULL AND uid_released = 0 ORDER BY retired_at ASC, name ASC',
    ),
    usedHomeUids: database.prepare('SELECT uid FROM homes WHERE uid IS NOT NULL'),
    retiredUids: database.prepare(
      'SELECT uid, retired_at, uid_released FROM retired_homes WHERE uid IS NOT NULL ORDER BY retired_at ASC, name ASC',
    ),
    retireHome: database.prepare(
      'INSERT INTO retired_homes (name, retired_at, uid, uid_released) VALUES (?, ?, ?, ?)',
    ),
    releaseRetiredUid: database.prepare(
      'UPDATE retired_homes SET uid_released = 1 WHERE name = ? AND uid_released = 0',
    ),
    deleteMemberships: database.prepare('DELETE FROM memberships WHERE home = ?'),
    deleteOrphanAccounts: database.prepare(
      'DELETE FROM accounts WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE memberships.account_id = accounts.id)',
    ),
    deleteHome: database.prepare('DELETE FROM homes WHERE name = ?'),
  };

  function pickFreeName(): string {
    for (let attempt = 0; attempt < maxNameAttempts; attempt += 1) {
      const candidate = draw();
      if (
        statements.findHome.get(candidate) === undefined &&
        statements.findRetired.get(candidate) === undefined
      ) {
        return candidate;
      }
    }
    throw new Error(`Could not find a free home name after ${maxNameAttempts} tries.`);
  }

  function pickFreeUid(range: UidRange): number | undefined {
    const end = range.first + range.count - 1;
    const activeUids = new Set<number>();
    for (const row of statements.usedHomeUids.all()) {
      activeUids.add(Number(row['uid']));
    }
    const lockedRetiredUids = new Set<number>();
    const allRetiredUids = new Set<number>();
    const latestRetiredAt = new Map<number, number>();
    for (const row of statements.retiredUids.all()) {
      const uid = Number(row['uid']);
      const retiredAt = Number(row['retired_at']);
      const released = Number(row['uid_released']) !== 0;
      allRetiredUids.add(uid);
      if (!released) {
        lockedRetiredUids.add(uid);
      }
      latestRetiredAt.set(uid, retiredAt);
    }
    for (let candidate = range.first; candidate <= end; candidate += 1) {
      if (!activeUids.has(candidate) && !allRetiredUids.has(candidate)) {
        return candidate;
      }
    }
    const reusable = [...latestRetiredAt.entries()]
      .filter(
        ([uid]) => uid >= range.first && uid <= end && !activeUids.has(uid) && !lockedRetiredUids.has(uid),
      )
      .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    return reusable[0]?.[0];
  }

  function admit(person: Person, now: number): Admission | undefined;
  function admit(person: Person, now: number, limits?: AdmissionLimits): Admission | 'full' | undefined;
  function admit(person: Person, now: number, limits?: AdmissionLimits): Admission | 'full' | undefined {
    const maxHomes = limits?.maxHomes;
    if (maxHomes !== undefined && (!Number.isSafeInteger(maxHomes) || maxHomes < 0)) {
      throw new Error('Invalid maxHomes limit.');
    }
    const uidRange = limits?.uidRange;
    if (uidRange !== undefined && !isValidUidRange(uidRange)) {
      throw new Error('Invalid uidRange limit.');
    }
    return transact(database, () => {
      const claimed = claimedEmail(person.email);
      const existing = statements.findAccount.get(person.issuer, person.subject);
      if (existing !== undefined) {
        const account = toAccount(existing);
        const email = claimed ?? account.email;
        statements.updateAccount.run(email, now, account.id);
        const homeRow = statements.homeOf.get(account.id);
        if (homeRow === undefined) {
          throw new Error(`Account ${account.id} has no home.`);
        }
        return {
          account: { ...account, email, lastUsedAt: now },
          home: toHome(homeRow),
          created: false,
        };
      }

      const email = claimed;
      if (email === undefined || statements.hasInvite.get(email) === undefined) {
        return undefined;
      }

      if (maxHomes !== undefined) {
        const countRow = statements.countHomes.get();
        if (Number(countRow?.['count'] ?? 0) >= maxHomes) {
          return 'full';
        }
      }

      const allocatedUid = uidRange === undefined ? undefined : pickFreeUid(uidRange);
      if (uidRange !== undefined && allocatedUid === undefined) {
        return 'full';
      }

      const name = pickFreeName();
      statements.removeInvite.run(email);
      const inserted = statements.addAccount.run(person.issuer, person.subject, email, now, now);
      const id = Number(inserted.lastInsertRowid);
      statements.addHome.run(name, now, allocatedUid ?? null);
      statements.addMembership.run(name, id);
      return {
        account: {
          id,
          issuer: person.issuer,
          subject: person.subject,
          email,
          createdAt: now,
          lastUsedAt: now,
        },
        home: { name, createdAt: now, ...(allocatedUid !== undefined ? { uid: allocatedUid } : {}) },
        created: true,
      };
    });
  }

  return {
    invite: (email, now) => {
      const clean = normalizeEmail(email);
      if (!isValidEmail(clean)) {
        throw new Error('Invalid e-mail address.');
      }
      const result = statements.addInvite.run(clean, now);
      return Number(result.changes) > 0;
    },

    uninvite: (email) => {
      const clean = normalizeEmail(email);
      if (!isValidEmail(clean)) {
        throw new Error('Invalid e-mail address.');
      }
      const result = statements.removeInvite.run(clean);
      return Number(result.changes) > 0;
    },

    invitations: () => statements.listInvites.all().map((row) => String(row['email'])),

    admit,

    account: (issuer, subject) => {
      const row = statements.findAccount.get(issuer, subject);
      return row === undefined ? undefined : toAccount(row);
    },

    homeOf: (accountId) => {
      const row = statements.homeOf.get(accountId);
      return row === undefined ? undefined : toHome(row);
    },

    membersOf: (home) => statements.membersOf.all(home).map(toAccount),

    homes: () => statements.listHomes.all().map(toHome),

    home: (name) => {
      const row = statements.findHome.get(name);
      return row === undefined ? undefined : toHome(row);
    },

    retired: (name) => statements.findRetired.get(name) !== undefined,

    retiredHome: (name) => {
      const row = statements.findRetiredHome.get(name);
      return row === undefined ? undefined : toRetiredHome(row);
    },

    unreleasedRetiredHomes: () => statements.unreleasedRetiredHomes.all().map(toRetiredHome),

    releaseRetiredUid: (name) => {
      const result = statements.releaseRetiredUid.run(name);
      return Number(result.changes) > 0;
    },

    removeHome: (name, now) =>
      transact(database, () => {
        const homeRow = statements.findHome.get(name);
        if (homeRow === undefined) return false;
        const uid = homeRow['uid'] === null || homeRow['uid'] === undefined ? null : Number(homeRow['uid']);
        statements.deleteMemberships.run(name);
        statements.deleteOrphanAccounts.run();
        statements.deleteHome.run(name);
        statements.retireHome.run(name, now, uid, uid === null ? 1 : 0);
        return true;
      }),

    close: () => {
      database.close();
    },
  };
}
