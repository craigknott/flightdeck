import { bitmap, type Bitmap } from '@flightdeck/canvas';
import type { Animation, Fetcher, Log, PictureOptions, Pictures, PictureSource } from '@flightdeck/sdk';
import sharp from 'sharp';
import { FetchError } from './fetcher.ts';

export interface Media {
  read(id: string): Promise<Uint8Array | undefined>;
}

const mostPixels = 40_000_000;
const roomyEdge = 640;
const mostFrames = 180;
const memoryRoom = 400;
const forgetFailureAfter = 30 * 60_000;

type Raw = Bitmap;

async function decode(input: Uint8Array): Promise<Raw> {
  const { data, info } = await sharp(input, { limitInputPixels: mostPixels, autoOrient: true })
    .resize({ width: roomyEdge, height: roomyEdge, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return bitmap(info.width, info.height, new Uint8ClampedArray(data));
}

async function resize(source: Raw, width: number, height: number, fit: 'fill' | 'cover'): Promise<Raw> {
  const { data, info } = await sharp(source.pixels, {
    raw: { width: source.width, height: source.height, channels: 4 },
  })
    .resize({ width, height, fit, kernel: 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return bitmap(info.width, info.height, new Uint8ClampedArray(data));
}

const inside = (source: Raw, width: number, height: number) => {
  const scale = Math.min(width / source.width, height / source.height);
  return [
    Math.max(1, Math.round(source.width * scale)),
    Math.max(1, Math.round(source.height * scale)),
  ] as const;
};

function* pixelsOf({ pixels }: Raw): Generator<number> {
  for (let index = 0; index < pixels.length; index += 4) yield index;
}

const level = (pixels: Uint8ClampedArray, index: number) => {
  const [red = 0, green = 0, blue = 0, alpha = 0] = pixels.subarray(index, index + 4);
  return { red, green, blue, alpha, high: Math.max(red, green, blue), low: Math.min(red, green, blue) };
};

function dropWhiteCard(source: Raw): void {
  const { width, height, pixels } = source;
  const corners = [0, width - 1, (height - 1) * width, height * width - 1].map((place) =>
    level(pixels, place * 4),
  );
  if (!corners.every(({ alpha, low }) => alpha > 200 && low > 235)) return;
  for (const index of pixelsOf(source)) {
    const { alpha, low } = level(pixels, index);
    pixels[index + 3] = (alpha * Math.min(255, Math.max(0, (250 - low) * 6))) / 255;
  }
}

function trim(source: Raw): Raw | undefined {
  const { width, height, pixels } = source;
  let [left, top, right, bottom] = [width, height, -1, -1];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((pixels[(y * width + x) * 4 + 3] ?? 0) <= 24) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < left) return undefined;
  const cut = bitmap(right - left + 1, bottom - top + 1);
  for (let y = 0; y < cut.height; y += 1) {
    const from = ((top + y) * width + left) * 4;
    cut.pixels.set(pixels.subarray(from, from + cut.width * 4), y * cut.width * 4);
  }
  return cut;
}

function liftDarkColors(source: Raw): void {
  const { pixels } = source;
  const solid = [...pixelsOf(source)].filter((index) => (pixels[index + 3] ?? 0) > 128);
  if (solid.length === 0) return;
  const mean = (value: (index: number) => number) =>
    solid.reduce((sum, index) => sum + value(index), 0) / solid.length;
  const height = mean((index) => level(pixels, index).high);
  const color = mean((index) => {
    const { high, low } = level(pixels, index);
    return high === 0 ? 0 : (255 * (high - low)) / high;
  });
  if (height < 150) {
    const plain = height < 70 && color < 110;
    const lift = height > 90 ? 105 : 150;
    for (const index of pixelsOf(source)) {
      const { red, green, blue, high } = level(pixels, index);
      const wanted = plain ? 235 : lift + (high * (255 - lift)) / 255;
      const scale = high === 0 ? 0 : wanted / high;
      pixels.set(
        plain || high === 0 ? [wanted, wanted, wanted] : [red * scale, green * scale, blue * scale],
        index,
      );
    }
  }
  const luma = mean((index) => {
    const { red, green, blue } = level(pixels, index);
    return 0.299 * red + 0.587 * green + 0.114 * blue;
  });
  const [red, blue] = [0, 2].map((channel) => mean((index) => pixels[index + channel] ?? 0));
  if (luma >= 120 || (blue ?? 0) <= (red ?? 0) * 1.3) return;
  const white = Math.min(0.45, (120 - luma) / 150);
  for (const index of pixelsOf(source)) {
    for (let channel = 0; channel < 3; channel += 1) {
      const value = pixels[index + channel] ?? 0;
      pixels[index + channel] = value + (255 - value) * white;
    }
  }
}

function hardenEdges(source: Raw): void {
  const { pixels } = source;
  for (const index of pixelsOf(source)) {
    const { red, green, blue, alpha } = level(pixels, index);
    const part = alpha / 255;
    pixels.set([red * part, green * part, blue * part, alpha > 40 ? 255 : 0], index);
  }
}

export async function toLogo(input: Uint8Array, width: number, height: number): Promise<Bitmap | null> {
  const whole = await decode(input);
  dropWhiteCard(whole);
  const cut = trim(whole);
  if (!cut) return null;
  const small = await resize(cut, ...inside(cut, width, height), 'fill');
  liftDarkColors(small);
  hardenEdges(small);
  return small;
}

export async function toPicture(input: Uint8Array, options: PictureOptions): Promise<Bitmap | null> {
  const { width, height, fit = 'contain', treatment = 'none' } = options;
  if (treatment === 'logo') return toLogo(input, width, height);
  const whole = await decode(input);
  const [wide, high] = fit === 'cover' ? [width, height] : inside(whole, width, height);
  const small = await resize(whole, wide, high, fit === 'cover' ? 'cover' : 'fill');
  if (treatment !== 'photo') return small;
  const { data } = await sharp(small.pixels, {
    raw: { width: small.width, height: small.height, channels: 4 },
  })
    .sharpen({ sigma: 0.6 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return bitmap(small.width, small.height, new Uint8ClampedArray(data));
}

export async function toAnimation(input: Uint8Array, options: PictureOptions): Promise<Animation | null> {
  const { width, height, fit = 'contain' } = options;
  const limits = { limitInputPixels: mostPixels * 4 };
  const {
    pages = 1,
    delay = [],
    width: wide = 1,
    pageHeight,
    height: whole = 1,
  } = await sharp(input, limits).metadata();
  const high = pageHeight ?? whole;
  const scale = Math.min(width / wide, height / high);
  const [toWide, toHigh] =
    fit === 'cover'
      ? [width, height]
      : [Math.max(1, Math.round(wide * scale)), Math.max(1, Math.round(high * scale))];
  const count = Math.min(mostFrames, pages);
  const { data, info } = await sharp(input, { ...limits, pages: count })
    .resize({ width: toWide, height: toHigh, fit: fit === 'cover' ? 'cover' : 'fill' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const size = info.width * toHigh * 4;
  const frames = Array.from({ length: Math.floor(data.length / size) }, (_, index) =>
    bitmap(info.width, toHigh, new Uint8ClampedArray(data.subarray(index * size, (index + 1) * size))),
  );
  if (frames.length === 0) return null;
  return { frames, delays: frames.map((_, index) => Math.max(20, delay[index] ?? 100)) };
}

export function createPictures({ fetch, media, log }: { fetch: Fetcher; media: Media; log: Log }): Pictures {
  const ready = new Map<string, Bitmap | Animation>();
  const failed = new Map<string, number>();

  const bytesOf = async (source: PictureSource, options: PictureOptions) => {
    if (typeof source === 'string')
      return fetch.bytes(source, { maxAge: options.maxAge ?? '30d', staleFor: '365d' });
    if ('bytes' in source) return source.bytes;
    return media.read(source.media);
  };

  const make = async <Result extends Bitmap | Animation>(
    kind: string,
    source: PictureSource,
    options: PictureOptions,
    build: (input: Uint8Array, options: PictureOptions) => Promise<Result | null>,
  ): Promise<Result | null> => {
    const name =
      typeof source === 'string' ? source : 'media' in source ? `media:${source.media}` : undefined;
    const { width, height, fit, treatment } = options;
    const key = name === undefined ? undefined : JSON.stringify([kind, name, width, height, fit, treatment]);
    const known = key === undefined ? undefined : ready.get(key);
    if (known) return known as Result;
    if (key !== undefined && Date.now() - (failed.get(key) ?? 0) < forgetFailureAfter) return null;
    try {
      const input = await bytesOf(source, options);
      const result = input ? await build(input, options) : null;
      if (key === undefined) return result;
      if (result === null) failed.set(key, Date.now());
      else {
        if (ready.size >= memoryRoom) ready.delete(ready.keys().next().value ?? '');
        ready.set(key, result);
      }
      return result;
    } catch (cause) {
      const gone = cause instanceof FetchError && (cause.status === 404 || cause.status === 410);
      const unreadable = !(cause instanceof FetchError) && !(cause instanceof DOMException);
      if (key !== undefined && (gone || unreadable)) failed.set(key, Date.now());
      log.warn(`A picture could not be loaded: ${cause instanceof Error ? cause.message : 'unknown reason'}`);
      return null;
    }
  };

  return {
    load: (source, options) => make('picture', source, options, toPicture),
    animation: (source, options) => make('animation', source, options, toAnimation),
  };
}
