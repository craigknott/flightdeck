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

  it('lets the wall draw the digital clock until just past midnight', () => {
    const host = hostPlugin(clock, { now: '2026-12-26T01:42:27Z' });
    expect(host.card('digital')).toEqual({
      kind: 'clock',
      until: Date.parse('2026-12-26T06:01:00Z'),
      weekday: 'FRIDAY',
      date: 'DEC 25',
      hour12: true,
      seconds: true,
    });
    const london = hostPlugin(clock, {
      config: { seconds: false },
      place: { hour12: false, timezone: 'Europe/London', locale: 'en-GB' },
      now: '2027-03-27T12:00:00Z',
    });
    expect(london.card('digital')).toMatchObject({
      until: Date.parse('2027-03-28T00:01:00Z'),
      weekday: 'SATURDAY',
      date: '27 MAR',
      hour12: false,
      seconds: false,
    });
    expect(host.card('analog')).toBeUndefined();
  });

  it('lets the wall draw the clock no longer than its time zone stays the same', () => {
    const until = (now: string, timezone = 'America/Chicago') =>
      hostPlugin(clock, { now, place: { timezone } }).card('digital')?.until;
    expect(until('2027-03-14T06:30:00Z')).toBe(Date.parse('2027-03-14T08:00:00Z'));
    expect(until('2027-03-14T08:00:00Z')).toBe(Date.parse('2027-03-15T05:01:00Z'));
    expect(until('2026-11-01T05:30:00Z')).toBe(Date.parse('2026-11-01T07:00:00Z'));
    expect(until('2026-12-26T12:00:00Z', 'Asia/Tokyo')).toBe(Date.parse('2026-12-26T15:01:00Z'));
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
