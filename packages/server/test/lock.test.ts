import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { claimFolder as exportedClaimFolder } from '../src/index.ts';
import { AlreadyRunningError, claimFolder, LockFileError, lockFolder } from '../src/lock.ts';

let folder = '';
const file = () => join(folder, 'lock.db');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-lock-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe('the lock of a data folder', () => {
  it('lets only one Flightdeck use the folder at a time', () => {
    const unlock = lockFolder(folder, file());
    expect(() => lockFolder(folder, file())).toThrow(AlreadyRunningError);
    unlock();
    lockFolder(folder, file())();
  });

  it('is free again after the other Flightdeck was killed', async () => {
    const module = new URL('../src/lock.ts', import.meta.url).href;
    const script = `
      const { lockFolder } = await import(${JSON.stringify(module)});
      lockFolder(${JSON.stringify(folder)}, ${JSON.stringify(file())});
      console.log('locked');
      setInterval(() => undefined, 1000);
    `;
    const other = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => void other.kill('SIGKILL'));
    await once(other.stdout, 'data');
    expect(() => lockFolder(folder, file())).toThrow(AlreadyRunningError);
    other.kill('SIGKILL');
    await once(other, 'exit');
    lockFolder(folder, file())();
  });
});

describe('claimFolder start numbering', () => {
  it('exports claimFolder from index.ts and floors the clock on first claim, at least 1', () => {
    expect(exportedClaimFolder).toBe(claimFolder);

    const first = claimFolder(folder, file(), () => 1_700_000_123.89);
    expect(first.start).toBe(1_700_000_123);
    first.release();

    const otherFolder = mkdtempSync(join(tmpdir(), 'flightdeck-lock-zero-'));
    onTestFinished(() => rmSync(otherFolder, { recursive: true, force: true }));
    const atZero = claimFolder(otherFolder, join(otherFolder, 'lock.db'), () => -42.5);
    expect(atZero.start).toBe(1);
    atZero.release();
  });

  it('raises start on every claim with a standing, backward-by-a-day, or forward clock, and uses clock after deleting lock.db', () => {
    const dayMs = 86_400_000;

    const c1 = claimFolder(folder, file(), () => 10_000_000_000);
    expect(c1.start).toBe(10_000_000_000);
    c1.release();

    const c2 = claimFolder(folder, file(), () => 10_000_000_000);
    expect(c2.start).toBe(10_000_000_001);
    expect(c2.start).toBeGreaterThan(c1.start);
    c2.release();

    const c3 = claimFolder(folder, file(), () => 10_000_000_000 - dayMs);
    expect(c3.start).toBe(10_000_000_002);
    expect(c3.start).toBeGreaterThan(c2.start);
    c3.release();

    const c4 = claimFolder(folder, file(), () => 10_005_000_000.7);
    expect(c4.start).toBe(10_005_000_000);
    expect(c4.start).toBeGreaterThan(c3.start);
    c4.release();

    rmSync(file(), { force: true });
    const c5 = claimFolder(folder, file(), () => 20_000_000_000.4);
    expect(c5.start).toBe(20_000_000_000);
    expect(c5.start).toBeGreaterThan(c4.start);
    c5.release();
  });

  it('recovers when the stored start value is not a safe non-negative integer', () => {
    const initial = claimFolder(folder, file(), () => 5000);
    expect(initial.start).toBe(5000);
    initial.release();

    for (const bad of ['not-a-number', null, -9, 12.75, '9007199254740999']) {
      const raw = new DatabaseSync(file());
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { readonly name: string }[];
      expect(tables.length).toBe(1);
      const table = tables[0]!.name;
      const cols = raw.prepare(`PRAGMA table_info(${table})`).all() as { readonly name: string }[];
      const valueCol = cols.find((col) => col.name !== 'id')?.name ?? cols[0]!.name;
      raw.prepare(`UPDATE ${table} SET ${valueCol} = ?`).run(bad);
      raw.close();

      const recovered = claimFolder(folder, file(), () => 777);
      expect(recovered.start).toBe(777);
      recovered.release();
    }

    const rawBig = new DatabaseSync(file());
    const tableInfo = rawBig
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .get() as { readonly name: string };
    const cols = rawBig.prepare(`PRAGMA table_info(${tableInfo.name})`).all() as { readonly name: string }[];
    const valueCol = cols.find((col) => col.name !== 'id')?.name ?? cols[0]!.name;
    rawBig.exec(`UPDATE ${tableInfo.name} SET ${valueCol} = 9007199254740999`);
    rawBig.close();

    const afterUnsafeInt = claimFolder(folder, file(), () => 888);
    expect(afterUnsafeInt.start).toBe(888);
    afterUnsafeInt.release();
  });

  it('throws AlreadyRunningError on an overlapping claim and hands out a larger start after release', () => {
    const first = claimFolder(folder, file(), () => 1000);
    first.release();

    const second = claimFolder(folder, file(), () => 2000);
    expect(second.start).toBe(2000);
    expect(() => claimFolder(folder, file(), () => 1500)).toThrow(AlreadyRunningError);
    second.release();

    const third = claimFolder(folder, file(), () => 500);
    expect(third.start).toBeGreaterThan(first.start);
    expect(third.start).toBeGreaterThan(second.start);
    expect(third.start).toBe(2001);
    third.release();
  });

  it('hands out a start larger than a killed child process that held the folder', async () => {
    const module = new URL('../src/lock.ts', import.meta.url).href;
    const script = `
      const { claimFolder } = await import(${JSON.stringify(module)});
      const claimed = claimFolder(${JSON.stringify(folder)}, ${JSON.stringify(file())}, () => 9_000_000);
      console.log(String(claimed.start));
      setInterval(() => undefined, 1000);
    `;
    const other = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => void other.kill('SIGKILL'));
    const [chunk] = (await once(other.stdout, 'data')) as [Buffer];
    const killedStart = Number(chunk.toString('utf8').trim());
    expect(killedStart).toBe(9_000_000);
    expect(() => claimFolder(folder, file(), () => 100)).toThrow(AlreadyRunningError);

    other.kill('SIGKILL');
    await once(other, 'exit');

    const next = claimFolder(folder, file(), () => 100);
    expect(next.start).toBeGreaterThan(killedStart);
    expect(next.start).toBe(9_000_001);
    next.release();
  });

  it('takes over an empty lock file of an older Flightdeck and leaves only lock.db after release', () => {
    writeFileSync(file(), '');
    const first = claimFolder(folder, file(), () => 4000);
    expect(first.start).toBe(4000);
    expect(() => claimFolder(folder, file(), () => 4000)).toThrow(AlreadyRunningError);
    first.release();
    expect(readdirSync(folder)).toEqual(['lock.db']);
    const second = claimFolder(folder, file(), () => 0);
    expect(second.start).toBe(4001);
    second.release();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names the lock file when it cannot be written, and claims it once it can',
    () => {
      writeFileSync(file(), '');
      chmodSync(file(), 0o444);
      let refusal: unknown;
      try {
        claimFolder(folder, file(), () => 7000);
      } catch (cause) {
        refusal = cause;
      }
      expect(refusal).toBeInstanceOf(LockFileError);
      expect(refusal).not.toBeInstanceOf(AlreadyRunningError);
      expect((refusal as Error).message).toBe(
        `Flightdeck cannot write its lock file ${file()}. Give the user that runs Flightdeck permission to write that file and its folder ${folder}.`,
      );

      chmodSync(file(), 0o644);
      const first = claimFolder(folder, file(), () => 7000);
      expect(first.start).toBe(7000);
      expect(() => claimFolder(folder, file(), () => 7000)).toThrow(AlreadyRunningError);
      first.release();
      const second = claimFolder(folder, file(), () => 0);
      expect(second.start).toBe(7001);
      second.release();
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names the folder when an old lock file can be written but its folder cannot, and claims after the folder can',
    () => {
      writeFileSync(file(), '');
      chmodSync(file(), 0o644);
      chmodSync(folder, 0o500);
      let refusal: unknown;
      try {
        claimFolder(folder, file(), () => 9000);
      } catch (cause) {
        refusal = cause;
      } finally {
        chmodSync(folder, 0o700);
      }
      expect(refusal).toBeInstanceOf(LockFileError);
      expect(refusal).not.toBeInstanceOf(AlreadyRunningError);
      expect((refusal as Error).message).toBe(
        `Flightdeck cannot write its lock file ${file()}. Give the user that runs Flightdeck permission to write that file and its folder ${folder}.`,
      );
      expect((refusal as Error & { cause: { errcode: number } }).cause.errcode & 0xff).toBe(8);

      const claim = claimFolder(folder, file(), () => 9000);
      expect(claim.start).toBe(9000);
      expect(() => claimFolder(folder, file(), () => 9000)).toThrow(AlreadyRunningError);
      claim.release();
    },
  );

  it('keeps an error of the clock as it is, whatever its words, and leaves the folder free', () => {
    const clockError = new Error('The clock is busy and locked.');
    let thrown: unknown;
    try {
      claimFolder(folder, file(), () => {
        throw clockError;
      });
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBe(clockError);
    const next = claimFolder(folder, file(), () => 300);
    expect(next.start).toBe(300);
    next.release();
  });

  it('keeps an error of the database that is not about another process as it is', () => {
    const raw = new DatabaseSync(file());
    raw.exec('CREATE TABLE starts (id INTEGER PRIMARY KEY CHECK (id = 1), start INTEGER)');
    raw.exec(
      "CREATE TRIGGER refuse BEFORE INSERT ON starts BEGIN SELECT RAISE(ABORT, 'the database is busy and locked'); END",
    );
    raw.close();
    let thrown: unknown;
    try {
      claimFolder(folder, file(), () => 300);
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(AlreadyRunningError);
    expect(thrown).not.toBeInstanceOf(LockFileError);
    expect((thrown as Error).message).toBe('the database is busy and locked');
    const free = new DatabaseSync(file());
    free.exec('BEGIN EXCLUSIVE');
    free.close();
  });
});
