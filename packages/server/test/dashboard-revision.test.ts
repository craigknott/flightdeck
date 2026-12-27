import { describe, expect, it } from 'vitest';
import {
  applyDisplayUpdate,
  applySettingsSnapshot,
  resetSettingsSnapshot,
  revisionAfter,
} from '../../dashboard/src/revision.ts';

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
  it('advances revision, version, and display together when version and base revision match', () => {
    const start = resetSettingsSnapshot({
      revision: 'r0',
      version: 0,
      settings: { display: { seconds: 10 }, extra: 'keep' },
    });
    expect(applyDisplayUpdate(start, 'r0', 'r1', 1, { seconds: 15 })).toEqual({
      revision: 'r1',
      version: 1,
      settings: { display: { seconds: 15 }, extra: 'keep' },
      pending: [],
    });
  });

  it('ignores a delayed HTTP response after repeated revisions (r0 -> r1 -> r0)', () => {
    const start = resetSettingsSnapshot({
      revision: 'r0',
      version: 0,
      settings: { display: { on: true } },
    });
    const afterFirstWs = applyDisplayUpdate(start, 'r0', 'r1', 1, { on: false });
    const afterSecondWs = applyDisplayUpdate(afterFirstWs, 'r1', 'r0', 2, { on: true });
    expect(applyDisplayUpdate(afterSecondWs, 'r0', 'r1', 1, { on: false })).toBe(afterSecondWs);
    expect(afterSecondWs).toEqual({
      revision: 'r0',
      version: 2,
      settings: { display: { on: true } },
      pending: [],
    });
  });

  it('reconciles a concurrent plugin save and display update in both delivery orders', () => {
    const base = resetSettingsSnapshot({
      revision: 'r0',
      version: 0,
      settings: { display: { on: true }, plugins: { clock: { on: false } } },
    });
    const pluginSave = {
      revision: 'r1',
      version: 1,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
    };

    const pluginFirst = applyDisplayUpdate(applySettingsSnapshot(base, pluginSave), 'r1', 'r2', 2, {
      on: false,
    });
    const displayFirst = applySettingsSnapshot(
      applyDisplayUpdate(base, 'r1', 'r2', 2, { on: false }),
      pluginSave,
    );

    const expected = {
      revision: 'r2',
      version: 2,
      settings: { display: { on: false }, plugins: { clock: { on: true } } },
      pending: [],
    };
    expect(pluginFirst).toEqual(expected);
    expect(displayFirst).toEqual(expected);
  });

  it('replays out-of-order ABA display updates once the intervening snapshot arrives', () => {
    const base = resetSettingsSnapshot({
      revision: 'r0',
      version: 0,
      settings: { display: { on: true }, plugins: { clock: { on: false } } },
    });
    const afterSecond = applyDisplayUpdate(base, 'r1', 'r2', 2, { on: false });
    const afterThird = applyDisplayUpdate(afterSecond, 'r2', 'r1', 3, { on: true });
    expect(afterThird.version).toBe(0);
    expect(afterThird.pending).toHaveLength(2);
    const settled = applySettingsSnapshot(afterThird, {
      revision: 'r1',
      version: 1,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
    });
    expect(settled).toEqual({
      revision: 'r1',
      version: 3,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
      pending: [],
    });
  });

  it('ignores stale snapshots and buffers future display updates until the gap closes', () => {
    const start = resetSettingsSnapshot({
      revision: 'r1',
      version: 2,
      settings: { display: { seconds: 20 } },
    });
    expect(
      applySettingsSnapshot(start, { revision: 'r0', version: 1, settings: { display: { seconds: 5 } } }),
    ).toBe(start);
    const buffered = applyDisplayUpdate(start, 'r2', 'r3', 4, { seconds: 30 });
    expect(buffered.version).toBe(2);
    expect(buffered.pending).toHaveLength(1);
    const reset = resetSettingsSnapshot({
      revision: 'r9',
      version: 0,
      settings: { display: { seconds: 10 } },
    });
    expect(reset).toEqual({
      revision: 'r9',
      version: 0,
      settings: { display: { seconds: 10 } },
      pending: [],
    });
  });
});
