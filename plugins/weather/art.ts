import {
  type Bitmap,
  type Canvas,
  clamp,
  type Color,
  hash,
  mix,
  sprite,
  wave,
  type WeatherLook,
} from '@flightdeck/sdk';
import type { Sky } from './feed.ts';

const tones = {
  sun: '#ffd23c',
  sunEdge: '#ff9d1e',
  cloud: '#d4dae4',
  cloudShade: '#8c96a8',
  storm: '#8a93a3',
  stormShade: '#525b6b',
  drop: '#6cc0ff',
  flake: '#f4f8ff',
  bolt: '#ffe84a',
  moon: '#ece6cf',
  moonDark: '#262b36',
  moonSea: '#bdb59c',
  star: '#cfd8ff',
  fog: '#aab3c2',
  wind: '#9fd4ff',
} as const;

export function drawMoon(
  canvas: Canvas,
  x: number,
  y: number,
  radius: number,
  phase: number,
  south: boolean,
): void {
  const turn = Math.cos(phase * Math.PI * 2);
  const waxing = phase < 0.5;
  for (let row = -radius; row <= radius; row += 1) {
    for (let column = -radius; column <= radius; column += 1) {
      const cover = clamp(radius + 0.5 - Math.hypot(column, row));
      if (cover <= 0) continue;
      const across = (south ? -column : column) / radius;
      const edge = turn * Math.sqrt(Math.max(0, 1 - (row / radius) ** 2));
      const lit = clamp((waxing ? across - edge : -edge - across) * radius + 0.5);
      const sea = hash(Math.round(column / 2.4), Math.round(row / 2.4), 7) > 0.74;
      const bright = sea ? tones.moonSea : tones.moon;
      canvas.pixel(x + column, y + row, mix(tones.moonDark, bright, lit), { alpha: cover });
    }
  }
}

function drawSun(canvas: Canvas, x: number, y: number, radius: number, t: number): void {
  canvas.glow(x, y, radius + 7, tones.sunEdge, { alpha: 0.3 });
  for (let ray = 0; ray < 8; ray += 1) {
    const angle = (ray / 8) * Math.PI * 2 + t * 0.12;
    const [across, down] = [Math.cos(angle), Math.sin(angle)];
    const reach = radius + 5.5 + wave(t, 4, ray / 8) * 1.5;
    canvas.line(
      x + across * (radius + 2.5),
      y + down * (radius + 2.5),
      x + across * reach,
      y + down * reach,
      tones.sunEdge,
      { width: 1.4 },
    );
  }
  canvas.circle(x, y, radius, tones.sunEdge);
  canvas.circle(x, y, radius - 1.2, tones.sun);
}

function drawCloud(canvas: Canvas, x: number, y: number, size: number, dark = false): void {
  const [top, shade] = dark ? [tones.storm, tones.stormShade] : [tones.cloud, tones.cloudShade];
  const lumps = [
    [7, 9.5, 4.5],
    [15, 6.5, 6.5],
    [23, 9, 5],
  ] as const;
  for (const [across, down, radius] of lumps)
    canvas.circle(x + across * size, y + (down + 1) * size, radius * size, shade);
  canvas.pill(x + 3 * size, y + 10 * size, Math.round(25 * size), Math.round(5 * size), shade);
  for (const [across, down, radius] of lumps)
    canvas.circle(x + across * size, y + down * size, radius * size - 0.6, top);
  canvas.rect(x + 5 * size, y + 9 * size, 21 * size, 4 * size, top);
}

function drawStars(canvas: Canvas, t: number, spots: readonly (readonly [number, number])[]): void {
  spots.forEach(([x, y], index) =>
    canvas.pixel(x, y, tones.star, { alpha: 0.35 + 0.65 * wave(t, 3 + (index % 3), index / spots.length) }),
  );
}

function drawDrops(canvas: Canvas, t: number, count: number, top: number): void {
  const room = canvas.height - top;
  for (let drop = 0; drop < count; drop += 1) {
    const x = 11 + (drop * 34) / count + hash(drop, 1) * 3;
    const fall = (t * (12 + hash(drop, 2) * 5) + hash(drop, 3) * room) % room;
    const fade = 1 - (fall / room) ** 3;
    canvas.line(x, top + fall, x - 1.4, top + fall + 3.6, tones.drop, { width: 1.5, alpha: fade });
  }
}

function drawFlakes(canvas: Canvas, t: number, count: number, top: number): void {
  const room = canvas.height - top;
  for (let flake = 0; flake < count; flake += 1) {
    const fall = (t * (3 + hash(flake, 4) * 2) + hash(flake, 5) * room) % room;
    const sway = Math.sin(t * 0.9 + flake * 1.7) * 1.6;
    const x = 9 + (flake * 36) / count + sway;
    const alpha = 1 - (fall / room) ** 4;
    canvas.circle(x, top + fall, flake % 3 === 0 ? 1.1 : 0.6, tones.flake, { alpha });
  }
}

