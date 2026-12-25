import { describe, expect, it } from 'vitest';
import { brightness, gradientAt, hex, hsl, isColor, mix, readable, rgb } from '../src/index.ts';

describe('colours', () => {
  it('reads names and hex', () => {
    expect(rgb('#ff8000')).toEqual([255, 128, 0]);
    expect(rgb('f80')).toEqual([255, 136, 0]);
    expect(rgb('sky')).toEqual([90, 195, 255]);
    expect(rgb([1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('refuses an unknown colour and says what to use', () => {
    expect(() => rgb('bluish')).toThrow(/Use #rrggbb/);
    expect(isColor('bluish')).toBe(false);
    expect(isColor('#0af')).toBe(true);
  });

  it('mixes and writes hex', () => {
    expect(mix('#000000', '#ffffff', 0.5)).toEqual([127.5, 127.5, 127.5]);
    expect(hex(mix('#000000', '#ff0000', 1))).toBe('#ff0000');
    expect(gradientAt(['#000', '#f00', '#ff0'], 0.75)).toEqual([255, 127.5, 0]);
  });

  it('turns hue into colour', () => {
    expect(hex(hsl(0, 1, 0.5))).toBe('#ff0000');
    expect(hex(hsl(120, 1, 0.5))).toBe('#00ff00');
    expect(hex(hsl(-120, 1, 0.5))).toBe('#0000ff');
  });

  it('lifts dark team colours until they carry on black, and keeps their hue', () => {
    for (const color of ['#0c2340', '#00471b', '#1d1160', '#000000', '#552583', '#0000ff']) {
      expect(brightness(readable(color)), color).toBeGreaterThanOrEqual(0.41);
    }
    const [red, green, blue] = readable('#0c2340');
    expect(blue).toBeGreaterThan(green);
    expect(green).toBeGreaterThan(red);
    expect(readable('#fdb927')).toEqual(rgb('#fdb927'));
  });
});
