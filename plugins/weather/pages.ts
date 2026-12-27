import { addDays, type Format, type WeatherCard, type WeatherLook } from '@flightdeck/sdk';
import { type Forecast, isWindy, type Reading, type Sky, skyOf, type Step, wordsOf } from './feed.ts';

export interface NowPage {
  readonly until: number;
  readonly temperature: number;
  readonly feels: number | null;
  readonly look: WeatherLook;
  readonly words: string;
  readonly high: number | null;
  readonly low: number | null;
  readonly wind: number | null;
  readonly from: string;
  readonly moon: number;
}

export interface HourPoint {
  readonly at: number;
  readonly temperature: number;
  readonly chance: number | null;
  readonly day: boolean;
}

export interface DayColumn {
  readonly at: number;
  readonly sky: Sky;
  readonly high: number;
  readonly low: number;
}

export interface RainPage {
  readonly kind: 'rain' | 'snow';
  readonly change: 'starts' | 'stops';
  readonly at: number;
  readonly amounts: readonly number[];
}

const minute = 60_000;
const hour = 60 * minute;
const quarter = 15 * minute;
const freshFor = 90 * minute;
const rainWindow = 2 * hour;
const fewestHours = 12;
const mostHours = 24;
const fewestDays = 4;
export const dayColumns = 6;
const drizzleCodes = [51, 53, 55, 56, 57];
const compass = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const synodicDays = 29.530588853;
const knownNewMoon = Date.UTC(2000, 0, 6, 18, 14);

export const moonPhase = (at: number): number => {
  const cycles = (at - knownNewMoon) / (synodicDays * 24 * hour);
  return cycles - Math.floor(cycles);
};

export const compassOf = (degrees: number): string =>
  compass[Math.round((((degrees % 360) + 360) % 360) / 45) % 8] ?? 'N';

function lookOf(reading: Reading): WeatherLook {
  const sky = skyOf(reading.code);
  const dry = sky === 'clear' || sky === 'partly' || sky === 'cloudy';
  if (dry && isWindy(reading)) return 'wind';
  if (sky === 'clear') return reading.day ? 'sun' : 'moon';
  if (sky === 'partly') return reading.day ? 'partly-day' : 'partly-night';
  if (sky === 'cloudy') return 'cloud';
  if (sky === 'rain') return drizzleCodes.includes(reading.code ?? -1) ? 'drizzle' : 'rain';
  return sky;
}

export const isFresh = (forecast: Forecast, now: number): boolean => now - forecast.now.at <= freshFor;

export function nowPage(forecast: Forecast, now: number, format: Format): NowPage | undefined {
  if (!isFresh(forecast, now)) return undefined;
  const reading = forecast.now;
  const look = lookOf(reading);
  const today = format.local(now).date;
  const day = forecast.days.find(({ at }) => format.local(at).date === today);
  const midnight = format.instant(addDays(today, 1)).getTime();
  return {
    until: Math.min(reading.at + freshFor, day ? midnight : Number.POSITIVE_INFINITY),
    temperature: reading.temperature,
    feels: reading.feels,
    look,
    words: look === 'wind' ? 'Windy' : wordsOf(reading.code, reading.day),
    high: day ? Math.max(day.high, reading.temperature) : null,
    low: day ? Math.min(day.low, reading.temperature) : null,
    wind: reading.wind,
    from: reading.direction === null ? '' : compassOf(reading.direction),
    moon: moonPhase(now),
  };
}

export const windOf = ({ wind, from }: NowPage, format: Format): string =>
  wind === null ? '' : `${from} ${format.speed(wind)}`.trim();

export function nowCard(page: NowPage, format: Format): WeatherCard {
  const { until, look, words, temperature, feels, high, low } = page;
  const degrees = (celsius: number) => Number.parseInt(format.temperature(celsius), 10);
  const maybe = (celsius: number | null) => (celsius === null ? null : degrees(celsius));
  return {
    kind: 'weather',
    until,
    look,
    temperature: degrees(temperature),
    feels: maybe(feels),
    high: maybe(high),
    low: maybe(low),
    words,
    wind: windOf(page, format),
  };
}

export function hoursPage(forecast: Forecast, now: number): readonly HourPoint[] | undefined {
  const ahead = forecast.hours
    .filter(({ at }) => at + hour > now)
    .slice(0, mostHours)
    .map(({ at, temperature, chance, day }) => ({ at, temperature, chance, day }));
  return ahead.length >= fewestHours ? ahead : undefined;
}

export function daysPage(forecast: Forecast, now: number, format: Format): readonly DayColumn[] | undefined {
  const today = format.local(now).date;
  const ahead = forecast.days
    .filter(({ at }) => format.local(at).date >= today)
    .slice(0, dayColumns)
    .map(({ at, code, high, low }) => ({ at, sky: skyOf(code), high, low }));
  return ahead.length >= fewestDays ? ahead : undefined;
}

const isWet = ({ wet, snow }: Pick<Step, 'wet' | 'snow'>) => wet >= 0.1 || snow > 0;

export function isRaining({ now }: Forecast): boolean {
  const sky = skyOf(now.code);
  return isWet(now) || sky === 'rain' || sky === 'snow' || sky === 'storm';
}

export function rainPage(forecast: Forecast, now: number): RainPage | undefined {
  const ahead = forecast.steps.filter(({ at }) => at > now && at - quarter < now + rainWindow);
  const [first] = ahead;
  if (!first || first.at - quarter > now) return undefined;
  const amounts = ahead.map(({ wet }) => wet);
  if (!isWet(first)) {
    const start = ahead.find(isWet);
    if (!start) return undefined;
    return { kind: start.snow > 0 ? 'snow' : 'rain', change: 'starts', at: start.at - quarter, amounts };
  }
  const end = ahead.findIndex((step) => !isWet(step));
  if (end < 0 || ahead.slice(end, end + 2).some(isWet)) return undefined;
  return {
    kind: first.snow > 0 ? 'snow' : 'rain',
    change: 'stops',
    at: (ahead[end]?.at ?? now) - quarter,
    amounts,
  };
}

export function freezesTonight(forecast: Forecast, now: number, format: Format): boolean | undefined {
  const { date, hour: clock } = format.local(now);
  const morning = format.instant(clock < 8 ? date : addDays(date, 1), '08:00').getTime();
  const night = forecast.hours.filter(({ at }) => at + hour > now && at <= morning);
  return night.length === 0 ? undefined : night.some(({ temperature }) => temperature <= 0);
}
