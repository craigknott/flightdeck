import { type Bitmap, Canvas, type Color, type DrawOptions, type Point } from '@flightdeck/sdk';

export const artSize = 48;

export type Art = (pen: Pen) => void;

const turn = Math.PI * 2;

export class Pen {
  readonly canvas: Canvas;
  readonly scale: number;
  private readonly left: number;
  private readonly top: number;

  constructor(canvas: Canvas, left = 0, top = 0, scale = 1) {
    this.canvas = canvas;
    this.left = left;
    this.top = top;
    this.scale = scale;
  }

  at(x: number, y: number, scale = 1): Pen {
    return new Pen(this.canvas, this.x(x), this.y(y), this.scale * scale);
  }

  x(value: number): number {
    return this.left + value * this.scale;
  }

  y(value: number): number {
    return this.top + value * this.scale;
  }

  disc(x: number, y: number, radius: number, color: Color, alpha = 1): this {
    this.canvas.circle(this.x(x), this.y(y), radius * this.scale, color, { alpha });
    return this;
  }

  oval(x: number, y: number, across: number, down: number, color: Color, alpha = 1, tilt = 0): this {
    const [cos, sin] = [Math.cos((tilt * Math.PI) / 180), Math.sin((tilt * Math.PI) / 180)];
    const points = Array.from({ length: 24 }, (_, index): Point => {
      const angle = (index / 24) * turn;
      const [wide, high] = [Math.cos(angle) * across, Math.sin(angle) * down];
      return [x + wide * cos - high * sin, y + wide * sin + high * cos];
    });
    return this.poly(points, color, alpha);
  }

  poly(points: readonly Point[], color: Color, alpha = 1): this {
    this.canvas.polygon(
      points.map(([x, y]): Point => [this.x(x), this.y(y)]),
      color,
      { alpha },
    );
    return this;
  }

  box(x: number, y: number, width: number, height: number, color: Color, alpha = 1): this {
    const [left, top] = [this.x(x) - 0.5, this.y(y) - 0.5];
    const [right, bottom] = [this.x(x + width) - 0.5, this.y(y + height) - 0.5];
    this.canvas.polygon(
      [
        [left, top],
        [right, top],
        [right, bottom],
        [left, bottom],
      ],
      color,
      { alpha },
    );
    return this;
  }

  line(x0: number, y0: number, x1: number, y1: number, color: Color, width = 1, alpha = 1): this {
    this.canvas.line(this.x(x0), this.y(y0), this.x(x1), this.y(y1), color, {
      width: Math.max(1, width * this.scale),
      alpha,
    });
    return this;
  }

  arc(
    x: number,
    y: number,
    radius: number,
    from: number,
    to: number,
    color: Color,
    width = 1,
    alpha = 1,
  ): this {
    this.canvas.arc(this.x(x), this.y(y), radius * this.scale, from, to, color, {
      width: Math.max(1, width * this.scale),
      alpha,
    });
    return this;
  }

  glow(x: number, y: number, radius: number, color: Color, alpha = 1): this {
    this.canvas.glow(this.x(x), this.y(y), Math.max(1.5, radius * this.scale), color, { alpha });
    return this;
  }

  dot(x: number, y: number, color: Color, alpha = 1): this {
    this.canvas.dot(this.x(x), this.y(y), color, { alpha });
    return this;
  }

  star(
    x: number,
    y: number,
    outer: number,
    inner: number,
    points: number,
    color: Color,
    tilt = 0,
    alpha = 1,
  ): this {
    const corners = Array.from({ length: points * 2 }, (_, index): Point => {
      const angle = (index / (points * 2)) * turn + (tilt * Math.PI) / 180;
      const reach = index % 2 === 0 ? outer : inner;
      return [x + Math.sin(angle) * reach, y - Math.cos(angle) * reach];
    });
    return this.poly(corners, color, alpha);
  }

  heart(x: number, y: number, size: number, color: Color, alpha = 1): this {
    const outline = Array.from({ length: 32 }, (_, index): Point => {
      const angle = (index / 32) * turn;
      const across = 16 * Math.sin(angle) ** 3;
      const down =
        13 * Math.cos(angle) - 5 * Math.cos(2 * angle) - 2 * Math.cos(3 * angle) - Math.cos(4 * angle);
      return [x + (across / 32) * size, y - ((down + 2.5) / 32) * size];
    });
    return this.poly(outline, color, alpha);
  }

  flame(x: number, y: number, size: number, flicker: number): this {
    const lean = (flicker - 0.5) * size * 0.5;
    const tall = size * (1.5 + flicker * 0.5);
    this.glow(x, y - tall * 0.6, size * 3.2, '#ff9a20', 0.3 + flicker * 0.12);
    this.poly(
      [
        [x - size * 0.75, y - size * 0.5],
        [x + lean, y - tall * 1.25],
        [x + size * 0.75, y - size * 0.5],
        [x, y + size * 0.2],
      ],
      '#ff9c1c',
    );
    return this.oval(x + lean * 0.3, y - tall * 0.42, size * 0.38, tall * 0.4, '#fff2a8');
  }
}

const stamps = new WeakMap<Art, Map<number, Bitmap>>();

function printOf(art: Art, scale: number): Bitmap {
  const sizes = stamps.get(art) ?? new Map<number, Bitmap>();
  stamps.set(art, sizes);
  const known = sizes.get(scale);
  if (known) return known;
  const edge = Math.ceil(artSize * scale);
  const sheet = new Canvas(edge, edge);
  art(new Pen(sheet, 0, 0, scale));
  sizes.set(scale, sheet.bitmap);
  return sheet.bitmap;
}

export function stamp(
  canvas: Canvas,
  art: Art,
  x: number,
  y: number,
  scale = 1,
  options: DrawOptions = {},
): Pen {
  canvas.draw(printOf(art, scale), x, y, options);
  return new Pen(canvas, Math.round(x), Math.round(y), scale);
}
