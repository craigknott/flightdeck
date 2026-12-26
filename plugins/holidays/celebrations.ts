import { type Color, hash, rgb, wave } from '@flightdeck/sdk';
import { amount, bunting, drift, fireworks, keepClear, mound, twinkle } from './effects.ts';
import { type Art, stamp } from './kit.ts';
import type { Look } from './look.ts';

const heartArt: Art = (pen) => {
  pen.heart(24, 24, 28, '#ff4d84');
  pen.heart(24, 22, 16, '#ff8cb2');
  pen.dot(18, 17, '#ffffff', 0.8);
};

export const valentines: Look = {
  palette: { accent: rgb('#ff6fa0'), second: rgb('#ffb8d2') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, heartArt, x, y, scale);
    pen.glow(24, 23, 18, '#ff4d84', 0.14 + 0.08 * wave(t, 2.2));
  },
  decorate: (canvas, stage) => {
    drift(
      canvas,
      stage.t,
      { count: amount(stage, 8), seed: 14, speed: [4, 8], sway: 2, rise: true },
      (x, y, index) => {
        canvas.dot(x, y, index % 2 === 0 ? '#ff6fa0' : '#ffb8d2', { alpha: 0.75 });
      },
    );
    keepClear(canvas, stage.content);
  },
};

const lanternArt: Art = (pen) => {
  pen.box(23, 4, 2, 5, '#ffd76a');
  pen.box(17, 9, 14, 3, '#ffd76a');
  pen.oval(24, 24, 14, 13, '#e02820');
  pen.oval(24, 24, 8, 12.5, '#ff4a36');
  pen.box(17, 36, 14, 3, '#ffd76a');
  pen.line(24, 39, 24, 46, '#ffd76a', 2);
};

const lunarColors: readonly Color[] = ['#ff4a3a', '#ffd76a', '#ff8c2a'];

export const lunarNewYearLook: Look = {
  palette: { accent: rgb('#ff5c47'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, lanternArt, x, y, scale);
    pen.glow(24, 24, 16, '#ffd76a', 0.16 + 0.08 * wave(t, 2.6));
  },
  background: (canvas) => {
    bunting(canvas, lunarColors, 10, 5);
  },
  decorate: (canvas, stage) => {
    fireworks(canvas, stage.t, { seed: 22, colors: lunarColors, count: amount(stage, 2) });
    keepClear(canvas, stage.content);
  },
};

const cloverArt: Art = (pen) => {
  pen.disc(17, 17, 8, '#1fa64b');
  pen.disc(31, 17, 8, '#1fa64b');
  pen.disc(24, 28, 8, '#178a3d');
  pen.disc(24, 19, 5, '#35d06a');
  pen.line(24, 28, 22, 44, '#1fa64b', 3);
};

export const stPatricks: Look = {
  palette: { accent: rgb('#4ee07a'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, cloverArt, x, y, scale);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 12),
      seed: 17,
      colors: ['#4ee07a', '#ffd76a'],
      area: [0, 0, 128, 64],
    });
    keepClear(canvas, stage.content);
  },
};

const eggArt: Art = (pen) => {
  pen.oval(24, 26, 13, 17, '#c9a2ff');
  pen.box(12, 20, 24, 3, '#ffd76a');
  pen.box(11, 28, 26, 3, '#7dffb0');
  pen.disc(19, 15, 2, '#ff8cb2');
  pen.disc(28, 16, 2, '#6fd0ff');
};

export const easterLook: Look = {
  palette: { accent: rgb('#c9a2ff'), second: rgb('#7dffb0') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, eggArt, x, y, scale);
  },
  background: (canvas) => {
    mound(canvas, '#1a4a2a', 2, 2, 9);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 10),
      seed: 3,
      colors: ['#ffd76a', '#c9a2ff', '#ff8cb2'],
      area: [0, 0, 128, 48],
    });
    keepClear(canvas, stage.content);
  },
};

