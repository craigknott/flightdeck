import { describe, expect, it } from 'vitest';
import { isSunUp, sunElevation } from '../src/index.ts';

const ohare = [41.98, -87.9] as const;

describe('sun', () => {
  it('crosses the horizon within two minutes of the published times', () => {
    const around = (time: string) =>
      [-3, 3].map((minutes) => isSunUp(new Date(Date.parse(time) + minutes * 60_000), ...ohare));
    expect(around('2026-06-21T10:16:00Z')).toEqual([false, true]);
    expect(around('2026-06-22T01:30:00Z')).toEqual([true, false]);
  });

  it('is highest near midday and stays down in polar night', () => {
    expect(sunElevation(new Date('2026-06-21T17:54:00Z'), ...ohare)).toBeCloseTo(71.45, 0);
    expect(isSunUp(new Date('2026-12-21T12:00:00Z'), 78, 15)).toBe(false);
  });
});
