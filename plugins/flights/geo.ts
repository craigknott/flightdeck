export interface Spot {
  readonly latitude: number;
  readonly longitude: number;
}

export interface Offset {
  readonly east: number;
  readonly north: number;
}

const earthKm = 6371.0088;
const radians = Math.PI / 180;
const winds = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

export const kmPerNauticalMile = 1.852;

export function kilometres(from: Spot, to: Spot): number {
  const [one, two] = [from.latitude * radians, to.latitude * radians];
  const across = (to.longitude - from.longitude) * radians;
  const half = Math.sin((two - one) / 2) ** 2 + Math.cos(one) * Math.cos(two) * Math.sin(across / 2) ** 2;
  return earthKm * 2 * Math.asin(Math.min(1, Math.sqrt(half)));
}

export function bearing(from: Spot, to: Spot): number {
  const [one, two] = [from.latitude * radians, to.latitude * radians];
  const across = (to.longitude - from.longitude) * radians;
  const east = Math.sin(across) * Math.cos(two);
  const north = Math.cos(one) * Math.sin(two) - Math.sin(one) * Math.cos(two) * Math.cos(across);
  return (Math.atan2(east, north) / radians + 360) % 360;
}

export function offsetOf(home: Spot, there: Spot): Offset {
  const far = kilometres(home, there);
  const turn = bearing(home, there) * radians;
  return { east: far * Math.sin(turn), north: far * Math.cos(turn) };
}

export const distanceOf = ({ east, north }: Offset): number => Math.hypot(east, north);

export const directionOf = ({ east, north }: Offset): number =>
  (Math.atan2(east, north) / radians + 360) % 360;

export const windOf = (degrees: number): (typeof winds)[number] =>
  winds[Math.round((((degrees % 360) + 360) % 360) / 45) % 8] ?? 'N';

export function turnBetween(one: number, two: number): number {
  const apart = Math.abs(one - two) % 360;
  return apart > 180 ? 360 - apart : apart;
}

export function moved(start: Offset, track: number, kmPerHour: number, seconds: number): Offset {
  const far = (kmPerHour * seconds) / 3600;
  return {
    east: start.east + far * Math.sin(track * radians),
    north: start.north + far * Math.cos(track * radians),
  };
}
