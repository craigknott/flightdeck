import { bitmap, type Bitmap } from './bitmap.ts';
import { type Color, gradientAt, mix, rgb, type Rgb } from './color.ts';
import { clean, font, type FontName, measure, shorten, wrap } from './font.ts';
import { clamp } from './motion.ts';

export type Align = 'left' | 'center' | 'right';

export interface PaintOptions {
  alpha?: number;
}

export interface TextOptions extends PaintOptions {
  font?: FontName;
  color?: Color;
  shade?: Color;
  align?: Align;
  max?: number;
  halo?: Color;
  scale?: number;
  spacing?: number;
}

export interface MarqueeOptions extends Omit<TextOptions, 'max'> {
  speed?: number;
  pause?: number;
  gap?: number;
}

export interface ParagraphOptions extends Omit<TextOptions, 'max'> {
  lines?: number;
  leading?: number;
}

export interface StrokeOptions extends PaintOptions {
  width?: number;
}

export interface DrawOptions extends PaintOptions {
  tint?: Color;
  flip?: boolean;
  scale?: number;
  from?: { x: number; y: number; width: number; height: number };
}

export type Point = readonly [x: number, y: number];

interface Surface {
  readonly pixels: Uint8ClampedArray;
  readonly stride: number;
  readonly originX: number;
  readonly originY: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const largestScale = 16;
const longestLine = 2048;
const marqueeDefaults = { speed: 24, pause: 1.6, gap: 26 };

export function marqueeSeconds(value: string, width: number, options: MarqueeOptions = {}): number {
  const { speed = marqueeDefaults.speed, pause = marqueeDefaults.pause, gap = marqueeDefaults.gap } = options;
  const length = measure(value, options.font, options);
  return length <= width ? 0 : pause + (length + gap) / speed;
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  private readonly surface: Surface;

  constructor(width = 128, height = 64, surface?: Surface) {
    this.width = width;
    this.height = height;
    this.surface = surface ?? {
      pixels: new Uint8ClampedArray(width * height * 4),
      stride: width,
      originX: 0,
      originY: 0,
      left: 0,
      top: 0,
      right: width,
      bottom: height,
    };
  }

  static from(source: Bitmap): Canvas {
    const canvas = new Canvas(source.width, source.height);
    canvas.surface.pixels.set(source.pixels);
    return canvas;
  }

  get bitmap(): Bitmap {
    const { pixels, stride } = this.surface;
    if (stride === this.width && pixels.length === this.width * this.height * 4) {
      return { width: this.width, height: this.height, pixels };
    }
    const copy = bitmap(this.width, this.height);
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        const index = this.offset(x, y);
        if (index >= 0) copy.pixels.set(pixels.subarray(index, index + 4), (y * this.width + x) * 4);
      }
    }
    return copy;
  }

  get origin(): Point {
    return [this.surface.originX, this.surface.originY];
  }

  region(x: number, y: number, width: number, height: number): Canvas {
    const { pixels, stride, originX, originY, left, top, right, bottom } = this.surface;
    const startX = originX + Math.round(x);
    const startY = originY + Math.round(y);
    return new Canvas(width, height, {
      pixels,
      stride,
      originX: startX,
      originY: startY,
      left: Math.max(left, startX),
      top: Math.max(top, startY),
      right: Math.min(right, startX + width),
      bottom: Math.min(bottom, startY + height),
    });
  }

  clear(): this {
    this.each((index) => this.surface.pixels.fill(0, index, index + 4));
    return this;
  }

  fill(color: Color, { alpha = 1 }: PaintOptions = {}): this {
    return this.rect(0, 0, this.width, this.height, color, { alpha });
  }

  at(x: number, y: number): readonly [red: number, green: number, blue: number, alpha: number] {
    const index = this.offset(Math.round(x), Math.round(y));
    if (index < 0) return [0, 0, 0, 0];
    const [red = 0, green = 0, blue = 0, alpha = 0] = this.surface.pixels.subarray(index, index + 4);
    return [red, green, blue, alpha];
  }

  pixel(x: number, y: number, color: Color, { alpha = 1 }: PaintOptions = {}): this {
    this.blend(Math.round(x), Math.round(y), rgb(color), alpha);
    return this;
  }

  dot(x: number, y: number, color: Color, { alpha = 1 }: PaintOptions = {}): this {
    const value = rgb(color);
    const left = Math.floor(x);
    const top = Math.floor(y);
    const across = x - left;
    const down = y - top;
    this.blend(left, top, value, alpha * (1 - across) * (1 - down));
    this.blend(left + 1, top, value, alpha * across * (1 - down));
    this.blend(left, top + 1, value, alpha * (1 - across) * down);
    this.blend(left + 1, top + 1, value, alpha * across * down);
    return this;
  }

  glow(x: number, y: number, radius: number, color: Color, { alpha = 1 }: PaintOptions = {}): this {
    const [red, green, blue] = rgb(color);
    this.around(x, y, radius, (column, row, distance) => {
      const part = alpha * clamp(1 - distance / radius) ** 2;
      if (part <= 0.004) return;
      const index = this.offset(column, row);
      if (index < 0) return;
      const { pixels } = this.surface;
      pixels[index] = (pixels[index] ?? 0) + red * part;
      pixels[index + 1] = (pixels[index + 1] ?? 0) + green * part;
      pixels[index + 2] = (pixels[index + 2] ?? 0) + blue * part;
      pixels[index + 3] = Math.max(pixels[index + 3] ?? 0, 255 * Math.min(1, part * 2));
    });
    return this;
  }

  rect(
    x: number,
    y: number,
    width: number,
    height: number,
    color: Color,
    { alpha = 1 }: PaintOptions = {},
  ): this {
    const value = rgb(color);
    const [left, right] = this.across(Math.round(x), Math.round(width));
    const [top, bottom] = this.down(Math.round(y), Math.round(height));
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) this.blend(column, row, value, alpha);
    }
    return this;
  }

  frame(x: number, y: number, width: number, height: number, color: Color, options: PaintOptions = {}): this {
    this.rect(x, y, width, 1, color, options);
    this.rect(x, y + height - 1, width, 1, color, options);
    this.rect(x, y + 1, 1, height - 2, color, options);
    return this.rect(x + width - 1, y + 1, 1, height - 2, color, options);
  }

  pill(
    x: number,
    y: number,
    width: number,
    height: number,
    color: Color,
    { alpha = 1 }: PaintOptions = {},
  ): this {
    const cut = height >= 7 ? 2 : 1;
    const value = rgb(color);
    const start = Math.round(x);
    const first = Math.round(y);
    const [top, bottom] = this.down(first, height);
    for (let row = top; row < bottom; row += 1) {
      const edge = Math.min(row - first, first + height - 1 - row);
      const inset = Math.max(0, cut - edge);
      const [left, right] = this.across(start + inset, width - 2 * inset);
      for (let column = left; column < right; column += 1) this.blend(column, row, value, alpha);
    }
    return this;
  }

  line(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Color,
    { alpha = 1, width }: StrokeOptions = {},
  ): this {
    const value = rgb(color);
    if (width !== undefined) {
      const reach = width / 2;
      const length = Math.hypot(x1 - x0, y1 - y0) || 1e-6;
      const [across, down] = [(x1 - x0) / length, (y1 - y0) / length];
      this.box(
        Math.min(x0, x1) - reach,
        Math.min(y0, y1) - reach,
        Math.max(x0, x1) + reach,
        Math.max(y0, y1) + reach,
        (column, row) => {
          const along = clamp((column - x0) * across + (row - y0) * down, 0, length);
          const distance = Math.hypot(column - x0 - across * along, row - y0 - down * along);
          this.blend(column, row, value, alpha * clamp(reach + 0.5 - distance));
        },
      );
      return this;
    }
    const segment = this.clip(x0, y0, x1, y1);
    if (!segment) return this;
    let [column, row] = [Math.round(segment[0]), Math.round(segment[1])];
    const [endX, endY] = [Math.round(segment[2]), Math.round(segment[3])];
    const stepX = Math.sign(endX - column);
    const stepY = Math.sign(endY - row);
    const spanX = Math.abs(endX - column);
    const spanY = -Math.abs(endY - row);
    let error = spanX + spanY;
    for (;;) {
      this.blend(column, row, value, alpha);
      if (column === endX && row === endY) return this;
      const twice = error * 2;
      if (twice >= spanY) {
        error += spanY;
        column += stepX;
      }
      if (twice <= spanX) {
        error += spanX;
        row += stepY;
      }
    }
  }

  path(points: readonly Point[], color: Color, options: StrokeOptions = {}): this {
    points.slice(1).forEach(([x, y], index) => {
      const [fromX, fromY] = points[index] ?? [x, y];
      this.line(fromX, fromY, x, y, color, options);
    });
    return this;
  }

  circle(x: number, y: number, radius: number, color: Color, { alpha = 1 }: PaintOptions = {}): this {
    const value = rgb(color);
    this.around(x, y, radius + 1, (column, row, distance) =>
      this.blend(column, row, value, alpha * clamp(radius + 0.5 - distance)),
    );
    return this;
  }

  ring(
    x: number,
    y: number,
    radius: number,
    color: Color,
    { alpha = 1, width = 1 }: StrokeOptions = {},
  ): this {
    return this.arc(x, y, radius, 0, 1, color, { alpha, width });
  }

  arc(
    x: number,
    y: number,
    radius: number,
    from: number,
    to: number,
    color: Color,
    { alpha = 1, width = 1 }: StrokeOptions = {},
  ): this {
    const value = rgb(color);
    const span = to - from;
    if (span <= 0) return this;
    this.around(x, y, radius + width, (column, row, distance) => {
      const cover = clamp(width / 2 + 0.5 - Math.abs(distance - radius));
      if (cover <= 0) return;
      if (span < 1) {
        const turn = Math.atan2(column - x, y - row) / (Math.PI * 2);
        if ((((turn - from) % 1) + 1) % 1 > span) return;
      }
      this.blend(column, row, value, alpha * cover);
    });
    return this;
  }

  polygon(points: readonly Point[], color: Color, { alpha = 1 }: PaintOptions = {}): this {
    const value = rgb(color);
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const samples = [-0.375, -0.125, 0.125, 0.375];
    this.box(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), (column, row) => {
      let hits = 0;
      for (const down of samples)
        for (const across of samples) if (contains(points, column + across, row + down)) hits += 1;
      if (hits > 0) this.blend(column, row, value, (alpha * hits) / 16);
    });
    return this;
  }

  gradient(
    x: number,
    y: number,
    width: number,
    height: number,
    stops: readonly Color[],
    { alpha = 1, direction = 'down' }: PaintOptions & { direction?: 'down' | 'right' } = {},
  ): this {
    const down = direction === 'down';
    const start = Math.round(down ? y : x);
    const length = down ? height : width;
    const [from, to] = down ? this.down(start, length) : this.across(start, length);
    for (let place = from; place < to; place += 1) {
      const value = gradientAt(stops, length <= 1 ? 0 : (place - start) / (length - 1));
      if (down) this.rect(x, place, width, 1, value, { alpha });
      else this.rect(place, y, 1, height, value, { alpha });
    }
    return this;
  }

  draw(
    source: Bitmap,
    x: number,
    y: number,
    { alpha = 1, tint, flip = false, scale = 1, from }: DrawOptions = {},
  ): this {
    const area = from ?? { x: 0, y: 0, width: source.width, height: source.height };
    const color = tint === undefined ? undefined : rgb(tint);
    const startX = Math.round(x);
    const startY = Math.round(y);
    const [top, bottom] = this.down(startY, area.height * scale);
    const [left, right] = this.across(startX, area.width * scale);
    for (let row = top; row < bottom; row += 1) {
      const fromY = area.y + Math.floor((row - startY) / scale);
      if (fromY < 0 || fromY >= source.height) continue;
      for (let column = left; column < right; column += 1) {
        const step = Math.floor((column - startX) / scale);
        const fromX = area.x + (flip ? area.width - 1 - step : step);
        if (fromX < 0 || fromX >= source.width) continue;
        const index = (fromY * source.width + fromX) * 4;
        const cover = (source.pixels[index + 3] ?? 0) / 255;
        if (cover === 0) continue;
        const red = source.pixels[index] ?? 0;
        const green = source.pixels[index + 1] ?? 0;
        const blue = source.pixels[index + 2] ?? 0;
        const level = Math.max(red, green, blue) / 255;
        const value: Rgb = color
          ? [color[0] * level, color[1] * level, color[2] * level]
          : [red, green, blue];
        this.blend(column, row, value, alpha * cover);
      }
    }
    return this;
  }

  text(value: string | number, x: number, y: number, options: TextOptions = {}): number {
    const {
      font: name = 'md',
      color = 'white',
      shade,
      align = 'left',
      max,
      halo,
      spacing = 0,
      alpha = 1,
    } = options;
    const scale = clamp(Math.round(options.scale ?? 1), 1, largestScale);
    const whole = String(value);
    const line = clean(max === undefined ? whole : shorten(whole, max, name, { scale, spacing }), name);
    const { glyphs, capHeight } = font(name);
    const width = measure(line, name, { scale, spacing });
    const start = Math.round(align === 'left' ? x : align === 'right' ? x - width : x - width / 2);
    const top = Math.round(y);
    const main = rgb(color);
    const rows =
      shade === undefined
        ? undefined
        : Array.from({ length: capHeight }, (_, row) => mix(main, shade, row / Math.max(1, capHeight - 1)));
    const paint = (offsetX: number, offsetY: number, tone: (row: number) => Rgb) => {
      let pen = start + offsetX;
      for (const character of line) {
        const glyph = glyphs.get(character.codePointAt(0) ?? -1);
        if (!glyph) continue;
        for (let index = 0; index < glyph.dots.length; index += 2) {
          const column = glyph.dots[index] ?? 0;
          const row = glyph.dots[index + 1] ?? 0;
          const fill = tone(row);
          if (scale === 1) {
            this.blend(pen + column, top + offsetY + row, fill, alpha);
            continue;
          }
          for (let down = 0; down < scale; down += 1) {
            for (let across = 0; across < scale; across += 1) {
              this.blend(pen + column * scale + across, top + offsetY + row * scale + down, fill, alpha);
            }
          }
        }
        pen += (glyph.advance + spacing) * scale;
      }
    };
    if (halo !== undefined) {
      const edge = rgb(halo);
      for (const [across, down] of neighbours) paint(across, down, () => edge);
    }
    paint(0, 0, rows ? (row) => rows[clamp(row, 0, capHeight - 1)] ?? main : () => main);
    return width;
  }

  marquee(
    value: string,
    x: number,
    y: number,
    width: number,
    t: number,
    options: MarqueeOptions = {},
  ): boolean {
    const {
      speed = marqueeDefaults.speed,
      pause = marqueeDefaults.pause,
      gap = marqueeDefaults.gap,
      align = 'left',
      ...rest
    } = options;
    const name = rest.font ?? 'md';
    const length = measure(value, name, rest);
    if (length <= width) {
      const anchor = align === 'left' ? x : align === 'right' ? x + width : x + width / 2;
      this.text(value, anchor, y, { ...rest, align });
      return false;
    }
    const cycle = pause + (length + gap) / speed;
    const shift = Math.max(0, (Math.max(0, t) % cycle) - pause) * speed;
    const { lineHeight, capHeight, descent } = font(name);
    const scale = rest.scale ?? 1;
    const lane = this.region(
      x,
      y - 3 * scale,
      width,
      (Math.max(lineHeight, capHeight + descent) + 4) * scale,
    );
    lane.text(value, -shift, 3 * scale, rest);
    lane.text(value, length + gap - shift, 3 * scale, rest);
    return true;
  }

  paragraph(value: string, x: number, y: number, width: number, options: ParagraphOptions = {}): number {
    const { lines = Number.POSITIVE_INFINITY, leading, align = 'left', ...rest } = options;
    const name = rest.font ?? 'md';
    const step = leading ?? font(name).lineHeight;
    const rows = wrap(value, width, name, lines);
    const anchor = align === 'left' ? x : align === 'right' ? x + width : x + width / 2;
    rows.forEach((row, index) => this.text(row, anchor, y + index * step, { ...rest, align }));
    return rows.length * step;
  }

  shade(amount: number): this {
    const { pixels } = this.surface;
    const part = clamp(amount);
    this.each((index) => {
      pixels[index] = (pixels[index] ?? 0) * part;
      pixels[index + 1] = (pixels[index + 1] ?? 0) * part;
      pixels[index + 2] = (pixels[index + 2] ?? 0) * part;
    });
    return this;
  }

  private each(visit: (index: number) => void): void {
    const { left, top, right, bottom, stride } = this.surface;
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) visit((row * stride + column) * 4);
    }
  }

  private across(start: number, width: number): [from: number, to: number] {
    const { originX, left, right } = this.surface;
    return [Math.max(left - originX, start), Math.min(right - originX, start + width)];
  }

  private down(start: number, height: number): [from: number, to: number] {
    const { originY, top, bottom } = this.surface;
    return [Math.max(top - originY, start), Math.min(bottom - originY, start + height)];
  }

  private clip(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): readonly [x0: number, y0: number, x1: number, y1: number] | undefined {
    if (![x0, y0, x1, y1].every(Number.isFinite)) return undefined;
    const { originX, originY, left, top, right, bottom } = this.surface;
    const [spanX, spanY] = [x1 - x0, y1 - y0];
    if (Math.abs(spanX) + Math.abs(spanY) < longestLine) return [x0, y0, x1, y1];
    const edges = [
      [-spanX, x0 + originX - left + 1],
      [spanX, right - originX - x0],
      [-spanY, y0 + originY - top + 1],
      [spanY, bottom - originY - y0],
    ] as const;
    let [from, to] = [0, 1];
    for (const [step, room] of edges) {
      if (step === 0 && room < 0) return undefined;
      if (step < 0) from = Math.max(from, room / step);
      if (step > 0) to = Math.min(to, room / step);
    }
    return from > to ? undefined : [x0 + spanX * from, y0 + spanY * from, x0 + spanX * to, y0 + spanY * to];
  }

  private box(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    visit: (column: number, row: number) => void,
  ): void {
    const { originX, originY, left, top, right, bottom } = this.surface;
    const fromX = Math.max(left - originX, Math.floor(x0) - 1);
    const toX = Math.min(right - originX - 1, Math.ceil(x1) + 1);
    const fromY = Math.max(top - originY, Math.floor(y0) - 1);
    const toY = Math.min(bottom - originY - 1, Math.ceil(y1) + 1);
    for (let row = fromY; row <= toY; row += 1)
      for (let column = fromX; column <= toX; column += 1) visit(column, row);
  }

  private around(
    x: number,
    y: number,
    radius: number,
    visit: (column: number, row: number, distance: number) => void,
  ): void {
    this.box(x - radius, y - radius, x + radius, y + radius, (column, row) =>
      visit(column, row, Math.hypot(column - x, row - y)),
    );
  }

  private offset(x: number, y: number): number {
    const { originX, originY, left, top, right, bottom, stride } = this.surface;
    const column = originX + x;
    const row = originY + y;
    if (column < left || column >= right || row < top || row >= bottom) return -1;
    return (row * stride + column) * 4;
  }

  private blend(x: number, y: number, color: Rgb, alpha: number): void {
    if (!(alpha > 0)) return;
    const index = this.offset(x, y);
    if (index < 0) return;
    const { pixels } = this.surface;
    const under = (pixels[index + 3] ?? 0) / 255;
    if (alpha >= 1 || under === 0) {
      pixels[index] = color[0];
      pixels[index + 1] = color[1];
      pixels[index + 2] = color[2];
      pixels[index + 3] = Math.min(1, alpha) * 255;
      return;
    }
    const total = alpha + under * (1 - alpha);
    const keep = (under * (1 - alpha)) / total;
    const take = alpha / total;
    pixels[index] = color[0] * take + (pixels[index] ?? 0) * keep;
    pixels[index + 1] = color[1] * take + (pixels[index + 1] ?? 0) * keep;
    pixels[index + 2] = color[2] * take + (pixels[index + 2] ?? 0) * keep;
    pixels[index + 3] = total * 255;
  }
}

const neighbours: readonly Point[] = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

function contains(points: readonly Point[], x: number, y: number): boolean {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index, index += 1) {
    const [ax, ay] = points[index] ?? [0, 0];
    const [bx, by] = points[previous] ?? [0, 0];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
