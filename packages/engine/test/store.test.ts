import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStore } from '../src/store.ts';
import { temporaryFolder } from './helpers.ts';

const answer = (size: number, fetched: number, keepUntil: number) => ({
  status: 200,
  tag: null,
  modified: null,
  body: new Uint8Array(size),
  fetched,
  keepUntil,
});

describe('the store', () => {
  it('keeps what each plugin saved, apart from the others, across restarts', () => {
    const file = join(temporaryFolder(), 'store.db');
    const store = openStore(file);
    store.write('one', 'seen', { list: [1, 2] });
    store.write('two', 'seen', 'other');
    store.close();
    const again = openStore(file);
    expect(again.read('one', 'seen')).toEqual({ list: [1, 2] });
    expect(again.read('two', 'seen')).toBe('other');
    expect(again.read('one', 'nothing')).toBeUndefined();
    again.close();
  });

  it('forgets one plugin completely', () => {
    const store = openStore(':memory:');
    store.write('one', 'a', 1);
    store.write('two', 'a', 2);
    store.cache('one', 'k', answer(10, 1, 100));
    store.forget('one');
    expect(store.read('one', 'a')).toBeUndefined();
    expect(store.cached('one', 'k')).toBeUndefined();
    expect(store.read('two', 'a')).toBe(2);
  });

  it('drops old answers, and the oldest when there are too many', () => {
    const store = openStore(':memory:');
    store.cache('one', 'old', answer(10, 1, 100));
    store.cache('one', 'new', answer(10, 1, 1000));
    store.prune(500);
    expect(store.cached('one', 'old')).toBeUndefined();
    expect(store.cached('one', 'new')).toBeDefined();
    const size = 1024 * 1024;
    for (let index = 0; index < 120; index += 1)
      store.cache('two', `${index}`, answer(size, index + 10, 1e12));
    store.prune(500);
    const kept = Array.from({ length: 120 }, (_, index) => store.cached('two', `${index}`)).filter(Boolean);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length * size).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(store.cached('two', '119')).toBeDefined();
  });

  it('refuses a value that is too large', () => {
    const store = openStore(':memory:');
    expect(() => store.write('one', 'big', 'x'.repeat(3 * 1024 * 1024))).toThrow('too large');
  });
});
