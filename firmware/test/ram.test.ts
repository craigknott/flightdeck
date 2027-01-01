import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFresh, checkBindings, codeSize, checkRoots, inspectFull } from './stage.ts';
import { describe, expect, it } from 'vitest';
import { checkOta, measure, trialBuild } from './ram.ts';

const map = `
.dram0.dummy    0x3fc88000  0xc31c
.dram0.data     0x3fc94320  0x5674
.noinit         0x3fc99994  0x0
.dram0.bss      0x3fc99998  0xc850
                0x3fca61e8  _heap_start = ABSOLUTE (.)
                0x42004a90  fd_picture
                0x3fc99a70  wallTransfer
`;

function image(): Buffer {
  const bytes = Buffer.alloc(100_001);
  bytes[0] = 0xe9;
  bytes[12] = 9;
  return bytes;
}

describe('wall RAM comparison', () => {
  it('counts static data separately from alignment and the instruction memory overlap', () => {
    expect(measure(map, image(), 'rust', true)).toEqual({
      data: 22132,
      bss: 51280,
      noinit: 0,
      staticBytes: 73412,
      heapStart: 0x3fca61e8,
      imageBytes: 100_001,
    });
  });

  it('rejects missing sections, the wrong experiment and a foreign image', () => {
    expect(() => measure(map.replace('.dram0.bss', '.other'), image(), 'rust', true)).toThrow('bss');
    expect(() => measure(map, image(), 'stock', true)).toThrow('fd_picture');
    expect(() => measure(map, image(), 'rust', false)).toThrow('wallTransfer');
    const other = image();
    other[12] = 0;
    expect(() => measure(map, other, 'rust', true)).toThrow('ESP32-S3');
  });

  it('checks the staged bytes and full version before the manifest changes', () => {
    const bytes = image();
    bytes.write('Version 0.6.0-rust.10\0', 512);
    expect(() => checkOta(map, bytes, bytes, '0.6.0-rust.1')).toThrow('embedded version');
    expect(() => checkOta(map, bytes, image(), '0.6.0-rust.10')).toThrow('differs');
    checkOta(map, bytes, Buffer.from(bytes), '0.6.0-rust.10');
  });

  it('requires the Blood decoder and display exports together, with no Rust decoder', () => {
    const symbols = ['begin', 'picture', 'frame', 'solid', 'compose', 'rgb888']
      .map((name) => `0x42001000 fd_blood_${name}`)
      .join('\n');
    const linked = map.replace('0x42004a90  fd_picture', symbols);
    const bytes = image();
    bytes.write('Version 0.6.1-blood.1\0', 512);
    checkOta(linked, bytes, Buffer.from(bytes), '0.6.1-blood.1', 'blood');
    expect(() => measure(linked, bytes, 'stock', true)).toThrow('fd_blood_begin');
    expect(() => measure(map + symbols, bytes, 'blood', true)).toThrow('fd_picture');
    expect(() => measure(linked.replace('fd_blood_picture', 'other'), bytes, 'blood', true)).toThrow(
      'fd_blood_picture',
    );
    expect(() => checkOta(linked, bytes, image(), '0.6.1-blood.1', 'blood')).toThrow('blood-shared');
  });
});

it('requires application callbacks, a distinct build and the complete application version', () => {
  const symbols = ['setup', 'loop', 'button', 'portal_request']
    .map((name) => `0x42000800 fd_blood_${name}`)
    .join('\n');
  const app = map.replace('0x42004a90  fd_picture', symbols);
  const bytes = image();
  bytes.write('Version 0.6.1-blood.20\0', 512);
  expect(() => checkOta(app, bytes, bytes, '0.6.1-blood.2', 'blood-app')).toThrow('embedded version');
  checkOta(app, bytes, bytes, '0.6.1-blood.20', 'blood-app');
  for (const name of ['setup', 'loop', 'button', 'portal_request']) {
    expect(() => measure(app.replace(`fd_blood_${name}`, 'other'), bytes, 'blood-app', true)).toThrow(
      `fd_blood_${name}`,
    );
  }
  expect(() => measure(app, bytes, 'stock', true)).toThrow('fd_blood_setup');
  expect(() => measure(app + '\n0x42010000 fd_blood_picture', bytes, 'blood-app', true)).toThrow(
    'fd_blood_picture',
  );
});

