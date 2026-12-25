import { hostPlugin } from '@flightdeck/engine/testing';
import { toAscii } from '@flightdeck/sdk';
import { describe, expect, it } from 'vitest';
import clock from './index.ts';

describe('clock', () => {
  it('shows eight cities on two pages', () => {
    const zones = Array.from({ length: 6 }, (_, index) => ({
      name: `City ${index}`,
      timezone: 'Asia/Tokyo',
    }));
    const host = hostPlugin(clock, { config: { zones } });
    expect(host.items('world').map(({ data }) => (data as unknown[]).length)).toEqual([4, 2]);
  });

  it('draws the time of the place, also in 24 hours', () => {
    const at = (hour12: boolean) => {
      const host = hostPlugin(clock, { place: { hour12 }, now: '2026-12-26T01:42:00Z' });
      return toAscii(host.render('digital', null));
    };
    expect(at(true)).not.toBe(at(false));
  });

  it('finds time zones by the way people write them', async () => {
    const found = await hostPlugin(clock).search('zones', 'new york');
    expect(found).toEqual([{ value: 'America/New_York', label: 'America/New York' }]);
  });

  it('knows whether the sun is up, but only when it knows where home is', async () => {
    const day = hostPlugin(clock, { now: '2026-06-21T18:00:00Z' });
    await day.run();
    expect(day.signal('daylight')).toBe(true);
    day.setNow('2026-06-22T06:00:00Z');
    await day.run();
    expect(day.signal('daylight')).toBe(false);
    const lost = hostPlugin(clock, { place: { located: false } });
    await lost.run();
    expect(lost.signal('daylight')).toBeUndefined();
  });
});
