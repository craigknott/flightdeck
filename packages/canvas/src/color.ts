export type Rgb = readonly [red: number, green: number, blue: number];
export type Color = Rgb | string;

export const ink = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  soft: [176, 184, 196],
  dim: [104, 112, 128],
  faint: [34, 38, 47],
  sky: [90, 195, 255],
  blue: [64, 120, 255],
  violet: [170, 120, 255],
  pink: [255, 110, 180],
  red: [255, 62, 50],
  orange: [255, 124, 32],
  amber: [255, 170, 20],
  gold: [240, 160, 10],
  yellow: [255, 224, 64],
  lime: [170, 235, 60],
  green: [60, 225, 110],
  teal: [40, 215, 190],
} as const satisfies Record<string, Rgb>;

export type InkName = keyof typeof ink;

const named = new Map<string, Rgb>(Object.entries(ink));
const parsed = new Map<string, Rgb>();
const parsedLimit = 4096;

function parse(text: string): Rgb {
  const known = named.get(text);
  if (known) return known;
  const digits = text.startsWith('#') ? text.slice(1) : text;
  if (/^[0-9a-f]{3}$/i.test(digits)) {
    const [red = '0', green = '0', blue = '0'] = digits;
    return parse(red + red + green + green + blue + blue);
  }
  if (!/^[0-9a-f]{6}$/i.test(digits))
    throw new Error(`Unknown colour "${text}". Use #rrggbb or a name such as "sky".`);
  const value = Number.parseInt(digits, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function rgb(color: Color): Rgb {
  if (typeof color !== 'string') return color;
  const cached = parsed.get(color);
  if (cached) return cached;
  const value = parse(color);
  if (parsed.size >= parsedLimit) parsed.clear();
  parsed.set(color, value);
  return value;
}

export function isColor(text: string): boolean {
  return named.has(text) || /^#?(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text);
}

export function hex(color: Color): string {
  return `#${rgb(color)
    .map((part) => Math.round(part).toString(16).padStart(2, '0'))
    .join('')}`;
}

export function mix(from: Color, to: Color, amount: number): Rgb {
  const a = rgb(from);
  const b = rgb(to);
  const part = Math.min(1, Math.max(0, amount));
  return [a[0] + (b[0] - a[0]) * part, a[1] + (b[1] - a[1]) * part, a[2] + (b[2] - a[2]) * part];
}

export function dim(color: Color, amount: number): Rgb {
  const [red, green, blue] = rgb(color);
  const part = Math.min(1, Math.max(0, amount));
  return [red * part, green * part, blue * part];
}

export function hsl(hue: number, saturation: number, lightness: number): Rgb {
  const turn = (((hue % 360) + 360) % 360) / 30;
  const reach = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const place = (offset + turn) % 12;
    return 255 * (lightness - reach * Math.max(-1, Math.min(place - 3, 9 - place, 1)));
  };
  return [channel(0), channel(8), channel(4)];
}

export function brightness(color: Color): number {
  const [red, green, blue] = rgb(color);
  return (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
}

export function readable(color: Color, minimum = 0.42): Rgb {
  const [red, green, blue] = rgb(color);
  const peak = Math.max(red, green, blue);
  if (peak < 24) return ink.soft;
  const lift = brightness(color) < minimum ? 255 / peak : 1;
  let current: Rgb = [red * lift, green * lift, blue * lift];
  for (let step = 0; step < 20 && brightness(current) < minimum; step += 1) {
    current = mix(current, ink.white, 0.08);
  }
  return current;
}

export function gradientAt(stops: readonly Color[], place: number): Rgb {
  const first = stops[0];
  if (first === undefined) return ink.black;
  if (stops.length === 1) return rgb(first);
  const scaled = Math.min(1, Math.max(0, place)) * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.floor(scaled));
  return mix(stops[index] ?? first, stops[index + 1] ?? first, scaled - index);
}