const matzahArt: Art = (pen) => {
  pen.disc(24, 24, 16, '#1f365c');
  pen.arc(24, 24, 16, 0, 1, '#ffd76a', 2);
  pen.box(16, 15, 16, 18, '#c99b52');
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      pen.dot(19 + col * 5, 18 + row * 4, '#6d4c23');
    }
  }
};

export const passoverLook: Look = {
  palette: { accent: rgb('#75b8ff'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, matzahArt, x, y, scale);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 12),
      seed: 19,
      colors: ['#75b8ff', '#ffd76a'],
      area: [0, 0, 128, 44],
    });
    keepClear(canvas, stage.content);
  },
};

const crescentArt: Art = (pen) => {
  pen.disc(22, 24, 14, '#ffd76a');
  pen.disc(28, 22, 12, '#0a0e1a');
  pen.star(34, 16, 5, 2.1, 5, '#7dffb0');
};

export const eid: Look = {
  palette: { accent: rgb('#7dffb0'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, crescentArt, x, y, scale);
    pen.glow(22, 24, 15, '#ffd76a', 0.14 + 0.08 * wave(t, 2.8));
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 14),
      seed: 27,
      colors: ['#ffd76a', '#7dffb0', '#dfe9f5'],
      area: [0, 0, 128, 42],
    });
    keepClear(canvas, stage.content);
  },
};

const libertyColors: readonly Color[] = ['#ff4d4d', '#ffffff', '#4da3ff'];

const sparkStarArt: Art = (pen) => {
  pen.star(24, 24, 17, 7, 5, '#ffd76a');
  pen.star(24, 24, 10, 4, 5, '#ff5a4d');
  pen.disc(24, 24, 3, '#ffffff');
};

export const independence: Look = {
  palette: { accent: rgb('#6eb2ff'), second: rgb('#ff6b6b') },
  hero: (canvas, x, y, scale, stage) => {
    stamp(canvas, sparkStarArt, x, y, scale);
    fireworks(canvas.region(x, y, 48 * scale, 48 * scale), stage.t, {
      seed: 4,
      colors: libertyColors,
      count: 1,
      radius: 10 * scale,
      area: [8 * scale, 6 * scale, 40 * scale, 22 * scale],
    });
  },
  decorate: (canvas, stage) => {
    fireworks(canvas, stage.t, { seed: 74, colors: libertyColors, count: amount(stage, 2) });
    keepClear(canvas, stage.content);
  },
};

const pumpkinArt: Art = (pen) => {
  pen.box(22, 8, 4, 7, '#2d8a3c');
  pen.oval(18, 28, 10, 13, '#d96612');
  pen.oval(30, 28, 10, 13, '#d96612');
  pen.oval(24, 28, 9, 14, '#ff7f1a');
  pen.poly(
    [
      [16, 22],
      [21, 25],
      [16, 26],
    ],
    '#ffe066',
  );
  pen.poly(
    [
      [32, 22],
      [27, 25],
      [32, 26],
    ],
    '#ffe066',
  );
  pen.poly(
    [
      [16, 33],
      [20, 36],
      [24, 33],
      [28, 36],
      [32, 33],
      [28, 38],
      [20, 38],
    ],
    '#ffe066',
  );
};

export const halloween: Look = {
  palette: { accent: rgb('#ff8f33'), second: rgb('#c9a2ff') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, pumpkinArt, x, y, scale);
    pen.glow(24, 29, 12, '#ffd24d', 0.14 + 0.08 * wave(t, 2.5));
  },
  background: (canvas) => {
    mound(canvas, '#1a1026', 3, 3, 31);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 10),
      seed: 31,
      colors: ['#ff8f33', '#c9a2ff'],
      area: [0, 0, 128, 40],
    });
    keepClear(canvas, stage.content);
  },
};

const diyaArt: Art = (pen) => {
  pen.oval(24, 31, 16, 9, '#b85c24');
  pen.oval(24, 29, 14, 5, '#ffd76a');
  pen.oval(24, 29, 10, 3, '#ff9c1c');
};