it('refuses Arduino bindings, missing SDK callbacks and test images in a direct Blood trial', () => {
  const callbacks = [
    'setup',
    'loop',
    'button',
    'portal_request',
    'radio_event',
    'sample',
    'http_state',
    'http_join',
    'http_scan',
    'http_page',
  ];
  const symbols = ['app_main', 'start_wall', ...callbacks.map((name) => 'fd_blood_' + name)];
  const linked = map.replace(
    '0x42004a90  fd_picture',
    symbols
      .map((name) => '0x42000800 ' + (name === 'start_wall' ? 'blood$wall_wall.start_wall$abcd' : name))
      .join('\n'),
  );
  const bytes = image();
  const elf = Buffer.from('release');
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.write('0.6.1-blood.3\0', 48);
  bytes.write('flightwall\0', 80);
  bytes[23] = 1;
  createHash('sha256').update(elf).digest().copy(bytes, 176);
  bytes.write('Version 0.6.1-blood.3\0', 512);
  const header = readFileSync(new URL('../wall/src/roots.h', import.meta.url), 'utf8');
  const roots = header.split('R"PEM(')[1]?.split(')PEM"')[0];
  if (!roots) throw new Error('Missing roots fixture');
  bytes.write(roots + '\0', 1024);
  createHash('sha256')
    .update(bytes.subarray(0, -32))
    .digest()
    .copy(bytes, bytes.length - 32);
  const trial = (candidate: Buffer, target?: Buffer) =>
    checkOta(linked, candidate, candidate, '0.6.1-blood.3', 'blood-direct', target);
  expect(() => trial(bytes)).toThrow('ELF');
  expect(() => trial(bytes, Buffer.from('test'))).toThrow('ELF');
  const missing = Buffer.from(bytes);
  missing[1024] = 0;
  expect(() => trial(missing, elf)).toThrow('production roots');
  const damaged = Buffer.from(bytes);
  damaged[700] = 1;
  expect(() => trial(damaged, elf)).toThrow('digest');
  const offline = Buffer.from(bytes);
  offline.write('offline-0.6.1-blood.3\0', 48);
  expect(() => trial(offline, elf)).toThrow('descriptor');
  trial(bytes, elf);
  for (const name of symbols) {
    expect(() => measure(linked.replace(name, 'other'), bytes, 'blood-direct', true)).toThrow(name);
  }
  for (const name of ['wall_data_secure_server_cert', 'blood$wall_wall.test_wall$abcd']) {
    expect(() => measure(linked + '\n0x42000400 ' + name, bytes, 'blood-direct', true)).toThrow('binding');
  }
  expect(() => measure(linked + '\n0x42000400 fd_blood_secure_server', bytes, 'blood-direct', true)).toThrow(
    'binding',
  );
  expect(() => measure(linked + '\n0x42000400 fd_hw_now', bytes, 'blood-direct', true)).toThrow('binding');
  expect(() => measure(linked + '\n0x42000010 fd_check_main', bytes, 'blood-direct', true)).toThrow(
    'binding',
  );
  expect(() => measure(linked, bytes, 'blood-app', true)).toThrow('radio_event');
});

it.runIf(process.env.FLIGHTDECK_WALL_BUILD === 'blood-direct-shared')(
  'rejects a real offline image even with the release map',
  () => {
    const device = trialBuild('blood-direct');
    const test = join(device, '../../../test/build/flightwall');
    const version = readFileSync(new URL('../blood/direct/VERSION', import.meta.url), 'utf8').trim();
    const linked = readFileSync(device + '.map', 'utf8');
    const release = readFileSync(device + '.bin');
    const offline = readFileSync(test + '.bin');
    const elf = readFileSync(device + '.elf');
    const candidate = (bytes: Buffer, staged: Buffer, target: Buffer) =>
      checkOta(linked, bytes, staged, version, 'blood-direct', target);
    candidate(release, release, elf);
    expect(() => candidate(offline, offline, elf)).toThrow('descriptor');
    expect(() => candidate(release, offline, elf)).toThrow('Staged image differs');
    expect(() => candidate(release, release, readFileSync(test + '.elf'))).toThrow('ELF');
  },
);

