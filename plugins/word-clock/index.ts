import {
  type Canvas,
  type Color,
  definePlugin,
  during,
  ease,
  field,
  type FontName,
  icons,
  ink,
  measure,
  type Scene,
  wrap,
  z,
} from '@flightdeck/sdk';
import { fuzzy, gridTime, letters, type Moment, sentence } from './words.ts';

const config = z.object({
  styles: field.choices(
    'Styles',
    { grid: 'Letter grid', sentence: 'Sentence', playful: 'Playful' },
    { fallback: ['grid', 'sentence'], description: 'Each style is its own page.' },
  ),
});

type Style = z.output<typeof config>['styles'][number];

const cell = 8;
const changeSeconds = 1.2;

function momentOf({ now, format }: Scene<null>): Moment & { readonly since: number } {
  const { hour, minute, second } = format.local(now);
  return { hour, minute, since: second + (now.getTime() % 1000) / 1000 };
}

function before({ hour, minute }: Moment): Moment {
  const total = (hour * 60 + minute + 1439) % 1440;
  return { hour: Math.floor(total / 60), minute: total % 60 };
}

const keyOf = (row: number, column: number) => row * 16 + column;

function levels(moment: Moment & { readonly since: number }, t: number): Map<number, number> {
  const change = ease.inOut(during(moment.since, 0, changeSeconds));
  const enter = ease.out(during(t, 0.1, 0.7));
  const lit = new Map<number, number>();
  for (const { row, column } of gridTime(before(moment)).cells) lit.set(keyOf(row, column), 1 - change);
  for (const { row, column } of gridTime(moment).cells) {
    const key = keyOf(row, column);
    lit.set(key, lit.has(key) ? 1 : change);
  }
  for (const [key, level] of lit) lit.set(key, level * enter);
  return lit;
}

function grid(canvas: Canvas, scene: Scene<null>): void {
  const { theme, t } = scene;
  const moment = momentOf(scene);
  const lit = levels(moment, t);
  letters.forEach((line, row) => {
    [...line].forEach((letter, column) => {
      const [x, y] = [column * cell + 4, row * cell + 1];
      const level = lit.get(keyOf(row, column)) ?? 0;
      canvas.text(letter, x, y, { font: 'sm', color: theme.dim, align: 'center', alpha: 0.42 });
      if (level <= 0) return;
      canvas.glow(x, y + 3, 6, theme.accent, { alpha: 0.2 * level });
      canvas.text(letter, x, y, { font: 'sm', color: theme.text, align: 'center', alpha: level });
    });
  });
  const { dots } = gridTime(moment);
  for (let dot = 0; dot < 4; dot += 1) {
    const on = dot < dots;
    canvas.rect(51 + dot * 7, 59, 3, 2, on ? theme.accent : theme.dim, { alpha: on ? 1 : 0.4 });
  }
}

function spoken(canvas: Canvas, scene: Scene<null>): void {
  const { theme, t } = scene;
  const { hour, minutes, part } = sentence(momentOf(scene));
  const enter = ease.out(during(t, 0, 0.6));
  const slide = Math.round((1 - enter) * 6);
  canvas.rect(0, 4, 2, 56, theme.accent, { alpha: 0.9 });
  canvas.text("IT'S", 7, 5, { font: 'sm', color: theme.accent });
  canvas.text(hour, 6, 16, { font: '3xl', color: theme.text });
  canvas.text(minutes, 7 + slide, 42, { font: 'xl', color: theme.second, alpha: enter });
  canvas.text(part.toUpperCase(), 125, 5, { font: 'sm', color: theme.soft, align: 'right' });
}

interface Line {
  readonly words: readonly string[];
  readonly width: number;
}

const playFonts: readonly FontName[] = ['3xl', '2xl', 'xl', 'lg'];
const mostLines: Readonly<Partial<Record<FontName, number>>> = { '3xl': 1, '2xl': 2 };
const playRoom = 122;

export function playLines(text: string): { readonly font: FontName; readonly lines: readonly Line[] } {
  const fits = (font: FontName) => {
    const rows = wrap(text, playRoom, font);
    const whole = rows.join(' ') === text && rows.every((row) => measure(row, font) <= playRoom);
    return whole && rows.length <= (mostLines[font] ?? 3) ? rows : undefined;
  };
  const font = playFonts.find((name) => fits(name) !== undefined) ?? 'lg';
  const rows = fits(font) ?? wrap(text, playRoom, font, 3);
  return { font, lines: rows.map((row) => ({ words: row.split(' '), width: measure(row, font) })) };
}

