import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { AlreadyRunningError, lockFolder } from '../src/lock.ts';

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
