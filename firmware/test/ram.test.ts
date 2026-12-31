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
    expect(measure(map, image(), true, true)).toEqual({
      data: 22132,
      bss: 51280,
      noinit: 0,
      staticBytes: 73412,
      heapStart: 0x3fca61e8,
      imageBytes: 100_001,
    });
  });

  it('rejects missing sections, the wrong experiment and a foreign image', () => {
    expect(() => measure(map.replace('.dram0.bss', '.other'), image(), true, true)).toThrow('bss');
    expect(() => measure(map, image(), false, true)).toThrow('fd_picture');
    expect(() => measure(map, image(), true, false)).toThrow('wallTransfer');
    const other = image();
    other[12] = 0;
    expect(() => measure(map, other, true, true)).toThrow('ESP32-S3');
  });

  it('checks the staged bytes and full version before the manifest changes', () => {
    const bytes = image();
    bytes.write('Version 0.6.0-rust.10\0', 512);
    expect(() => checkOta(map, bytes, bytes, '0.6.0-rust.1')).toThrow('embedded version');
    expect(() => checkOta(map, bytes, image(), '0.6.0-rust.10')).toThrow('differs');
    checkOta(map, bytes, Buffer.from(bytes), '0.6.0-rust.10');
  });
});