export const diwaliLook: Look = {
  palette: { accent: rgb('#ffd76a'), second: rgb('#ff8a4d') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, diyaArt, x, y, scale);
    pen.flame(24, 26, 4.5, 0.5 + 0.4 * wave(t, 1.8));
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 16),
      seed: 44,
      colors: ['#ffd76a', '#ff9c1c', '#ff6fb0'],
      area: [0, 0, 128, 56],
    });
    keepClear(canvas, stage.content);
  },
};

const autumnColors: readonly Color[] = ['#ff8f33', '#ffd76a', '#e04f3a'];

const wheatArt: Art = (pen) => {
  pen.line(24, 44, 24, 10, '#ffd76a', 2.4);
  pen.oval(18, 17, 5, 2.5, '#ffaa14', 1, 35);
  pen.oval(30, 17, 5, 2.5, '#ffaa14', 1, -35);
  pen.oval(18, 25, 5, 2.5, '#e07a24', 1, 35);
  pen.oval(30, 25, 5, 2.5, '#e07a24', 1, -35);
  pen.oval(19, 33, 4.5, 2.2, '#ffd76a', 1, 35);
  pen.oval(29, 33, 4.5, 2.2, '#ffd76a', 1, -35);
};

export const thanksgiving: Look = {
  palette: { accent: rgb('#ffaa44'), second: rgb('#ffd76a') },
  hero: (canvas, x, y, scale) => {
    stamp(canvas, wheatArt, x, y, scale);
  },
  decorate: (canvas, stage) => {
    drift(
      canvas,
      stage.t,
      { count: amount(stage, 8), seed: 11, speed: [4, 9], sway: 3, wind: 1.5 },
      (x, y, index) => {
        canvas.rect(x, y, 2, 1, autumnColors[index % autumnColors.length] ?? '#ffaa44', {
          alpha: 0.65 + 0.3 * hash(index, 11),
        });
      },
    );
    keepClear(canvas, stage.content);
  },
};

const cakeArt: Art = (pen) => {
  pen.box(10, 31, 28, 12, '#ff8cb2');
  pen.box(10, 31, 28, 4, '#fff2c2');
  pen.box(14, 21, 20, 10, '#6fd0ff');
  pen.box(14, 21, 20, 3, '#ffffff');
  pen.box(17, 13, 2, 8, '#ffd76a');
  pen.box(23, 12, 2, 9, '#ff5a4d');
  pen.box(29, 13, 2, 8, '#7dffb0');
};

export const birthday: Look = {
  palette: { accent: rgb('#ffd76a'), second: rgb('#ff8cb2') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, cakeArt, x, y, scale);
    pen.flame(18, 12.5, 1.5, 0.5 + 0.3 * wave(t, 2));
    pen.flame(24, 11.5, 1.5, 0.5 + 0.3 * wave(t, 2.3, 0.3));
    pen.flame(30, 12.5, 1.5, 0.5 + 0.3 * wave(t, 2.1, 0.6));
  },
  background: (canvas) => {
    bunting(canvas, ['#ffd76a', '#ff8cb2', '#6fd0ff', '#7dffb0'], 10, 5);
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 12),
      seed: 9,
      colors: ['#ffd76a', '#ff8cb2', '#6fd0ff', '#7dffb0'],
      area: [0, 0, 128, 64],
    });
    keepClear(canvas, stage.content);
  },
};

export const anniversary: Look = {
  palette: { accent: rgb('#ffd76a'), second: rgb('#ff8cb2') },
  hero: (canvas, x, y, scale, { t }) => {
    const pen = stamp(canvas, heartArt, x, y, scale);
    pen.star(34, 14, 5, 2, 4, '#ffd76a');
    pen.glow(24, 24, 16, '#ffd76a', 0.12 + 0.06 * wave(t, 2.6));
  },
  decorate: (canvas, stage) => {
    twinkle(canvas, stage.t, {
      count: amount(stage, 12),
      seed: 21,
      colors: ['#ffd76a', '#ff8cb2'],
      area: [0, 0, 128, 64],
    });
    keepClear(canvas, stage.content);
  },
};
