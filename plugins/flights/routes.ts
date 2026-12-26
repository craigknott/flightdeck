import { type Fetcher, z } from '@flightdeck/sdk';
import { bearing, kilometres, type Spot, turnBetween } from './geo.ts';
import type { Leg, Sighting, Stop } from './model.ts';
import { airlineCallsign } from './names.ts';

export interface Known {
  readonly number: string | null;
  readonly airline: string | null;
  readonly legs: readonly Leg[];
}

export interface Lookup {
  readonly known: Known | null;
  readonly sure: boolean;
}

const field = z.object({
  iata_code: z.string().nullish(),
  icao_code: z.string().nullish(),
  municipality: z.string().nullish(),
  name: z.string().nullish(),
  latitude: z.number(),
  longitude: z.number(),
});

const database = z.object({
  response: z.object({
    flightroute: z.object({
      callsign_iata: z.string().nullish(),
      airline: z.object({ name: z.string().nullish() }).nullish(),
      origin: field,
      destination: field,
    }),
  }),
});

const standing = z.object({
  _airports: z
    .array(
      z.object({
        iata: z.string().nullish(),
        icao: z.string().nullish(),
        location: z.string().nullish(),
        name: z.string().nullish(),
        lat: z.number(),
        lon: z.number(),
      }),
    )
    .nullish(),
});

const keep = { maxAge: '3d', staleFor: '30d' } as const;
const lowFeet = 9000;
const nearAirportKm = 72;
const cruiseKm = 100;
const steepFeetPerMinute = 500;
const finalKm = 15;

export const isMissing = (cause: unknown): boolean =>
  cause instanceof Error && 'status' in cause && (cause.status === 404 || cause.status === 410);

export const cityOf = (name: string): string =>
  name
    .replace(/\s*\([^)]*\)?/g, '')
    .split(/[,/]/)[0]
    ?.trim() ?? name;

const stop = (code: string | null | undefined, city: string | null | undefined, spot: Spot): Stop => ({
  code: code || '?',
  city: cityOf(city || code || ''),
  latitude: spot.latitude,
  longitude: spot.longitude,
});

interface Answer<Value> {
  readonly value: Value | undefined;
  readonly sure: boolean;
}

const attempt = async <Value>(ask: Promise<Value>): Promise<Answer<Value>> => {
  try {
    return { value: await ask, sure: true };
  } catch (cause) {
    return { value: undefined, sure: isMissing(cause) };
  }
};

const spaced = (number: string): string => number.replace(/^([A-Z0-9]{2})0*(\d+[A-Z]?)$/, '$1 $2');

function legsOf(stops: readonly Stop[]): Leg[] {
  return stops.slice(1).flatMap((to, index) => {
    const from = stops[index];
    return from ? [{ from, to }] : [];
  });
}

export async function lookUp(fetch: Fetcher, callsign: string): Promise<Lookup> {
  if (!airlineCallsign.test(callsign)) return { known: null, sure: true };
  const [listed, flown] = await Promise.all([
    attempt(fetch.json(`https://api.adsbdb.com/v0/callsign/${callsign}`, database, keep)),
    attempt(
      fetch.json(
        `https://vrs-standing-data.adsb.lol/routes/${callsign.slice(0, 2)}/${callsign}.json`,
        standing,
        keep,
      ),
    ),
  ]);
  const sure = listed.sure && flown.sure;
  const legs = legsOf(
    (flown.value?._airports ?? []).map((airport) =>
      stop(airport.iata ?? airport.icao, airport.location ?? airport.name, {
        latitude: airport.lat,
        longitude: airport.lon,
      }),
    ),
  );
  const route = listed.value?.response.flightroute;
  if (route) {
    const { origin, destination } = route;
    const from = stop(origin.iata_code ?? origin.icao_code, origin.municipality ?? origin.name, origin);
    const to = stop(
      destination.iata_code ?? destination.icao_code,
      destination.municipality ?? destination.name,
      destination,
    );
    if (!legs.some((leg) => leg.from.code === from.code && leg.to.code === to.code)) legs.push({ from, to });
  }
  if (!route && legs.length === 0) return { known: null, sure };
  const known = {
    number: route?.callsign_iata ? spaced(route.callsign_iata) : null,
    airline: route?.airline?.name ?? null,
    legs,
  };
  return { known, sure };
}

export function fits({ from, to }: Leg, sighting: Sighting): boolean {
  const whole = kilometres(from, to);
  const [done, left] = [kilometres(from, sighting), kilometres(sighting, to)];
  if (done + left > whole * 1.2 + 130) return false;
  const { altitude, climb, track } = sighting;
  if (altitude !== null && altitude < lowFeet) {
    if (Math.min(done, left) > nearAirportKm) return false;
    const leaving = done < left;
    if (leaving && climb < -steepFeetPerMinute) return false;
    if (!leaving && climb > steepFeetPerMinute) return false;
    const inbound = track !== null && turnBetween(track, bearing(sighting, from)) < 50;
    if (leaving && done > finalKm && climb <= 0 && inbound) return false;
  }
  const cruising = done > cruiseKm && left > cruiseKm;
  return !cruising || track === null || turnBetween(track, bearing(sighting, to)) < 100;
}

export function legFor(legs: readonly Leg[], sighting: Sighting): Leg | undefined {
  return legs.find((leg) => fits(leg, sighting));
}

export function progressOf({ from, to }: Leg, at: Spot): number {
  const [done, left] = [kilometres(from, at), kilometres(at, to)];
  return done + left === 0 ? 0 : done / (done + left);
}
