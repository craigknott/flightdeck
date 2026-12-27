import { z } from 'zod';

export const weatherLooks = [
  'sun',
  'moon',
  'partly-day',
  'partly-night',
  'cloud',
  'fog',
  'drizzle',
  'rain',
  'snow',
  'storm',
  'wind',
] as const;

export type WeatherLook = (typeof weatherLooks)[number];

const label = z.string().regex(/^[ -~]{0,24}$/);
const degrees = z.int().min(-999).max(999);
const until = z.number().min(0).max(4_294_967_295_000);

const clockCard = z.object({
  kind: z.literal('clock'),
  until,
  weekday: label,
  date: label,
  hour12: z.boolean(),
  seconds: z.boolean(),
});

const weatherCard = z.object({
  kind: z.literal('weather'),
  until,
  look: z.enum(weatherLooks),
  temperature: degrees,
  feels: degrees.nullable(),
  high: degrees.nullable(),
  low: degrees.nullable(),
  words: label,
  wind: label,
});

export const cardShape = z.discriminatedUnion('kind', [clockCard, weatherCard]);

export type ClockCard = Readonly<z.output<typeof clockCard>>;
export type WeatherCard = Readonly<z.output<typeof weatherCard>>;
export type Card = ClockCard | WeatherCard;