function drawBolt(canvas: Canvas, x: number, y: number, t: number): void {
  const beat = t % 3.4;
  const flash = beat < 0.14 || (beat > 0.3 && beat < 0.44);
  if (flash) canvas.glow(x + 5, y + 9, 13, tones.bolt, { alpha: 0.3 });
  canvas.polygon(
    [
      [x + 6, y],
      [x, y + 10],
      [x + 4.5, y + 10],
      [x + 2, y + 19],
      [x + 11.5, y + 7],
      [x + 6.5, y + 7],
      [x + 10, y],
    ],
    flash ? '#ffffff' : tones.bolt,
  );
}

function drawFog(canvas: Canvas, t: number): void {
  const bands = [
    [10, 4, 30],
    [3, 11, 44],
    [12, 18, 36],
    [2, 25, 40],
    [14, 32, 28],
  ] as const;
  bands.forEach(([x, y, width], index) => {
    const drift = Math.sin(t / 2.6 + index * 1.3) * 3;
    canvas.pill(x + drift, y, width, 3, tones.fog, { alpha: 0.4 + 0.45 * wave(t, 7, index / 5) });
  });
}

function drawGust(canvas: Canvas, y: number, length: number, curl: number, t: number, lane: number): void {
  const reach = length + Math.sin(t * 0.8 + lane * 2.1) * 3;
  const start = 4 + lane * 4;
  canvas.line(start, y, start + reach, y, tones.wind, { width: 1.8 });
  canvas.arc(start + reach, y - curl, curl, 0, 0.56, tones.wind, { width: 1.8 });
  const dash = (t * 14 + lane * 11) % (reach + 8);
  canvas.line(start + dash - 5, y + 4, start + dash, y + 4, tones.wind, { width: 1, alpha: 0.45 });
}

type Painter = (canvas: Canvas, t: number, moon: number, south: boolean) => void;

const drift = (t: number, pace: number) => Math.sin(t / pace) * 1.4;

const painters: Readonly<Record<WeatherLook, Painter>> = {
  sun: (canvas, t) => drawSun(canvas, 26, 18, 10, t),
  moon: (canvas, t, moon, south) => {
    drawStars(canvas, t, [
      [5, 6],
      [45, 4],
      [49, 24],
      [8, 29],
      [40, 33],
      [3, 17],
      [16, 2],
    ]);
    drawMoon(canvas, 26, 18, 12, moon, south);
  },
  'partly-day': (canvas, t) => {
    drawSun(canvas, 35, 12, 7, t);
    drawCloud(canvas, 3 + drift(t, 3), 14, 1.3);
  },
  'partly-night': (canvas, t, moon, south) => {
    drawStars(canvas, t, [
      [6, 5],
      [18, 9],
      [49, 26],
      [47, 3],
    ]);
    drawMoon(canvas, 35, 11, 8, moon, south);
    drawCloud(canvas, 3 + drift(t, 3), 14, 1.3);
  },
  cloud: (canvas, t) => {
    drawCloud(canvas, 17 - drift(t, 3.6), 2, 1.15, true);
    drawCloud(canvas, 3 + drift(t, 3), 12, 1.35);
  },
  fog: drawFog,
  drizzle: (canvas, t) => {
    drawCloud(canvas, 6, 1, 1.35);
    drawDrops(canvas, t * 0.55, 5, 23);
  },
  rain: (canvas, t) => {
    drawCloud(canvas, 6, 1, 1.35, true);
    drawDrops(canvas, t, 11, 23);
  },
  snow: (canvas, t) => {
    drawCloud(canvas, 6, 1, 1.35);
    drawFlakes(canvas, t, 14, 23);
  },
  storm: (canvas, t) => {
    drawCloud(canvas, 6, 0, 1.35, true);
    drawDrops(canvas, t, 6, 23);
    drawBolt(canvas, 20, 17, t);
  },
  wind: (canvas, t) => {
    drawGust(canvas, 9, 28, 4, t, 0);
    drawGust(canvas, 20, 34, 5, t, 1);
    drawGust(canvas, 30, 22, 3.5, t, 2);
  },
};

export function drawLook(canvas: Canvas, look: WeatherLook, t: number, moon: number, south: boolean): void {
  painters[look](canvas, t, moon, south);
}

const canopy = { x: 19, y: 19, radius: 15 };
const canopyTones = ['#ff5a4a', '#ffd6c8'] as const;

function drawCanopy(canvas: Canvas): void {
  const { x, y, radius } = canopy;
  for (let row = -radius; row <= 0; row += 1) {
    const reach = Math.sqrt(radius * radius - row * row);
    for (let column = -radius; column <= radius; column += 1) {
      const cover = clamp(radius + 0.5 - Math.hypot(column, row));
      const scallop = [-10, 0, 10].some((middle) => Math.hypot(column - middle, row - 1.5) < 5.4);
      if (cover <= 0 || scallop) continue;
      const panel = Math.floor(((column / (reach || 1) + 1) / 2) * 4 - 1e-6);
      canvas.pixel(x + column, y + row, canopyTones[panel % 2] ?? canopyTones[0], { alpha: cover });
    }
  }
  canvas.rect(x, y - radius - 2, 1, 2, tones.cloud);
  canvas.rect(x, y - 3, 1, 16, tones.cloud);
  canvas.arc(x - 2.5, y + 13, 2.5, 0.25, 0.75, tones.cloud, { width: 1.2 });
}

