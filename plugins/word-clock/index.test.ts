import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import wordClock, { playLines } from './index.ts';
import { fuzzy, gridTime, letters, sentence } from './words.ts';

const day = Array.from({ length: 1440 }, (_, total) => ({
  hour: Math.floor(total / 60),
  minute: total % 60,
}));
const hours = [
  'twelve',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
];
const amounts: Record<string, number> = {
  five: 5,
  ten: 10,
  'a quarter': 15,
  quarter: 15,
  twenty: 20,
  'twenty five': 25,
  'twenty-five': 25,
  half: 30,
};
const ones = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const teens = [
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
];
const tens: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };

function numberOf(text: string): number {
  if (text === 'nineteen') return 19;
  if (teens.includes(text)) return 10 + teens.indexOf(text);
  const [first = '', second = ''] = text.split('-');
  if (first in tens) return (tens[first] ?? 0) + ones.indexOf(second);
  return ones.indexOf(first);
}

function roundTime(words: readonly string[]): number {
  if (words.at(-1) === 'oclock' || words.at(-1) === "o'clock") return hours.indexOf(words[0] ?? '') * 60;
  const link = words.findIndex((word) => word === 'past' || word === 'to');
  const amount = amounts[words.slice(0, link).join(' ')] ?? Number.NaN;
  const hour = hours.indexOf(words[link + 1] ?? '') * 60;
  return (hour + (words[link] === 'past' ? amount : -amount) + 720) % 720;
}

describe('the letter grid', () => {
  it('says the right time in every minute of the day', () => {
    for (const moment of day) {
      const { words, dots } = gridTime(moment);
      expect(words.slice(0, 2)).toEqual(['it', 'is']);
      expect((roundTime(words.slice(2)) + dots) % 720).toBe((moment.hour * 60 + moment.minute) % 720);
    }
  });

  it('lights exactly the letters of its words, in reading order', () => {
    for (const moment of day) {
      const { words, cells } = gridTime(moment);
      const places = cells.map(({ row, column }) => row * 16 + column);
      expect(places).toEqual([...places].sort((a, b) => a - b));
      expect(new Set(places).size).toBe(places.length);
      expect(cells.map(({ row, column }) => letters[row]?.[column]).join('')).toBe(
        words.join('').toUpperCase(),
      );
    }
  });

  it('has rows of the same length that fill the wall', () => {
    expect(letters.map((row) => row.length)).toEqual([16, 16, 16, 16, 16, 16, 16]);
  });
});

describe('the sentence', () => {
  it('says the exact time in every minute of the day', () => {
    for (const moment of day) {
      const { hour, minutes } = sentence(moment);
      const minute = minutes === "o'clock" ? 0 : numberOf(minutes.replace(/^oh /, ''));
      expect(hours.indexOf(hour)).toBe(moment.hour % 12);
      expect(minute).toBe(moment.minute);
      expect(minutes.startsWith('oh ')).toBe(moment.minute > 0 && moment.minute < 10);
    }
  });

  it('names the part of the day, so that morning and evening differ', () => {
    const parts = (hour: number, minute: number) => sentence({ hour, minute }).part;
    expect(parts(0, 0)).toBe('midnight');
    expect(parts(0, 1)).toBe('at night');
    expect(parts(4, 59)).toBe('at night');
    expect(parts(5, 0)).toBe('in the morning');
    expect(parts(11, 59)).toBe('in the morning');
    expect(parts(12, 0)).toBe('noon');
    expect(parts(12, 1)).toBe('in the afternoon');
    expect(parts(17, 0)).toBe('in the evening');
    expect(parts(21, 0)).toBe('at night');
  });
});

