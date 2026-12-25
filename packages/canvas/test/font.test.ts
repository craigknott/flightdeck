import { describe, expect, it } from 'vitest';
import { clean, font, fontNames, measure, pickFont, shorten, wrap } from '../src/index.ts';

describe('fonts', () => {
  it('draws every printable ASCII character in every size', () => {
    for (const name of fontNames) {
      for (let code = 0x21; code < 0x7f; code += 1) {
        expect(
          font(name).glyphs.get(code)?.dots.length,
          `${name} ${String.fromCodePoint(code)}`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('gives every digit the same width so that numbers do not jitter', () => {
    for (const name of fontNames) {
      const widths = new Set(
        [...'0123456789'].map((digit) => font(name).glyphs.get(digit.codePointAt(0) ?? 0)?.advance),
      );
      expect(widths.size, name).toBe(1);
    }
  });

  it('puts the top of a capital letter on row zero and its foot on the last capital row', () => {
    for (const name of fontNames) {
      const { capHeight, glyphs } = font(name);
      const rows = [...(glyphs.get(0x48)?.dots ?? [])].filter((_, index) => index % 2 === 1);
      expect(Math.min(...rows), name).toBe(0);
      expect(Math.max(...rows), name).toBe(capHeight - 1);
    }
  });

  it('keeps accents the font has and falls back to the plain letter otherwise', () => {
    expect(clean('Jokić', 'md')).toBe('Jokić');
    expect(clean('Ệ', 'md')).toBe('E');
  });

  it('swaps typographic marks and drops what no font can draw', () => {
    expect(clean('It’s “on” – go', 'md')).toBe(`It's "on" - go`);
    expect(clean('Go 🏀 team', 'md')).toBe('Go  team');
  });

  it('measures ink without the gap after the last letter', () => {
    expect(measure('88', 'md')).toBe(11);
    expect(measure('88', 'md', { scale: 2 })).toBe(22);
    expect(measure('', 'md')).toBe(0);
  });

  it('shortens to the width it is given', () => {
    const short = shorten('Minnesota Timberwolves', 60, 'md');
    expect(short).toMatch(/…$/);
    expect(measure(short, 'md')).toBeLessThanOrEqual(60);
    expect(shorten('OK', 60, 'md')).toBe('OK');
    expect(shorten('Minnesota', 2, 'md')).toBe('');
  });

  it('picks the first font that fits, and the smallest when none does', () => {
    expect(pickFont('HI', 128, ['2xl', 'md', 'xs'])).toBe('2xl');
    expect(pickFont('Minnesota Timberwolves', 128, ['2xl', 'md', 'xs'])).toBe('md');
    expect(pickFont('Minnesota Timberwolves', 10, ['2xl', 'md', 'xs'])).toBe('xs');
  });

  it('wraps between words, never past the width, and marks what was cut', () => {
    const lines = wrap('Dinner is at half past six and the bins go out tonight', 60, 'md', 3);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(measure(line, 'md')).toBeLessThanOrEqual(60);
    expect(lines.at(-1)).toMatch(/…$/);
    expect(wrap('Two words', 128, 'md')).toEqual(['Two words']);
    expect(wrap('', 128, 'md')).toEqual([]);
  });

  it('never loses words when there is room for every line', () => {
    const text = 'Dinner is at half past six and the bins go out tonight';
    expect(wrap(text, 60, 'md').join(' ')).toBe(text);
  });
});
