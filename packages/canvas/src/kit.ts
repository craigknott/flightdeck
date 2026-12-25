import type { Bitmap } from './bitmap.ts';
import type { Canvas } from './canvas.ts';
import { brightness, type Color, ink } from './color.ts';
import { font, type FontName, measure, pickFont, wrap } from './font.ts';
import { icons, type IconName } from './icons.ts';
import { clamp } from './motion.ts';

export type IconSource = IconName | Bitmap;

export const iconOf = (icon: IconSource): Bitmap => (typeof icon === 'string' ? icons[icon] : icon);

export interface HeaderOptions {
  title: string;
  icon?: IconSource | undefined;
  color?: Color;
  aside?: string | null | undefined;
  asideColor?: Color;
  rule?: boolean;
}

export const headerHeight = 11;

export function header(canvas: Canvas, options: HeaderOptions): number {
  const { title, icon, color = ink.sky, aside, asideColor = ink.soft, rule = true } = options;
  let left = 1;
  if (icon !== undefined) {
    const picture = iconOf(icon);
    canvas.draw(
      picture,
      left,
      4 - Math.floor(picture.height / 2),
      typeof icon === 'string' ? { tint: color } : {},
    );
    left += picture.width + 3;
  }
  const taken = aside
    ? canvas.text(aside, canvas.width - 1, 1, { font: 'sm', color: asideColor, align: 'right' }) + 4
    : 0;
  canvas.text(title, left, 1, { font: 'sm', color, max: canvas.width - 1 - left - taken });
  if (rule) canvas.rect(0, headerHeight - 2, canvas.width, 1, color, { alpha: 0.35 });
  return headerHeight;
}

export interface BadgeOptions {
  color?: Color;
  text?: Color;
  font?: FontName;
  align?: 'left' | 'center' | 'right';
}

export function badge(
  canvas: Canvas,
  value: string,
  x: number,
  y: number,
  options: BadgeOptions = {},
): number {
  const { color = ink.sky, font: name = 'xs', align = 'left' } = options;
  const { capHeight } = font(name);
  const width = measure(value, name) + 6;
  const left = align === 'left' ? x : align === 'right' ? x - width : x - Math.round(width / 2);
  canvas.pill(left, y, width, capHeight + 4, color);
  canvas.text(value, left + 3, y + 2, {
    font: name,
    color: options.text ?? (brightness(color) > 0.55 ? ink.black : ink.white),
  });
  return width;
}

export interface MeterOptions {
  color?: Color;
  track?: Color;
}

export function meter(
  canvas: Canvas,
  x: number,
  y: number,
  width: number,
  height: number,
  amount: number,
  { color = ink.sky, track = ink.faint }: MeterOptions = {},
): void {
  const part = clamp(Number.isFinite(amount) ? amount : 0);
  canvas.rect(x, y, width, height, track);
  if (part > 0) canvas.rect(x, y, Math.max(1, Math.round(width * part)), height, color);
}

export interface SparkOptions {
  color?: Color;
  fill?: boolean;
  low?: number;
  high?: number;
}

export function spark(
  canvas: Canvas,
  values: readonly number[],
  x: number,
  y: number,
  width: number,
  height: number,
  options: SparkOptions = {},
): void {
  const { color = ink.sky, fill = true } = options;
  if (values.length < 2) return;
  const low = options.low ?? Math.min(...values);
  const high = options.high ?? Math.max(...values);
  const heightAt = (column: number) => {
    const place = (column / Math.max(1, width - 1)) * (values.length - 1);
    const index = Math.min(values.length - 2, Math.floor(place));
    const from = values[index] ?? low;
    const to = values[index + 1] ?? from;
    const value = from + (to - from) * (place - index);
    return Math.round(clamp((value - low) / (high - low || 1)) * (height - 1));
  };
  let previous = heightAt(0);
  for (let column = 0; column < width; column += 1) {
    const level = heightAt(column);
    const top = y + height - 1 - level;
    if (fill) canvas.gradient(x + column, top, 1, level + 1, [color, ink.black], { alpha: 0.35 });
    const steps = [previous, level].sort((a, b) => a - b);
    const [from = level, to = level] = steps;
    canvas.rect(x + column, y + height - 1 - to, 1, Math.max(1, to - from), color);
    previous = level;
  }
}

export interface NoticeOptions {
  title: string;
  text?: string | undefined;
  icon?: IconSource | undefined;
  color?: Color;
}

export function notice(canvas: Canvas, { title, text, icon, color = ink.sky }: NoticeOptions): void {
  const room = canvas.width - 8;
  const middle = canvas.width / 2;
  const titleFont = pickFont(title, room, ['xl', 'lg', 'md', 'sm']);
  const titleHeight = font(titleFont).capHeight;
  const lines = text ? wrap(text, room, 'thin', 3) : [];
  const textHeight = lines.length * 10;
  const picture = icon === undefined ? undefined : iconOf(icon);
  const scale = picture && picture.height <= 8 ? 2 : 1;
  const pictureHeight = picture ? picture.height * scale + 4 : 0;
  const total = pictureHeight + titleHeight + (lines.length ? textHeight + 3 : 0);
  let y = Math.max(1, Math.floor((canvas.height - total) / 2));
  if (picture) {
    canvas.draw(picture, middle - (picture.width * scale) / 2, y, {
      scale,
      ...(typeof icon === 'string' ? { tint: color } : {}),
    });
    y += pictureHeight;
  }
  canvas.text(title, middle, y, {
    font: titleFont,
    color: picture ? ink.white : color,
    align: 'center',
    max: room,
  });
  y += titleHeight + 5;
  lines.forEach((line, index) =>
    canvas.text(line, middle, y + index * 10, { font: 'thin', color: ink.soft, align: 'center' }),
  );
}

export function pager(
  canvas: Canvas,
  index: number,
  count: number,
  y: number,
  color: Color = ink.soft,
): void {
  if (count < 2) return;
  const gap = 4;
  const left = Math.round((canvas.width - (count * gap - 2)) / 2);
  for (let place = 0; place < count; place += 1) {
    canvas.rect(left + place * gap, y, 2, 1, place === index ? color : ink.faint);
  }
}
