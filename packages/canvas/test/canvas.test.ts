import { describe, expect, it } from 'vitest';
import {
  Canvas,
  fromRgb565,
  icons,
  ledPicture,
  marqueeSeconds,
  measure,
  mirror,
  sprite,
  toAscii,
  toRgb565,
} from '../src/index.ts';

const small = (draw: (canvas: Canvas) => void, width = 9, height = 7) => {
  const canvas = new Canvas(width, height);
  draw(canvas);
  return toAscii(canvas.bitmap).split('\n');
};

describe('canvas', () => {
  it('starts empty and see-through', () => {
    const canvas = new Canvas();
    expect(canvas.width).toBe(128);
    expect(canvas.height).toBe(64);
    expect(canvas.bitmap.pixels.every((part) => part === 0)).toBe(true);
  });

  it('ignores everything outside its edges', () => {
    const canvas = new Canvas(4, 4);
    canvas
      .rect(-10, -10, 100, 100, 'red')
      .line(-50, -50, 50, 50, 'white')
      .circle(-3, -3, 2, 'sky')
      .pixel(99, 99, 'white');
    expect(canvas.at(0, 0)).toEqual([255, 255, 255, 255]);
    expect(canvas.at(3, 0)).toEqual([255, 62, 50, 255]);
    expect(canvas.at(-1, 0)).toEqual([0, 0, 0, 0]);
  });

  it('draws rectangles, frames and pills on whole pixels', () => {
    expect(small((canvas) => canvas.frame(1, 1, 5, 4, 'white'))).toEqual([
      '.........',
      '.#####...',
      '.#...#...',
      '.#...#...',
      '.#####...',
      '.........',
      '.........',
    ]);
    expect(small((canvas) => canvas.pill(0, 0, 9, 7, 'white'))).toEqual([
      '..#####..',
      '.#######.',
      '#########',
      '#########',
      '#########',
      '.#######.',
      '..#####..',
    ]);
  });

  it('draws the same line in both directions at its ends', () => {
    const forward = small((canvas) => canvas.line(0, 0, 8, 6, 'white'));
    expect(forward[0]?.[0]).toBe('#');
    expect(forward[6]?.[8]).toBe('#');
    expect(forward.join('').split('#')).toHaveLength(10);
  });

  it('blends with what is below and keeps an empty layer see-through', () => {
    const canvas = new Canvas(2, 1);
    canvas
      .pixel(0, 0, '#ff0000')
      .pixel(0, 0, '#0000ff', { alpha: 0.5 })
      .pixel(1, 0, '#00ff00', { alpha: 0.5 });
    expect(canvas.at(0, 0)).toEqual([128, 0, 128, 255]);
    expect(canvas.at(1, 0)).toEqual([0, 255, 0, 128]);
  });

  it('gives a region its own coordinates and never paints outside it', () => {
    const canvas = new Canvas(9, 7);
    const region = canvas.region(3, 2, 4, 3);
    region.fill('white');
    region.rect(-5, -5, 50, 50, 'red');
    region.region(3, 2, 10, 10).fill('sky');
    expect(region.width).toBe(4);
    expect(toAscii(canvas.bitmap).split('\n')).toEqual([
      '.........',
      '.........',
      '...####..',
      '...####..',
      '...####..',
      '.........',
      '.........',
    ]);
    expect(canvas.at(6, 4)).toEqual([90, 195, 255, 255]);
    expect(region.bitmap.width).toBe(4);
    expect(region.at(3, 2)).toEqual([90, 195, 255, 255]);
  });

  it('aligns text and reports its width', () => {
    const canvas = new Canvas(40, 12);
    const width = canvas.text('88', 39, 1, { align: 'right' });
    expect(width).toBe(measure('88', 'md'));
    const rows = toAscii(canvas.bitmap).split('\n');
    const last = Math.max(...rows.map((row) => row.lastIndexOf('#')));
    const first = Math.min(...rows.filter((row) => row.includes('#')).map((row) => row.indexOf('#')));
    expect(last).toBe(38);
    expect(first).toBe(39 - width);
  });

  it('cuts text to its limit', () => {
    const canvas = new Canvas(128, 12);
    expect(canvas.text('Minnesota Timberwolves', 0, 1, { max: 50 })).toBeLessThanOrEqual(50);
  });

  it('holds short marquee text still and slides long text inside its lane', () => {
    const canvas = new Canvas(64, 14);
    expect(canvas.marquee('Hi', 0, 2, 64, 9)).toBe(false);
    expect(marqueeSeconds('Hi', 64)).toBe(0);
    const long = 'Welcome to the flight deck';
    const seconds = marqueeSeconds(long, 30);
    const at = (t: number) => {
      const frame = new Canvas(64, 14);
      expect(frame.marquee(long, 10, 3, 30, t)).toBe(true);
      return toAscii(frame.bitmap);
    };
    expect(at(0)).toBe(at(1.5));
    expect(at(0)).not.toBe(at(2.5));
    expect(at(0)).toBe(at(seconds));
    for (const row of at(2.5).split('\n')) {
      expect(row.slice(0, 10)).not.toContain('#');
      expect(row.slice(40)).not.toContain('#');
    }
  });

  it('draws sprites, mirrored and tinted', () => {
    const arrow = sprite(['#..', '##.', '###'], { '#': 'white' });
    expect(toAscii(mirror(arrow))).toBe('..#\n.##\n###');
    const canvas = new Canvas(6, 3);
    canvas.draw(arrow, 0, 0, { tint: 'red' }).draw(arrow, 3, 0, { flip: true });
    expect(toAscii(canvas.bitmap)).toBe('#....#\n##..##\n######');
    expect(canvas.at(0, 0)).toEqual([255, 62, 50, 255]);
    expect(() => sprite(['?'], { '#': 'white' })).toThrow(/no colour/);
  });

  it('keeps every icon seven pixels square', () => {
    for (const [name, icon] of Object.entries(icons)) {
      expect([icon.width, icon.height], name).toEqual([7, 7]);
      expect(toAscii(icon), name).toContain('#');
    }
  });

  it('writes the 16-bit colours the wall reads, low byte first', () => {
    const canvas = new Canvas(4, 1);
    canvas
      .pixel(0, 0, '#ff0000')
      .pixel(1, 0, '#00ff00')
      .pixel(2, 0, '#0000ff')
      .pixel(3, 0, '#ffffff', { alpha: 0.5 });
    const bytes = toRgb565(canvas.bitmap);
    expect([...bytes]).toEqual([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00, 0x10, 0x84]);
    const back = fromRgb565(bytes, 4, 1);
    expect([...back.pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
  });

  it('shows one round light per pixel in the LED picture', () => {
    const canvas = new Canvas(2, 1);
    canvas.pixel(0, 0, '#ffffff');
    const picture = ledPicture(canvas.bitmap, 8);
    expect([picture.width, picture.height]).toEqual([16, 8]);
    const at = (x: number, y: number) => picture.pixels[(y * 16 + x) * 4];
    expect(at(4, 4)).toBe(255);
    expect(at(0, 0)).toBe(10);
    expect(at(12, 4)).toBe(14);
  });
});