function drawSnowman(canvas: Canvas): void {
  canvas.circle(19, 29, 8.5, tones.flake);
  canvas.circle(19, 16, 5.5, tones.flake);
  canvas.rect(14, 8, 11, 2, '#ff5a4a').rect(16, 3, 7, 5, '#ff5a4a');
  canvas.pixel(17, 15, 'black').pixel(21, 15, 'black');
  canvas.rect(19, 17, 4, 1, tones.sunEdge);
  canvas.rect(14, 21, 11, 2, '#3ccf7a').rect(22, 23, 2, 4, '#3ccf7a');
  canvas.pixel(19, 26, 'black').pixel(19, 30, 'black');
}

export function drawUmbrella(canvas: Canvas, t: number, snow: boolean): void {
  const { x, y, radius } = canopy;
  if (snow) drawSnowman(canvas);
  else drawCanopy(canvas);
  for (let drop = 0; drop < 16; drop += 1) {
    const across =
      (hash(drop, 11) * canvas.width + (snow ? Math.sin(t * 0.8 + drop) * 1.5 : 0)) % canvas.width;
    const speed = snow ? 3.5 + hash(drop, 12) * 2 : 13 + hash(drop, 12) * 6;
    const down = (t * speed + hash(drop, 13) * canvas.height) % canvas.height;
    const roof =
      Math.abs(across - x) < radius ? y - Math.sqrt(radius ** 2 - (across - x) ** 2) : canvas.height;
    if (snow) {
      const body = Math.hypot(across - 19, down - 29) < 10 || Math.hypot(across - 19, down - 14) < 8;
      if (!body) canvas.dot(across, down, tones.flake, { alpha: 0.9 });
    } else if (down + 3 < roof) {
      canvas.line(across, down, across - 0.8, down + 2.4, tones.drop, { width: 1.2 });
    }
  }
}

const palette: Readonly<Record<string, Color>> = {
  Y: tones.sun,
  O: tones.sunEdge,
  W: tones.cloud,
  G: tones.cloudShade,
  D: tones.storm,
  B: tones.drop,
  F: tones.flake,
  Z: tones.bolt,
  M: tones.fog,
};

export const smallSky: Readonly<Record<Sky, Bitmap>> = {
  clear: sprite(
    [
      '.....O.....',
      '..O.....O..',
      '....YYY....',
      '...YYYYY...',
      'O..YYYYY..O',
      '...YYYYY...',
      '....YYY....',
      '..O.....O..',
      '.....O.....',
    ],
    palette,
  ),
  partly: sprite(
    [
      '......O....',
      '...O.YYY.O.',
      '....YYYYY..',
      '...WWWYYY..',
      '..WWWWWWY.O',
      '.WWWWWWWWW.',
      'WWWWWWWWWWW',
      'GWWWWWWWWWG',
      '.GGGGGGGGG.',
    ],
    palette,
  ),
  cloudy: sprite(
    [
      '...........',
      '....WWW....',
      '...WWWWWW..',
      '.WWWWWWWWW.',
      'WWWWWWWWWWW',
      'WWWWWWWWWWW',
      'GWWWWWWWWWG',
      '.GGGGGGGGG.',
      '...........',
    ],
    palette,
  ),
  fog: sprite(
    [
      '...........',
      '..MMMMMMM..',
      '...........',
      'MMMMMMMMMMM',
      '...........',
      '.MMMMMMMMM.',
      '...........',
      '...MMMMMM..',
      '...........',
    ],
    palette,
  ),
  rain: sprite(
    [
      '....DDD....',
      '...DDDDDD..',
      '.DDDDDDDDD.',
      'DDDDDDDDDDD',
      '.GGGGGGGGG.',
      '...........',
      '..B..B..B..',
      '.B..B..B...',
      '...........',
    ],
    palette,
  ),
  snow: sprite(
    [
      '....WWW....',
      '...WWWWWW..',
      '.WWWWWWWWW.',
      'WWWWWWWWWWW',
      '.GGGGGGGGG.',
      '...........',
      '..F...F..F.',
      '....F...F..',
      '.F....F....',
    ],
    palette,
  ),
  storm: sprite(
    [
      '....DDD....',
      '...DDDDDD..',
      '.DDDDDDDDD.',
      'DDDDDDDDDDD',
      '.GGGGZZGGG.',
      '....ZZ.....',
      '...ZZZZ....',
      '.....ZZ....',
      '....ZZ.....',
    ],
    palette,
  ),
};
