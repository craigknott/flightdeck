import { describe, expect, it } from 'vitest';
import {
  diwali,
  easter,
  eidAlFitr,
  hanukkah,
  lastWeekday,
  lunarNewYear,
  nthWeekday,
  passover,
  zodiac,
} from './dates.ts';

const years = [2026, 2027, 2028, 2029, 2030];
const each = (rule: (year: number) => string) => years.map(rule);

describe('holiday dates from published lists', () => {
  it('finds the Mondays of the federal calendar', () => {
    expect(each((year) => nthWeekday(year, 1, 1, 3))).toEqual([
      '2026-01-19',
      '2027-01-18',
      '2028-01-17',
      '2029-01-15',
      '2030-01-21',
    ]);
    expect(each((year) => nthWeekday(year, 2, 1, 3))).toEqual([
      '2026-02-16',
      '2027-02-15',
      '2028-02-21',
      '2029-02-19',
      '2030-02-18',
    ]);
    expect(each((year) => lastWeekday(year, 5, 1))).toEqual([
      '2026-05-25',
      '2027-05-31',
      '2028-05-29',
      '2029-05-28',
      '2030-05-27',
    ]);
    expect(each((year) => nthWeekday(year, 9, 1, 1))).toEqual([
      '2026-09-07',
      '2027-09-06',
      '2028-09-04',
      '2029-09-03',
      '2030-09-02',
    ]);
  });

  it('finds Thanksgiving and the Sundays for mothers and fathers', () => {
    expect(each((year) => nthWeekday(year, 11, 4, 4))).toEqual([
      '2026-11-26',
      '2027-11-25',
      '2028-11-23',
      '2029-11-22',
      '2030-11-28',
    ]);
    expect(each((year) => nthWeekday(year, 5, 7, 2))).toEqual([
      '2026-05-10',
      '2027-05-09',
      '2028-05-14',
      '2029-05-13',
      '2030-05-12',
    ]);
    expect(each((year) => nthWeekday(year, 6, 7, 3))).toEqual([
      '2026-06-21',
      '2027-06-20',
      '2028-06-18',
      '2029-06-17',
      '2030-06-16',
    ]);
  });

  it('computes Easter, also at the ends of its range', () => {
    expect(each(easter)).toEqual(['2026-04-05', '2027-03-28', '2028-04-16', '2029-04-01', '2030-04-21']);
    expect(easter(2008)).toBe('2008-03-23');
    expect(easter(2038)).toBe('2038-04-25');
    expect(easter(2285)).toBe('2285-03-22');
  });

  it('reads the Hebrew calendar for Hanukkah and Passover', () => {
    expect(each(hanukkah)).toEqual(['2026-12-05', '2027-12-25', '2028-12-13', '2029-12-02', '2030-12-21']);
    expect(each(passover)).toEqual(['2026-04-02', '2027-04-22', '2028-04-11', '2029-03-31', '2030-04-18']);
  });

  it('reads the Chinese calendar for the Lunar New Year and its animal', () => {
    expect(each(lunarNewYear)).toEqual([
      '2026-02-17',
      '2027-02-06',
      '2028-01-26',
      '2029-02-13',
      '2030-02-03',
    ]);
    expect(years.map(zodiac)).toEqual(['Horse', 'Goat', 'Monkey', 'Rooster', 'Dog']);
    expect(zodiac(2020)).toBe('Rat');
  });

  it('reads the Umm al-Qura calendar for Eid al-Fitr', () => {
    expect(years.map(eidAlFitr)).toEqual([
      ['2026-03-20'],
      ['2027-03-09'],
      ['2028-02-26'],
      ['2029-02-14'],
      ['2030-02-04'],
    ]);
  });

  it('finds both Eids of a year that has two, and none is lost at the turn of the year', () => {
    expect(eidAlFitr(2033)).toEqual(['2033-01-03', '2033-12-23']);
    expect(eidAlFitr(2032)).toEqual(['2032-01-14']);
    expect(eidAlFitr(2034)).toEqual(['2034-12-12']);
  });

  it('finds Diwali by the new moon as seen from home', () => {
    expect(each((year) => diwali(year, 'America/Chicago'))).toEqual([
      '2026-11-08',
      '2027-10-28',
      '2028-10-17',
      '2029-11-05',
      '2030-10-25',
    ]);
    expect(each((year) => diwali(year, 'Asia/Kolkata'))).toEqual([
      '2026-11-08',
      '2027-10-29',
      '2028-10-17',
      '2029-11-05',
      '2030-10-26',
    ]);
  });

  it('keeps Diwali in the right lunar month when a new moon comes just before it', () => {
    expect(diwali(2020, 'Asia/Kolkata')).toBe('2020-11-14');
    expect(diwali(2023, 'Asia/Kolkata')).toBe('2023-11-12');
    expect(diwali(2021, 'America/Chicago')).toBe('2021-11-04');
  });
});
