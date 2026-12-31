import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FirmwareStore } from '../../packages/server/src/firmware.ts';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const backupScript = join(repoRoot, 'firmware', 'backup.sh');
const flashScript = join(repoRoot, 'firmware', 'flash.sh');
const restoreScript = join(repoRoot, 'firmware', 'restore.sh');
const flashSize = 8_388_608;

function makeFlashImage(fillByte: number): Buffer {
  const buf = Buffer.alloc(flashSize, fillByte);
  buf[0] = 0xe9;
  buf[1] = 0x02;
  return buf;
}

function makeOtaImage(fillByte: number): Buffer {
  const buf = Buffer.alloc(150_000, fillByte);
  buf[0] = 0xe9;
  return buf;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeExecutable(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

describe('firmware shell scripts', () => {
  let root: string;
  let binDir: string;
  let backupDir: string;
  let logFile: string;
  let isolatedFlash: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'flightdeck-fw-scripts-'));
    binDir = join(root, 'bin');
    backupDir = join(root, 'backups');
    logFile = join(root, 'invocations.log');
    const isolatedFwDir = join(root, 'fw');
    const isolatedWallDir = join(isolatedFwDir, 'wall');
    isolatedFlash = join(isolatedFwDir, 'flash.sh');

    mkdirSync(binDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    mkdirSync(isolatedWallDir, { recursive: true });
    copyFileSync(flashScript, isolatedFlash);
    chmodSync(isolatedFlash, 0o755);
    writeFileSync(join(isolatedWallDir, 'VERSION'), '0.2.0\n');

    writeExecutable(
      join(binDir, 'esptool.py'),
      `#!/usr/bin/env bash
set -euo pipefail
echo "esptool $*" >> "${logFile}"
if [[ "$*" == *"read_flash"* ]]; then
  out="\${@: -1}"
  node -e "const b = Buffer.alloc(${flashSize}, 0x42); b[0] = 0xe9; require('node:fs').writeFileSync(process.argv[1], b);" "$out"
fi
`,
    );
    writeExecutable(
      join(binDir, 'pio'),
      `#!/usr/bin/env bash
set -euo pipefail
echo "pio $*" >> "${logFile}"
dir=""
args=("$@")
for ((i=0; i<\${#args[@]}; i++)); do
  if [[ "\${args[$i]}" == "-d" ]]; then
    dir="\${args[$((i+1))]}"
  fi
done
if [[ -n "$dir" ]]; then
  mkdir -p "$dir/.pio/build/wall"
  node -e "const b = Buffer.alloc(Number(process.argv[2]), 0x11); b[0] = Number(process.argv[3]); require('node:fs').writeFileSync(process.argv[1], b);" "$dir/.pio/build/wall/firmware.bin" "\${FAKE_IMAGE_BYTES:-150000}" "\${FAKE_IMAGE_FIRST:-233}"
fi
`,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const envWithStubs = () => ({
    ...process.env,
    PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
  });

  const writeBackup = (name: string, bytes: Buffer, sidecar?: string) => {
    const file = join(backupDir, name);
    writeFileSync(file, bytes);
    if (sidecar !== undefined) writeFileSync(`${file}.sha256`, sidecar);
    return file;
  };

  const makeFakePort = () => {
    const port = join(root, 'fake-tty');
    writeFileSync(port, '');
    return port;
  };

  it('requires a valid checksum sidecar on every restore path and rejects zero baud', () => {
    const port = makeFakePort();
    const bytes = makeFlashImage(0x55);
    const digest = sha256(bytes);

    const noSidecar = writeBackup('no-sidecar.bin', bytes);
    expect(
      spawnSync(restoreScript, ['--backup', noSidecar, '--port', port, '--yes'], {
        env: envWithStubs(),
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);

    const badSidecar = writeBackup('bad-sidecar.bin', bytes, 'not-a-valid-sha  bad-sidecar.bin\n');
    expect(
      spawnSync(restoreScript, ['--backup', badSidecar, '--port', port, '--yes'], {
        env: envWithStubs(),
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);

    const wrongSidecar = writeBackup('wrong-sidecar.bin', bytes, `${'0'.repeat(64)}  wrong-sidecar.bin\n`);
    expect(
      spawnSync(restoreScript, ['--backup', wrongSidecar, '--port', port, '--yes'], {
        env: envWithStubs(),
        encoding: 'utf8',
      }).status,
    ).not.toBe(0);

    const valid = writeBackup('valid.bin', bytes, `${digest}  valid.bin\n`);
    const zeroBaud = spawnSync(restoreScript, ['--backup', valid, '--port', port, '--baud', '0', '--yes'], {
      env: envWithStubs(),
      encoding: 'utf8',
    });
    expect(zeroBaud.status).not.toBe(0);
    expect(zeroBaud.stderr).toContain('--baud');

    expect(existsSync(logFile)).toBe(false);

    const positionalOk = spawnSync(restoreScript, [valid, '--port', port, '--yes'], {
      env: envWithStubs(),
      encoding: 'utf8',
    });
    expect(positionalOk.status, positionalOk.stderr).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toContain('valid.bin');

    const older = writeBackup('older.bin', bytes, `${digest}  older.bin\n`);
    const newer = writeBackup('newer space.bin', bytes, `${digest}  newer space.bin\n`);
    utimesSync(valid, new Date('2026-06-01T00:00:00Z'), new Date('2026-06-01T00:00:00Z'));
    utimesSync(older, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    utimesSync(newer, new Date('2027-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'));

    const latestOk = spawnSync(
      restoreScript,
      ['--latest', '--backup-dir', backupDir, '--port', port, '--yes'],
      {
        env: envWithStubs(),
        encoding: 'utf8',
      },
    );
    expect(latestOk.status, latestOk.stderr).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toContain('newer space.bin');
  });

  it('rejects firmware server values rejected by words.cpp and stages immutable OTA bundles safely', () => {
    const bytes = makeFlashImage(0x33);
    const digest = sha256(bytes);
    writeBackup('valid.bin', bytes, `${digest}  valid.bin\n`);

    for (const bad of [
      'flightdeck:65536',
      'bad_host',
      'flightdeck:',
      'flightdeck:abc',
      'flightdeck:0',
      'https://',
      'https://192.168.1.5',
      'https://flightdeck:443',
      'https://wall.example.com.',
      'https://wall.example.com/',
      'https://https://wall.example.com',
      'http://wall.example.com',
    ]) {
      const result = spawnSync(isolatedFlash, ['--server', bad, '--backup-dir', backupDir, '--build-only'], {
        env: envWithStubs(),
        encoding: 'utf8',
      });
      expect(result.status, bad).not.toBe(0);
    }

    const found = spawnSync(isolatedFlash, ['--backup-dir', backupDir, '--build-only'], {
      env: { ...envWithStubs(), WALL_SERVER: '' },
      encoding: 'utf8',
    });
    expect(found.status, found.stderr).toBe(0);
    expect(found.stdout).toContain('found by the wall on its network');

    for (const good of ['https://wall.example.com', 'https://wall.example.com:8443', 'https://1.2.3.4x']) {
      const safe = spawnSync(isolatedFlash, ['--server', good, '--backup-dir', backupDir, '--build-only'], {
        env: envWithStubs(),
        encoding: 'utf8',
      });
      expect(safe.status, safe.stderr).toBe(0);
      expect(safe.stdout).toContain(`Building firmware for server ${good}...`);
    }

    const repoBin = join(repoRoot, 'firmware', 'wall', '.pio', 'build', 'wall', 'firmware.bin');
    const beforeRepoBin = existsSync(repoBin) ? sha256(readFileSync(repoBin)) : null;

    const stageDir = join(root, 'ota');
    const ota = spawnSync(
      isolatedFlash,
      ['--server', '192.168.1.5:8770', '--backup-dir', backupDir, '--build-only', '--stage-ota', stageDir],
      {
        env: envWithStubs(),
        encoding: 'utf8',
      },
    );
    expect(ota.status, ota.stderr).toBe(0);
    const afterRepoBin = existsSync(repoBin) ? sha256(readFileSync(repoBin)) : null;
    expect(afterRepoBin).toBe(beforeRepoBin);

    const manifestPath = join(stageDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      version: string;
      file: string;
      sha256: string;
    };
    expect(manifest.file).toMatch(/^firmware-[0-9a-f]{12}\.bin$/);
    const store = new FirmwareStore(stageDir);
    const current = store.current();
    expect(current?.sha256).toBe(manifest.sha256);
    expect(store.read()?.offer.sha256).toBe(manifest.sha256);

    const corruptDest = join(stageDir, manifest.file);
    writeFileSync(corruptDest, makeOtaImage(0x99));
    const priorManifest = JSON.stringify({
      version: '0.1.9',
      file: 'previous.bin',
      sha256: 'a'.repeat(64),
    });
    writeFileSync(manifestPath, priorManifest);

    const clash = spawnSync(
      isolatedFlash,
      ['--server', '192.168.1.5:8770', '--backup-dir', backupDir, '--build-only', '--stage-ota', stageDir],
      {
        env: envWithStubs(),
        encoding: 'utf8',
      },
    );
    expect(clash.status).not.toBe(0);
    expect(readFileSync(manifestPath, 'utf8')).toBe(priorManifest);
  });

  it('stages only the selected Rust image with the matching prototype version', () => {
    const backup = makeFlashImage(0x33);
    writeBackup('valid.bin', backup, `${sha256(backup)}  valid.bin\n`);
    const fw = join(root, 'fw');
    const stage = join(root, 'ota');
    const version = '0.2.0-rust.1';
    const build = join(fw, 'wall/.pio/build/rust-shared');
    mkdirSync(join(fw, 'rust'));
    mkdirSync(join(fw, 'test'));
    mkdirSync(build, { recursive: true });
    symlinkSync(join(repoRoot, 'packages'), join(root, 'packages'), 'dir');
    copyFileSync(join(import.meta.dirname, 'ram.ts'), join(fw, 'test/ram.ts'));
    writeFileSync(join(fw, 'rust/VERSION'), version);
    writeFileSync(
      join(build, 'firmware.map'),
      `.dram0.data 0x3fc94320 0x5674
.noinit 0x3fc99994 0x0
.dram0.bss 0x3fc99998 0xb5f0
0x3fca4f88 _heap_start
0x42004a90 fd_picture
0x3fc99a70 wallTransfer`,
    );
    const run = (...flags: string[]) =>
      spawnSync(isolatedFlash, ['--backup-dir', backupDir, '--stage-ota', stage, ...flags], {
        env: { ...envWithStubs(), WALL_SERVER: '' },
        encoding: 'utf8',
      });
    expect(run('--rust').stderr).toContain('--rust requires --build-only');
    expect(existsSync(logFile)).toBe(false);
    expect(run('--build-only').status).toBe(0);
    const manifest = join(stage, 'manifest.json');
    const before = readFileSync(manifest, 'utf8');
    const image = makeOtaImage(0x22);
    image.writeUInt16LE(9, 12);
    image.write(`Version ${version}0\0`, 512);
    writeFileSync(join(build, 'firmware.bin'), image);
    const refused = run('--rust', '--build-only');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('Wrong embedded version');
    expect(readFileSync(manifest, 'utf8')).toBe(before);
    image.write(`Version ${version}\0`, 512);
    writeFileSync(join(build, 'firmware.bin'), image);
    const accepted = run('--rust', '--build-only');
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toContain(`-c ${fw}/rust/platformio.ini -e rust-shared`);
    expect(new FirmwareStore(stage).read()?.offer).toMatchObject({ version, sha256: sha256(image) });
  });

  it('stages no build that a wall would refuse, and leaves the staged update as it was', () => {
    const backup = makeFlashImage(0x33);
    writeBackup('valid.bin', backup, `${sha256(backup)}  valid.bin\n`);
    const stageDir = join(root, 'ota');
    mkdirSync(stageDir);
    const manifestPath = join(stageDir, 'manifest.json');
    const prior = JSON.stringify({ version: '0.1.9', file: 'previous.bin', sha256: 'a'.repeat(64) });
    writeFileSync(manifestPath, prior);
    const versionFile = join(root, 'fw', 'wall', 'VERSION');
    const stage = (env: Record<string, string>, version = '0.2.0') => {
      writeFileSync(versionFile, `${version}\n`);
      return spawnSync(
        isolatedFlash,
        ['--server', '192.168.1.5:8770', '--backup-dir', backupDir, '--build-only', '--stage-ota', stageDir],
        { env: { ...envWithStubs(), ...env }, encoding: 'utf8' },
      );
    };
    const refused: [Record<string, string>, string][] = [
      [{ FAKE_IMAGE_BYTES: '100000' }, '0.2.0'],
      [{ FAKE_IMAGE_BYTES: '3342336' }, '0.2.0'],
      [{ FAKE_IMAGE_FIRST: '0' }, '0.2.0'],
      [{}, 'v'.repeat(24)],
      [{}, '0.2.0"'],
      [{}, '0.2. 0'],
      [{}, '0.2.\n0'],
      [{}, '0.2.\t0'],
      [{}, ''],
    ];
    for (const [env, version] of refused) {
      const result = stage(env, version);
      expect(result.status, JSON.stringify([env, version])).not.toBe(0);
      expect(readFileSync(manifestPath, 'utf8')).toBe(prior);
      expect(readdirSync(stageDir)).toEqual(['manifest.json']);
    }
    const trimmed = stage({ FAKE_IMAGE_BYTES: '100001' }, '  0.2.0  ');
    expect(trimmed.status, trimmed.stderr).toBe(0);
    expect(new FirmwareStore(stageDir).current()?.version).toBe('0.2.0');
    for (const env of [{ FAKE_IMAGE_BYTES: '100001' }, { FAKE_IMAGE_BYTES: '3342335' }]) {
      const result = stage(env, 'v'.repeat(23));
      expect(result.status, result.stderr).toBe(0);
      expect(new FirmwareStore(stageDir).current()?.size).toBe(Number(env.FAKE_IMAGE_BYTES));
    }
  });

  it('rejects zero baud and publishes non-colliding backups when invoked concurrently', async () => {
    const port = makeFakePort();
    const zeroBaud = spawnSync(backupScript, ['--port', port, '--out', backupDir, '--baud', '0'], {
      env: envWithStubs(),
      encoding: 'utf8',
    });
    expect(zeroBaud.status).not.toBe(0);
    expect(zeroBaud.stderr).toContain('--baud');

    const runBackup = () =>
      new Promise<number | null>((resolveCode) => {
        const child = spawn(backupScript, ['--port', port, '--out', backupDir], {
          env: envWithStubs(),
          stdio: 'ignore',
        });
        child.once('exit', (code) => resolveCode(code));
      });

    const codes = await Promise.all([runBackup(), runBackup()]);
    expect(codes).toEqual([0, 0]);
    const files = readdirSync(backupDir).filter((name) => name.endsWith('.bin'));
    const sidecars = readdirSync(backupDir).filter((name) => name.endsWith('.bin.sha256'));
    expect(files).toHaveLength(2);
    expect(sidecars).toHaveLength(2);
  });
});
