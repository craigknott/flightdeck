import {
  type Canvas,
  type Color,
  clamp,
  dim,
  during,
  ease,
  type Format,
  mix,
  readable,
  type Scene,
  sprite,
  wave,
} from '@flightdeck/sdk';

export interface Crib {
  readonly state: 'asleep' | 'awake' | 'up';
  readonly since: number;
  readonly slept: number | null;
}

const titles = { asleep: 'Asleep', awake: 'Awake', up: 'Up' } as const;

export function lengthOf(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${minutes / 60} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
}

export const sinceLine = (since: number, format: Format): string => `since ${format.shortTime(since)}`;

export const sleptLine = (seconds: number): string => `slept ${lengthOf(seconds * 1000)}`;

const letter = sprite(['###', '..#', '.#.', '#..', '###']);
const smallLetter = sprite(['###', '.#.', '###']);

function crescent(canvas: Canvas, x: number, y: number, radius: number, color: Color): void {
  const [biteX, biteY, bite] = [x + radius * 0.52, y - radius * 0.28, radius * 0.92];
  for (let row = Math.floor(y - radius); row <= Math.ceil(y + radius); row += 1) {
    for (let column = Math.floor(x - radius); column <= Math.ceil(x + radius); column += 1) {
      const inside = clamp(radius + 0.5 - Math.hypot(column - x, row - y));
      const outside = clamp(Math.hypot(column - biteX, row - biteY) - bite + 0.5);
      canvas.pixel(column, row, color, { alpha: inside * outside });
    }
  }
}

function sun(canvas: Canvas, x: number, y: number, color: Color, t: number): void {
  canvas.glow(x, y, 16, color, { alpha: 0.25 });
  canvas.circle(x, y, 6, color);
  for (let ray = 0; ray < 8; ray += 1) {
    const angle = (ray / 8 + t * 0.01) * Math.PI * 2;
    const [across, down] = [Math.sin(angle), -Math.cos(angle)];
    canvas.line(x + across * 9, y + down * 9, x + across * 11.5, y + down * 11.5, color, { alpha: 0.8 });
  }
}

function bed(canvas: Canvas, left: number, top: number, wood: Color, baby: Color | undefined): void {
  if (baby !== undefined) {
    canvas.circle(left + 11, top - 2, 4, baby);
    canvas.pixel(left + 10, top - 3, 'black').pixel(left + 13, top - 3, 'black');
  }
  canvas.rect(left, top - 3, 2, 24, wood).rect(left + 34, top - 3, 2, 24, wood);
  canvas.rect(left + 2, top, 32, 2, wood).rect(left + 2, top + 14, 32, 2, wood);
  for (let slat = 1; slat < 8; slat += 1)
    canvas.rect(left + 1 + slat * 4, top + 2, 1, 12, wood, { alpha: 0.7 });
}

function night(canvas: Canvas, { t, theme }: Scene<Crib>): void {
  const glow = mix('#8f86d8', theme.accent, 0.25);
  crescent(canvas, 17, 15, 10, dim(mix('#ffe9a8', glow, 0.35), 0.62));
  const stars = [
    [36, 6, 7.1],
    [43, 19, 9.3],
    [5, 32, 8.2],
    [30, 28, 11.7],
  ] as const;
  for (const [x, y, period] of stars)
    canvas.pixel(x, y, glow, { alpha: 0.25 + 0.45 * wave(t, period, x / 9) });
  bed(canvas, 8, 39, dim(glow, 0.42), undefined);
  for (const [index, picture] of [smallLetter, letter, letter].entries()) {
    const part = (t / 9 + index / 3) % 1;
    const rise = ease.out(part);
    canvas.draw(picture, 29 + rise * 12 + Math.sin(part * 6) * 1.5, 33 - rise * 17, {
      tint: glow,
      alpha: 0.55 * Math.sin(part * Math.PI),
    });
  }
}

function day(canvas: Canvas, { t, theme, data }: Scene<Crib>): void {
  sun(canvas, 17, 15, mix('#ffc46b', theme.second, 0.3), t);
  bed(canvas, 8, 39, mix('#b8c4d8', theme.soft, 0.5), data.state === 'awake' ? '#ffd9b0' : undefined);
}

export function draw(canvas: Canvas, scene: Scene<Crib>): void {
  const { data, now, t, format, theme } = scene;
  const asleep = data.state === 'asleep';
  const enter = ease.out(during(t, 0, 0.8));
  if (asleep) night(canvas.region(0, 0, 54, 64), scene);
  else day(canvas.region(0, 0, 54, 64), scene);
  const calm = (color: Color, amount: number) => (asleep ? readable(dim(color, amount), 0.2) : color);
  const hero = asleep ? calm(mix('#a79cf0', theme.accent, 0.3), 0.55) : mix('#ffd08a', theme.second, 0.35);
  canvas.text(titles[data.state], 58, 7, { font: '2xl', color: hero, alpha: enter });
  canvas.text(lengthOf(now.getTime() - data.since), 58, 30, {
    font: 'md',
    color: calm(theme.text, 0.4),
    max: 68,
  });
  const note = asleep || data.slept === null ? sinceLine(data.since, format) : sleptLine(data.slept);
  canvas.text(note, 58, 45, { font: 'thin', color: calm(theme.soft, 0.45), max: 68 });
}