const pitch: Readonly<Partial<Record<FontName, number>>> = { '3xl': 26, '2xl': 21, xl: 17, lg: 15 };
const capOf: Readonly<Partial<Record<FontName, number>>> = { '3xl': 19, '2xl': 14, xl: 12, lg: 11 };

function playful(canvas: Canvas, scene: Scene<null>): void {
  const { theme, t } = scene;
  const moment = momentOf(scene);
  const { lead, phrase, tagline } = fuzzy(moment);
  const { font, lines } = playLines([lead, phrase].filter(Boolean).join(' '));
  const colors: readonly Color[] = [theme.accent, theme.text, theme.second, ink.pink, ink.lime];
  const step = pitch[font] ?? 15;
  const height = (lines.length - 1) * step + (capOf[font] ?? 11);
  const top = Math.round((50 - height) / 2) + 1;
  const space = measure('a a', font) - 2 * measure('a', font);
  let count = 0;
  lines.forEach(({ words, width }, row) => {
    let x = Math.round((canvas.width - width) / 2);
    for (const word of words) {
      const enter = ease.back(during(t, count * 0.12, 0.5));
      const bob = Math.round(Math.sin(t * 1.1 + count * 1.3) * 0.8);
      canvas.text(word, x, top + row * step + bob + Math.round((1 - enter) * 5), {
        font,
        color: colors[count % colors.length] ?? theme.text,
        alpha: during(t, count * 0.12, 0.3),
      });
      x += measure(word, font) + space;
      count += 1;
    }
  });
  const day = moment.hour >= 6 && moment.hour < 19;
  const wide = measure(tagline.toUpperCase(), 'sm');
  const left = Math.round((canvas.width - wide - 11) / 2);
  canvas.draw(icons[day ? 'sun' : 'moon'], left, 55, { tint: day ? ink.amber : ink.violet });
  canvas.text(tagline.toUpperCase(), left + 11, 56, { font: 'sm', color: theme.soft });
}

export default definePlugin({
  sdk: 1,
  id: 'word-clock',
  name: 'Word clock',
  summary: 'The time in words: a grid of letters, a sentence in large type, or a playful guess.',
  icon: 'clock',
  category: 'time',
  config,
  setup: (wall) => {
    const { styles } = wall.config;
    const always = [{ id: 'now', data: null }];
    const itemsFor = (style: Style) => () => (styles.includes(style) ? always : []);

    wall.screen<null>('grid', {
      name: 'Letter grid',
      summary: 'The words of the time light up in a field of letters. Dots count the minutes in between.',
      samples: [
        { name: 'Twenty past seven', data: null, now: '2026-12-26T01:23:20Z' },
        { name: 'The most words', data: null, now: '2026-12-25T17:39:40Z' },
        { name: 'Noon', data: null, now: '2026-12-25T18:00:30Z' },
        { name: 'Words changing', data: null, now: '2026-12-26T01:25:00.550Z' },
      ],
      items: itemsFor('grid'),
      render: grid,
    });

    wall.screen<null>('sentence', {
      name: 'Time as a sentence',
      still: { after: 1 },
      summary: 'The exact time in large words.',
      samples: [
        { name: 'Evening', data: null, now: '2026-12-26T01:23:20Z' },
        { name: 'Longest words', data: null, now: '2026-12-25T17:27:00Z' },
        { name: 'Midnight', data: null, now: '2026-12-25T06:00:10Z' },
        { name: 'Just after one', data: null, now: '2026-07-04T18:05:00Z' },
      ],
      items: itemsFor('sentence'),
      render: spoken,
    });

    wall.screen<null>('playful', {
      name: 'Playful time',
      summary: 'A friendly guess such as "almost half past seven", in bright colors.',
      samples: [
        { name: 'Morning', data: null, now: '2026-12-25T13:28:00Z' },
        { name: 'Longest', data: null, now: '2026-12-26T05:27:00Z' },
        { name: 'Noon', data: null, now: '2026-12-25T18:00:00Z' },
        { name: 'Almost midnight', data: null, now: '2026-12-26T05:59:00Z' },
      ],
      items: itemsFor('playful'),
      render: playful,
    });
  },
});
