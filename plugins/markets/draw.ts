import {
  type Canvas,
  type Color,
  during,
  ease,
  font,
  type Format,
  header,
  measure,
  pickFont,
  type Scene,
  sprite,
  wave,
} from '@flightdeck/sdk';
import { changeOf, type Quote } from './quote.ts';

const rising = sprite(['...#...', '..###..', '.#####.', '#######']);
const falling = sprite(['#######', '.#####.', '..###..', '...#...']);
const [gain, loss] = ['#3ce16e', '#ff4a3c'] as const;

const toneOf = (change: number, flat: Color): Color => (change > 0 ? gain : change < 0 ? loss : flat);

const percent = (format: Format, change: number) =>
  `${change > 0 ? '+' : ''}${format.number(change, Math.abs(change) >= 100 ? 0 : 2)}%`;

const digitsOf = (price: number) => (Math.abs(price) < 10 ? 4 : Math.abs(price) < 10_000 ? 2 : 0);

const notes = { day: '', '24h': '24 H', '30d': '30 DAYS' } as const;

interface Frame {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function chart(canvas: Canvas, quote: Quote, frame: Frame, scene: Scene<unknown>): void {
  const { points, previous, part, live } = quote;
  const { left, top, width, height } = frame;
  const low = Math.min(previous, ...points);
  const high = Math.max(previous, ...points);
  const rowOf = (value: number) => top + Math.round((1 - (value - low) / (high - low || 1)) * (height - 1));
  const base = rowOf(previous);
  for (let column = 0; column < width; column += 3)
    canvas.pixel(left + column, base, scene.theme.dim, { alpha: 0.8 });
  const reach = Math.max(2, Math.round(width * part));
  const shown = Math.max(1, Math.round(reach * ease.out(during(scene.t, 0, 0.9))));
  const valueAt = (column: number) => {
    const place = (column / (reach - 1)) * (points.length - 1);
    const index = Math.min(points.length - 2, Math.floor(place));
    const [from = previous, to = from] = [points[index], points[index + 1]];
    return from + (to - from) * (place - index);
  };
  let before = rowOf(valueAt(0));
  for (let column = 0; column < shown; column += 1) {
    const value = valueAt(column);
    const row = rowOf(value);
    const tone = value >= previous ? gain : loss;
    const [from, to] = row <= base ? [row, base] : [base + 1, row + 1];
    canvas.rect(left + column, from, 1, to - from, tone, { alpha: 0.2 });
    const [upper, lower] = [Math.min(before, row), Math.max(before, row)];
    canvas.rect(left + column, upper, 1, lower - upper + 1, tone);
    before = row;
  }
  if (!live || shown < reach) return;
  canvas.glow(left + reach - 1, before, 4, toneOf(changeOf(quote), scene.theme.text), {
    alpha: 0.35 + 0.45 * wave(scene.t, 2.4),
  });
  canvas.pixel(left + reach - 1, before, scene.theme.text);
}

export function drawSymbol(canvas: Canvas, scene: Scene<Quote>): void {
  const { data, format, theme } = scene;
  const change = changeOf(data);
  const tone = toneOf(change, theme.soft);
  const moved = canvas.text(percent(format, change), 126, 2, { color: tone, align: 'right' });
  if (change !== 0) canvas.draw(change > 0 ? rising : falling, 126 - moved - 10, 4, { tint: tone });
  canvas.text(data.name, 2, 2, { color: theme.accent, max: 126 - moved - 16 });
  const price = format.number(data.price, digitsOf(data.price));
  const charted = data.points.length > 1;
  const size = pickFont(price, 124, ['3xl', '2xl', 'xl', 'lg']);
  const top = charted ? 15 : 27;
  canvas.text(price, 2, top, { font: size, color: theme.text });
  const note = notes[data.span];
  if (note !== '' && 2 + measure(price, size) + 6 + measure(note, 'xs') <= 126)
    canvas.text(note, 126, top + font(size).capHeight - 5, { font: 'xs', color: theme.soft, align: 'right' });
  if (charted) chart(canvas, data, { left: 2, top: 39, width: 124, height: 23 }, scene);
}

export interface Listing {
  readonly quotes: readonly Quote[];
  readonly trading: boolean | undefined;
}

const briefPrice = (format: Format, price: number) =>
  format.number(price, Math.abs(price) >= 1000 ? 0 : digitsOf(price));

const rowHeight = 13;

export function drawList(canvas: Canvas, { data, format, theme }: Scene<Listing>): void {
  const state = data.trading === undefined ? undefined : data.trading ? 'OPEN' : 'CLOSED';
  const top = header(canvas, {
    title: 'MARKETS',
    icon: 'chart',
    color: theme.accent,
    aside: state,
    asideColor: data.trading ? gain : theme.soft,
  });
  const rows = data.quotes.slice(0, 4);
  const first = top + 2 + Math.floor(((4 - rows.length) * rowHeight) / 2);
  rows.forEach((quote, row) => {
    const y = first + row * rowHeight;
    const change = changeOf(quote);
    const tone = toneOf(change, theme.soft);
    canvas.rect(1, y, 2, 8, tone);
    const moved = canvas.text(percent(format, change), 126, y + 1, {
      font: 'sm',
      color: tone,
      align: 'right',
    });
    const price = canvas.text(briefPrice(format, quote.price), 122 - moved, y, {
      font: 'thin',
      color: theme.text,
      align: 'right',
    });
    canvas.text(quote.name, 6, y, { color: theme.accent, max: 122 - moved - price - 10 });
  });
}
