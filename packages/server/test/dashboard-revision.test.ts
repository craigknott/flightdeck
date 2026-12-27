import { describe, expect, it } from 'vitest';
import { applyDisplayUpdate, revisionAfter } from '../../dashboard/src/revision.ts';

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

describe('the display snapshot update', () => {
  it('advances both revision and display together when the base revision matches', () => {
    const start = { revision: 'r0', settings: { display: { seconds: 10 }, extra: 'keep' } };
    expect(applyDisplayUpdate(start, 'r0', 'r1', { seconds: 15 })).toEqual({
      revision: 'r1',
      settings: { display: { seconds: 15 }, extra: 'keep' },
    });
  });

  it('ignores a delayed HTTP display response after two WebSocket changes', () => {
    const start = { revision: 'r0', settings: { display: { seconds: 10 } } };
    const afterFirstWs = applyDisplayUpdate(start, 'r0', 'r1', { seconds: 15 });
    const afterSecondWs = applyDisplayUpdate(afterFirstWs, 'r1', 'r2', { seconds: 25 });
    expect(applyDisplayUpdate(afterSecondWs, 'r0', 'r1', { seconds: 15 })).toBe(afterSecondWs);
  });

  it('leaves both revision and display unchanged on a skipped revision or missing settings', () => {
    const start = { revision: 'r1', settings: { display: { seconds: 10 } } };
    expect(applyDisplayUpdate(start, 'r2', 'r3', { seconds: 30 })).toBe(start);
    expect(applyDisplayUpdate({ revision: 'r0', settings: null }, 'r0', 'r1', { seconds: 20 })).toEqual({
      revision: 'r1',
      settings: null,
    });
  });
});
