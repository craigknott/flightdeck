import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type PackedGlyph = [
  advance: number,
  width: number,
  height: number,
  left: number,
  bottom: number,
  rows: string,
];

interface PackedFont {
  capHeight: number;
  ascent: number;
  descent: number;
  glyphs: Record<string, PackedGlyph>;
}

const root = join(import.meta.dirname, '..');
const source = join(root, 'packages/canvas/fonts');
const target = join(root, 'packages/canvas/src/fonts.json');

const fonts: Record<string, string> = {
  xs: '4x6',
  sm: '5x8',
  md: 'helvB08',
  thin: 'helvR08',
  lg: 'helvB10',
  xl: 'helvB12',
  '2xl': 'helvB14',
  '3xl': 'helvB18',
  '4xl': 'helvB24',
};

const ranges: [from: number, to: number][] = [
  [0x20, 0x7e],
  [0xa1, 0x17f],
  [0x384, 0x3ce],
  [0x400, 0x45f],
  [0x2190, 0x2195],
  [0x20ac, 0x20ac],
];

interface DrawnGlyph {
  advance: number;
  left: number;
  bottom: number;
  rows: string[];
}

const dots = (size: number): DrawnGlyph => ({
  advance: size * 3 + 3,
  left: 0,
  bottom: 0,
  rows: Array.from({ length: size }, () => Array.from({ length: 3 }, () => '1'.repeat(size)).join('0')),
});

const drawn: Record<string, Record<number, DrawnGlyph>> = {
  xs: { 0x2026: dots(1) },
  sm: { 0x2026: dots(1), 0x2e: { advance: 4, left: 1, bottom: 0, rows: ['11', '11'] } },
  md: { 0x2026: dots(2) },
  thin: { 0x2026: dots(1) },
  lg: { 0x2026: dots(2) },
  xl: { 0x2026: dots(2) },
  '2xl': { 0x2026: dots(2) },
  '3xl': { 0x2026: dots(3) },
  '4xl': { 0x2026: dots(4) },
};

const wanted = (code: number) => ranges.some(([from, to]) => code >= from && code <= to);

const bitsOf = (row: string, width: number) =>
  [...row]
    .map((digit) => Number.parseInt(digit, 16).toString(2).padStart(4, '0'))
    .join('')
    .slice(0, width);

function pack(advance: number, left: number, bottom: number, bits: string[]): PackedGlyph {
  const width = bits[0]?.length ?? 0;
  const height = bits.length;
  const inked = bits.flatMap((row, index) => (row.includes('1') ? [index] : []));
  const first = inked[0];
  const last = inked.at(-1);
  if (first === undefined || last === undefined) return [advance, 0, 0, 0, 0, ''];
  const kept = bits.slice(first, last + 1);
  const start = Math.min(...kept.map((row) => (row.includes('1') ? row.indexOf('1') : width)));
  const end = Math.max(...kept.map((row) => row.lastIndexOf('1')));
  const size = Math.ceil((end - start + 1) / 4);
  const hex = kept.map((row) => {
    const cut = row.slice(start, end + 1).padEnd(size * 4, '0');
    return Array.from({ length: size }, (_, nibble) =>
      Number.parseInt(cut.slice(nibble * 4, nibble * 4 + 4), 2).toString(16),
    ).join('');
  });
  return [advance, end - start + 1, kept.length, left + start, bottom + (height - 1 - last), hex.join('')];
}

function convert(name: string, file: string): PackedFont {
  const lines = readFileSync(join(source, `${file}.bdf`), 'latin1').split(/\r?\n/);
  const font: PackedFont = { capHeight: 0, ascent: 0, descent: 0, glyphs: {} };
  let code = -1;
  let advance = 0;
  let box = [0, 0, 0, 0];
  for (let index = 0; index < lines.length; index += 1) {
    const [keyword, ...rest] = (lines[index] ?? '').split(' ');
    const numbers = rest.map(Number);
    if (keyword === 'FONT_ASCENT') font.ascent = numbers[0] ?? 0;
    if (keyword === 'FONT_DESCENT') font.descent = numbers[0] ?? 0;
    if (keyword === 'ENCODING') code = numbers[0] ?? -1;
    if (keyword === 'DWIDTH') advance = numbers[0] ?? 0;
    if (keyword === 'BBX') box = numbers;
    if (keyword !== 'BITMAP') continue;
    const [width = 0, height = 0, left = 0, bottom = 0] = box;
    const rows = lines.slice(index + 1, index + 1 + height).map((row) => bitsOf(row.trim(), width));
    if (wanted(code)) font.glyphs[code] = pack(advance, left, bottom, rows);
    index += height;
  }
  for (const [place, glyph] of Object.entries(drawn[name] ?? {})) {
    font.glyphs[place] = pack(glyph.advance, glyph.left, glyph.bottom, glyph.rows);
  }
  const capital = font.glyphs['72'];
  if (!capital) throw new Error(`${file} has no capital H`);
  font.capHeight = capital[2] + capital[4];
  return font;
}

const packed = Object.fromEntries(Object.entries(fonts).map(([name, file]) => [name, convert(name, file)]));
const text = `${JSON.stringify(packed)}\n`;

if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== text) {
    console.error('packages/canvas/src/fonts.json is out of date. Run: node scripts/fonts.ts');
    process.exit(1);
  }
  console.log('fonts.json matches the BDF files');
} else {
  writeFileSync(target, text);
  for (const [name, font] of Object.entries(packed)) {
    console.log(name.padEnd(5), 'caps', font.capHeight, 'glyphs', Object.keys(font.glyphs).length);
  }
  console.log(`${text.length} bytes`);
}
