import { describe, expect, it } from 'vitest';
import { Canvas, clean, marqueeSeconds, measure, shorten, toAscii, wrap } from '../src/index.ts';

const quick = (work: () => void) => {
  const start = performance.now();
  work();
  return performance.now() - start;
};

const broken = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const huge = 1e9;

describe('bad input never stalls the wall', () => {
  it.each(broken)('draws nothing for the coordinate %s', (value) => {
    const canvas = new Canvas(16, 8);
    canvas
      .line(value, 0, 4, 4, 'white')
      .line(0, 0, 4, value, 'white')
      .line(0, 0, value, 4, 'white', { width: 2 })
      .rect(value, 0, 4, 4, 'white')
      .rect(0, 0, value, 4, 'white', { alpha: Number.NaN })
      .pill(0, value, 9, 7, 'white')
      .frame(value, 0, 4, 4, 'white')
      .circle(value, 2, 3, 'white')
      .ring(2, value, 3, 'white')
      .gradient(value, 0, 4, 4, ['red', 'white'])
      .dot(value, 1, 'white')
      .pixel(value, 1, 'white');
    canvas.text('Hi', value, 0);
    expect(toAscii(canvas.bitmap)).not.toContain('#');
  });

  it('finishes at once for shapes far larger than the wall', () => {
    const canvas = new Canvas();
    const took = quick(() => {
      canvas
        .rect(-huge, -huge, 2 * huge, 2 * huge, 'red')
        .line(-huge, -huge, huge, huge, 'white')
        .line(0, -huge, 0, huge, 'white')
        .pill(-huge, 0, 2 * huge, 9, 'sky')
        .frame(-huge, 0, 2 * huge, 5, 'sky')
        .circle(0, 0, huge, 'green')
        .gradient(0, -huge, 4, 2 * huge, ['red', 'white']);
    });
    expect(took).toBeLessThan(250);
  });

  it('still draws the visible part of a line that starts far away', () => {
    const canvas = new Canvas(8, 3);
    canvas.line(-huge, 1, huge, 1, 'white');
    expect(toAscii(canvas.bitmap)).toBe('........\n########\n........');
  });

  it('cuts endless text instead of measuring all of it again and again', () => {
    const endless = 'a, '.repeat(400_000);
    const took = quick(() => {
      expect(measure(shorten(endless, 100))).toBeLessThanOrEqual(100);
      expect(wrap(endless, 100, 'md', 3)).toHaveLength(3);
      expect(marqueeSeconds(endless, 100)).toBeLessThan(600);
      new Canvas().text(endless, 0, 0);
      new Canvas().marquee(endless, 0, 0, 100, 3);
      expect(clean(endless, 'md').length).toBeLessThanOrEqual(2000);
    });
    expect(took).toBeLessThan(500);
  });
});