describe('the playful guess', () => {
  const offsets: Record<string, number> = {
    '': 0,
    'just after': 1,
    'a bit after': 2,
    nearly: -2,
    almost: -1,
  };

  it('is never wrong: its words fit every minute of the day', () => {
    for (const moment of day) {
      const { lead, phrase } = fuzzy(moment);
      const total = moment.hour * 60 + moment.minute;
      const offset = offsets[lead] ?? Number.NaN;
      if (phrase === 'noon') expect(total - offset).toBe(720);
      else if (phrase === 'midnight') expect((total - offset + 1440) % 1440).toBe(0);
      else expect((roundTime(phrase.split(' ')) + offset + 720) % 720).toBe(total % 720);
    }
  });

  it('fits on the wall in whole words in every minute', () => {
    for (const moment of day) {
      const { lead, phrase } = fuzzy(moment);
      const text = [lead, phrase].filter(Boolean).join(' ');
      const { lines } = playLines(text);
      expect(lines.length).toBeLessThanOrEqual(3);
      expect(lines.map(({ words }) => words.join(' ')).join(' ')).toBe(text);
      for (const { width } of lines) expect(width).toBeLessThanOrEqual(122);
    }
  });

  it('greets every hour', () => {
    for (const moment of day) expect(fuzzy(moment).tagline.length).toBeGreaterThan(3);
  });
});

describe('the word clock on the wall', () => {
  const same = (one: Uint8ClampedArray, two: Uint8ClampedArray) =>
    one.every((value, index) => value === two[index]);

  it('follows the clocks when daylight saving time starts', () => {
    const host = hostPlugin(wordClock, { config: { styles: ['sentence'] } });
    const draw = (now: string) => host.render('sentence', null, { now, t: 5 }).pixels;
    const threeInSummer = draw('2026-07-04T08:00:30Z');
    expect(same(draw('2026-03-08T08:00:30Z'), threeInSummer)).toBe(true);
    expect(same(draw('2026-03-08T07:59:30Z'), threeInSummer)).toBe(false);
    expect(same(draw('2026-03-08T07:59:30Z'), draw('2026-12-25T07:59:30Z'))).toBe(true);
  });

  it('uses the time of the home, also around midnight', () => {
    const chicago = hostPlugin(wordClock, { config: { styles: ['playful'] } });
    const london = hostPlugin(wordClock, {
      config: { styles: ['playful'] },
      place: { timezone: 'Europe/London' },
    });
    const midnight = chicago.render('playful', null, { now: '2026-12-26T06:00:00Z', t: 5 }).pixels;
    expect(same(london.render('playful', null, { now: '2026-12-26T00:00:00Z', t: 5 }).pixels, midnight)).toBe(
      true,
    );
    expect(same(london.render('playful', null, { now: '2026-12-26T06:00:00Z', t: 5 }).pixels, midnight)).toBe(
      false,
    );
  });

  it('draws the same letters in the grid one minute apart only when the words stay', () => {
    const host = hostPlugin(wordClock);
    const draw = (now: string) => host.render('grid', null, { now, t: 5 }).pixels;
    expect(same(draw('2026-12-26T01:20:30Z'), draw('2026-12-26T01:20:45Z'))).toBe(true);
    expect(same(draw('2026-12-26T01:20:30Z'), draw('2026-12-26T01:21:30Z'))).toBe(false);
    expect(same(draw('2026-12-26T01:24:30Z'), draw('2026-12-26T01:25:30Z'))).toBe(false);
  });

  it('offers only the styles that were chosen', () => {
    const chosen = (styles?: string[]) => {
      const host = hostPlugin(wordClock, styles ? { config: { styles } } : {});
      return ['grid', 'sentence', 'playful'].filter((screen) => host.items(screen).length > 0);
    };
    expect(chosen()).toEqual(['grid', 'sentence']);
    expect(chosen(['playful'])).toEqual(['playful']);
    expect(chosen([])).toEqual([]);
  });

  it('refuses a style that does not exist', () => {
    expect(() => hostPlugin(wordClock, { config: { styles: ['binary'] } })).toThrow(/styles/);
  });
});
