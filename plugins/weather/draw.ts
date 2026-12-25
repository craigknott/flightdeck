import {
  type Canvas,
  clamp,
  type Color,
  dim,
  during,
  ease,
  font as fontOf,
  gradientAt,
  header,
  type IconName,
  lerp,
  measure,
  mix,
  pickFont,
  type Rgb,
  type Scene,
  wave,
  wrap,
} from '@flightdeck/sdk';
import { drawLook, drawUmbrella, smallSky } from './art.ts';
import type { DayColumn, HourPoint, NowPage, RainPage } from './pages.ts';
import type { Level, Warning } from './warnings.ts';

const heat: readonly Color[] = ['#7fb8ff', '#a8dcff', '#ffffff', '#ffe08a', '#ffb347', '#ff7a3c'];
const rainBlue = '#5ab4ff';
const dayGold = '#ffc24a';
const nightBlue = '#8194ff';
const minute = 60_000;

export const warmth = (celsius: number): Rgb => gradientAt(heat, (celsius + 20) / 60);

const bare = (degrees: string) => degrees.replace('\u00b0', '');

function marker(canvas: Canvas, x: number, y: number, up: boolean, color: Color): void {
  const [tip, base] = up ? [y, y + 5] : [y + 5, y];
  canvas.polygon(
    [
      [x + 2.5, tip],
      [x + 5.5, base],
      [x - 0.5, base],
    ],
    color,
  );
}

export function drawNow(canvas: Canvas, { data, t, format, theme, place }: Scene<NowPage>): void {
  drawLook(canvas.region(2, 1, 54, 38), data.look, t, data.moon, place.latitude < 0);
  canvas.text(format.temperature(data.temperature), 126, 3, {
    font: '4xl',
    color: theme.text,
    shade: warmth(data.temperature),
    align: 'right',
  });
  if (data.feels !== null)
    canvas.text(`FEELS ${format.temperature(data.feels)}`, 126, 32, {
      font: 'sm',
      color: theme.soft,
      align: 'right',
    });
  canvas.text(data.words, 3, 41, { font: 'md', color: theme.accent, max: 122 });
  if (data.high !== null && data.low !== null) {
    marker(canvas, 3, 54, true, 'orange');
    const width = canvas.text(format.temperature(data.high), 11, 53, { font: 'thin', color: theme.text });
    marker(canvas, 16 + width, 55, false, 'sky');
    canvas.text(format.temperature(data.low), 24 + width, 53, { font: 'thin', color: theme.soft });
  }
  if (data.wind !== null)
    canvas.text(`${data.from} ${format.speed(data.wind)}`.trim(), 126, 53, {
      font: 'thin',
      color: theme.soft,
      align: 'right',
    });
}

const chart = { left: 4, right: 123, top: 12, bottom: 31, bars: 54, barRoom: 9 };

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

const touches = (one: Box, two: Box) =>
  one.left < two.right + 2 &&
  two.left < one.right + 2 &&
  one.top < two.bottom + 1 &&
  two.top < one.bottom + 1;

function labelBox(text: string, middle: number, top: number, font: 'sm' | 'xs'): Box & { x: number } {
  const half = measure(text, font) / 2;
  const x = clamp(middle, 2 + half, 126 - half);
  return { x, left: x - half, right: x + half, top, bottom: top + (font === 'sm' ? 6 : 5) };
}

