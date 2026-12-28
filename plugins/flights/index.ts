import { definePlugin, field, z } from '@flightdeck/sdk';
import { drawFlight } from './draw.ts';
import { askFor, readSky, skyAddresses } from './feed.ts';
import { distanceOf, kilometres, offsetOf } from './geo.ts';
import type { Day, Flight, Journey, Note, Scope, Sighting } from './model.ts';
import {
  airlineOf,
  flightNumber,
  isGiant,
  isGroundVehicle,
  isRare,
  isSmall,
  kindOf,
  shapeOf,
  words,
} from './names.ts';
import { drawDay, drawScope } from './radar.ts';
import { type Known, legFor, lookUp, progressOf } from './routes.ts';
import { daySamples, flightSamples, scopeSamples } from './samples.ts';
import { dayOf, emptyTally, type Entry, type Tally, tallied, tallyShape } from './today.ts';

const config = z.object({
  radiusKm: field.number('Range', {
    fallback: 20,
    min: 3,
    max: 120,
    unit: 'km',
    description: 'How far around your home to watch for aircraft.',
  }),
  ground: field.toggle('Include aircraft on the ground', { fallback: false }),
  small: field.toggle('Include small private aircraft', { fallback: true }),
  military: field.toggle('Include military aircraft', { fallback: true }),
  highlights: field.list(
    'Watch list',
    field.text('Callsign, tail, or type', { placeholder: 'RCH or A388', max: 24 }),
    { itemName: 'Watch item', max: 20 },
  ),
  announce: field.toggle('Interrupt the wall for emergencies and watch list matches', { fallback: true }),
  lowFeet: field.number('Low altitude mark', {
    fallback: 1500,
    min: 300,
    max: 5000,
    unit: 'ft',
    advanced: true,
  }),
});

const emergencySquawks = new Set(['7700', '7600', '7500']);
const knotsToKmh = 1.852;
const maxRouteCache = 400;
const maxNewLookups = 6;
const freshFlightMs = 90_000;
const notePriority: Readonly<Record<Note, number>> = {
  emergency: 5,
  highlight: 4,
  military: 3,
  large: 2,
  low: 1,
};

function matchesWatch(sighting: Sighting, watches: readonly string[]): boolean {
  if (watches.length === 0) return false;
  const fields = [sighting.callsign, sighting.registration, sighting.type]
    .filter((item): item is string => item !== null)
    .map((item) => item.toUpperCase());
  return watches.some((raw) => {
    const token = raw.trim().toUpperCase();
    return token !== '' && fields.some((value) => value.includes(token));
  });
}

function noteOf(
  sighting: Sighting,
  groundFeet: number,
  lowFeet: number,
  watches: readonly string[],
): Note | null {
  if (sighting.squawk !== null && emergencySquawks.has(sighting.squawk)) return 'emergency';
  if (matchesWatch(sighting, watches)) return 'highlight';
  if (sighting.military) return 'military';
  if (isGiant(sighting.type)) return 'large';
  if (sighting.altitude !== null && sighting.altitude - groundFeet <= lowFeet) return 'low';
  return null;
}

function journeyOf(sighting: Sighting, known: Known | null | undefined): Journey | null {
  if (!known) return null;
  const leg = legFor(known.legs, sighting);
  if (!leg) return null;
  return {
    from: leg.from.code,
    to: leg.to.code,
    cities: `${leg.from.city} to ${leg.to.city}`,
    progress: progressOf(leg, sighting),
  };
}

