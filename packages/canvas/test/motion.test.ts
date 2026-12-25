import { describe, expect, it } from 'vitest';
import { blink, clamp, during, ease, frameAt, hash, noise, random, remap, wave } from '../src/index.ts';

describe('motion', () => {
  it('starts every easing at zero and ends it at one', () => {
    for (const [name, curve] of Object.entries(ease)) {
      expect(curve(0), name).toBeCloseTo(0);
      expect(curve(1), name).toBeCloseTo(1);
      expect(curve(-5), name).toBeCloseTo(0);
      expect(curve(5), name).toBeCloseTo(1);
    }
  });

  it('repeats the same random numbers for the same seed', () => {
    const first = random('snow');
    const second = random('snow');
    const other = random('rain');
    const draw = (next: () => number) => Array.from({ length: 5 }, next);
    const values = draw(first);
    expect(draw(second)).toEqual(values);
    expect(draw(other)).not.toEqual(values);
    for (const value of values) expect(value).toBe(clamp(value));
  });

  it('spreads hash and noise over the whole range', () => {
    const hashes = Array.from({ length: 2000 }, (_, index) => hash(index, 7));
    const mean = hashes.reduce((sum, value) => sum + value, 0) / hashes.length;
    expect(mean).toBeGreaterThan(0.47);
    expect(mean).toBeLessThan(0.53);
    expect(Math.min(...hashes)).toBeLessThan(0.01);
    expect(Math.max(...hashes)).toBeGreaterThan(0.99);
    expect(Math.abs(noise(1.5, 2) - noise(1.51, 2))).toBeLessThan(0.05);
  });

  it('maps, times and blinks', () => {
    expect(remap(15, 10, 20, 0, 100)).toBe(50);
    expect(during(3, 2, 4)).toBe(0.25);
    expect(wave(0, 4)).toBeCloseTo(0.5);
    expect(blink(0.2)).toBe(true);
    expect(blink(0.7)).toBe(false);
  });

  it('steps through frames and wraps', () => {
    expect([0, 0.5, 1, 1.5].map((t) => frameAt(['a', 'b', 'c'], t, 2))).toEqual(['a', 'b', 'c', 'a']);
    expect(() => frameAt([], 0, 2)).toThrow(/at least one frame/);
  });
});
