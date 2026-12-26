import {
  type Canvas,
  clamp,
  type Color,
  ease,
  hash,
  lerp,
  type Mask,
  noise,
  type SceneTime,
  wave,
} from '@flightdeck/sdk';

export type Level = 0 | 1 | 2;

export interface Stage extends SceneTime {
  readonly level: Level;
}

export interface Front extends Stage {
  readonly content: Mask;
}

const share = [0.5, 1, 1.8] as const;

export const amount = (stage: Stage, calm: number) => Math.round(calm * share[stage.level]);

const turn = Math.PI * 2;
const wrap = (value: number, size: number) => ((value % size) + size) % size;

export interface DriftOptions {
  readonly count: number;
  readonly seed: number;
  readonly speed: readonly [slow: number, fast: number];
  readonly sway?: number;
  readonly wind?: number;
  readonly rise?: boolean;
  readonly margin?: number;
}

export function drift(
  canvas: Canvas,
  t: number,
  { count, seed, speed, sway = 0, wind = 0, rise = false, margin = 6 }: DriftOptions,
  draw: (x: number, y: number, index: number) => void,
): void {
  const [wide, tall] = [canvas.width + margin * 2, canvas.height + margin * 2];
  for (let index = 0; index < count; index += 1) {
    const rate = lerp(speed[0], speed[1], hash(index, seed, 1));
    const travelled = t * rate + hash(index, seed, 2) * tall;
    const pass = Math.floor(travelled / tall);
    const down = wrap(travelled, tall) - margin;
    const swing = Math.sin(t * (0.5 + hash(index, seed, 3)) + index) * sway;
    const across = wrap(hash(index, seed, pass + 7) * wide + wind * t + swing, wide) - margin;
    draw(across, rise ? canvas.height - 1 - down : down, index);
  }
}

export interface FireworkOptions {
  readonly seed: number;
  readonly colors: readonly Color[];
  readonly count: number;
  readonly every?: number;
  readonly radius?: number;
  readonly area?: readonly [left: number, top: number, right: number, bottom: number];
}

export function fireworks(
  canvas: Canvas,
  t: number,
  { seed, colors, count, every = 3.4, radius = 10, area = [8, 6, 120, 30] }: FireworkOptions,
): void {
  const [left, top, right, bottom] = area;
  for (let slot = 0; slot < count; slot += 1) {
    const clock = t / (every * (0.85 + 0.4 * hash(slot, seed))) + hash(slot, seed, 1);
    const round = Math.floor(clock);
    const part = clock - round;
    const x = lerp(left, right, hash(slot, round, seed, 2));
    const y = lerp(top, bottom, hash(slot, round, seed, 3));
    const color = colors[Math.floor(hash(slot, round, seed, 4) * colors.length)] ?? 'white';
    if (part < 0.16) {
      const climb = ease.out(part / 0.16);
      canvas.dot(x, lerp(canvas.height, y, climb), color, { alpha: 0.75 });
      canvas.dot(x, lerp(canvas.height, y, climb) + 2, color, { alpha: 0.3 });
      continue;
    }
    const life = (part - 0.16) / 0.84;
    if (life > 0.8) continue;
    const reach = radius * (0.7 + 0.5 * hash(slot, round, seed, 5)) * ease.out(life * 1.7);
    const fade = clamp(1 - (life / 0.8) ** 2);
    const sparks = 12;
    for (let spark = 0; spark < sparks; spark += 1) {
      const angle = (spark / sparks) * turn + hash(slot, round, seed, 6);
      const far = reach * (0.82 + 0.18 * hash(spark, round, slot));
      const droop = life * life * 5;
      canvas.dot(x + Math.cos(angle) * far, y + Math.sin(angle) * far + droop, color, { alpha: fade });
      canvas.dot(x + Math.cos(angle) * far * 0.55, y + Math.sin(angle) * far * 0.55 + droop, color, {
        alpha: fade * 0.45,
      });
    }
  }
}

