import { type Canvas, type Color, hash, noise, rgb, wave } from '@flightdeck/sdk';
import {
  amount,
  bunting,
  drift,
  fireworks,
  keepClear,
  lights,
  mound,
  settle,
  type Stage,
  twinkle,
} from './effects.ts';
import { type Art, stamp } from './kit.ts';
import { type Look, type Moment, showcase } from './look.ts';

const snowWhite = '#dfe9f5';
const gold = '#e9b949';
const darkGold = '#a87a26';

const flicker = (t: number, seed: number) => noise(t * 5, seed * 7.3);

function snowfall(canvas: Canvas, stage: Stage, calm: number, seed: number): void {
  drift(
    canvas,
    stage.t,
    { count: amount(stage, calm), seed, speed: [5, 11], sway: 2.5, wind: 1.2 },
    (x, y, index) => canvas.dot(x, y, snowWhite, { alpha: 0.55 + 0.45 * hash(index, seed) }),
  );
}

const tree: Art = (pen) => {
  pen.oval(24, 45, 22, 2.6, snowWhite);
  pen.box(21, 37, 6, 7, '#8a5527');
  pen.poly(
    [
      [24, 19],
      [5, 40],
      [43, 40],
    ],
    '#13803a',
  );
  pen.poly(
    [
      [24, 11],
      [9, 30],
      [39, 30],
    ],
    '#1a9a47',
  );
  pen.poly(
    [
      [24, 4],
      [14, 20],
      [34, 20],
    ],
    '#24b658',
  );
  pen.line(10, 30, 16, 30, snowWhite, 1.2).line(30, 20, 34, 20, snowWhite, 1.2);
  pen.line(27, 40, 36, 40, snowWhite, 1.2);
  pen.box(1, 37, 9, 8, '#e2453a').box(5, 37, 2, 8, '#ffe08a').box(1, 40, 9, 1.5, '#ffe08a');
  pen.box(38, 39, 8, 6, '#3f8cff').box(41, 39, 2, 6, snowWhite);
  pen.star(24, 5.5, 5.5, 2.4, 5, '#ffd84a');
};

const baubles: readonly (readonly [number, number, Color])[] = [
  [21, 14, '#ff4a3a'],
  [28, 17, '#ffd84a'],
  [17, 24, '#5ab8ff'],
  [25, 25, '#ff4a3a'],
  [32, 27, '#ffffff'],
  [12, 35, '#ffd84a'],
  [20, 34, '#ffffff'],
  [28, 36, '#5ab8ff'],
  [36, 36, '#ff4a3a'],
];

function trimmedTree(canvas: Canvas, x: number, y: number, scale: number, t: number): void {
  const pen = stamp(canvas, tree, x, y, scale);
  baubles.forEach(([across, down, color], index) =>
    pen.disc(across, down, 1.1, color, 0.5 + 0.5 * wave(t, 2.4 + (index % 3), index / 9)),
  );
  pen.glow(24, 5.5, 7, '#ffd84a', 0.25 + 0.2 * wave(t, 3));
}

export const christmas: Look = {
  palette: { accent: rgb('#ff5a4d'), second: rgb('#4ddb7a') },
  hero: (canvas, x, y, scale, { t }) => trimmedTree(canvas, x, y, scale, t),
  background: (canvas, { t }) => {
    mound(canvas, '#b9c9dd', 2, 3, 11);
    trimmedTree(canvas, 98, 34, 0.62, t);
  },
  decorate: (canvas, stage) => {
    snowfall(canvas, stage, 16, 25);
    lights(canvas, stage.t, ['#ff3a2e', '#ffd23a', '#35d06a', '#4aa8ff']);
    keepClear(canvas, stage.content);
    settle(canvas, stage.content, snowWhite, 3);
  },
};

const branchTop = 21;
const reaches = [5, 10, 15, 20] as const;

const menorah: Art = (pen) => {
  pen.box(14, 44, 20, 3, gold).box(19, 42, 10, 2, darkGold);
  pen.box(23, 15, 2, 28, gold);
  for (const reach of reaches) {
    pen.arc(24, branchTop, reach, 0.25, 0.75, gold, 1.7);
    pen.box(22.5 - reach, branchTop - 2, 3, 2, darkGold).box(22.5 + reach, branchTop - 2, 3, 2, darkGold);
  }
  pen.box(22.5, 13, 3, 2, darkGold);
};

const candleSlots = [20, 15, 10, 5, -5, -10, -15, -20] as const;

export const candlesLit = ({ index, evening }: Moment) =>
  index === showcase ? 8 : Math.min(8, index + (evening ? 1 : 0));

function hanukkiah(canvas: Canvas, x: number, y: number, scale: number, t: number, lit: number): void {
  const pen = stamp(canvas, menorah, x, y, scale);
  const candle = (across: number, top: number, color: Color, seed: number) => {
    pen.box(across - 1, top, 2, branchTop - 2 - top, color);
    if (lit > 0) pen.flame(across, top - 0.5, 1.5, flicker(t, seed));
  };
  candle(24, 5, '#f4f6ff', 9);
  candleSlots
    .slice(0, lit)
    .forEach((reach, slot) => candle(24 + reach, 11, slot % 2 === 0 ? '#6fb6ff' : '#f4f6ff', slot));
}

