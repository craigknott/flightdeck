import { type Fetcher, z } from '@flightdeck/sdk';
import airportTable from './airports.json' with { type: 'json' };
import { kilometres, kmPerNauticalMile, type Spot } from './geo.ts';
import type { Sighting } from './model.ts';

export interface Airport extends Spot {
  readonly code: string;
  readonly elevation: number;
}

export interface Ask {
  readonly centre: Spot;
  readonly nauticalMiles: number;
  readonly ground: number;
}

const craft = z.object({
  hex: z.string(),
  flight: z.string().nullish(),
  r: z.string().nullish(),
  t: z.string().nullish(),
  desc: z.string().nullish(),
  category: z.string().nullish(),
  alt_baro: z.union([z.number(), z.string()]).nullish(),
  alt_geom: z.number().nullish(),
  gs: z.number().nullish(),
  track: z.number().nullish(),
  true_heading: z.number().nullish(),
  baro_rate: z.number().nullish(),
  geom_rate: z.number().nullish(),
  squawk: z.string().nullish(),
  dbFlags: z.number().nullish(),
  lat: z.number(),
  lon: z.number(),
  seen_pos: z.number().nullish(),
});

const answer = z.object({ ac: z.array(z.unknown()).nullish() });

const oldestPosition = 40;
const widestAsk = 100;
const militaryFlag = 1;

export const airports: readonly Airport[] = Object.entries(airportTable).map(([code, row]) => {
  const [latitude = 0, longitude = 0, elevation = 0] = row;
  return { code, latitude, longitude, elevation };
});

export function nearestAirport(home: Spot): Airport | undefined {
  let best: { airport: Airport; far: number } | undefined;
  for (const airport of airports) {
    if (Math.abs(airport.latitude - home.latitude) > 3) continue;
    const far = kilometres(home, airport);
    if (!best || far < best.far) best = { airport, far };
  }
  return best?.airport;
}

export function askFor(home: Spot, rough: Spot, reachKm: number): Ask {
  const airport = nearestAirport(home);
  const needed = airport ? (kilometres(home, airport) + reachKm) / kmPerNauticalMile : Infinity;
  const rounded = Math.ceil(needed / 5) * 5 + 5;
  if (airport && rounded <= widestAsk)
    return { centre: airport, nauticalMiles: rounded, ground: airport.elevation };
  return {
    centre: rough,
    nauticalMiles: Math.ceil((reachKm + 2) / kmPerNauticalMile),
    ground: airport?.elevation ?? 0,
  };
}

const text = (value: string | null | undefined): string | null => value?.trim().toUpperCase() || null;

function sightingOf(entry: unknown, now: number): Sighting | undefined {
  const parsed = craft.safeParse(entry);
  if (!parsed.success || parsed.data.hex.startsWith('~')) return undefined;
  const { data } = parsed;
  const age = data.seen_pos ?? 0;
  if (age > oldestPosition || data.alt_baro == null) return undefined;
  const flying = typeof data.alt_baro === 'number';
  return {
    hex: data.hex.toLowerCase(),
    callsign: text(data.flight),
    registration: text(data.r),
    type: text(data.t),
    described: data.desc?.trim() || null,
    category: text(data.category),
    latitude: data.lat,
    longitude: data.lon,
    at: now - age * 1000,
    altitude: typeof data.alt_baro === 'number' ? Math.max(0, data.alt_baro) : null,
    knots: Math.max(0, data.gs ?? 0),
    track: data.track ?? data.true_heading ?? null,
    climb: flying ? (data.baro_rate ?? data.geom_rate ?? 0) : 0,
    squawk: data.squawk ?? null,
    military: ((data.dbFlags ?? 0) & militaryFlag) === militaryFlag,
  };
}

export async function readSky(fetch: Fetcher, url: string, now: () => Date): Promise<Sighting[]> {
  const { ac } = await fetch.json(url, answer);
  const moment = now().getTime();
  return (ac ?? []).flatMap((entry) => sightingOf(entry, moment) ?? []);
}

export const skyAddresses = ({ centre, nauticalMiles }: Ask) => ({
  first: `https://opendata.adsb.fi/api/v3/lat/${centre.latitude}/lon/${centre.longitude}/dist/${nauticalMiles}`,
  second: `https://api.adsb.lol/v2/point/${centre.latitude}/${centre.longitude}/${nauticalMiles}`,
});
