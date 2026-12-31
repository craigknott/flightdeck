import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { maxFirmwareOfferBytes, minFirmwareOfferBytes } from '../../packages/server/src/firmware.ts';

export function measure(map: string, image: Buffer, rust: boolean, shared: boolean) {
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
  if (Boolean(symbol('fd_picture')) !== rust) throw new Error('Unexpected fd_picture linkage');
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

export function checkOta(map: string, image: Buffer, staged: Buffer, version: string) {
  measure(map, image, true, true);
  if (!image.equals(staged)) throw new Error('Staged image differs from rust-shared');
  if (!image.includes(Buffer.from(`Version ${version}\0`))) throw new Error('Wrong embedded version');
}

const wall = join(import.meta.dirname, '../wall');
if (import.meta.main && process.argv[2] === '--check-ota') {
  const [, , , staged, version] = process.argv;
  if (!staged || !version || version === readFileSync(join(wall, 'VERSION'), 'utf8').trim()) {
    throw new Error('The OTA prototype needs its own version');
  }
  const file = join(wall, '.pio/build/rust-shared/firmware');
  checkOta(readFileSync(file + '.map', 'utf8'), readFileSync(file + '.bin'), readFileSync(staged), version);
} else if (import.meta.main) {
  const config = join(import.meta.dirname, '../rust/platformio.ini');
  const builds = ['wall', 'rust', 'shared', 'rust-shared'];
  execFileSync('pio', ['run', '-d', wall, '-c', config, ...builds.flatMap((build) => ['-e', build])], {
    stdio: 'inherit',
    env: { ...process.env, WALL_SERVER: '' },
  });
  const results = builds.map((build) => {
    const file = join(wall, '.pio/build', build, 'firmware');
    const map = readFileSync(file + '.map', 'utf8');
    const image = readFileSync(file + '.bin');
    return { build, ...measure(map, image, build.startsWith('rust'), build.endsWith('shared')) };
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
