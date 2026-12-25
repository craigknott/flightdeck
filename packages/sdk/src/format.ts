import { isFullDate } from './dates.ts';

export type Units = 'imperial' | 'metric';

export interface Place {
  readonly name: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly rough: { readonly latitude: number; readonly longitude: number };
  readonly located: boolean;
  readonly timezone: string;
  readonly units: Units;
  readonly hour12: boolean;
  readonly locale: string;
}

export interface LocalTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly date: string;
}

export type When = Date | number | string;

export interface Format {
  readonly place: Place;
  local(when: When): LocalTime;
  instant(date: string, time?: string): Date;
  time(when: When): string;
  shortTime(when: When): string;
  clock(when: When): string;
  weekday(when: When, length?: 'short' | 'long'): string;
  month(when: When, length?: 'short' | 'long'): string;
  date(when: When): string;
  day(when: When, now: When): string;
  daysUntil(when: When, now: When): number;
  until(when: When, now: When): string;
  ago(when: When, now: When): string;
  temperature(celsius: number): string;
  distance(kilometres: number): string;
  speed(kilometresPerHour: number): string;
  altitude(feet: number): string;
  number(value: number, digits?: number): string;
}

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;

const pad = (value: number) => String(value).padStart(2, '0');

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function createFormat(place: Place): Format {
  const { timezone, locale, hour12, units } = place;
  const names = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone: timezone, ...options });
  const weekdays = { short: names({ weekday: 'short' }), long: names({ weekday: 'long' }) };
  const months = { short: names({ month: 'short' }), long: names({ month: 'long' }) };
  const dates = names({ month: 'short', day: 'numeric' });
  const metric = units === 'metric';

  const instant = (date: string, time = '00:00') =>
    new Date(Temporal.PlainDateTime.from(`${date}T${time}`).toZonedDateTime(timezone).epochMilliseconds);

  const msOf = (when: When): number => {
    if (typeof when === 'number' && Number.isFinite(when)) return Math.floor(when);
    if (typeof when === 'string' && isFullDate(when)) return instant(when).getTime();
    const ms = when instanceof Date ? when.getTime() : Date.parse(String(when));
    if (!Number.isFinite(ms)) throw new Error(`"${String(when)}" is not a date.`);
    return ms;
  };

  const local = (when: When): LocalTime => {
    const zoned = Temporal.Instant.fromEpochMilliseconds(msOf(when)).toZonedDateTimeISO(timezone);
    return {
      year: zoned.year,
      month: zoned.month,
      day: zoned.day,
      weekday: zoned.dayOfWeek,
      hour: zoned.hour,
      minute: zoned.minute,
      second: zoned.second,
      date: `${zoned.year}-${pad(zoned.month)}-${pad(zoned.day)}`,
    };
  };

  const number = (value: number, digits = 0) =>
    new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(
      value,
    );

  const hourOf = ({ hour }: LocalTime) => (hour12 ? hour % 12 || 12 : hour);

  const daysUntil = (when: When, now: When) => {
    const [target, today] = [when, now].map((value) => Date.parse(`${local(value).date}T00:00:00Z`));
    return Math.round(((target ?? 0) - (today ?? 0)) / dayMs);
  };

  const span = (ms: number) => {
    const minutes = Math.round(ms / minuteMs);
    if (minutes < 60) return `${minutes} min`;
    if (minutes < 24 * 60) {
      const rest = minutes % 60;
      return rest === 0 || minutes >= 6 * 60
        ? `${Math.round(minutes / 60)} h`
        : `${Math.floor(minutes / 60)} h ${rest} min`;
    }
    return plural(Math.round(ms / dayMs), 'day');
  };

  return {
    place,
    local,
    instant,
    time: (when) => {
      const parts = local(when);
      return `${hourOf(parts)}:${pad(parts.minute)}${hour12 ? (parts.hour < 12 ? ' AM' : ' PM') : ''}`;
    },
    shortTime: (when) => {
      const parts = local(when);
      if (!hour12) return `${parts.hour}:${pad(parts.minute)}`;
      return `${hourOf(parts)}${parts.minute === 0 ? '' : `:${pad(parts.minute)}`}${parts.hour < 12 ? 'a' : 'p'}`;
    },
    clock: (when) => {
      const parts = local(when);
      return `${hourOf(parts)}:${pad(parts.minute)}`;
    },
    weekday: (when, length = 'short') => weekdays[length].format(msOf(when)),
    month: (when, length = 'short') => months[length].format(msOf(when)),
    date: (when) => dates.format(msOf(when)),
    day: (when, now) => {
      const days = daysUntil(when, now);
      if (days === 0) return 'Today';
      if (days === 1) return 'Tomorrow';
      if (days === -1) return 'Yesterday';
      return days > 1 && days < 7 ? weekdays.short.format(msOf(when)) : dates.format(msOf(when));
    },
    daysUntil,
    until: (when, now) => {
      const ms = msOf(when) - msOf(now);
      return ms < minuteMs / 2 ? 'now' : `in ${span(ms)}`;
    },
    ago: (when, now) => {
      const ms = msOf(now) - msOf(when);
      return ms < minuteMs / 2 ? 'now' : `${span(ms)} ago`;
    },
    temperature: (celsius) => `${Math.round(metric ? celsius : celsius * 1.8 + 32)}\u00b0`,
    distance: (kilometres) => {
      const value = metric ? kilometres : kilometres * 0.621371;
      return `${number(value, value < 10 ? 1 : 0)} ${metric ? 'km' : 'mi'}`;
    },
    speed: (kilometresPerHour) =>
      `${number(metric ? kilometresPerHour : kilometresPerHour * 0.621371)} ${metric ? 'km/h' : 'mph'}`,
    altitude: (feet) => (metric ? `${number(feet * 0.3048)} m` : `${number(feet)} ft`),
    number,
  };
}