export function drawHours(canvas: Canvas, { data, t, format, theme }: Scene<readonly HourPoint[]>): void {
  const temperatures = data.map(({ temperature }) => temperature);
  const [low, high] = [Math.min(...temperatures), Math.max(...temperatures)];
  const step = (chart.right - chart.left) / (data.length - 1);
  const xOf = (index: number) => chart.left + index * step;
  const yOf = (temperature: number) =>
    lerp(chart.bottom, chart.top, high === low ? 0.5 : (temperature - low) / (high - low));
  const shown = chart.left + (chart.right - chart.left) * ease.out(during(t, 0, 0.9));
  const valueAt = (x: number) => {
    const place = clamp((x - chart.left) / step, 0, data.length - 1);
    const index = Math.min(data.length - 2, Math.floor(place));
    const [from, to] = [data[index], data[index + 1]];
    if (!from || !to) return { y: chart.bottom, light: 0 };
    const part = place - index;
    return {
      y: yOf(lerp(from.temperature, to.temperature, part)),
      light: lerp(Number(from.day), Number(to.day), part),
    };
  };
  let before = valueAt(chart.left).y;
  for (let x = chart.left; x <= shown; x += 1) {
    const { y, light } = valueAt(x);
    const color = mix(nightBlue, dayGold, light);
    canvas.gradient(x, y + 1, 1, chart.bottom + 8 - y, [dim(color, 0.42), 'black']);
    canvas.line(x - 1, before, x, y, color, { width: 1.7 });
    before = y;
  }
  data.forEach(({ chance, at }, index) => {
    const x = Math.round(xOf(index));
    const height = Math.round(((chance ?? 0) / 100) * chart.barRoom);
    if (height > 0 && x <= shown)
      canvas.rect(x - 1, chart.bars - height, 3, height, rainBlue, { alpha: 0.4 + 0.006 * (chance ?? 0) });
    canvas.pixel(x, chart.bars + 1, theme.dim, { alpha: 0.7 });
    const { hour, minute: past } = format.local(at);
    if (hour % 6 !== 0 || past !== 0 || index === 0 || index === data.length - 1) return;
    canvas.rect(x, chart.bars + 1, 1, 2, theme.soft);
    canvas.text(format.shortTime(at).toUpperCase(), x, 58, {
      font: 'xs',
      color: theme.soft,
      align: 'center',
    });
  });
  const taken: Box[] = [];
  const label = (index: number, above: boolean, color: Color) => {
    const point = data[index];
    if (!point) return;
    const text = format.temperature(point.temperature);
    const y = yOf(point.temperature);
    const box = labelBox(text, xOf(index), Math.round(y) + (above ? -10 : 4), 'sm');
    taken.push(box);
    canvas.circle(xOf(index), y, 1.6, color);
    canvas.text(text, box.x, box.top, { font: 'sm', color, align: 'center', halo: 'black' });
  };
  label(temperatures.indexOf(high), true, theme.text);
  if (high !== low) label(temperatures.lastIndexOf(low), false, theme.soft);
  const wettest = Math.max(...data.map(({ chance }) => chance ?? 0));
  const peak = data.findIndex(({ chance }) => (chance ?? 0) === wettest);
  const text = `${Math.round(wettest)}%`;
  const rise = Math.round((wettest / 100) * chart.barRoom);
  const box = labelBox(text, xOf(peak), chart.bars - rise - 7, 'xs');
  if (wettest >= 30 && xOf(peak) <= shown && !taken.some((other) => touches(box, other)))
    canvas.text(text, box.x, box.top, { font: 'xs', color: rainBlue, align: 'center', halo: 'black' });
}

const column = 21;
const range = { top: 31, room: 17 };

export function drawDays(canvas: Canvas, { data, t, now, format, theme }: Scene<readonly DayColumn[]>): void {
  const highest = Math.max(...data.map(({ high }) => high));
  const lowest = Math.min(...data.map(({ low }) => low));
  const perDegree = range.room / (highest - lowest || 1);
  const today = format.local(now).date;
  data.forEach(({ at, sky, high, low }, index) => {
    const middle = Math.round((128 - data.length * column) / 2) + index * column + 10;
    const grow = ease.out(during(t, index * 0.07, 0.6));
    const top = Math.round(range.top + (highest - high) * perDegree);
    const bottom = Math.max(top + 3, Math.round(range.top + (highest - low) * perDegree) + 3);
    const name = format.weekday(at).toUpperCase();
    canvas.text(name, middle, 1, {
      font: 'sm',
      color: format.local(at).date === today ? theme.accent : theme.soft,
      align: 'center',
    });
    canvas.draw(smallSky[sky], middle - 5, 10);
    const length = Math.max(2, Math.round((bottom - top) * grow));
    canvas.gradient(middle - 2, bottom - length, 5, length, [warmth(high), warmth(low)]);
    canvas.pixel(middle - 2, bottom - length, 'black').pixel(middle + 2, bottom - length, 'black');
    canvas.pixel(middle - 2, bottom - 1, 'black').pixel(middle + 2, bottom - 1, 'black');
    canvas.text(bare(format.temperature(high)), middle, top - 10, {
      font: 'md',
      color: theme.text,
      align: 'center',
    });
    canvas.text(bare(format.temperature(low)), middle, bottom + 2, {
      font: 'md',
      color: theme.soft,
      align: 'center',
    });
  });
}

const quarterWide = 13;

