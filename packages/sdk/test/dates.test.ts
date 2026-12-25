import { describe, expect, it } from 'vitest';
import { insideDates, isCalendarDate, nextDate, yearsSince } from '../src/index.ts';

describe('calendar dates', () => {
  it('knows which dates exist', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2026-02-29')).toBe(false);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('02-29')).toBe(true);
    expect(isCalendarDate('02-30')).toBe(false);
    expect(isCalendarDate('04-31')).toBe(false);
    expect(isCalendarDate('')).toBe(false);
    expect(isCalendarDate('Christmas')).toBe(false);
  });

  it('finds the next time a yearly date comes round', () => {
    expect(nextDate('12-25', '2026-12-25')).toBe('2026-12-25');
    expect(nextDate('12-24', '2026-12-25')).toBe('2027-12-24');
    expect(nextDate('1990-06-04', '2026-12-25', { yearly: true })).toBe('2027-06-04');
    expect(nextDate('2026-12-31', '2026-12-25')).toBe('2026-12-31');
    expect(nextDate('2026-12-01', '2026-12-25')).toBeUndefined();
  });

  it('keeps a leap-day birthday on the last day of February in other years', () => {
    expect(nextDate('02-29', '2027-01-01')).toBe('2027-02-28');
    expect(nextDate('02-29', '2028-01-01')).toBe('2028-02-29');
  });

  it('counts birthdays', () => {
    expect(yearsSince('1990-06-04', '2027-06-04')).toBe(37);
    expect(yearsSince('06-04', '2027-06-04')).toBeUndefined();
  });

  it('understands ranges that cross the new year', () => {
    expect(insideDates('2026-12-31', '12-28', '01-02')).toBe(true);
    expect(insideDates('2027-01-02', '12-28', '01-02')).toBe(true);
    expect(insideDates('2027-01-03', '12-28', '01-02')).toBe(false);
    expect(insideDates('2026-07-04', '07-01', '07-05')).toBe(true);
    expect(insideDates('2027-07-04', '2026-07-01', '2026-07-05')).toBe(false);
  });
});
