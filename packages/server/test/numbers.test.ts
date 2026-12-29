import { describe, expect, it } from 'vitest';
import { NumberBook, spoken } from '../src/numbers.ts';

const minute = 60_000;

function setUp(draws: number[] = [], most = 600) {
  let now = Date.parse('2026-12-28T12:00:00Z');
  let drawn = 0;
  const book = new NumberBook({
    now: () => now,
    most,
    draw: () => {
      const next = draws[drawn];
      drawn += 1;
      if (next === undefined) throw new Error('The test has no more numbers to draw.');
      return next;
    },
  });
  return {
    book,
    pass: (ms: number) => {
      now += ms;
    },
    get drawn() {
      return drawn;
    },
  };
}

describe('a number for a waiting connection', () => {
  it('has six digits, also when it starts with zeros', () => {
    const { book } = setUp([42, 0, 999_999]);
    expect(book.issue()).toBe('000042');
    expect(book.issue()).toBe('000000');
    expect(book.issue()).toBe('999999');
    expect(spoken('000042')).toBe('000 042');
  });

  it('comes from the random source of the system when the test gives none', () => {
    const book = new NumberBook({ now: () => 0 });
    const numbers = Array.from({ length: 50 }, () => book.issue());
    expect(new Set(numbers).size).toBe(50);
    for (const number of numbers) expect(number).toMatch(/^\d{6}$/);
  });

  it('is never one that another connection shows', () => {
    const { book } = setUp([7, 7, 7, 8]);
    expect(book.issue()).toBe('000007');
    expect(book.issue()).toBe('000008');
  });

  it('is held back for ten minutes after its connection ended', () => {
    const test = setUp([7, 7, 8, 7, 9, 7]);
    expect(test.book.issue()).toBe('000007');
    test.pass(3 * minute);
    test.book.retire('000007');
    expect(test.book.issue()).toBe('000008');
    test.pass(10 * minute - 1);
    expect(test.book.issue()).toBe('000009');
    test.pass(1);
    expect(test.book.issue()).toBe('000007');
  });

  it('is held back from the moment it ended, not from the moment it was shown', () => {
    const test = setUp([7, 7, 8, 7]);
    test.book.issue();
    test.pass(30 * minute);
    test.book.retire('000007');
    test.pass(9 * minute);
    expect(test.book.issue()).toBe('000008');
    test.pass(minute);
    expect(test.book.issue()).toBe('000007');
  });

  it('is not held back longer when it is retired a second time', () => {
    const test = setUp([7, 7]);
    test.book.issue();
    test.book.retire('000007');
    test.pass(5 * minute);
    test.book.retire('000007');
    test.pass(5 * minute);
    expect(test.book.issue()).toBe('000007');
  });

  it('is found by a scan when the random source keeps naming taken numbers', () => {
    const taken = Array.from({ length: 3 }, (_, index) => index);
    const { book } = setUp([...taken, ...Array.from({ length: 5000 }, () => 1)]);
    for (const number of taken) expect(book.issue()).toBe(String(number).padStart(6, '0'));
    expect(book.issue()).toBe('000003');
  });
});

describe('the ration of numbers', () => {
  it('ends after the most numbers in ten minutes and says so', () => {
    const test = setUp([1, 2, 3, 4], 3);
    expect(test.book.issue()).toBe('000001');
    test.pass(minute);
    expect(test.book.issue()).toBe('000002');
    expect(test.book.issue()).toBe('000003');
    expect(test.book.issue()).toBeUndefined();
    expect(test.book.hasRation).toBe(false);
    expect(test.drawn).toBe(3);
  });

  it('allows one more number when the oldest is ten minutes old', () => {
    const test = setUp([1, 2, 3, 4, 5], 3);
    test.book.issue();
    test.pass(minute);
    test.book.issue();
    test.book.issue();
    test.pass(9 * minute - 1);
    expect(test.book.issue()).toBeUndefined();
    test.pass(1);
    expect(test.book.hasRation).toBe(true);
    expect(test.book.issue()).toBe('000004');
    expect(test.book.issue()).toBeUndefined();
    test.pass(minute);
    expect(test.book.issue()).toBe('000005');
  });

  it('counts a number that was retired at once', () => {
    const test = setUp([1, 2, 3], 2);
    const first = test.book.issue() ?? '';
    test.book.retire(first);
    test.book.issue();
    expect(test.book.issue()).toBeUndefined();
  });

  it('is 600 numbers when nothing else is asked', () => {
    let next = 0;
    const book = new NumberBook({ now: () => 0, draw: () => next++ });
    for (let count = 0; count < 600; count += 1) expect(book.issue()).toBeDefined();
    expect(book.issue()).toBeUndefined();
  });
});
