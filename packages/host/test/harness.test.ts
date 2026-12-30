import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reserveFreePortRange } from './support/harness.ts';

function assertDisjoint(ranges: ReadonlyArray<{ readonly first: number; readonly count: number }>): void {
  const seen = new Set<number>();
  for (const range of ranges) {
    for (let port = range.first; port < range.first + range.count; port += 1) {
      expect(seen.has(port)).toBe(false);
      seen.add(port);
    }
  }
}

describe('host test harness port lease coordination', () => {
  it('assigns disjoint ranges quickly under simultaneous Promise.all reservations', async () => {
    const root = mkdtempSync(join(tmpdir(), 'flightdeck-harness-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, 'leases.sqlite');

    const startedAt = Date.now();
    const ranges = await Promise.all(Array.from({ length: 8 }, () => reserveFreePortRange(3, { dbPath })));
    const elapsedMs = Date.now() - startedAt;

    assertDisjoint(ranges);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it('waits asynchronously across a cross-process lock holder without blocking the event loop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'flightdeck-harness-xproc-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dbPath = join(root, 'leases.sqlite');

    const holder = spawn(
      process.execPath,
      [
        '-e',
        [
          "import { DatabaseSync } from 'node:sqlite';",
          'const db = new DatabaseSync(process.argv[1]);',
          "db.exec('BEGIN IMMEDIATE;');",
          "db.exec('CREATE TABLE IF NOT EXISTS leases (first INTEGER NOT NULL, count INTEGER NOT NULL, pid INTEGER NOT NULL, at INTEGER NOT NULL);');",
          'let done = false;',
          "let input = '';",
          'const release = () => {',
          '  if (done) return;',
          '  done = true;',
          '  clearTimeout(watchdog);',
          "  db.exec('COMMIT;');",
          '  db.close();',
          '  process.stdin.destroy();',
          '};',
          'const watchdog = setTimeout(release, 10_000);',
          "process.stdin.on('data', (chunk) => {",
          "  input += chunk.toString('utf8');",
          "  if (input.includes('RELEASE')) release();",
          '});',
          "process.stdin.once('end', release);",
          "process.stdin.once('close', release);",
          'process.stdin.resume();',
          "process.stdout.write('LOCKED\\n');",
        ].join(' '),
        '--input-type=module',
        dbPath,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    holder.stdin.on('error', () => {});
    onTestFinished(async () => {
      if (holder.exitCode === null && holder.signalCode === null) {
        holder.kill('SIGKILL');
        await new Promise<void>((resolveExit) => holder.once('exit', () => resolveExit()));
      }
    });

    await new Promise<void>((resolveLocked, rejectLocked) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(
        () => rejectLocked(new Error(`Holder timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        5_000,
      );
      holder.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('LOCKED\n')) {
          clearTimeout(timer);
          resolveLocked();
        }
      });
      holder.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      holder.once('exit', (code) => {
        clearTimeout(timer);
        if (!stdout.includes('LOCKED\n')) {
          rejectLocked(new Error(`Holder exited early (${String(code)}):\n${stderr}`));
        }
      });
    });

    let eventLoopTickedWhileWaiting = false;
    let settled = false;
    const pending = Promise.all([
      reserveFreePortRange(3, { dbPath }),
      reserveFreePortRange(3, { dbPath }),
    ]).then((result) => {
      settled = true;
      return result;
    });

    await new Promise<void>((resolveTick) => {
      setTimeout(() => {
        if (!settled) {
          eventLoopTickedWhileWaiting = true;
        }
        if (holder.exitCode === null && holder.signalCode === null) {
          holder.stdin.end('RELEASE\n');
        }
        resolveTick();
      }, 20);
    });

    const ranges = await pending;
    expect(eventLoopTickedWhileWaiting).toBe(true);
    assertDisjoint(ranges);
  });
});