describe('Rust application ownership', () => {
  it('rejects devices built before edits or an interrupted rebuild', () => {
    checkFresh([1, 2], 3, 2, 4, 5);
    expect(() => checkFresh([1, 6], 3, 2, 4, 5)).toThrow('Stale');
    expect(() => checkFresh([1, 2], 3, 6, 4, 5)).toThrow('Stale');
    expect(() => checkFresh([1, 2], 6, 2, 4, 5)).toThrow('Stale');
    expect(() => checkFresh([1, 2], 3, 2, 6, 5)).toThrow('Stale');
  });
  it('requires the entire NUL terminated trust store', () => {
    const header = 'R"PEM(first\nsecond\n)PEM"';
    checkRoots(Buffer.from('123first\nsecond\n\0'), header);
    expect(() => checkRoots(Buffer.from('first\nsecond\n'), header)).toThrow('roots');
    expect(() => checkRoots(Buffer.from('first\n\0'), header)).toThrow('roots');
  });
  it('separates generated vendor bindings from Rust, SDK code and discarded sections', () => {
    const fixture = [
      ' 0x0 0x888 target/libwall_picture.a(dead.o)',
      '.iram0.vectors 0x0 0x10',
      '.iram0.text 0x10 0x40',
      ' .text.rom 0x10 0x40 libhal.a(rom.o)',
      '.flash.text 0x4000 0x80',
      ' 0x4000 0x30 target/libwall_picture.a(wall_picture-0.o)',
      ' .literal 0x4030 0x10 .pio/build/rust-full/src/vendor.cpp.o',
      '.flash.rodata 0x8000 0x90',
      ' 0x8000 0x90 target/libwall_picture.a(data.o)',
    ].join('\n');
    expect(codeSize(fixture)).toEqual({ total: 208, rust: 48, bindings: 16, other: 144 });
    expect(() => codeSize(fixture.replace('vendor.cpp.o', 'foreign.cpp.o'))).toThrow('attribution');
    expect(() => codeSize(fixture.replace('wall_picture-0.o', 'legacy.cpp.o'))).toThrow('native object');
    const symbols = '0 4 T vendor_pixel\n0 4 T vendor_tls_connect';
    checkBindings(symbols);
    expect(() => checkBindings(symbols + '\n0 4 B state')).toThrow('state');
    expect(() => checkBindings(symbols + '\n0 4 T setup')).toThrow('code');
  });
  const names = ['_Z5setupv', '_Z4loopv', 'fd_http', 'fd_event', 'verifyRollbackLater'];
  const rustMap = [
    map.slice(0, map.indexOf('  0x42004a90')),
    'LOAD .pio/build/rust-full/src/vendor.cpp.o',
    ...[
      ...names,
      '_Z27getArduinoLoopTaskStackSizev',
      'fd_transfer',
      'fd_wifi',
      'fd_tls',
      'fd_ota_state',
      'fd_panel',
      'fd_http_start',
      'fd_hash_start',
      'fd_partition',
    ].map((name) => name + '   target/libwall_picture.a(wall_picture-0.o)'),
  ].join('\n');
  it('rejects a stock object or override, hybrid image, wrong version or wrong staged bytes', () => {
    const bytes = image();
    const v = '0.6.1-rust.5';
    bytes.write('Version ' + v + '\0', 512);
    const staged = (text: string, version = v, copy = bytes) =>
      checkOta(text, bytes, copy, version, 'rust-full');
    staged(rustMap);
    expect(() => staged(rustMap.replace('vendor.cpp.o', 'sdk.cpp.o'))).toThrow('application objects');
    expect(() => staged(rustMap + '\nLOAD .pio/build/rust-full/libbad/libstock.a')).toThrow('archive');
    expect(() => staged(rustMap + '\nfd_connect    .pio/build/rust-full/src/vendor.cpp.o')).toThrow(
      'non-Rust',
    );
    expect(() => staged(rustMap.replace('fd_ota_state', 'other'))).toThrow('Rust owner');
    expect(() => staged(rustMap + '\nLOAD .pio/build/rust-full/src/main.cpp.o')).toThrow(
      'application objects',
    );
    expect(() => staged(rustMap.replace('verifyRollbackLater', 'other'))).toThrow('Rust owner');
    expect(() => staged(map)).toThrow('application objects');
    expect(() => staged(rustMap, '0.6.1')).toThrow('embedded version');
    expect(() => staged(rustMap, v, image())).toThrow('differs');
  });
  it('checks strong startup definitions, Rust modules and both image digests', () => {
    const bytes = image();
    const elf = Buffer.from('example');
    const digest = (b: Buffer) => createHash('sha256').update(b).digest();
    bytes[23] = 1;
    digest(elf).copy(bytes, 176);
    digest(bytes.subarray(0, -32)).copy(bytes, bytes.length - 32);
    const syms = [
      ...[...names, '_Z27getArduinoLoopTaskStackSizev'].map((n) => '42000000 00000004 T ' + n),
      '3fc00000 00000800 B fd_transfer',
      ...['3app', '4feed', '3net', '5panel', '5shelf', '3ota', '6portal', '4auth', '6canvas'].map(
        (n) => 'wall_picture4full' + n,
      ),
    ].join('\n');
    inspectFull(syms, elf, bytes);
    expect(() =>
      inspectFull(syms.replace('T verifyRollbackLater', 'W verifyRollbackLater'), elf, bytes),
    ).toThrow('strong');
    expect(() => inspectFull(syms.replace('4feed', 'none'), elf, bytes)).toThrow('module');
    expect(() => inspectFull(syms, bytes, bytes)).toThrow('ELF');
    bytes[9000] = 1;
    expect(() => inspectFull(syms, elf, bytes)).toThrow('image digest');
  });
});
