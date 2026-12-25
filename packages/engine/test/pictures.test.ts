import type { Bitmap } from '@flightdeck/canvas';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { toAnimation, toLogo, toPicture } from '../src/pictures.ts';
import { hostPlugin } from '../src/testing.ts';
import { makePlugin } from './helpers.ts';

const square = (color: string, background = '#ffffff') =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="${background}"/><rect x="50" y="75" width="100" height="50" fill="${color}"/></svg>`,
    ),
  )
    .png()
    .toBuffer();

const pixel = ({ width, pixels }: Bitmap, x: number, y: number) => [
  ...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4),
];

describe('logos', () => {
  it('lose their white card and empty edges, and keep their shape', async () => {
    const logo = await toLogo(await square('#ff0000'), 40, 40);
    expect(logo).toMatchObject({ width: 40, height: 20 });
    const [red = 0, green = 0, blue = 0, alpha] = logo ? pixel(logo, 20, 10) : [];
    expect(red).toBeGreaterThan(200);
    expect(green + blue).toBeLessThan(60);
    expect(alpha).toBe(255);
  });

  it('get brighter when they are too dark for LEDs', async () => {
    const logo = await toLogo(await square('#001040'), 40, 40);
    const [red = 0, green = 0, blue = 0] = logo ? pixel(logo, 20, 10) : [];
    expect(Math.max(red, green, blue)).toBeGreaterThan(120);
    expect(blue).toBeGreaterThan(red);
  });

  it('answers nothing for an empty picture', async () => {
    expect(await toLogo(await square('#ffffff'), 40, 40)).toBeNull();
  });
});

describe('photos and animations', () => {
  it('fills or fits the wanted size', async () => {
    const input = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#123456' } })
      .png()
      .toBuffer();
    expect(await toPicture(input, { width: 64, height: 64 })).toMatchObject({ width: 64, height: 32 });
    expect(await toPicture(input, { width: 64, height: 64, fit: 'cover' })).toMatchObject({
      width: 64,
      height: 64,
    });
  });

  it('reads every frame of a GIF', async () => {
    const frames = await Promise.all(
      ['#ff0000', '#00ff00', '#0000ff'].map((background) =>
        sharp({ create: { width: 32, height: 16, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const gif = await sharp(frames, { join: { animated: true } })
      .gif({ delay: [100, 200, 300] })
      .toBuffer();
    const result = await toAnimation(gif, { width: 16, height: 16 });
    expect(result?.delays).toEqual([100, 200, 300]);
    expect(result?.frames.map((frame) => pixel(frame, 4, 4).map((value) => value > 128))).toEqual([
      [true, false, false, true],
      [false, true, false, true],
      [false, false, true, true],
    ]);
  });
});

describe('loading', () => {
  const run = async (answer: () => Response, times: number) => {
    const results: unknown[] = [];
    const asked = vi.fn(answer);
    const plugin = makePlugin(
      'pic',
      (wall) => {
        wall.job('job', { every: '1h' }, async () => {
          results.push(await wall.pictures.load('https://pic.test/a.png', { width: 8, height: 8 }));
        });
      },
      { network: ['pic.test'] },
    );
    const host = hostPlugin(plugin, { answer: asked });
    for (let index = 0; index < times; index += 1) await host.run();
    return { results, asked, logs: host.logs };
  };

  it('asks once for a picture that does not exist', async () => {
    const { results, asked } = await run(() => new Response('', { status: 404 }), 3);
    expect(results).toEqual([null, null, null]);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('tries again after the server failed', async () => {
    const { asked } = await run(() => new Response('', { status: 500 }), 3);
    expect(asked).toHaveBeenCalledTimes(3);
  });

  it('does not fail on something that is not a picture', async () => {
    const { results, logs } = await run(() => new Response('<html>'), 1);
    expect(results).toEqual([null]);
    expect(logs[0]?.level).toBe('warn');
  });
});