export function lights(canvas: Canvas, t: number, colors: readonly Color[], gap = 8): void {
  const { width, height } = canvas;
  const bulb = (x: number, y: number, wide: number, tall: number, index: number) => {
    const color = colors[index % colors.length] ?? 'white';
    const glow = 0.4 + 0.6 * wave(t, 2.6 + 1.8 * hash(index, 3), hash(index, 5));
    canvas.rect(x, y, wide, tall, color, { alpha: glow });
  };
  let index = 0;
  for (let x = 3; x < width - 3; x += gap) bulb(x, 0, 2, 1, index++);
  for (let y = 5; y < height - 3; y += gap) bulb(width - 1, y, 1, 2, index++);
  for (let x = width - 5; x > 2; x -= gap) bulb(x, height - 1, 2, 1, index++);
  for (let y = height - 7; y > 2; y -= gap) bulb(0, y, 1, 2, index++);
}

export interface TwinkleOptions {
  readonly count: number;
  readonly seed: number;
  readonly colors: readonly Color[];
  readonly area?: readonly [left: number, top: number, right: number, bottom: number];
  readonly slow?: number;
}

export function twinkle(
  canvas: Canvas,
  t: number,
  { count, seed, colors, area = [0, 0, canvas.width, canvas.height], slow = 3 }: TwinkleOptions,
): void {
  const [left, top, right, bottom] = area;
  for (let index = 0; index < count; index += 1) {
    const x = Math.floor(lerp(left, right, hash(index, seed, 1)));
    const y = Math.floor(lerp(top, bottom, hash(index, seed, 2)));
    const shine = wave(t, slow * (0.7 + hash(index, seed, 3)), hash(index, seed, 4)) ** 2;
    canvas.pixel(x, y, colors[index % colors.length] ?? 'white', { alpha: 0.25 + 0.75 * shine });
  }
}

export function bunting(canvas: Canvas, colors: readonly Color[], wide = 9, drop = 6): void {
  const sag = (x: number) => 2.5 * Math.sin((x / canvas.width) * Math.PI);
  for (let x = 0; x < canvas.width; x += 1) canvas.pixel(x, Math.round(sag(x)), '#8a8f9c', { alpha: 0.7 });
  for (let index = 0; index * wide < canvas.width; index += 1) {
    const left = index * wide + 1;
    const top = sag(left + wide / 2) + 0.5;
    canvas.polygon(
      [
        [left, top],
        [left + wide - 2, top],
        [left + (wide - 2) / 2, top + drop],
      ],
      colors[index % colors.length] ?? 'white',
    );
  }
}

export function mound(canvas: Canvas, color: Color, base: number, swell: number, seed: number): void {
  for (let x = 0; x < canvas.width; x += 1) {
    const tall = Math.round(base + swell * noise(x * 0.07, seed));
    canvas.rect(x, canvas.height - tall, 1, tall, color);
  }
}

const near = (content: Mask, x: number, y: number, reach: number) => {
  for (let down = -reach; down <= reach; down += 1)
    for (let across = -reach; across <= reach; across += 1)
      if (content.has(x + across, y + down)) return true;
  return false;
};

export function keepClear(canvas: Canvas, content: Mask, reach = 1): void {
  for (let y = 0; y < canvas.height; y += 1) {
    for (let x = 0; x < canvas.width; x += 1) {
      if (canvas.at(x, y)[3] > 0 && near(content, x, y, reach)) canvas.region(x, y, 1, 1).clear();
    }
  }
}

const widestCap = 7;

export function settle(canvas: Canvas, content: Mask, color: Color, seed: number): void {
  for (let y = 2; y < canvas.height; y += 1) {
    let start = -1;
    for (let x = 0; x <= canvas.width; x += 1) {
      const ledge = content.has(x, y) && !content.has(x, y - 1) && !content.has(x, y - 2);
      if (ledge && start < 0) start = x;
      if (ledge || start < 0) continue;
      const length = x - start;
      if (length >= widestCap) {
        const heap = Math.round(1 + hash(start, y, seed) * (length - 4) * 0.4);
        canvas.rect(start + 1, y - 1, length - 2, 1, color);
        canvas.rect(start + 2 + heap, y - 2, Math.max(0, length - 5 - heap), 1, color, { alpha: 0.9 });
      }
      start = -1;
    }
  }
}