export default definePlugin({
  sdk: 1,
  id: 'flights',
  name: 'Flights overhead',
  summary: 'The aircraft in the sky around your home, with a radar and the records of the day.',
  icon: 'plane',
  category: 'sky',
  network: ['opendata.adsb.fi', 'api.adsb.lol', 'api.adsbdb.com', 'vrs-standing-data.adsb.lol'],
  pace: {
    'opendata.adsb.fi': '1s',
    'api.adsb.lol': '1s',
    'api.adsbdb.com': '1s',
    'vrs-standing-data.adsb.lol': '1s',
  },
  credits: [
    { name: 'ADSB.fi', url: 'https://adsb.fi' },
    { name: 'ADSB.lol', url: 'https://adsb.lol' },
    { name: 'ADSBdb', url: 'https://www.adsbdb.com' },
  ],
  config,
  setup: (wall) => {
    if (!wall.place.located) wall.needs('Set where your wall hangs, under Settings.');
    const { radiusKm, ground, small, military, highlights, announce, lowFeet } = wall.config;
    const home = { latitude: wall.place.latitude, longitude: wall.place.longitude };
    const routeCache = new Map<string, Known | null>();
    let flights: Flight[] = [];
    let scope: Scope | undefined;
    let tally: Tally | undefined;
    let lastUpdated = 0;

    const overheadScreen = wall.screen<Flight>('overhead', {
      name: 'Overhead',
      summary: 'Detailed cards for aircraft near your home.',
      samples: flightSamples,
      items: () => {
        if (wall.now().getTime() - lastUpdated > freshFlightMs) return [];
        return flights.map((flight) => ({ id: flight.id, data: flight }));
      },
      render: drawFlight,
    });

    wall.screen<Scope>('radar', {
      name: 'Radar',
      summary: 'A live radar scope around your home.',
      samples: scopeSamples,
      items: () => {
        if (!scope || wall.now().getTime() - lastUpdated > freshFlightMs) return [];
        return [{ id: 'radar', data: scope }];
      },
      render: drawScope,
    });

    wall.screen<Day>('today', {
      name: 'Sky today',
      still: true,
      summary: 'Daily aircraft counts and records.',
      samples: daySamples,
      items: () => {
        const stored = tally ?? wall.storage.get('tally', tallyShape);
        const today = wall.format.local(wall.now()).date;
        if (!stored || stored.date !== today || stored.seen.length === 0) return [];
        return [{ id: 'today', data: dayOf(stored, wall.format.local(wall.now()).hour) }];
      },
      render: drawDay,
    });

    const overheadSignal = wall.signal('overhead', { name: 'Aircraft overhead', type: 'number' });
    const nearestSignal = wall.signal('nearest-km', {
      name: 'Nearest aircraft distance',
      type: 'number',
      unit: 'km',
    });
    const emergencySignal = wall.signal('emergency', { name: 'Emergency aircraft nearby', type: 'boolean' });
    const militarySignal = wall.signal('military', { name: 'Military aircraft nearby', type: 'boolean' });

    const pruneOld = () => {
      if (wall.now().getTime() - lastUpdated <= freshFlightMs) return;
      overheadSignal.set(0);
      nearestSignal.set(undefined);
      emergencySignal.set(false);
      militarySignal.set(false);
    };

    if (wall.place.located) {
      wall.job('sky', { every: '15s' }, async () => {
        const now = wall.now();
        const ask = askFor(home, wall.place.rough, radiusKm);
        const urls = skyAddresses(ask);
        let sightings: Sighting[];
        try {
          sightings = await readSky(wall.fetch, urls.first, wall.now);
        } catch {
          sightings = await readSky(wall.fetch, urls.second, wall.now);
        }

        const filtered = sightings
          .filter((item) => !isGroundVehicle(item))
          .filter((item) => kilometres(home, item) <= radiusKm)
          .filter((item) => ground || item.altitude !== null)
          .filter((item) => small || !isSmall(item))
          .filter((item) => military || !item.military);

        let lookups = 0;
        for (const item of filtered) {
          const callsign = item.callsign;
          if (!callsign || routeCache.has(callsign) || lookups >= maxNewLookups) continue;
          lookups += 1;
          const result = await lookUp(wall.fetch, callsign);
          if (result.sure || result.known !== null) {
            if (routeCache.size >= maxRouteCache) {
              const firstKey = routeCache.keys().next().value;
              if (firstKey !== undefined) routeCache.delete(firstKey);
            }
            routeCache.set(callsign, result.known);
          }
        }

        const built = filtered
          .map((item): Flight => {
            const known = item.callsign ? routeCache.get(item.callsign) : undefined;
            const airline = airlineOf(item.callsign);
            const number = item.callsign && airline ? flightNumber(item.callsign, airline.iata) : undefined;
            const kind = kindOf(item);
            const note = noteOf(item, ask.ground, lowFeet, highlights);
            const title =
              known?.number ?? number ?? item.callsign ?? item.registration ?? item.hex.toUpperCase();
            const caption =
              note === 'emergency' && item.squawk !== null
                ? `Emergency code ${item.squawk}`
                : (known?.airline ?? airline?.name ?? (words(item) || kind));
            return {
              id: item.hex,
              title,
              caption,
              kind,
              shape: shapeOf(item),
              color: airline?.color || null,
              logo: null,
              journey: journeyOf(item, known),
              offset: offsetOf(home, item),
              at: item.at,
              track: item.track,
              kmh: item.knots * knotsToKmh,
              altitude: item.altitude,
              climb: item.climb,
              note,
              news: note === 'emergency' || note === 'highlight',
            };
          })
          .sort((left, right) => {
            const scoreLeft = left.note ? notePriority[left.note] : 0;
            const scoreRight = right.note ? notePriority[right.note] : 0;
            if (scoreRight !== scoreLeft) return scoreRight - scoreLeft;
            return distanceOf(left.offset) - distanceOf(right.offset);
          });

        flights = built;
        lastUpdated = now.getTime();
        const nearest = built[0];
        scope = {
          reachKm: radiusKm,
          reach: wall.format.distance(radiusKm),
          airports: [{ code: '', offset: offsetOf(home, ask.centre) }],
          blips: built.map((flight) => ({
            offset: flight.offset,
            at: flight.at,
            track: flight.track,
            kmh: flight.kmh,
            marked: flight.note !== null,
          })),
          nearest: nearest ? { title: nearest.title, kind: nearest.kind } : null,
        };

        const local = wall.format.local(now);
        const existing = tally ?? wall.storage.get('tally', tallyShape);
        const baseTally = existing && existing.date === local.date ? existing : emptyTally(local.date);
        const entries: Entry[] = filtered.map((item) => {
          const known = item.callsign ? routeCache.get(item.callsign) : undefined;
          const leg = known ? legFor(known.legs, item) : undefined;
          const fromFar = leg ? kilometres(home, leg.from) : null;
          return {
            hex: item.hex,
            title: item.callsign ?? item.registration ?? item.hex.toUpperCase(),
            kind: kindOf(item),
            rare: isRare(item.type),
            feet: item.altitude,
            kmh: item.knots * knotsToKmh,
            origin: fromFar !== null && leg ? { value: fromFar, who: leg.from.code } : null,
          };
        });
        tally = tallied(baseTally, entries, local.hour);
        wall.storage.set('tally', tally);

        overheadSignal.set(built.length);
        nearestSignal.set(nearest ? Math.round(distanceOf(nearest.offset) * 10) / 10 : undefined);
        emergencySignal.set(built.some((flight) => flight.note === 'emergency'));
        militarySignal.set(built.some((flight) => flight.note === 'military'));

        if (announce) {
          for (const flight of built) {
            if (flight.note === 'emergency') {
              overheadScreen.alert(flight, {
                id: `emergency-${flight.id}`,
                seconds: 20,
                cooldown: '10m',
                priority: 'urgent',
              });
            } else if (flight.note === 'highlight') {
              overheadScreen.alert(flight, {
                id: `watch-${flight.id}`,
                seconds: 15,
                cooldown: '15m',
              });
            }
          }
        }
      });

      wall.job('freshness', { every: '30s' }, pruneOld);
    }
  },
});
