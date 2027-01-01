import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxFirmwareOfferBytes, minFirmwareOfferBytes } from '../../packages/server/src/firmware.ts';

type Prototype = 'rust' | 'blood' | 'blood-app' | 'blood-direct';

export function measure(map: string, image: Buffer, decoder: Prototype | 'stock', shared: boolean) {
  if (
    image.length < minFirmwareOfferBytes ||
    image.length > maxFirmwareOfferBytes ||
    image[0] !== 0xe9 ||
    image.readUInt16LE(12) !== 9
  ) {
    throw new Error('Expected an ESP32-S3 application image within the wall update limits.');
  }
  const section = (name: string) => {
    const sectionName = name.replaceAll('.', '\\.');
    const size = new RegExp(`^${sectionName}\\s+0x[\\da-f]+\\s+(0x[\\da-f]+)\\b`, 'm').exec(map)?.[1];
    if (!size) throw new Error(`Missing section ${name}`);
    return Number(size);
  };
  const symbol = (name: string) => new RegExp(`^\\s*(0x[\\da-f]+)\\s+${name}\\b`, 'm').exec(map)?.[1];
  const start = symbol('_heap_start');
  if (!start) throw new Error('Missing _heap_start');
  if (Boolean(symbol('fd_picture')) !== (decoder === 'rust'))
    throw new Error('Unexpected fd_picture linkage');
  for (const name of ['begin', 'picture', 'frame', 'solid', 'compose', 'rgb888']) {
    if (Boolean(symbol(`fd_blood_${name}`)) !== (decoder === 'blood'))
      throw new Error(`Unexpected fd_blood_${name} linkage`);
  }
  for (const name of ['setup', 'loop', 'button', 'portal_request']) {
    if (Boolean(symbol(`fd_blood_${name}`)) !== (decoder === 'blood-app' || decoder === 'blood-direct'))
      throw new Error(`Unexpected fd_blood_${name} linkage`);
  }
  const direct = decoder === 'blood-direct';
  for (const name of ['radio_event', 'sample', 'http_state', 'http_join', 'http_scan', 'http_page']) {
    if (Boolean(symbol('fd_blood_' + name)) !== direct)
      throw new Error('Unexpected fd_blood_' + name + ' linkage');
  }
  if (direct) {
    if (!symbol('app_main')) throw new Error('Missing native app_main');
    if (!map.includes('blood$wall_wall.start_wall$')) throw new Error('Missing start_wall');
    if (
      /\bfd_(?:(?:hw|check)_\w+|blood_secure_server\b)|wall_data_secure_|wall_wall\.(?:test_wall|loader_check|matrix_check|secure_check)\$/.test(
        map,
      )
    )
      throw new Error('Unexpected device binding or test image');
  }
  if (Boolean(symbol('wallTransfer')) !== shared) throw new Error('Unexpected wallTransfer linkage');
  const data = section('.dram0.data');
  const bss = section('.dram0.bss');
  const noinit = section('.noinit');
  return {
    data,
    bss,
    noinit,
    staticBytes: data + bss + noinit,
    heapStart: Number(start),
    imageBytes: image.length,
  };
}

