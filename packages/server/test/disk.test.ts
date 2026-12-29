import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realDisk } from '../src/disk.ts';

let folder = '';

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-disk-'));
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe('reading from the real disk', () => {
  it('gives the text of a file', () => {
    writeFileSync(join(folder, 'a.json'), '{"a":1}\n');
    expect(realDisk.read(join(folder, 'a.json'))).toBe('{"a":1}\n');
  });

  it('says that a file is not there only when the system says so', () => {
    expect(realDisk.read(join(folder, 'absent.json'))).toBeUndefined();
  });

  it('fails when it cannot tell whether the file is there', () => {
    writeFileSync(join(folder, 'file'), 'x');
    mkdirSync(join(folder, 'inner'));
    expect(() => realDisk.read(join(folder, 'file', 'under-a-file.json'))).toThrow(/ENOTDIR/);
    expect(() => realDisk.read(join(folder, 'inner'))).toThrow(/EISDIR/);
    expect(() => realDisk.read(join(folder, `${'n'.repeat(5000)}.json`))).toThrow(/ENAMETOOLONG/);
  });
});
