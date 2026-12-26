import { type Color, hash, rgb } from '@flightdeck/sdk';
import { amount, drift, keepClear, mound, twinkle } from './effects.ts';
import { type Art, stamp } from './kit.ts';
import type { Look } from './look.ts';

const blossomArt: Art = (pen) => {
  pen.disc(24, 17, 6, '#ff9ec4');
  pen.disc(17, 23, 6, '#ff9ec4');
  pen.disc(31, 23, 6, '#ff9ec4');
  pen.disc(20, 31, 6, '#ffb8d4');
  pen.disc(28, 31, 6, '#ffb8d4');
  pen.disc(24, 24, 5, '#ffd76a');
};

export const spring: Look = {
  palette: { accent: rgb('#7de2a3'), second: rgb('#ffb8d4') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, blossomArt, x, y, scale);
  },
  background: (canvas) => {
    mound(canvas, '#143022', 2, 2, 3);
  },
  decorate: (canvas, stage) => {
    drift(
      canvas,
      stage.t,
      { count: amount(stage, 6), seed: 101, speed: [3, 6], sway: 2, wind: 0.8 },
      (x, y) => canvas.dot(x, y, '#ffb8d4', { alpha: 0.6 }),
    );
    keepClear(canvas, stage.content);
  },
};

const sunArt: Art = (pen) => {
  pen.star(24, 24, 18, 12, 12, '#ffaa2b');
  pen.disc(24, 24, 10, '#ffd76a');
};

export const summer: Look = {
  palette: { accent: rgb('#ffd76a'), second: rgb('#69d2ff') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, sunArt, x, y, scale);
  },
  background: (canvas) => {
    mound(canvas, '#0e283b', 2, 2, 7);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 6),
      seed: 102,
      colors: ['#ffd76a', '#69d2ff'],
      area: [0, 0, 128, 26],
      slow: 4,
    });
    keepClear(canvas, stage.content);
  },
};

const leafColors: readonly Color[] = ['#ff8f33', '#e05a3a', '#ffd76a'];

const leafArt: Art = (pen) => {
  pen.poly(
    [
      [24, 8],
      [34, 22],
      [28, 34],
      [24, 38],
      [20, 34],
      [14, 22],
    ],
    '#ff7f2a',
  );
  pen.line(24, 12, 24, 44, '#ffd76a', 2);
};

export const autumn: Look = {
  palette: { accent: rgb('#ff9f45'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, leafArt, x, y, scale);
  },
  decorate: (canvas, stage) => {
    drift(
      canvas,
      stage.t,
      { count: amount(stage, 6), seed: 103, speed: [4, 7], sway: 2.5, wind: 1.1 },
      (x, y, index) => {
        canvas.rect(x, y, 2, 1, leafColors[index % leafColors.length] ?? '#ff9f45', { alpha: 0.6 });
      },
    );
    keepClear(canvas, stage.content);
  },
};

const flakeArt: Art = (pen) => {
  pen.line(24, 8, 24, 40, '#a8d4ff', 2.4);
  pen.line(10, 16, 38, 32, '#a8d4ff', 2.4);
  pen.line(38, 16, 10, 32, '#a8d4ff', 2.4);
  pen.disc(24, 24, 4, '#dfe9f5');
};

export const winter: Look = {
  palette: { accent: rgb('#8fd0ff'), second: rgb('#dfe9f5') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, flakeArt, x, y, scale);
  },
  background: (canvas) => {
    mound(canvas, '#182436', 2, 2, 19);
  },
  decorate: (canvas, stage) => {
    drift(
      canvas,
      stage.t,
      { count: amount(stage, 8), seed: 104, speed: [4, 8], sway: 2, wind: 0.9 },
      (x, y, index) => canvas.dot(x, y, '#dfe9f5', { alpha: 0.45 + 0.35 * hash(index, 104) }),
    );
    keepClear(canvas, stage.content);
  },
};
