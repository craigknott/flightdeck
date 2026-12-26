import { addDays } from '@flightdeck/sdk';
import { MoonPhase, SearchMoonPhase, SearchSunLongitude } from 'astronomy-engine';

const pad = (value: number) => String(value).padStart(2, '0');

export const day = (year: number, month: number, date: number) => `${year}-${pad(month)}-${pad(date)}`;

const weekdayOf = (date: string) => Temporal.PlainDate.from(date).dayOfWeek;

export function nthWeekday(year: number, month: number, weekday: number, nth: number): string {
  const first = day(year, month, 1);
  return addDays(first, ((weekday - weekdayOf(first) + 7) % 7) + (nth - 1) * 7);
}

export function lastWeekday(year: number, month: number, weekday: number): string {
  const last = day(year, month, Temporal.PlainDate.from(day(year, month, 1)).daysInMonth);
  return addDays(last, -((weekdayOf(last) - weekday + 7) % 7));
}

export function easter(year: number): string {
  const golden = year % 19;
  const century = Math.floor(year / 100);
  const leap = century - Math.floor(century / 4);
  const correction = Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3);
  const epact = (19 * golden + leap - correction + 15) % 30;
  const weekday = (32 + 2 * (century % 4) + 2 * Math.floor((year % 100) / 4) - epact - (year % 4)) % 7;
  const shift = Math.floor((golden + 11 * epact + 22 * weekday) / 451);
  const sum = epact + weekday - 7 * shift + 114;
  return day(year, Math.floor(sum / 31), (sum % 31) + 1);
}

const fromCalendar = (calendar: string, year: number, monthCode: string, date: number) =>
  Temporal.PlainDate.from({ calendar, year, monthCode, day: date }).withCalendar('iso8601').toString();

export const hanukkah = (year: number) => fromCalendar('hebrew', year + 3761, 'M03', 25);

export const passover = (year: number) => fromCalendar('hebrew', year + 3760, 'M07', 15);

export const lunarNewYear = (year: number) => fromCalendar('chinese', year, 'M01', 1);

const animals = [
  'Rat',
  'Ox',
  'Tiger',
  'Rabbit',
  'Dragon',
  'Snake',
  'Horse',
  'Goat',
  'Monkey',
  'Rooster',
  'Dog',
  'Pig',
] as const;

export type Animal = (typeof animals)[number];

export const zodiac = (year: number): Animal => animals[(((year - 4) % 12) + 12) % 12] ?? 'Rat';

export function eidAlFitr(year: number): string[] {
  const about = Temporal.PlainDate.from(day(year, 1, 1)).withCalendar('islamic-umalqura').year;
  return [about - 1, about, about + 1]
    .map((hijri) => fromCalendar('islamic-umalqura', hijri, 'M10', 1))
    .filter((date) => date.startsWith(`${year}-`));
}

const lahiri = (year: number) => 23.853 + 0.013969 * (year - 2000);
const darkFortnightEnds = 348;

export function diwali(year: number, timezone: string): string {
  const inLibra = SearchSunLongitude(180 + lahiri(year), new Date(Date.UTC(year, 8, 1)), 90);
  const dark = inLibra && SearchMoonPhase(0, inLibra, 40);
  if (!dark) throw new Error(`The new moon of Diwali ${year} could not be found.`);
  const moon = Temporal.Instant.fromEpochMilliseconds(dark.date.getTime()).toZonedDateTimeISO(timezone);
  const dusk = moon.with({ hour: 18, minute: 30, second: 0, millisecond: 0, microsecond: 0, nanosecond: 0 });
  const evening = Temporal.ZonedDateTime.compare(dusk, moon) <= 0 ? dusk : dusk.subtract({ days: 1 });
  const moonless = MoonPhase(new Date(evening.epochMilliseconds)) >= darkFortnightEnds;
  return (moonless ? evening : moon).toPlainDate().toString();
}
