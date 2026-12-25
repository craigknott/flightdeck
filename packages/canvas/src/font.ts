import packed from './fonts.json' with { type: 'json' };

export type FontName = keyof typeof packed;

export const fontNames = Object.keys(packed) as FontName[];

export interface Glyph {
  readonly advance: number;
  readonly dots: Int8Array;
}

export interface Font {
  readonly name: FontName;
  readonly capHeight: number;
  readonly descent: number;
  readonly lineHeight: number;
  readonly glyphs: ReadonlyMap<number, Glyph>;
}

const swaps = new Map<string, string>([
  ['\u2018', "'"],
  ['\u2019', "'"],
  ['\u201c', '"'],
  ['\u201d', '"'],
  ['\u2010', '-'],
  ['\u2011', '-'],
  ['\u2012', '-'],
  ['\u2013', '-'],
  ['\u2014', '-'],
  ['\u2015', '-'],
  ['\u2212', '-'],
  ['\u2026', '...'],
  ['\u2022', '\u00b7'],
  ['\u00a0', ' '],
  ['\u2009', ' '],
  ['\u202f', ' '],
  ['\u2032', "'"],
  ['\u2033', '"'],
  ['\t', ' '],
]);

const loaded = new Map<FontName, Font>();

function unpack(name: FontName): Font {
  const { capHeight, descent, glyphs: table } = packed[name];
  const glyphs = new Map<number, Glyph>();
  for (const [code, entry] of Object.entries(table)) {
    const [advance, width, height, left, bottom, rows] = entry as [
      number,
      number,
      number,
      number,
      number,
      string,
    ];
    const digits = Math.ceil(width / 4);
    const dots: number[] = [];
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const digit = Number.parseInt(rows[row * digits + (column >> 2)] ?? '0', 16);
        if ((digit >> (3 - (column & 3))) & 1) dots.push(left + column, capHeight - bottom - height + row);
      }
    }
    glyphs.set(Number(code), { advance, dots: Int8Array.from(dots) });
  }
  return {
    name,
    capHeight,
    descent,
    lineHeight: capHeight + Math.max(2, Math.ceil(descent / 2) + 1),
    glyphs,
  };
}

export function font(name: FontName): Font {
  const known = loaded.get(name);
  if (known) return known;
  const fresh = unpack(name);
  loaded.set(name, fresh);
  return fresh;
}

const cleaned = new Map<string, string>();
const cleanedLimit = 4096;
const longestCached = 200;
const longestText = 2000;

export function clean(text: string, name: FontName): string {
  const value = text.length > longestText ? text.slice(0, longestText) : text;
  const key = `${name}\n${value}`;
  const cached = cleaned.get(key);
  if (cached !== undefined) return cached;
  const { glyphs } = font(name);
  const has = (character: string) => glyphs.has(character.codePointAt(0) ?? -1);
  let result = '';
  for (const character of value.normalize('NFC')) {
    if (has(character)) {
      result += character;
      continue;
    }
    const swap = swaps.get(character);
    if (swap !== undefined) {
      result += [...swap].filter(has).join('');
      continue;
    }
    result += [...character.normalize('NFKD')].filter(has).join('');
  }
  const line = result.length > longestText ? result.slice(0, longestText) : result;
  if (value.length > longestCached) return line;
  if (cleaned.size >= cleanedLimit) cleaned.clear();
  cleaned.set(key, line);
  return line;
}

export interface MeasureOptions {
  spacing?: number;
  scale?: number;
}

export function measure(
  value: string,
  name: FontName = 'md',
  { spacing = 0, scale = 1 }: MeasureOptions = {},
): number {
  const { glyphs } = font(name);
  let width = 0;
  let count = 0;
  for (const character of clean(value, name)) {
    width += glyphs.get(character.codePointAt(0) ?? -1)?.advance ?? 0;
    count += 1;
  }
  return count === 0 ? 0 : (width - 1 + spacing * (count - 1)) * scale;
}

export function shorten(
  value: string,
  width: number,
  name: FontName = 'md',
  options: MeasureOptions = {},
): string {
  if (value.length <= longestText && measure(value, name, options) <= width) return value;
  const characters = [...value.slice(0, 2 * Math.max(0, Math.ceil(width)) + 2)];
  while (characters.length > 0) {
    characters.pop();
    const candidate = `${characters.join('').replace(/[\s,.:;-]+$/, '')}\u2026`;
    if (measure(candidate, name, options) <= width) return characters.length === 0 ? '' : candidate;
  }
  return '';
}

export function pickFont(
  value: string,
  width: number,
  choices: readonly FontName[],
  options: MeasureOptions = {},
): FontName {
  const fallback = choices.at(-1) ?? 'xs';
  return choices.find((name) => measure(value, name, options) <= width) ?? fallback;
}

export function wrap(
  value: string,
  width: number,
  name: FontName = 'md',
  lines = Number.POSITIVE_INFINITY,
): string[] {
  const words = value.split(/\s+/).filter(Boolean);
  const result: string[] = [];
  let current = '';
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? '';
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate, name) <= width) {
      current = candidate;
      index += 1;
      continue;
    }
    if (result.length === lines - 1) break;
    if (!current) {
      result.push(shorten(word, width, name));
      index += 1;
      continue;
    }
    result.push(current);
    current = '';
  }
  if (index < words.length)
    result.push(shorten([current, ...words.slice(index)].filter(Boolean).join(' '), width, name));
  else if (current) result.push(current);
  return result;
}