export function measureFull(map: string, image: Buffer) {
  const owners = [...map.matchAll(/^LOAD \.pio\/build\/rust-full\/src\/(\S+)/gm)].map((m) => m[1]);
  if (owners.join(',') !== 'vendor.cpp.o') throw new Error('Unexpected application objects in Rust image');
  for (const [, file] of map.matchAll(/^LOAD (.+)$/gm)) {
    if (!file) continue;
    if (
      file === '.pio/build/rust-full/src/vendor.cpp.o' ||
      file === '.pio/build/rust-full/libFrameworkArduino.a'
    )
      continue;
    if (
      /^\.pio\/build\/rust-full\/lib[\da-f]+\/lib(?:WiFi|WiFiClientSecure|Preferences|Update|qrcodegen|ESP32 HUB75 LED MATRIX PANEL DMA Display)\.a$/.test(
        file,
      )
    )
      continue;
    if (file.endsWith('/rust/target/full/xtensa-esp32s3-none-elf/release/libwall_picture.a')) continue;
    if (/\/(?:framework-arduinoespressif32|toolchain-xtensa-esp32s3)\//.test(file)) continue;
    throw new Error('Unexpected archive or object in Rust image: ' + file);
  }
  const rust = 'libwall_picture.a(wall_picture-';
  for (const name of [
    '_Z5setupv',
    '_Z4loopv',
    '_Z27getArduinoLoopTaskStackSizev',
    'fd_http',
    'fd_event',
    'fd_transfer',
    'verifyRollbackLater',
    'fd_wifi',
    'fd_tls',
    'fd_ota_state',
    'fd_panel',
    'fd_http_start',
    'fd_hash_start',
    'fd_partition',
  ]) {
    const owner = new RegExp(`^${name}\\s+(\\S+)`, 'm').exec(map)?.[1];
    if (!owner?.includes(rust)) throw new Error(`Missing Rust owner for ${name}`);
  }
  for (const [, name, owner] of map.matchAll(/^(fd_\w+)[ \t]+(\S+)/gm)) {
    if (!owner?.includes(rust)) throw new Error('Unexpected non-Rust definition of ' + name);
  }
  return measure(map, image, 'stock', false);
}

export function checkOta(
  map: string,
  image: Buffer,
  staged: Buffer,
  version: string,
  decoder: Prototype | 'rust-full' = 'rust',
  elf?: Buffer,
) {
  if (decoder === 'rust-full') measureFull(map, image);
  else measure(map, image, decoder, true);
  if (decoder === 'blood-direct') {
    const field = (offset: number) =>
      image
        .subarray(offset, offset + 32)
        .toString('utf8')
        .split('\0')[0];
    if (image.readUInt32LE(32) !== 0xabcd5432 || field(48) !== version || field(80) !== 'flightwall')
      throw new Error('Unexpected direct image descriptor');
    const roots = /R"PEM\(([\s\S]+?)\)PEM"/.exec(readFileSync(join(wall, 'src/roots.h'), 'utf8'))?.[1];
    if (!roots || !image.includes(Buffer.from(roots + '\0'))) throw new Error('Missing production roots');
    if (!elf || !image.subarray(176, 208).equals(createHash('sha256').update(elf).digest()))
      throw new Error('Release ELF mismatch');
    if (
      image[23] !== 1 ||
      !image.subarray(-32).equals(createHash('sha256').update(image.subarray(0, -32)).digest())
    )
      throw new Error('Wrong image digest');
  }
  if (!image.equals(staged))
    throw new Error(`Staged image differs from ${decoder === 'rust-full' ? decoder : `${decoder}-shared`}`);
  if (!image.includes(Buffer.from(`Version ${version}\0`))) throw new Error('Wrong embedded version');
}

const wall = join(import.meta.dirname, '../wall');

function compile(prototype: 'blood' | 'rust', builds: string[]) {
  const config = join(import.meta.dirname, '..', prototype, 'platformio.ini');
  execFileSync('pio', ['run', '-d', wall, '-c', config, ...builds.flatMap((build) => ['-e', build])], {
    stdio: 'inherit',
    env: { ...process.env, WALL_SERVER: '' },
  });
}

export function trialBuild(variant: Prototype | 'rust-full') {
  if (variant === 'rust-full') return join(wall, '.pio/build', variant, 'firmware');
  return variant === 'blood-direct'
    ? join(wall, '../.work/blood/direct/device/build/flightwall')
    : join(wall, '.pio/build', variant + '-shared', 'firmware');
}

if (import.meta.main && ['--stage-blood', '--stage-app', '--stage-direct'].includes(process.argv[2] ?? '')) {
  const direct = process.argv[2] === '--stage-direct';
  const app = process.argv[2] === '--stage-app';
  const variant = direct ? 'blood-direct' : app ? 'blood-app' : 'blood';
  const versionOf = (folder: string) =>
    readFileSync(join(wall, '../blood', folder, 'VERSION'), 'utf8').trim();
  const version = versionOf(direct ? 'direct' : app ? 'app' : '');
  if (((app || direct) && version === versionOf('')) || (direct && version === versionOf('app')))
    throw new Error('The Blood application needs a new version');
  if (!/^[\w.-]{1,23}$/.test(version) || version === readFileSync(join(wall, 'VERSION'), 'utf8').trim())
    throw new Error('The Blood trial needs its own wall version');
  const built = trialBuild(variant);
  const image = readFileSync(built + '.bin');
  const sha256 = createHash('sha256').update(image).digest('hex');
  const stage = join(wall, `../.work/${variant}-ota`);
  mkdirSync(stage, { recursive: true });
  const file = `firmware-${sha256.slice(0, 12)}.bin`;
  const temp = join(stage, `.${process.pid}.tmp`);
  writeFileSync(temp, image);
  checkOta(
    readFileSync(built + '.map', 'utf8'),
    image,
    readFileSync(temp),
    version,
    variant,
    direct ? readFileSync(built + '.elf') : undefined,
  );
  renameSync(temp, join(stage, file));
  writeFileSync(temp, JSON.stringify({ version, file, sha256 }, null, 2) + '\n');
  renameSync(temp, join(stage, 'manifest.json'));
  console.log(`Staged ${version} for the bench in ${stage} (${sha256})`);
} else if (import.meta.main && process.argv[2] === '--check-ota') {
  const [, , , staged, version] = process.argv;
  if (!staged || !version || version === readFileSync(join(wall, 'VERSION'), 'utf8').trim()) {
    throw new Error('The OTA prototype needs its own version');
  }
  const file = join(wall, '.pio/build/rust-shared/firmware');
  checkOta(readFileSync(file + '.map', 'utf8'), readFileSync(file + '.bin'), readFileSync(staged), version);
} else if (import.meta.main) {
  const builds = ['wall', 'rust', 'shared', 'rust-shared'];
  if (process.argv[2] === '--full') builds.push('rust-full');
  const app = process.argv[2] === '--app';
  const blood = app || process.argv[2] === '--blood';
  if (blood) builds.push('blood', 'blood-shared');
  if (app) builds.push('blood-app', 'blood-app-shared');
  compile(blood ? 'blood' : 'rust', builds);
  const results = builds.map((build) => {
    const file = join(wall, '.pio/build', build, 'firmware');
    const map = readFileSync(file + '.map', 'utf8');
    const image = readFileSync(file + '.bin');
    if (build === 'rust-full') return { build, ...measureFull(map, image) };
    const decoder = build.startsWith('blood-app')
      ? 'blood-app'
      : build.startsWith('rust')
        ? 'rust'
        : build.startsWith('blood')
          ? 'blood'
          : 'stock';
    return { build, ...measure(map, image, decoder, build.endsWith('shared')) };
  });
  const [stock] = results;
  if (!stock) throw new Error('Missing baseline');
  console.table(
    results.map((row) => ({
      ...row,
      heapStart: '0x' + row.heapStart.toString(16),
      staticSaved: stock.staticBytes - row.staticBytes,
      boundaryGain: stock.heapStart - row.heapStart,
    })),
  );
  console.log(
    'Bytes relative to wall. A lower heap start leaves more address space. Runtime free heap requires the board.',
  );
}
