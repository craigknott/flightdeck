import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PictureLink } from '../src/link.ts';
import { FakeWall, plainPicture, rowsIn, withRow } from './support/wall.ts';

const note = (kind: string, value: number) => Buffer.from([kind.charCodeAt(0), 1, 0, value]);

describe('the link to a wall', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the first picture at once and in full', () => {
    const wall = new FakeWall();
    new PictureLink(wall).show(plainPicture(5));
    expect(rowsIn(wall.of('F')[0] ?? Buffer.alloc(8))).toHaveLength(64);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(5)));
  });

  it('waits between pictures and sends only the newest one', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall, { gap: 75 });
    for (const value of [1, 2, 3, 4]) link.show(plainPicture(value));
    expect(wall.of('F')).toHaveLength(1);
    vi.advanceTimersByTime(74);
    expect(wall.of('F')).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(wall.of('F')).toHaveLength(2);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(4)));
    vi.advanceTimersByTime(10_000);
    expect(wall.of('F')).toHaveLength(2);
  });

  it('keeps showing pictures when the clock of the computer steps back', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    link.show(plainPicture(1));
    vi.setSystemTime(Date.parse('2026-12-25T17:00:00Z'));
    link.show(plainPicture(2));
    vi.advanceTimersByTime(100);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });

  it('sends nothing to a wall that is still busy, then only the newest picture and the newest notes', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const first = plainPicture(1);
    wall.slow = true;
    link.show(first);
    for (const value of [10, 20, 30]) {
      link.tell('light', note('L', value));
      link.show(withRow(first, 9, value));
      vi.advanceTimersByTime(500);
    }
    expect(wall.heard).toHaveLength(1);
    wall.slow = false;
    link.drained();
    expect(wall.lights).toEqual([30]);
    expect(wall.of('F').map(rowsIn)).toEqual([expect.any(Array), [9]]);
    expect(wall.picture).toEqual(Buffer.from(withRow(first, 9, 30)));
  });

  it('counts from the picture that the wall really has, not from the ones it never got', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const first = plainPicture(1);
    wall.slow = true;
    link.show(first);
    link.show(withRow(first, 3, 50));
    link.show(withRow(first, 4, 60));
    vi.advanceTimersByTime(500);
    expect(wall.of('F')).toHaveLength(1);
    wall.slow = false;
    link.drained();
    expect(wall.picture).toEqual(Buffer.from(withRow(first, 4, 60)));
  });

  it('gives up on a wall that takes nothing for 12 seconds', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    wall.slow = true;
    link.show(plainPicture(1));
    vi.advanceTimersByTime(12_000);
    link.check();
    expect(wall.closed).toBe(0);
    vi.advanceTimersByTime(1);
    link.check();
    link.check();
    expect(wall.closed).toBe(1);
  });

  it('does not give up on a wall that is slow but still takes data', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    wall.slow = true;
    for (let round = 0; round < 10; round += 1) {
      link.show(plainPicture(round));
      vi.advanceTimersByTime(8000);
      link.check();
      link.drained();
    }
    expect(wall.closed).toBe(0);
  });

  it('sends nothing after its end', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    link.show(plainPicture(1));
    link.show(plainPicture(2));
    link.end();
    expect(vi.getTimerCount()).toBe(0);
    link.tell('light', note('L', 1));
    link.drained();
    vi.advanceTimersByTime(1000);
    link.close();
    expect(wall.heard).toHaveLength(1);
    expect(wall.closed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps its own copy of the picture that it sent', () => {
    const wall = new FakeWall();
    const link = new PictureLink(wall);
    const shared = plainPicture(1);
    link.show(shared);
    shared.fill(2);
    link.show(shared);
    vi.advanceTimersByTime(100);
    expect(wall.picture).toEqual(Buffer.from(plainPicture(2)));
  });
});
