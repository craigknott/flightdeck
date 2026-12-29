import { describe, expect, it } from 'vitest';
import { drawName, isName } from '../src/names.ts';

const letters = 'abcdefghjkmnpqrstuvwxyz';
const alphabet = `${letters}23456789`;
const forbidden = ['i', 'l', 'o', '0', '1'];

describe('home names', () => {
  it('draws 10-character names from the allowed alphabet starting with a letter', () => {
    for (let count = 0; count < 200; count += 1) {
      const name = drawName();
      expect(name).toHaveLength(10);
      expect(letters).toContain(name[0]);
      for (const character of name) {
        expect(alphabet).toContain(character);
        expect(forbidden).not.toContain(character);
      }
      expect(isName(name)).toBe(true);
    }
  });

  it('is deterministic with a fixed pick function', () => {
    const calls: number[] = [];
    const pick = (max: number) => {
      calls.push(max);
      return calls.length % max;
    };
    const first = drawName(pick);
    calls.length = 0;
    const second = drawName(pick);
    expect(first).toBe(second);
    expect(calls[0]).toBe(letters.length);
    expect(calls.slice(1)).toEqual(Array(9).fill(alphabet.length));
    expect(drawName(() => 0)).toBe('aaaaaaaaaa');
    expect(drawName((max) => max - 1)).toBe('z999999999');
  });

  it('rejects out-of-range pick results', () => {
    expect(() => drawName(() => -1)).toThrow(RangeError);
    expect(() => drawName((max) => max)).toThrow(RangeError);
  });

  it('validates names with isName', () => {
    expect(isName('k7m2q9xw4d')).toBe(true);
    expect(isName('abcdefghjk')).toBe(true);
    expect(isName('z234567892')).toBe(true);
    expect(isName('2abcdefghj')).toBe(false);
    expect(isName('abcdefghj')).toBe(false);
    expect(isName('abcdefghjkm')).toBe(false);
    expect(isName('Abcdefghjk')).toBe(false);
    expect(isName('abcdefghji')).toBe(false);
    expect(isName('abcdefghjl')).toBe(false);
    expect(isName('abcdefghjo')).toBe(false);
    expect(isName('abcdefghj0')).toBe(false);
    expect(isName('abcdefghj1')).toBe(false);
    expect(isName('abcde-ghjk')).toBe(false);
    expect(isName('')).toBe(false);
  });
});
