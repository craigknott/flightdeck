import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Sqlite from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claimFolder } from '../src/lock.ts';

const pause = vi.hoisted(() => ({ afterCommit: undefined as (() => void) | undefined }));

vi.mock('node:sqlite', async (importOriginal) => {
  const real = await importOriginal<typeof Sqlite>();
  class PausedDatabase extends real.DatabaseSync {
    override exec(sql: string): void {
      super.exec(sql);
      if (sql === 'COMMIT') pause.afterCommit?.();
    }
  }
  return { ...real, DatabaseSync: PausedDatabase };
});

let folder = '';
const file = () => join(folder, 'lock.db');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-lock-order-'));
});
afterEach(() => {
  pause.afterCommit = undefined;
  rmSync(folder, { recursive: true, force: true });
});

function claimInAnotherProcess(clock: number): string {
  const module = new URL('../src/lock.ts', import.meta.url).href;
  const script = `
    const { AlreadyRunningError, claimFolder } = await import(${JSON.stringify(module)});
    try {
      const claimed = claimFolder(${JSON.stringify(folder)}, ${JSON.stringify(file())}, () => ${String(clock)});
      console.log('claimed ' + String(claimed.start));
      claimed.release();
    } catch (cause) {
      console.log(cause instanceof AlreadyRunningError ? 'refused' : 'failed ' + String(cause));
    }
  `;
  const other = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  return other.stdout.trim();
}

it('lets no other process claim the folder between the commit of the start number and the return', () => {
  for (const otherClock of [0, 5000]) {
    const seen: string[] = [];
    let pauses = 0;
    pause.afterCommit = () => {
      pauses += 1;
      seen.push(claimInAnotherProcess(otherClock));
    };
    const first = claimFolder(folder, file(), () => 1000);
    pause.afterCommit = undefined;
    expect(pauses).toBe(1);
    expect(seen).toEqual(['refused']);

    expect(claimInAnotherProcess(otherClock)).toBe('refused');
    first.release();

    const after = claimInAnotherProcess(0);
    expect(after).toBe(`claimed ${String(first.start + 1)}`);
  }
});
