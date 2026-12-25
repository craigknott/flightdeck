import { type Color, rgb } from './color.ts';

export interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
}

export function bitmap(width: number, height: number, pixels?: Uint8ClampedArray): Bitmap {
  const size = width * height * 4;
  if (pixels && pixels.length !== size)
    throw new Error(`A ${width}x${height} bitmap needs ${size} bytes, not ${pixels.length}.`);
  return { width, height, pixels: pixels ?? new Uint8ClampedArray(size) };
}

export function sprite(
  rows: readonly string[],
  palette: Readonly<Record<string, Color>> = { '#': 'white' },
): Bitmap {
  const width = Math.max(0, ...rows.map((row) => row.length));
  const picture = bitmap(width, rows.length);
  rows.forEach((row, y) => {
    [...row].forEach((mark, x) => {
      if (mark === '.' || mark === ' ') return;
      const color = palette[mark];
      if (color === undefined)
        throw new Error(`The sprite uses "${mark}", which has no colour in its palette.`);
      const [red, green, blue] = rgb(color);
      picture.pixels.set([red, green, blue, 255], (y * width + x) * 4);
    });
  });
  return picture;
}

export function recolor(source: Bitmap, color: Color): Bitmap {
  const [red, green, blue] = rgb(color);
  const pixels = new Uint8ClampedArray(source.pixels.length);
  for (let index = 0; index < pixels.length; index += 4) {
    const level =
      Math.max(source.pixels[index] ?? 0, source.pixels[index + 1] ?? 0, source.pixels[index + 2] ?? 0) / 255;
    pixels[index] = red * level;
    pixels[index + 1] = green * level;
    pixels[index + 2] = blue * level;
    pixels[index + 3] = source.pixels[index + 3] ?? 0;
  }
  return bitmap(source.width, source.height, pixels);
}

export function mirror(source: Bitmap): Bitmap {
  const result = bitmap(source.width, source.height);
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      const from = (y * source.width + x) * 4;
      const to = (y * source.width + source.width - 1 - x) * 4;
      result.pixels.set(source.pixels.subarray(from, from + 4), to);
    }
  }
  return result;
}

export function toRgb565(
  source: Bitmap,
  target = new Uint8Array(source.width * source.height * 2),
): Uint8Array {
  const { pixels } = source;
  for (let from = 0, to = 0; from < pixels.length; from += 4, to += 2) {
    const alpha = (pixels[from + 3] ?? 0) / 255;
    const red = (pixels[from] ?? 0) * alpha;
    const green = (pixels[from + 1] ?? 0) * alpha;
    const blue = (pixels[from + 2] ?? 0) * alpha;
    const value = ((red & 0xf8) << 8) | ((green & 0xfc) << 3) | (blue >> 3);
    target[to] = value & 255;
    target[to + 1] = value >> 8;
  }
  return target;
}

export function fromRgb565(source: Uint8Array, width: number, height: number): Bitmap {
  const picture = bitmap(width, height);
  for (let index = 0; index < width * height; index += 1) {
    const value = (source[index * 2] ?? 0) | ((source[index * 2 + 1] ?? 0) << 8);
    const red = (value >> 11) & 31;
    const green = (value >> 5) & 63;
    const blue = value & 31;
    picture.pixels.set(
      [(red << 3) | (red >> 2), (green << 2) | (green >> 4), (blue << 3) | (blue >> 2), 255],
      index * 4,
    );
  }
  return picture;
}

export function toAscii(source: Bitmap, threshold = 40): string {
  const rows: string[] = [];
  for (let y = 0; y < source.height; y += 1) {
    let row = '';
    for (let x = 0; x < source.width; x += 1) {
      const index = (y * source.width + x) * 4;
      const [red = 0, green = 0, blue = 0, alpha = 0] = source.pixels.subarray(index, index + 4);
      row += (Math.max(red, green, blue) * alpha) / 255 >= threshold ? '#' : '.';
    }
    rows.push(row);
  }
  return rows.join('\n');
}

export function ledPicture(source: Bitmap, size = 8): Bitmap {
  const picture = bitmap(source.width * size, source.height * size);
  const reach = size * 0.44;
  const middle = (size - 1) / 2;
  const cover: number[] = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      cover.push(Math.min(1, Math.max(0, reach + 0.5 - Math.hypot(x - middle, y - middle))));
    }
  }
  for (let y = 0; y < picture.height; y += 1) {
    for (let x = 0; x < picture.width; x += 1) {
      const from = (Math.floor(y / size) * source.width + Math.floor(x / size)) * 4;
      const part = cover[(y % size) * size + (x % size)] ?? 0;
      const alpha = (source.pixels[from + 3] ?? 0) / 255;
      const to = (y * picture.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const value = (source.pixels[from + channel] ?? 0) * alpha;
        picture.pixels[to + channel] = 10 + (Math.max(14, value) - 10) * part;
      }
      picture.pixels[to + 3] = 255;
    }
  }
  return picture;
}
