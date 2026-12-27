import { bitmap, type Bitmap, Canvas } from '@flightdeck/canvas';
import type { Mask } from '@flightdeck/sdk';

const edgeShade = 0.12;
const visible = 26;

export function maskOf(content: Bitmap): Mask {
  const { width, height, pixels } = content;
  return {
    width,
    height,
    has: (x, y) =>
      x >= 0 && y >= 0 && x < width && y < height && (pixels[(y * width + x) * 4 + 3] ?? 0) > visible,
  };
}

export function nearTo(mask: Mask): Uint8Array {
  const { width, height } = mask;
  const near = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask.has(x, y)) continue;
      const [left, right] = [Math.max(0, x - 1), Math.min(width, x + 2)];
      for (let row = Math.max(0, y - 1); row < Math.min(height, y + 2); row += 1)
        near.fill(1, row * width + left, row * width + right);
    }
  }
  return near;
}

export interface Layers {
  readonly content: Bitmap;
  readonly background?: Bitmap | undefined;
  readonly decoration?: Bitmap | undefined;
  readonly strength: number;
}

export function compose({ content, background, decoration, strength }: Layers): Bitmap {
  const { width, height } = content;
  const result = bitmap(width, height);
  const out = result.pixels;
  const mask = maskOf(content);
  const near = nearTo(mask);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dot = y * width + x;
      const index = dot * 4;
      const cover = (content.pixels[index + 3] ?? 0) / 255;
      const behind = background
        ? strength * ((background.pixels[index + 3] ?? 0) / 255) * (cover < 1 && near[dot] ? edgeShade : 1)
        : 0;
      const over = decoration && !mask.has(x, y) ? (decoration.pixels[index + 3] ?? 0) / 255 : 0;
      for (let channel = 0; channel < 3; channel += 1) {
        const under = (background?.pixels[index + channel] ?? 0) * behind * (1 - cover);
        const main = under + (content.pixels[index + channel] ?? 0) * cover;
        out[index + channel] = main * (1 - over) + (decoration?.pixels[index + channel] ?? 0) * over;
      }
      out[index + 3] = 255;
    }
  }
  return result;
}

export function blank(width: number, height: number): Bitmap {
  return new Canvas(width, height).fill('black').bitmap;
}

export function crossfade(from: Bitmap, to: Bitmap, part: number): Bitmap {
  const result = bitmap(to.width, to.height);
  for (let index = 0; index < result.pixels.length; index += 1) {
    result.pixels[index] = (from.pixels[index] ?? 0) * (1 - part) + (to.pixels[index] ?? 0) * part;
  }
  return result;
}
