import { describe, expect, it } from 'vitest';
import { revisionAfter } from '../../dashboard/src/revision.ts';

describe('the revision the dashboard saves with', () => {
  it('moves on with a change from elsewhere only when nothing was missed in between', () => {
    expect(revisionAfter('r2', 'r2', 'r3')).toBe('r3');
  });

  it('stays behind when another change came first, so that the next save is refused as stale', () => {
    expect(revisionAfter('r1', 'r2', 'r3')).toBe('r1');
  });

  it('stays where it is when the change is its own and already known', () => {
    expect(revisionAfter('r3', 'r2', 'r3')).toBe('r3');
  });
});
