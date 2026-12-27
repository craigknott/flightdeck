import type { Sample, WeatherLook } from '@flightdeck/sdk';
import type { Sky } from './feed.ts';
import type { DayColumn, HourPoint, NowPage, RainPage } from './pages.ts';
import type { Warning } from './warnings.ts';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const noon = '2026-07-14T18:10:00Z';
const night = '2026-12-26T03:20:00Z';

const reading = (
  look: WeatherLook,
  words: string,
  celsius: number,
  extra: Partial<NowPage> = {},
): NowPage => ({
  until: Date.parse(night) + 90 * minute,
  temperature: celsius,
  feels: celsius - 1,
  look,
  words,
  high: celsius + 3,
  low: celsius - 7,
  wind: 14,
  from: 'SW',
  moon: 0.58,
  ...extra,
});

const now: readonly Sample<NowPage>[] = [
  { name: 'Sunny', now: noon, data: reading('sun', 'Sunny', 22.4) },
  { name: 'Clear night', now: night, data: reading('moon', 'Clear', -1.5, { feels: -6.4, moon: 0.58 }) },
  { name: 'Partly cloudy', now: noon, data: reading('partly-day', 'Partly cloudy', 14.6) },
  {
    name: 'Partly cloudy night',
    now: night,
    data: reading('partly-night', 'Partly cloudy', 6, { moon: 0.12 }),
  },
  { name: 'Cloudy', now: noon, data: reading('cloud', 'Cloudy', 9.2) },
  { name: 'Rain', now: noon, data: reading('rain', 'Heavy rain', 7.3, { feels: 3.8, wind: 32, from: 'NE' }) },
  { name: 'Drizzle', now: noon, data: reading('drizzle', 'Light drizzle', 11) },
  {
    name: 'Storm in the heat',
    now: noon,
    data: reading('storm', 'Thunderstorm, hail', 38.2, { feels: 43.5, high: 40.6, low: 27.1 }),
  },
  {
    name: 'Worst case in the cold',
    now: night,
    data: reading('snow', 'Heavy snow showers', -27.8, {
      feels: -40.4,
      high: -24.2,
      low: -31.6,
      wind: 118,
      from: 'NW',
    }),
  },
  { name: 'Fog', now: noon, data: reading('fog', 'Freezing fog', -0.4) },
  { name: 'Windy', now: noon, data: reading('wind', 'Windy', 16.8, { wind: 52, from: 'W' }) },
  {
    name: 'Missing parts',
    now: noon,
    data: reading('cloud', 'Cloudy', 3.1, { feels: null, high: null, low: null, wind: null, from: '' }),
  },
];

const points = (
  start: string,
  offset: number,
  temperature: (index: number) => number,
  chance: (index: number) => number | null,
  count = 24,
): HourPoint[] =>
  Array.from({ length: count }, (_, index) => {
    const at = Math.floor(Date.parse(start) / hour) * hour + index * hour;
    const clock = (((at / hour + offset) % 24) + 24) % 24;
    return { at, temperature: temperature(index), chance: chance(index), day: clock >= 6 && clock < 20 };
  });

const shower = [0, 0, 5, 20, 45, 75, 60, 30, 10, 5];

const hours: readonly Sample<readonly HourPoint[]>[] = [
  {
    name: 'Summer afternoon with an evening shower',
    now: noon,
    data: points(
      noon,
      -5,
      (index) => 24 + 5.5 * Math.cos(((index - 2) / 24) * Math.PI * 2),
      (index) => shower[index] ?? 0,
    ),
  },
  {
    name: 'Worst case: deep cold and snow all night',
    now: night,
    data: points(
      night,
      -6,
      (index) => -20 - 8 * Math.cos(((index - 11) / 24) * Math.PI * 2),
      (index) => (index < 14 ? 100 : 100 - (index - 14) * 9),
    ),
  },
  {
    name: 'Flat and no rain chance known',
    now: noon,
    data: points(
      noon,
      -5,
      () => 10,
      () => null,
    ),
  },
  {
    name: 'Twelve hours left',
    now: night,
    data: points(
      night,
      -6,
      (index) => 2 - index * 0.6,
      (index) => (index > 8 ? 35 : 0),
      12,
    ),
  },
];

