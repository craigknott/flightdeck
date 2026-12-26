import {
  type Canvas,
  clamp,
  type Color,
  during,
  ease,
  font,
  measure,
  pickFont,
  readable,
  type Scene,
  wave,
} from '@flightdeck/sdk';
import { climbMark, noteIcons, pointer, silhouette, smallPlane, tailFin } from './art.ts';
import { directionOf, distanceOf, moved, type Offset, windOf } from './geo.ts';
import type { Flight, Journey, Motion, Note } from './model.ts';

const longestGuess = 45;
const emblemSize = 22;
const textLeft = 27;
const rows = { title: 1, caption: 12, hero: 25, detail: 43, strip: 55 } as const;

export const noteColors: Readonly<Record<Note, Color>> = {
  emergency: 'red',
  highlight: 'amber',
  military: 'lime',
  large: 'violet',
  low: 'orange',
};

const headings = {
  N: 'north',
  NE: 'northeast',
  E: 'east',
  SE: 'southeast',
  S: 'south',
  SW: 'southwest',
  W: 'west',
  NW: 'northwest',
} as const;

export function placeAt({ offset, at, track, kmh }: Motion, now: Date): Offset {
  const seconds = clamp((now.getTime() - at) / 1000, 0, longestGuess);
  return track === null ? offset : moved(offset, track, kmh, seconds);
}

function emblem(canvas: Canvas, flight: Flight, t: number, quiet: Color): void {
  const { logo, color, shape, track, note } = flight;
  if (logo) {
    canvas.draw(logo, (emblemSize - logo.width) / 2, (emblemSize - logo.height) / 2);
    return;
  }
  if (color !== null) {
    tailFin(canvas, 0, 1, readable(color, 0.3));
    return;
  }
  silhouette(canvas, shape, 11, 11, track ?? 45, note ? noteColors[note] : quiet, t);
}

function codeFont(from: string, to: string) {
  const room = (name: '2xl' | 'xl' | 'lg') => 124 - measure(from, name) - measure(to, name);
  return (['2xl', 'xl', 'lg'] as const).find((name) => room(name) >= 44) ?? 'lg';
}

function way(canvas: Canvas, journey: Journey, top: number, t: number, colors: Scene<Flight>['theme']): void {
  const { from, to, progress } = journey;
  const name = codeFont(from, to);
  const drop = Math.round((14 - font(name).capHeight) / 2);
  const left = canvas.text(from, 2, top + drop, { font: name, color: colors.text });
  const right = canvas.text(to, 126, top + drop, { font: name, color: colors.text, align: 'right' });
  const [start, end] = [2 + left + 6, 126 - right - 6];
  const middle = top + 7;
  const plane = start + (end - start - smallPlane.width) * clamp(progress) * ease.out(during(t, 0.1, 0.9));
  for (let x = start; x <= end; x += 3) {
    if (x < plane) canvas.pixel(x, middle, colors.accent, { alpha: 0.85 });
    else if (x > plane + smallPlane.width) canvas.pixel(x, middle, colors.dim, { alpha: 0.8 });
  }
  canvas.draw(smallPlane, plane, middle - 3, { tint: colors.text });
}

function frame(canvas: Canvas, color: Color, t: number): void {
  const glow = 1 - during(t, 0, 4);
  if (glow > 0) canvas.frame(0, 0, canvas.width, canvas.height, color, { alpha: glow * wave(t, 2, 0.25) });
}

export function drawFlight(canvas: Canvas, { data, t, now, format, theme }: Scene<Flight>): void {
  const { title, caption, kind, journey, altitude, climb, kmh, track, note, news } = data;
  const tone = note === null ? theme.accent : noteColors[note];
  if (news) frame(canvas, tone, t);
  emblem(canvas, data, t, theme.soft);

  const where = placeAt(data, now);
  const far = canvas.text(format.distance(distanceOf(where)), 126, rows.title, {
    font: 'thin',
    color: theme.text,
    align: 'right',
  });
  pointer(canvas, 126 - far - 6, rows.title + 4, directionOf(where), theme.second);
  const lead = note === null ? 0 : 10;
  if (note !== null) canvas.draw(noteIcons[note], textLeft, rows.title, { tint: tone });
  canvas.text(title, textLeft + lead, rows.title, {
    font: 'md',
    color: tone,
    max: 126 - far - 13 - textLeft - lead,
  });
  canvas.marquee(caption, textLeft, rows.caption, 126 - textLeft, t, {
    font: 'thin',
    color: note === 'emergency' ? tone : theme.soft,
  });

  if (journey) {
    way(canvas, journey, rows.hero, t, theme);
    const name = pickFont(journey.cities, 124, ['thin', 'sm']);
    canvas.marquee(journey.cities, 2, rows.detail, 124, t, { font: name, color: theme.second });
  } else {
    const name = pickFont(kind, 124, ['2xl', 'xl', 'lg', 'md']);
    const drop = Math.round((14 - font(name).capHeight) / 2);
    canvas.marquee(kind, 2, rows.hero + drop, 124, t, { font: name, color: theme.text });
    if (track !== null)
      canvas.text(`Heading ${headings[windOf(track)]}`, 2, rows.detail, {
        font: 'thin',
        color: theme.second,
      });
  }

  const lift = altitude === null ? 0 : climbMark(canvas, 2, rows.strip + 2, climb);
  const height = altitude === null ? 'On the ground' : format.altitude(Math.round(altitude / 100) * 100);
  canvas.text(height, 2 + lift, rows.strip, { font: 'thin', color: theme.text });
  canvas.text(format.speed(kmh), 126, rows.strip, { font: 'thin', color: theme.soft, align: 'right' });
}
