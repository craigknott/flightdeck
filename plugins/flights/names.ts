import airlineTable from './airlines.json' with { type: 'json' };
import type { Shape, Sighting } from './model.ts';
import typeTable from './types.json' with { type: 'json' };

export interface Airline {
  readonly icao: string;
  readonly name: string;
  readonly iata: string;
  readonly color: string;
  readonly logo: string;
}

const types = new Map(Object.entries(typeTable));
const airlines = new Map<string, readonly string[]>(Object.entries(airlineTable));

const giants = new Set(
  'A388 A124 A225 A3ST A337 B741 B742 B743 B744 B748 B74S B74R BLCF C5M B52 B2 B1 E4 VC25 AN22 SLCH'.split(
    ' ',
  ),
);
const rarities = new Set(
  'A343 A346 A400 MD11 CONC DC3 B17 B25 P51 U2 SHIP BALL F15 F16 F18S F18H F35 F22 A10 V22 C17 IL76 B703'.split(
    ' ',
  ),
);
const smallCategories = new Set(['A1', 'B1', 'B2', 'B3', 'B4', 'B6']);
const groundCategories = new Set(['C1', 'C2', 'C3', 'C4', 'C5']);
const groundTypes = new Set(['TWR', 'GND']);
export const airlineCallsign = /^([A-Z]{3})(\d[A-Z0-9]{0,4})$/;

export const isGiant = (type: string | null): boolean => type !== null && giants.has(type);

export const isRare = (type: string | null): boolean =>
  type !== null && (giants.has(type) || rarities.has(type));

export const isGroundVehicle = ({ category, type }: Sighting): boolean =>
  groundCategories.has(category ?? '') || groundTypes.has(type ?? '');

export function isSmall({ category, callsign, registration }: Sighting): boolean {
  if (category !== null) return smallCategories.has(category);
  return callsign !== null && callsign === registration?.replaceAll('-', '');
}

export function shapeOf({ category, type }: Sighting): Shape {
  if (category === 'A7' || types.get(type ?? '')?.endsWith(' heli')) return 'helicopter';
  return category !== null && smallCategories.has(category) ? 'light' : 'jet';
}

const shouted = /^[A-Z]{4,}$/;

const tidy = (described: string): string =>
  described
    .replace(/\s*\([^)]*\)/g, '')
    .trim()
    .split(/\s+/)
    .map((word) => (shouted.test(word) ? `${word.charAt(0)}${word.slice(1).toLowerCase()}` : word))
    .join(' ');

export function kindOf({ type, described, category }: Sighting): string {
  const known = types.get(type ?? '');
  if (known !== undefined) return known.replace(/ heli$/, '');
  if (described) return tidy(described);
  if (type) return type;
  return category === 'A7' ? 'Helicopter' : 'Unknown aircraft';
}

export function airlineOf(callsign: string | null): Airline | undefined {
  const icao = airlineCallsign.exec(callsign ?? '')?.[1];
  const row = icao === undefined ? undefined : airlines.get(icao);
  if (icao === undefined || row === undefined) return undefined;
  const [name = icao, iata = '', color = '', logo = icao] = row;
  return { icao, name, iata, color, logo };
}

export function flightNumber(callsign: string, iata: string): string | undefined {
  const digits = /^[A-Z]{3}(\d{1,4})$/.exec(callsign)?.[1];
  return digits === undefined || iata === '' ? undefined : `${iata} ${Number(digits)}`;
}

export function words(sighting: Sighting): string {
  if (sighting.military) return 'Military aircraft';
  if (shapeOf(sighting) === 'helicopter') return 'Helicopter';
  if (isSmall(sighting)) return 'Small private aircraft';
  return sighting.category === 'A2' ? 'Private aircraft' : '';
}
