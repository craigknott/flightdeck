import { describe, expect, it } from 'vitest';
import { checkOta, measure } from './ram.ts';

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
  const symbols = ['app_main', ...callbacks.map((name) => 'fd_blood_' + name)];
  const linked = map.replace(
    '0x42004a90  fd_picture',
    symbols.map((name) => '0x42000800 ' + name).join('\n'),
  );
  const bytes = image();
  bytes.write('Version 0.6.1-blood.3\0', 512);
  checkOta(linked, bytes, bytes, '0.6.1-blood.3', 'blood-direct');
  for (const name of symbols) {
    expect(() => measure(linked.replace(name, 'other'), bytes, 'blood-direct', true)).toThrow(name);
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