export const hanukkah: Look = {
  palette: { accent: rgb('#6fb6ff'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale, { t }, moment) => hanukkiah(canvas, x, y, scale, t, candlesLit(moment)),
  background: (canvas, { t }, moment) => {
    hanukkiah(canvas, 97, 33, 0.62, t, candlesLit(moment));
    const pen = stamp(canvas, starOfDavid, 2, 44, 0.4);
    pen.glow(24, 24, 20, '#6fb6ff', 0.08);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 14),
      seed: 8,
      colors: ['#6fb6ff', '#ffffff', '#ffd76a'],
      area: [0, 0, 128, 40],
    });
    keepClear(canvas, stage.content);
  },
};

const starOfDavid: Art = (pen) => {
  const up = [
    [24, 4],
    [41.3, 34],
    [6.7, 34],
  ] as const;
  const down = [
    [24, 44],
    [6.7, 14],
    [41.3, 14],
  ] as const;
  for (const corners of [up, down]) {
    corners.forEach(([fromX, fromY], index) => {
      const [toX, toY] = corners[(index + 1) % 3] ?? corners[0];
      pen.line(fromX, fromY, toX, toY, '#6fb6ff', 2.4);
    });
  }
};

const candleOrder = [3, 0, 1, 2, 4, 5, 6] as const;
const candleColors = ['#e2382e', '#e2382e', '#e2382e', '#34343f', '#2fae4e', '#2fae4e', '#2fae4e'] as const;

const kinaraStand: Art = (pen) => {
  pen.poly(
    [
      [4, 45],
      [9, 38],
      [39, 38],
      [44, 45],
    ],
    '#9a6a3a',
  );
  pen.box(6, 36, 36, 3, '#6d4622');
  candleColors.forEach((color, slot) => {
    const across = 9 + slot * 5;
    if (slot === 3) pen.box(across - 2, 16.5, 4, 20, '#8d8d9c');
    pen.box(across - 1.5, 17, 3, 19, color);
  });
};

function kinara(canvas: Canvas, x: number, y: number, scale: number, t: number, lit: number): void {
  const pen = stamp(canvas, kinaraStand, x, y, scale);
  candleOrder.slice(0, lit).forEach((slot) => pen.flame(9 + slot * 5, 16.5, 1.6, flicker(t, slot)));
}

const kwanzaaLit = ({ index }: Moment) => (index === showcase ? 7 : Math.min(7, index + 1));

export const kwanzaa: Look = {
  palette: { accent: rgb('#ff5a4d'), second: rgb('#4ddb7a') },
  hero: (canvas, x, y, scale, { t }, moment) => kinara(canvas, x, y, scale, t, kwanzaaLit(moment)),
  background: (canvas, { t }, moment) => {
    kinara(canvas, 97, 34, 0.62, t, kwanzaaLit(moment));
    for (let x = 0; x < 128; x += 1) {
      const band = Math.floor(x / 6) % 3;
      canvas.rect(x, 62, 1, 2, ['#c22a22', '#3a3a44', '#1f8a3a'][band] ?? 'black');
    }
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 10),
      seed: 4,
      colors: ['#ffd76a', '#ff8a5a'],
      area: [0, 0, 128, 30],
    });
    keepClear(canvas, stage.content);
  },
};

const midnight: Art = (pen) => {
  pen.disc(24, 26, 17, '#141a33');
  pen.arc(24, 26, 17, 0, 1, '#ffd76a', 2);
  for (let hour = 0; hour < 12; hour += 1) {
    const angle = (hour / 12) * Math.PI * 2;
    const [across, down] = [Math.sin(angle), -Math.cos(angle)];
    pen.line(
      24 + across * 12.5,
      26 + down * 12.5,
      24 + across * 14.5,
      26 + down * 14.5,
      hour % 3 === 0 ? '#ffffff' : '#8f96ad',
      hour % 3 === 0 ? 1.6 : 1,
    );
  }
  pen.line(24, 26, 24, 15, '#ffffff', 2).line(24, 26, 24, 12.5, '#ffd76a', 1.2);
  pen.disc(24, 26, 1.6, '#ffd76a');
};

const festive = ['#ffd76a', '#ff6fb0', '#6fd0ff', '#c9a2ff', '#7dffb0'] as const;

function confetti(canvas: Canvas, stage: Stage, calm: number, colors: readonly Color[], seed: number): void {
  drift(canvas, stage.t, { count: amount(stage, calm), seed, speed: [7, 14], sway: 4 }, (x, y, index) => {
    const color = colors[index % colors.length] ?? 'white';
    const flat = wave(stage.t, 0.9 + hash(index, seed), hash(index, seed, 9)) > 0.5;
    canvas.rect(x, y, flat ? 2 : 1, flat ? 1 : 2, color, { alpha: 0.9 });
  });
}

export const newYear: Look = {
  palette: { accent: rgb('#ffd76a'), second: rgb('#c9a2ff') },
  hero: (canvas, x, y, scale, stage) => {
    stamp(canvas, midnight, x, y, scale);
    fireworks(canvas.region(x, y, 48 * scale, 48 * scale), stage.t, {
      seed: 5,
      colors: festive,
      count: 2,
      radius: 8 * scale,
      area: [6 * scale, 4 * scale, 42 * scale, 14 * scale],
    });
  },
  background: (canvas) => {
    bunting(canvas, festive);
  },
  decorate: (canvas, stage) => {
    fireworks(canvas, stage.t, { seed: 31, colors: festive, count: amount(stage, 3) });
    if (stage.level > 0) confetti(canvas, stage, 10, festive, 12);
    keepClear(canvas, stage.content);
  },
};
