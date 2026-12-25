import { z } from '@flightdeck/sdk';

const series = z.array(z.number().nullable());

export const forecastAnswer = z.object({
  current: z.object({
    time: z.number(),
    temperature_2m: z.number(),
    apparent_temperature: z.number().nullish(),
    is_day: z.number().nullish(),
    weather_code: z.number().nullish(),
    wind_speed_10m: z.number().nullish(),
    wind_direction_10m: z.number().nullish(),
    wind_gusts_10m: z.number().nullish(),
    precipitation: z.number().nullish(),
    snowfall: z.number().nullish(),
  }),
  hourly: z.object({
    time: z.array(z.number()),
    temperature_2m: series,
    precipitation_probability: series.optional(),
    precipitation: series.optional(),
    snowfall: series.optional(),
    weather_code: series.optional(),
    is_day: series.optional(),
  }),
  daily: z.object({
    time: z.array(z.number()),
    weather_code: series.optional(),
    temperature_2m_max: series,
    temperature_2m_min: series,
    precipitation_probability_max: series.optional(),
    snowfall_sum: series.optional(),
  }),
  minutely_15: z
    .object({ time: z.array(z.number()), precipitation: series, snowfall: series.optional() })
    .optional(),
});

export type ForecastAnswer = z.output<typeof forecastAnswer>;

export const forecastQuery = {
  current:
    'temperature_2m,apparent_temperature,is_day,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation,snowfall',
  hourly: 'temperature_2m,precipitation_probability,precipitation,snowfall,weather_code,is_day',
  daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,snowfall_sum',
  minutely_15: 'precipitation,snowfall',
  forecast_days: 8,
  forecast_hours: 30,
  forecast_minutely_15: 13,
  timeformat: 'unixtime',
  temperature_unit: 'celsius',
  wind_speed_unit: 'kmh',
  precipitation_unit: 'mm',
} as const;

export interface Reading {
  readonly at: number;
  readonly temperature: number;
  readonly feels: number | null;
  readonly code: number | null;
  readonly day: boolean;
  readonly wind: number | null;
  readonly gusts: number | null;
  readonly direction: number | null;
  readonly wet: number;
  readonly snow: number;
}

export interface Hour {
  readonly at: number;
  readonly temperature: number;
  readonly chance: number | null;
  readonly code: number | null;
  readonly day: boolean;
  readonly wet: number;
  readonly snow: number;
}

export interface Day {
  readonly at: number;
  readonly code: number | null;
  readonly high: number;
  readonly low: number;
  readonly chance: number | null;
  readonly snow: number;
}

export interface Step {
  readonly at: number;
  readonly wet: number;
  readonly snow: number;
}

export interface Forecast {
  readonly now: Reading;
  readonly hours: readonly Hour[];
  readonly days: readonly Day[];
  readonly steps: readonly Step[];
}

const second = 1000;
const halfDay = 12 * 3600 * second;
const valueAt = (list: readonly (number | null)[] | undefined, index: number) => list?.[index] ?? null;

export function readForecast(answer: ForecastAnswer): Forecast {
  const { current, hourly, daily, minutely_15: quarter } = answer;
  const hours = hourly.time.flatMap((time, index): Hour[] => {
    const temperature = valueAt(hourly.temperature_2m, index);
    if (temperature === null) return [];
    return [
      {
        at: time * second,
        temperature,
        chance: valueAt(hourly.precipitation_probability, index),
        code: valueAt(hourly.weather_code, index),
        day: valueAt(hourly.is_day, index) !== 0,
        wet: valueAt(hourly.precipitation, index) ?? 0,
        snow: valueAt(hourly.snowfall, index) ?? 0,
      },
    ];
  });
  const days = daily.time.flatMap((time, index): Day[] => {
    const high = valueAt(daily.temperature_2m_max, index);
    const low = valueAt(daily.temperature_2m_min, index);
    if (high === null || low === null) return [];
    return [
      {
        at: time * second + halfDay,
        code: valueAt(daily.weather_code, index),
        high,
        low,
        chance: valueAt(daily.precipitation_probability_max, index),
        snow: valueAt(daily.snowfall_sum, index) ?? 0,
      },
    ];
  });
  const steps = (quarter?.time ?? []).flatMap((time, index): Step[] => {
    const wet = valueAt(quarter?.precipitation, index);
    return wet === null ? [] : [{ at: time * second, wet, snow: valueAt(quarter?.snowfall, index) ?? 0 }];
  });
  return {
    now: {
      at: current.time * second,
      temperature: current.temperature_2m,
      feels: current.apparent_temperature ?? null,
      code: current.weather_code ?? null,
      day: current.is_day !== 0,
      wind: current.wind_speed_10m ?? null,
      gusts: current.wind_gusts_10m ?? null,
      direction: current.wind_direction_10m ?? null,
      wet: current.precipitation ?? 0,
      snow: current.snowfall ?? 0,
    },
    hours,
    days,
    steps,
  };
}

export type Sky = 'clear' | 'partly' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm';

const skies: readonly (readonly [codes: readonly number[], sky: Sky, words: string])[] = [
  [[0], 'clear', 'Clear'],
  [[1], 'clear', 'Mostly clear'],
  [[2], 'partly', 'Partly cloudy'],
  [[3], 'cloudy', 'Cloudy'],
  [[45], 'fog', 'Fog'],
  [[48], 'fog', 'Freezing fog'],
  [[51], 'rain', 'Light drizzle'],
  [[53, 55], 'rain', 'Drizzle'],
  [[56, 57], 'rain', 'Freezing drizzle'],
  [[61], 'rain', 'Light rain'],
  [[63], 'rain', 'Rain'],
  [[65], 'rain', 'Heavy rain'],
  [[66, 67], 'rain', 'Freezing rain'],
  [[71], 'snow', 'Light snow'],
  [[73], 'snow', 'Snow'],
  [[75], 'snow', 'Heavy snow'],
  [[77], 'snow', 'Snow grains'],
  [[80], 'rain', 'Light showers'],
  [[81], 'rain', 'Showers'],
  [[82], 'rain', 'Heavy showers'],
  [[85], 'snow', 'Snow showers'],
  [[86], 'snow', 'Heavy snow showers'],
  [[95], 'storm', 'Thunderstorm'],
  [[96, 99], 'storm', 'Thunderstorm, hail'],
];

const known = new Map(skies.flatMap(([codes, sky, words]) => codes.map((code) => [code, { sky, words }])));

export const skyOf = (code: number | null): Sky => known.get(code ?? -1)?.sky ?? 'cloudy';

export function wordsOf(code: number | null, day: boolean): string {
  const words = known.get(code ?? -1)?.words ?? 'Cloudy';
  return day ? words.replace('Mostly clear', 'Mostly sunny').replace('Clear', 'Sunny') : words;
}

export const conditions = [
  'clear',
  'partly-cloudy',
  'cloudy',
  'fog',
  'rain',
  'snow',
  'storm',
  'wind',
] as const;

export type Condition = (typeof conditions)[number];

const strongWind = 40;
const strongGust = 62;

export function isWindy({ wind, gusts }: Pick<Reading, 'wind' | 'gusts'>): boolean {
  return (wind ?? 0) >= strongWind || (gusts ?? 0) >= strongGust;
}

export function conditionOf(reading: Reading): Condition {
  const sky = skyOf(reading.code);
  if (sky === 'partly') return isWindy(reading) ? 'wind' : 'partly-cloudy';
  if (sky === 'clear' || sky === 'cloudy') return isWindy(reading) ? 'wind' : sky;
  return sky;
}
