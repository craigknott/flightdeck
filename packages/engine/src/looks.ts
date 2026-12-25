import { type Canvas, ink } from '@flightdeck/canvas';
import {
  type ActiveTheme,
  type DateRange,
  type Format,
  inYear,
  insideDates,
  isFullDate,
  type Palette,
  type ThemeSpec,
  type TransitionSpec,
} from '@flightdeck/sdk';

export const plainPalette: Palette = {
  accent: ink.sky,
  second: ink.amber,
  text: ink.white,
  soft: ink.soft,
  dim: ink.dim,
};

export const plainTheme: ActiveTheme = { id: 'none', name: 'Plain', ...plainPalette };

export const activeTheme = (id: string, spec: ThemeSpec): ActiveTheme => ({
  ...plainPalette,
  ...spec.palette,
  id,
  name: spec.name,
});

function lengthOf({ from, to }: DateRange, year: number): number {
  const start = isFullDate(from) ? from : inYear(from, year);
  const end = isFullDate(to) ? to : inYear(to, to.slice(-5) < from.slice(-5) ? year + 1 : year);
  return Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000);
}

export function themeOfTheDay(themes: ReadonlyMap<string, ThemeSpec>, date: string): string | undefined {
  const year = Number(date.slice(0, 4));
  let best: { id: string; length: number } | undefined;
  for (const [id, spec] of themes) {
    for (const season of [year - 1, year]) {
      for (const range of spec.dates?.(season) ?? []) {
        if (!insideDates(date, range.from, range.to)) continue;
        const length = lengthOf(range, season);
        if (!best || length < best.length) best = { id, length };
      }
    }
  }
  return best?.id;
}

export const fade: TransitionSpec = {
  name: 'Fade',
  seconds: 0.45,
  render: (canvas, { from, to, part }) => {
    canvas.draw(from, 0, 0, { alpha: Math.max(0, 1 - part * 2) });
    canvas.draw(to, 0, 0, { alpha: Math.max(0, part * 2 - 1) });
  },
};

export function idlePicture(
  canvas: Canvas,
  now: Date,
  format: Format,
  theme: ActiveTheme,
  message: string,
): void {
  const time = format.clock(now);
  canvas.text(time, canvas.width / 2, 12, { font: '4xl', color: theme.text, align: 'center' });
  canvas.text(message, canvas.width / 2, 48, {
    font: 'xs',
    color: theme.soft,
    align: 'center',
    max: canvas.width - 4,
  });
}