const week = (start: string, list: readonly (readonly [Sky, number, number])[]): DayColumn[] =>
  list.map(([sky, high, low], index) => ({ at: Date.parse(start) + index * day, sky, high, low }));

const days: readonly Sample<readonly DayColumn[]>[] = [
  {
    name: 'A mixed week',
    now: night,
    data: week('2026-12-25T06:00:00Z', [
      ['clear', 0.4, -7.5],
      ['rain', 4.3, 0.1],
      ['cloudy', 5.6, 1.5],
      ['snow', -1.2, -6.4],
      ['partly', 2.1, -5.8],
      ['fog', 6.4, -0.6],
    ]),
  },
  {
    name: 'Worst case: heat with storms',
    now: noon,
    data: week('2026-07-14T05:00:00Z', [
      ['storm', 39.4, 27.2],
      ['clear', 41.7, 28.9],
      ['clear', 43.3, 30.1],
      ['partly', 40.2, 29.4],
      ['storm', 38.1, 26.6],
      ['rain', 37.8, 25.2],
    ]),
  },
  {
    name: 'Worst case: deep cold',
    now: night,
    data: week('2026-01-14T06:00:00Z', [
      ['snow', -18.4, -27.9],
      ['clear', -22.5, -33.1],
      ['clear', -19.2, -30.4],
      ['cloudy', -12.8, -24.7],
      ['snow', -10.3, -17.6],
      ['partly', -15.1, -26.2],
    ]),
  },
  {
    name: 'Four days known',
    now: night,
    data: week('2026-12-25T06:00:00Z', [
      ['cloudy', 3, 3],
      ['cloudy', 3, 3],
      ['rain', 3, 3],
      ['partly', 3, 3],
    ]),
  },
];

const evening = '2026-06-10T23:05:00Z';
const later = (minutes: number) => Date.parse(evening) + minutes * minute;

const rain: readonly Sample<RainPage>[] = [
  {
    name: 'Rain starts in 25 min',
    now: evening,
    data: {
      kind: 'rain',
      change: 'starts',
      at: later(25),
      amounts: [0, 0, 0.4, 1.2, 2.6, 1.8, 0.9, 0.3, 0.1],
    },
  },
  {
    name: 'Rain stops in 40 min',
    now: evening,
    data: { kind: 'rain', change: 'stops', at: later(40), amounts: [1.6, 2.2, 0.8, 0, 0, 0, 0, 0, 0] },
  },
  {
    name: 'Snow starts in 110 min',
    now: night,
    data: {
      kind: 'snow',
      change: 'starts',
      at: Date.parse(night) + 110 * minute,
      amounts: [0, 0, 0, 0, 0, 0, 0, 0.2, 0.5],
    },
  },
  {
    name: 'Snow is starting',
    now: night,
    data: { kind: 'snow', change: 'starts', at: Date.parse(night), amounts: [0.3, 0.6, 0.9, 0.9, 0.7] },
  },
];

const storm = '2026-06-11T00:12:00Z';
const from = (minutes: number) => Date.parse(storm) + minutes * minute;

const alert = (
  event: string,
  level: Warning['level'],
  advice: string,
  begins: number,
  ends: number,
  urgent = false,
): Warning => ({
  id: event,
  event,
  name: level === 'statement' ? event : event.slice(0, event.lastIndexOf(' ')),
  level,
  urgent,
  from: from(begins),
  until: from(ends),
  advice,
});

const warning: readonly Sample<Warning>[] = [
  {
    name: 'Tornado warning',
    now: storm,
    data: alert('Tornado Warning', 'warning', 'Take shelter now', -8, 33, true),
  },
  {
    name: 'Worst case: long name and advice',
    now: storm,
    data: alert('Severe Thunderstorm Warning', 'warning', 'Go indoors, away from windows', -20, 48, true),
  },
  {
    name: 'Watch that starts tomorrow',
    now: storm,
    data: alert('Winter Storm Watch', 'watch', 'Heavy snow is possible', 1500, 2900),
  },
  {
    name: 'Advisory',
    now: storm,
    data: alert('Dense Fog Advisory', 'advisory', 'Drive slowly', -60, 380),
  },
  {
    name: 'Statement without advice',
    now: storm,
    data: alert('Special Weather Statement', 'statement', '', -5, 55),
  },
];

export const samples = { now, hours, days, rain, warning };
