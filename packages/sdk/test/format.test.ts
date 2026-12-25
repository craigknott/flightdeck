import { describe, expect, it } from 'vitest';
import { createFormat, type Place, toMs } from '../src/index.ts';

const place: Place = {
  name: 'Home',
  latitude: 41.98,
  longitude: -87.9,
  rough: { latitude: 41.98, longitude: -87.9 },
  located: true,
  timezone: 'America/Chicago',
  units: 'imperial',
  hour12: true,
  locale: 'en-US',
};

const chicago = createFormat(place);
const london = createFormat({
  ...place,
  timezone: 'Europe/London',
  units: 'metric',
  hour12: false,
  locale: 'en-GB',
});
const noon = '2026-12-25T18:00:00Z';

describe('format', () => {
  it('reads the wall clock of the place, not of the machine', () => {
    expect(chicago.local(noon)).toMatchObject({ date: '2026-12-25', weekday: 5, hour: 12, minute: 0 });
    expect(london.local(noon)).toMatchObject({ hour: 18 });
    expect(chicago.local('2026-12-26T05:59:00Z').date).toBe('2026-12-25');
    expect(chicago.local(Date.parse(noon) + 83.333).hour).toBe(12);
  });

  it('writes times for both clocks', () => {
    expect(chicago.time('2026-12-26T01:30:00Z')).toBe('7:30 PM');
    expect(chicago.shortTime('2026-12-26T01:30:00Z')).toBe('7:30p');
    expect(chicago.shortTime('2026-12-25T15:00:00Z')).toBe('9a');
    expect(chicago.clock('2026-12-25T06:05:00Z')).toBe('12:05');
    expect(london.time('2026-12-26T01:30:00Z')).toBe('1:30');
    expect(london.shortTime('2026-12-26T00:05:00Z')).toBe('0:05');
  });

  it('names days from the viewpoint of now', () => {
    expect(chicago.day('2026-12-26T01:30:00Z', noon)).toBe('Today');
    expect(chicago.day('2026-12-26T18:00:00Z', noon)).toBe('Tomorrow');
    expect(chicago.day('2026-12-24T18:00:00Z', noon)).toBe('Yesterday');
    expect(chicago.day('2026-12-28T18:00:00Z', noon)).toBe('Mon');
    expect(chicago.day('2027-01-04T18:00:00Z', noon)).toBe('Jan 4');
  });

  it('counts whole days across a clock change', () => {
    expect(chicago.daysUntil('2026-03-09T05:30:00Z', '2026-03-07T18:00:00Z')).toBe(2);
    expect(chicago.daysUntil('2026-11-02T06:30:00Z', '2026-10-31T17:00:00Z')).toBe(2);
  });

  it('turns a local date and time into the right instant on both sides of a clock change', () => {
    expect(chicago.instant('2026-03-07', '12:00').toISOString()).toBe('2026-03-07T18:00:00.000Z');
    expect(chicago.instant('2026-03-08', '12:00').toISOString()).toBe('2026-03-08T17:00:00.000Z');
    expect(chicago.instant('2026-12-25').toISOString()).toBe('2026-12-25T06:00:00.000Z');
  });

  it('says how long until and how long ago', () => {
    const at = (minutes: number) => new Date(Date.parse(noon) + minutes * 60_000);
    expect(chicago.until(at(0), noon)).toBe('now');
    expect(chicago.until(at(25), noon)).toBe('in 25 min');
    expect(chicago.until(at(190), noon)).toBe('in 3 h 10 min');
    expect(chicago.until(at(180), noon)).toBe('in 3 h');
    expect(chicago.until(at(60 * 9 + 20), noon)).toBe('in 9 h');
    expect(chicago.until(at(60 * 24), noon)).toBe('in 1 day');
    expect(chicago.until(at(60 * 24 * 3), noon)).toBe('in 3 days');
    expect(chicago.ago(at(-5), noon)).toBe('5 min ago');
    expect(chicago.ago(at(5), noon)).toBe('now');
  });

  it('writes measures in the units of the place', () => {
    expect(chicago.temperature(0)).toBe('32°');
    expect(london.temperature(-0.4)).toBe('0°');
    expect(chicago.distance(10)).toBe('6.2 mi');
    expect(london.distance(1200)).toBe('1,200 km');
    expect(chicago.speed(100)).toBe('62 mph');
    expect(chicago.altitude(35000)).toBe('35,000 ft');
    expect(london.altitude(35000)).toBe('10,668 m');
  });

  it('refuses a date it cannot read', () => {
    expect(() => chicago.time('tomorrowish')).toThrow(/not a date/);
  });
});

describe('spans', () => {
  it('reads lengths of time', () => {
    expect([toMs('30s'), toMs('5m'), toMs('2h'), toMs('1d'), toMs('1.5m'), toMs(250)]).toEqual([
      30_000, 300_000, 7_200_000, 86_400_000, 90_000, 250,
    ]);
    expect(() => toMs('soon' as '1s')).toThrow(/30s, 5m, 2h or 1d/);
  });
});

describe('calendar dates', () => {
  it('reads a plain date as that day at the place, not as midnight in London', () => {
    expect(chicago.local('2026-12-25').date).toBe('2026-12-25');
    expect(chicago.weekday('2026-12-25', 'long')).toBe('Friday');
    expect(chicago.daysUntil('2026-12-26', noon)).toBe(1);
    expect(chicago.day('2026-12-25', noon)).toBe('Today');
    expect(createFormat({ ...place, timezone: 'Pacific/Auckland' }).local('2026-12-25').date).toBe(
      '2026-12-25',
    );
  });
});
