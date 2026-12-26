import { type Canvas, type Color, dim, icons, mix, type Point, sprite } from '@flightdeck/sdk';
import type { Note, Shape } from './model.ts';

export const smallPlane = sprite([
  '...#.....',
  '...##....',
  '#..###...',
  '#########',
  '#..###...',
  '...##....',
  '...#.....',
]);

const shield = sprite(['#######', '#######', '##.#.##', '#######', '.#####.', '..###..', '...#...']);
const diamond = sprite(['...#...', '..###..', '.#####.', '#######', '.#####.', '..###..', '...#...']);

export const noteIcons = {
  emergency: icons.alert,
  highlight: icons.star,
  military: shield,
  large: diamond,
  low: icons.down,
} as const satisfies Record<Note, unknown>;

const rising = sprite(['..#..', '.###.', '#####']);
const sinking = sprite(['#####', '.###.', '..#..']);

const steps: readonly Point[] = [
  [0, -1],
  [1, -1],
  [1, 0],
  [1, 1],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [-1, -1],
];

const outlines: Readonly<Record<Exclude<Shape, 'helicopter'>, readonly Point[]>> = {
  jet: [
    [0, -11],
    [1.6, -8],
    [1.6, -2.5],
    [11, 4],
    [11, 6],
    [1.6, 3.5],
    [1.2, 8],
    [4.6, 10.4],
    [4.6, 11.6],
    [0, 10.4],
  ],
  light: [
    [0, -9.5],
    [1.6, -7.5],
    [1.6, -4.5],
    [11, -4.5],
    [11, -1.2],
    [1.6, -1.2],
    [1, 7],
    [4.2, 7.6],
    [4.2, 9.8],
    [0, 9.4],
  ],
};

const turned = ([x, y]: Point, degrees: number): Point => {
  const angle = (degrees * Math.PI) / 180;
  return [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
};

export function pointer(canvas: Canvas, x: number, y: number, degrees: number, color: Color): void {
  const index = Math.round((((degrees % 360) + 360) % 360) / 45) % 8;
  const [across, down] = steps[index] ?? [0, -1];
  const [tipX, tipY] = [x + across * 3, y + down * 3];
  const reach = index % 2 === 0 ? 2 : 3;
  canvas.line(x - across * 3, y - down * 3, tipX, tipY, color);
  for (const side of [index + 7, index + 1]) {
    const [backX, backY] = steps[side % 8] ?? [0, -1];
    canvas.line(tipX, tipY, tipX - backX * reach, tipY - backY * reach, color);
  }
}

export function climbMark(canvas: Canvas, x: number, y: number, feetPerMinute: number): number {
  if (Math.abs(feetPerMinute) < 250) return 0;
  canvas.draw(feetPerMinute > 0 ? rising : sinking, x, y, { tint: feetPerMinute > 0 ? 'green' : 'amber' });
  return 7;
}

export function tailFin(canvas: Canvas, x: number, y: number, color: Color): void {
  canvas.polygon(
    [
      [x + 1.5, y + 17.5],
      [x + 12, y - 0.5],
      [x + 18.5, y - 0.5],
      [x + 20.5, y + 17.5],
    ],
    color,
  );
  canvas.polygon(
    [
      [x + 8, y + 17.5],
      [x + 15, y + 4.5],
      [x + 17.5, y + 4.5],
      [x + 12, y + 17.5],
    ],
    mix(color, 'white', 0.55),
  );
  canvas.rect(x, y + 18, 22, 3, dim(color, 0.5));
}

function rotor(canvas: Canvas, x: number, y: number, t: number, color: Color): void {
  for (const blade of [0, 90]) {
    const [across, down] = turned([0, 9], blade + t * 100);
    canvas.line(x - across, y - down, x + across, y + down, color, { alpha: 0.7 });
  }
}

export function silhouette(
  canvas: Canvas,
  shape: Shape,
  x: number,
  y: number,
  degrees: number,
  color: Color,
  t: number,
): void {
  if (shape === 'helicopter') {
    const [tailX, tailY] = turned([0, 10], degrees);
    canvas.line(x, y, x + tailX, y + tailY, color, { width: 2 });
    canvas.circle(x, y, 3.5, color);
    rotor(canvas, x, y, t, dim(color, 0.8));
    return;
  }
  const half = outlines[shape];
  const whole = [...half, ...half.toReversed().map(([across, down]): Point => [-across, down])];
  canvas.polygon(
    whole.map((point): Point => {
      const [across, down] = turned(point, degrees);
      return [x + across, y + down];
    }),
    color,
  );
}
