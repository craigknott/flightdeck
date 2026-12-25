import { describe, expect, it } from 'vitest';
import { Line } from '../src/line.ts';

const entries = (...most: number[]) =>
  most.map((count, index) => ({ id: `e${index}`, screen: `p/s${index}`, most: count }));

const things = (counts: Record<string, number>) => (entry: { screen: string }) =>
  Array.from({ length: counts[entry.screen] ?? 0 }, (_, index) => ({ id: `i${index}`, data: null }));

function run(
  line: Line,
  count: number,
  list: ReturnType<typeof entries>,
  itemsOf: ReturnType<typeof things>,
) {
  return Array.from({ length: count }, (_, index) => {
    const turn = line.next(list, itemsOf, index * 1000 + 1);
    return turn ? `${turn.entry}:${turn.item.id}` : null;
  });
}

describe('the playlist', () => {
  it('gives every entry its turn, in order', () => {
    const order = run(new Line(), 4, entries(1, 1), things({ 'p/s0': 1, 'p/s1': 1 }));
    expect(order).toEqual(['e0:i0', 'e1:i0', 'e0:i0', 'e1:i0']);
  });

  it('shows at most the wanted number of items and continues later with the ones left', () => {
    const order = run(new Line(), 6, entries(2, 1), things({ 'p/s0': 3, 'p/s1': 1 }));
    expect(order).toEqual(['e0:i0', 'e0:i1', 'e1:i0', 'e0:i2', 'e0:i0', 'e1:i0']);
  });

  it('skips entries that have nothing to show', () => {
    expect(run(new Line(), 3, entries(1, 1, 1), things({ 'p/s1': 1 }))).toEqual(['e1:i0', 'e1:i0', 'e1:i0']);
  });

  it('answers nothing when nothing can be shown', () => {
    expect(run(new Line(), 2, entries(1, 1), things({}))).toEqual([null, null]);
    expect(run(new Line(), 2, [], things({}))).toEqual([null, null]);
  });

  it('keeps going when the entry it is on disappears', () => {
    const line = new Line();
    const counts = things({ 'p/s0': 1, 'p/s1': 1, 'p/s2': 1 });
    const all = entries(1, 1, 1);
    expect(line.next(all, counts, 1)?.entry).toBe('e0');
    expect(line.next(all, counts, 2)?.entry).toBe('e1');
    expect(line.next(all.slice(2), counts, 3)?.entry).toBe('e2');
  });
});
