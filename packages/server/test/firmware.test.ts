import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FirmwareStore,
  maxFirmwareBytes,
  maxFirmwareOfferBytes,
  minFirmwareOfferBytes,
} from '../src/firmware.ts';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function makeImage(size = minFirmwareOfferBytes, magic = 0xe9): Buffer {
  const buffer = Buffer.alloc(size, 0x42);
  buffer[0] = magic;
  return buffer;
}

let dir: string;
let outsideDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flightdeck-fw-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'flightdeck-fw-out-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('FirmwareStore', () => {
  it('reports no firmware when the folder is empty or missing', () => {
    expect(new FirmwareStore(dir).status()).toEqual({ available: null, error: null });
    expect(new FirmwareStore(join(dir, 'missing')).status()).toEqual({ available: null, error: null });
  });

  it('reads VERSION + firmware.bin and refreshes when the file changes', () => {
    const first = makeImage(minFirmwareOfferBytes);
    writeFileSync(join(dir, 'VERSION'), '0.2.0\n');
    writeFileSync(join(dir, 'firmware.bin'), first);

    const store = new FirmwareStore(dir);
    expect(store.status()).toEqual({
      available: { version: '0.2.0', sha256: sha256(first), size: first.length },
      error: null,
    });
    expect(store.read()?.bytes.equals(first)).toBe(true);

    const second = makeImage(minFirmwareOfferBytes + 128);
    writeFileSync(join(dir, 'VERSION'), '0.2.1\n');
    writeFileSync(join(dir, 'firmware.bin'), second);
    const future = new Date(Date.now() + 5000);
    utimesSync(join(dir, 'VERSION'), future, future);
    utimesSync(join(dir, 'firmware.bin'), future, future);

    expect(store.current()).toEqual({ version: '0.2.1', sha256: sha256(second), size: second.length });
    expect(store.read()?.bytes.equals(second)).toBe(true);
  });

  it('reads manifest.json with a custom file and validates sha256', () => {
    const image = makeImage(minFirmwareOfferBytes + 512);
    const sum = sha256(image);
    writeFileSync(join(dir, 'wall-0.3.0.bin'), image);
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ version: '0.3.0', file: 'wall-0.3.0.bin', sha256: sum }),
    );
    const store = new FirmwareStore(dir);
    expect(store.current()).toEqual({ version: '0.3.0', sha256: sum, size: image.length });
    expect(store.read()?.offer.sha256).toBe(sum);
  });

  it('enforces wall offer size and version boundaries as well as the 4 MB read ceiling', () => {
    const store = new FirmwareStore(dir);
    const maxVersion = '1'.repeat(23);
    const ok = makeImage(minFirmwareOfferBytes);
    writeFileSync(join(dir, 'VERSION'), `${maxVersion}\n`);
    writeFileSync(join(dir, 'firmware.bin'), ok);
    expect(store.status().available?.version).toBe(maxVersion);

    writeFileSync(join(dir, 'VERSION'), `${'1'.repeat(24)}\n`);
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/valid version/i);

    writeFileSync(join(dir, 'VERSION'), '0.2.0\n');
    writeFileSync(join(dir, 'firmware.bin'), makeImage(minFirmwareOfferBytes - 1));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/too small/i);
    expect(store.read()).toBeUndefined();

    writeFileSync(join(dir, 'firmware.bin'), makeImage(maxFirmwareOfferBytes + 1));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/partition/i);
    expect(store.read()).toBeUndefined();

    writeFileSync(join(dir, 'firmware.bin'), Buffer.alloc(maxFirmwareBytes + 1, 0xe9));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/4 MB/i);
  });

  it('rejects a sha256 mismatch, wrong magic byte, and empty file', () => {
    const image = makeImage(minFirmwareOfferBytes);
    writeFileSync(join(dir, 'firmware.bin'), image);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.2.0', sha256: '0'.repeat(64) }));
    const store = new FirmwareStore(dir);
    expect(store.status().error).toMatch(/checksum/i);
    expect(store.read()).toBeUndefined();

    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
    writeFileSync(join(dir, 'firmware.bin'), makeImage(minFirmwareOfferBytes, 0x00));
    expect(store.status().error).toMatch(/ESP32/i);

    writeFileSync(join(dir, 'firmware.bin'), Buffer.alloc(0));
    expect(store.status().error).toMatch(/empty/i);
  });

  it('rejects path traversal and symlinks leaving the firmware folder', () => {
    const secret = makeImage(minFirmwareOfferBytes);
    const outsideFile = join(outsideDir, 'secret.bin');
    writeFileSync(outsideFile, secret);

    const store = new FirmwareStore(dir);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.2.0', file: '../secret.bin' }));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/inside/i);

    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.2.0', file: outsideFile }));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/inside/i);

    symlinkSync(outsideFile, join(dir, 'link.bin'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.2.0', file: 'link.bin' }));
    expect(store.status().available).toBeNull();
    expect(store.status().error).toMatch(/inside/i);
  });

  it('rejects malformed manifest.json, bad versions, and firmware without metadata', () => {
    const store = new FirmwareStore(dir);
    writeFileSync(join(dir, 'firmware.bin'), makeImage(minFirmwareOfferBytes));
    expect(store.status().error).toMatch(/VERSION|manifest/i);

    writeFileSync(join(dir, 'VERSION'), 'bad version\n');
    expect(store.status().error).toMatch(/valid version/i);

    writeFileSync(join(dir, 'manifest.json'), '{not json');
    expect(store.status().error).toMatch(/not valid JSON/i);
  });
});