export function drawRain(canvas: Canvas, { data, t, now, theme }: Scene<RainPage>): void {
  const { kind, change, at, amounts } = data;
  const minutes = Math.max(0, Math.round((at - now.getTime()) / (5 * minute)) * 5);
  const subject = kind === 'snow' ? 'Snow' : 'Rain';
  const soon = minutes < 5;
  const hero = soon ? (change === 'starts' ? 'starting' : 'stopping') : `${minutes} min`;
  const tint = kind === 'snow' ? '#dbeaff' : rainBlue;
  drawUmbrella(canvas.region(2, 1, 38, 38), t, kind === 'snow');
  canvas.text(soon ? `${subject} is` : `${subject} ${change} in`, 44, 3, {
    font: 'md',
    color: theme.accent,
    max: 82,
  });
  canvas.text(hero, 44, 15, {
    font: pickFont(hero, 82, ['3xl', '2xl', 'xl']),
    color: theme.text,
    shade: tint,
  });
  const most = Math.max(1, ...amounts);
  amounts.slice(0, 9).forEach((amount, index) => {
    const height = amount <= 0 ? 0 : Math.max(2, Math.round((amount / most) * 11));
    const x = 6 + index * quarterWide;
    canvas.rect(x, 53, quarterWide - 2, 1, theme.dim);
    if (height > 0)
      canvas.rect(x, 52 - height, quarterWide - 2, height, tint, { alpha: 0.55 + 0.45 * (amount / most) });
  });
  canvas.text('NOW', 6, 57, { font: 'xs', color: theme.soft });
  if (amounts.length > 4) canvas.text('1 H', 6 + 4 * quarterWide, 57, { font: 'xs', color: theme.soft });
  if (amounts.length > 8) canvas.text('2 H', 6 + 8 * quarterWide, 57, { font: 'xs', color: theme.soft });
}

const levelColor: Readonly<Record<Level, Color>> = {
  warning: 'red',
  watch: 'orange',
  advisory: 'yellow',
  statement: 'sky',
};

const levelWord: Readonly<Record<Level, string>> = {
  warning: 'WARNING',
  watch: 'WATCH',
  advisory: 'ADVISORY',
  statement: 'NOTICE',
};

const icons: readonly (readonly [pattern: RegExp, icon: IconName])[] = [
  [/thunder|tornado/i, 'bolt'],
  [/flood|rain|surf|tsunami/i, 'rain'],
  [/snow|winter|blizzard|ice|freez|frost|cold|chill/i, 'snow'],
  [/wind|gale|hurricane|storm/i, 'wind'],
  [/heat/i, 'thermometer'],
];

export function drawWarning(canvas: Canvas, { data, t, now, format, theme }: Scene<Warning>): void {
  const color = levelColor[data.level];
  const waiting = data.from > now.getTime();
  const when = waiting ? data.from : data.until;
  const today = format.daysUntil(when, now) === 0;
  const day = today ? '' : ` ${format.weekday(when)}`;
  const time = waiting || today ? ` ${format.shortTime(when)}` : '';
  const top = header(canvas, {
    title: levelWord[data.level],
    icon: icons.find(([pattern]) => pattern.test(data.event))?.[1] ?? 'alert',
    color,
    aside: `${waiting ? 'FROM' : 'UNTIL'}${day}${time}`.toUpperCase(),
    asideColor: theme.soft,
  });
  const pulse = data.level === 'warning' ? 0.45 + 0.55 * wave(t, 2.4) : 0.6;
  canvas.rect(0, top - 2, 128, 1, color, { alpha: pulse });
  canvas.rect(0, 62, 128, 2, color, { alpha: pulse });
  const fonts = ['2xl', 'xl', 'lg', 'md'] as const;
  const font = pickFont(data.name, 122, fonts);
  const lines = measure(data.name, font) <= 122 ? [data.name] : wrap(data.name, 122, 'md', 2);
  const height = lines.length === 1 ? fontOf(font).capHeight : 19;
  const advice = wrap(data.advice, 122, 'thin', 2);
  const total = height + (advice.length > 0 ? 6 + advice.length * 10 - 2 : 0);
  const start = top + Math.max(1, Math.floor((62 - top - total) / 2));
  lines.forEach((line, index) =>
    canvas.text(line, 64, start + index * 11, {
      font: lines.length === 1 ? font : 'md',
      color: theme.text,
      align: 'center',
    }),
  );
  advice.forEach((line, index) =>
    canvas.text(line, 64, start + height + 6 + index * 10, {
      font: 'thin',
      color: data.level === 'warning' ? 'amber' : theme.soft,
      align: 'center',
    }),
  );
}
