import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Bitmap, Canvas, ledPicture } from '@flightdeck/canvas';
import type { Plugin } from '@flightdeck/sdk';
import sharp from 'sharp';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const pluginFolder = join(root, 'plugins');

export const loadPlugin = async (id: string): Promise<Plugin> =>
  ((await import(join(pluginFolder, id, 'index.ts'))) as { default: Plugin }).default;

export interface Tile {
  readonly label: string;
  readonly picture: Bitmap;
}

export interface SheetOptions {
  readonly size: number;
  readonly columns: number;
}

const [gap, caption] = [12, 26];

const png = ({ pixels, width, height }: Bitmap) =>
  sharp(pixels, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();

export async function saveSheet(
  tiles: readonly Tile[],
  name: string,
  { size, columns }: SheetOptions,
): Promise<string> {
  if (tiles.length === 0) throw new Error('There is nothing to draw.');
  const [wide, high] = [128 * size, 64 * size];
  const letters = Math.floor(wide / 2);
  const layers = await Promise.all(
    tiles.flatMap(({ label, picture }, index) => {
      const left = gap + (index % columns) * (wide + gap);
      const top = gap + Math.floor(index / columns) * (high + caption + gap);
      const words = new Canvas(letters, 12);
      words.text(label, 0, 1, { font: 'thin', color: '#c8ccd4', max: letters - 2 });
      const title = async () =>
        sharp(await png(words.bitmap))
          .resize({ width: letters * 2, kernel: 'nearest' })
          .toBuffer();
      return [
        png(ledPicture(picture, size)).then((input) => ({ input, left, top: top + caption })),
        title().then((input) => ({ input, left, top })),
      ];
    }),
  );
  const file = name.endsWith('.png') ? resolve(name) : join(root, 'contact-sheets', `${name}.png`);
  mkdirSync(dirname(file), { recursive: true });
  await sharp({
    create: {
      width: gap + Math.min(columns, tiles.length) * (wide + gap),
      height: gap + Math.ceil(tiles.length / columns) * (high + caption + gap),
      channels: 3,
      background: '#1b1d22',
    },
  })
    .composite(layers)
    .png()
    .toFile(file);
  return file;
}
