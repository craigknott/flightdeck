import type { Settings } from '@flightdeck/engine';
import { describe, expect, it, vi } from 'vitest';
import {
  applyDisplayUpdate,
  applyPluginSaveState,
  applyPluginsReplacedState,
  applyServerStateSnapshot,
  applySettingsSnapshot,
  applySettingsSyncState,
  authSessionChanged,
  beginGuardedRead,
  createAuthCheckRunner,
  createStaleGuard,
  createSyncRunner,
  dashboardNeedsSync,
  emptyDashboardState,
  emptySettingsSnapshot,
  finishGuardedRead,
  hasSecretRefChange,
  isActiveSession,
  isGuardedReadSuperseded,
  maxPendingDisplay,
  observeServerState,
  reconcilePluginSave,
  recordGuardedWrite,
  resetDashboardState,
  resetSettingsSnapshot,
  revisionAfter,
  shouldClearAuthSession,
  shouldResetPluginDraft,
} from '../../dashboard/src/revision.ts';
import type { FormNode } from '../src/secrets.ts';
import { ConflictError, Vault } from '../src/vault.ts';
import { CrashDisk } from './support/crash-disk.ts';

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
  it('advances revision, version, and display together when epoch, version, and base revision match', () => {
    const start = applySettingsSnapshot(
      emptySettingsSnapshot<{ display: { seconds: number }; extra: string }>(),
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { seconds: 10 }, extra: 'keep' },
      },
    );
    expect(
      applyDisplayUpdate(start, {
        epoch: 'E1',
        previous: 'r0',
        revision: 'r1',
        version: 1,
        display: { seconds: 15 },
        changed: true,
      }),
    ).toMatchObject({
      epoch: 'E1',
      epochSeq: 1,
      revision: 'r1',
      version: 1,
      targetVersion: 1,
      settings: { display: { seconds: 15 }, extra: 'keep' },
      pending: [],
      retiredEpochs: [],
      syncNeeded: false,
    });
  });

  it('ignores a delayed HTTP response after repeated revisions (r0 -> r1 -> r0)', () => {
    const start = applySettingsSnapshot(emptySettingsSnapshot<{ display: { on: boolean } }>(), {
      epoch: 'E1',
      revision: 'r0',
      version: 0,
      settings: { display: { on: true } },
    });
    const afterFirstWs = applyDisplayUpdate(start, {
      epoch: 'E1',
      previous: 'r0',
      revision: 'r1',
      version: 1,
      display: { on: false },
      changed: true,
    });
    const afterSecondWs = applyDisplayUpdate(afterFirstWs, {
      epoch: 'E1',
      previous: 'r1',
      revision: 'r0',
      version: 2,
      display: { on: true },
      changed: true,
    });
    expect(
      applyDisplayUpdate(afterSecondWs, {
        epoch: 'E1',
        previous: 'r0',
        revision: 'r1',
        version: 1,
        display: { on: false },
        changed: true,
      }),
    ).toBe(afterSecondWs);
    expect(afterSecondWs).toMatchObject({
      epoch: 'E1',
      revision: 'r0',
      version: 2,
      settings: { display: { on: true } },
      pending: [],
      syncNeeded: false,
    });
  });

  it('reconciles a concurrent plugin save and display update in both delivery orders', () => {
    const base = applySettingsSnapshot(
      emptySettingsSnapshot<{ display: { on: boolean }; plugins: { clock: { on: boolean } } }>(),
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true }, plugins: { clock: { on: false } } },
      },
    );
    const pluginSave = {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
    };
    const displayUpdate = {
      epoch: 'E1',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { on: false },
      changed: true,
    };

    const pluginFirst = applyDisplayUpdate(applySettingsSnapshot(base, pluginSave), displayUpdate);
    const displayFirst = applySettingsSnapshot(applyDisplayUpdate(base, displayUpdate), pluginSave);

    const expected = {
      epoch: 'E1',
      epochSeq: 1,
      minEpochSeq: 0,
      revision: 'r2',
      version: 2,
      targetVersion: 2,
      settings: { display: { on: false }, plugins: { clock: { on: true } } },
      pending: [],
      retiredEpochs: [],
      syncNeeded: false,
    };
    expect(pluginFirst).toEqual(expected);
    expect(displayFirst).toEqual(expected);
  });

  it('replays out-of-order ABA display updates once the intervening snapshot arrives', () => {
    const base = applySettingsSnapshot(
      emptySettingsSnapshot<{ display: { on: boolean }; plugins: { clock: { on: boolean } } }>(),
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true }, plugins: { clock: { on: false } } },
      },
    );
    const afterSecond = applyDisplayUpdate(base, {
      epoch: 'E1',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { on: false },
      changed: true,
    });
    const afterThird = applyDisplayUpdate(afterSecond, {
      epoch: 'E1',
      previous: 'r2',
      revision: 'r1',
      version: 3,
      display: { on: true },
      changed: true,
    });
    expect(afterThird.version).toBe(0);
    expect(afterThird.syncNeeded).toBe(true);
    expect(afterThird.pending).toHaveLength(2);
    const settled = applySettingsSnapshot(afterThird, {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
    });
    expect(settled).toMatchObject({
      epoch: 'E1',
      revision: 'r1',
      version: 3,
      settings: { display: { on: true }, plugins: { clock: { on: true } } },
      pending: [],
      syncNeeded: false,
    });
  });

  it('rejects a delayed initial response from an older epoch without retiring the live epoch', () => {
    const initial = emptySettingsSnapshot<{ display: { on: boolean } }>();
    const startedEpochSeq = initial.epochSeq;
    const sawLive = observeServerState(initial, 'E2', 0);
    const liveDisplay = applyDisplayUpdate(sawLive, {
      epoch: 'E2',
      previous: 'r0',
      revision: 'r1',
      version: 1,
      display: { on: false },
      changed: true,
    });
    const afterLateSnapshot = applySettingsSnapshot(
      liveDisplay,
      {
        epoch: 'E1',
        revision: 'r9',
        version: 9,
        settings: { display: { on: true } },
      },
      startedEpochSeq,
    );
    expect(afterLateSnapshot.epoch).toBe('E2');
    expect(afterLateSnapshot.retiredEpochs).not.toContain('E2');
    expect(afterLateSnapshot.pending).toHaveLength(1);
    expect(afterLateSnapshot.syncNeeded).toBe(true);

    const afterLateDisplay = applyDisplayUpdate(
      afterLateSnapshot,
      {
        epoch: 'E1',
        previous: 'r8',
        revision: 'r9',
        version: 9,
        display: { on: true },
        changed: true,
      },
      startedEpochSeq,
    );
    expect(afterLateDisplay).toBe(afterLateSnapshot);

    const synced = applySettingsSnapshot(
      afterLateDisplay,
      {
        epoch: 'E2',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
      },
      afterLateDisplay.epochSeq,
    );
    expect(synced).toMatchObject({
      epoch: 'E2',
      revision: 'r1',
      version: 1,
      settings: { display: { on: false } },
      pending: [],
      syncNeeded: false,
    });
  });

  it('retries failed synchronization with bounded backoff and preserves queued requests', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let needed = true;
      const holder: { runner?: ReturnType<typeof createSyncRunner> } = {};
      holder.runner = createSyncRunner({
        baseDelayMs: 500,
        maxDelayMs: 2000,
        isNeeded: () => needed,
        run: async () => {
          calls += 1;
          if (calls === 1) {
            holder.runner?.trigger();
            throw new Error('offline');
          }
          if (calls === 2) throw new Error('still offline');
          needed = false;
        },
      });
      holder.runner.trigger();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(499);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(3);
      expect(needed).toBe(false);

      needed = true;
      let cancelCalls = 0;
      const cancellable = createSyncRunner({
        baseDelayMs: 500,
        isNeeded: () => needed,
        run: async () => {
          cancelCalls += 1;
          throw new Error('boom');
        },
      });
      cancellable.trigger();
      await Promise.resolve();
      await Promise.resolve();
      cancellable.cancel();
      await vi.advanceTimersByTimeAsync(5000);
      expect(cancelCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards plugin draft resets and reconciles edits and stale responses safely', () => {
    expect(shouldResetPluginDraft('weather', 'weather', 3, 3)).toBe(true);
    expect(shouldResetPluginDraft('clock', 'weather', 3, 3)).toBe(false);
    expect(shouldResetPluginDraft('weather', 'weather', 4, 3)).toBe(false);
    expect(shouldResetPluginDraft(null, 'weather', 3, 3)).toBe(false);

    expect(
      reconcilePluginSave({
        activePluginId: 'weather',
        targetPluginId: 'weather',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 2,
        startedGeneration: 1,
        saveBaseRevision: 'r0',
        currentBaseRevision: 'r0',
        beforeConfig: { interrupt: 'danger' },
        submittedConfig: { interrupt: 'never' },
        responseConfig: { interrupt: 'never' },
        currentDraftConfig: { interrupt: 'all' },
        responseEpoch: 'E1',
        responseVersion: 1,
        responseRevision: 'r1',
        liveEpoch: 'E1',
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'advance-base', revision: 'r1' });

    expect(
      reconcilePluginSave({
        activePluginId: 'weather',
        targetPluginId: 'weather',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 1,
        startedGeneration: 1,
        saveBaseRevision: 'r0',
        currentBaseRevision: 'r0',
        beforeConfig: { interrupt: 'danger' },
        submittedConfig: { interrupt: 'never' },
        responseConfig: { interrupt: 'never' },
        currentDraftConfig: { interrupt: 'never' },
        responseEpoch: 'E1',
        responseVersion: 1,
        responseRevision: 'r1',
        liveEpoch: 'E1',
        liveVersion: 2,
      }),
    ).toEqual({ kind: 'sync-live' });

    expect(
      reconcilePluginSave({
        activePluginId: 'weather',
        targetPluginId: 'weather',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 2,
        startedGeneration: 1,
        saveBaseRevision: 'r0',
        currentBaseRevision: 'r0',
        beforeConfig: { interrupt: 'danger' },
        submittedConfig: { interrupt: 'never' },
        responseConfig: { interrupt: 'never' },
        currentDraftConfig: { interrupt: 'all' },
        responseEpoch: 'E1',
        responseVersion: 1,
        responseRevision: 'r1',
        liveEpoch: 'E1',
        liveVersion: 2,
      }),
    ).toEqual({ kind: 'ignore' });
  });

  it('prevents Keep saved during a delayed secret replacement from deleting the replacement', () => {
    const files = { settings: '/data/settings.json', secrets: '/data/secrets.json' };
    const githubForm: FormNode = {
      properties: {
        token: { secret: true },
        repo: {},
      },
    };
    const vault = new Vault(files, new CrashDisk());
    const initial = vault.prepare('github', githubForm, { token: 'ghp_first', repo: 'acme/one' });
    vault.save(
      (settings: Settings): Settings => ({
        ...settings,
        plugins: { ...settings.plugins, github: { on: true, config: initial.stored } },
      }),
      { added: { github: initial.added } },
    );
    const r0 = vault.revision;
    const beforeConfig = vault.settings.plugins['github']?.config ?? null;
    const oldRef = beforeConfig?.['token'];

    const submittedConfig = { token: 'ghp_second', repo: 'acme/one' };
    const replaced = vault.prepare('github', githubForm, submittedConfig);
    vault.save(
      (settings: Settings): Settings => ({
        ...settings,
        plugins: { ...settings.plugins, github: { on: true, config: replaced.stored } },
      }),
      { revision: r0, added: { github: replaced.added } },
    );
    const r1 = vault.revision;
    const responseConfig = vault.settings.plugins['github']?.config ?? null;
    const keptOldDraft = { token: oldRef, repo: 'acme/one' };

    expect(hasSecretRefChange(beforeConfig, submittedConfig, responseConfig, keptOldDraft)).toBe(true);
    expect(
      reconcilePluginSave({
        activePluginId: 'github',
        targetPluginId: 'github',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 2,
        startedGeneration: 1,
        saveBaseRevision: r0,
        currentBaseRevision: r0,
        beforeConfig,
        submittedConfig,
        responseConfig,
        currentDraftConfig: keptOldDraft,
        responseEpoch: vault.epoch,
        responseVersion: vault.version,
        responseRevision: r1,
        liveEpoch: vault.epoch,
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'ignore' });

    const staleAttempt = vault.prepare('github', githubForm, keptOldDraft);
    expect(() =>
      vault.save(
        (settings: Settings): Settings => ({
          ...settings,
          plugins: { ...settings.plugins, github: { on: true, config: staleAttempt.stored } },
        }),
        { revision: r0, added: { github: staleAttempt.added } },
      ),
    ).toThrow(ConflictError);
    expect(vault.resolved.settings.plugins['github']?.config['token']).toBe('ghp_second');

    expect(
      reconcilePluginSave({
        activePluginId: 'github',
        targetPluginId: 'github',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 2,
        startedGeneration: 1,
        saveBaseRevision: r0,
        currentBaseRevision: r0,
        beforeConfig,
        submittedConfig,
        responseConfig,
        currentDraftConfig: { token: 'ghp_third', repo: 'acme/two' },
        responseEpoch: vault.epoch,
        responseVersion: vault.version,
        responseRevision: r1,
        liveEpoch: vault.epoch,
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'ignore' });

    expect(hasSecretRefChange({ token: oldRef }, { token: '' }, { token: '' }, { token: '' })).toBe(true);
    expect(
      hasSecretRefChange({}, { token: 'ghp_new' }, { token: { $secret: 's1' } }, { token: 'ghp_other' }),
    ).toBe(true);
    expect(
      hasSecretRefChange(
        { token: oldRef, repo: 'acme/one' },
        { token: oldRef, repo: 'acme/two' },
        { token: oldRef, repo: 'acme/two' },
        { token: oldRef, repo: 'acme/three' },
      ),
    ).toBe(false);
    expect(
      reconcilePluginSave({
        activePluginId: 'github',
        targetPluginId: 'github',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 2,
        startedGeneration: 1,
        saveBaseRevision: r0,
        currentBaseRevision: r0,
        beforeConfig: { token: oldRef, repo: 'acme/one' },
        submittedConfig: { token: oldRef, repo: 'acme/two' },
        responseConfig: { token: oldRef, repo: 'acme/two' },
        currentDraftConfig: { token: oldRef, repo: 'acme/three' },
        responseEpoch: vault.epoch,
        responseVersion: 1,
        responseRevision: r1,
        liveEpoch: vault.epoch,
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'advance-base', revision: r1 });
  });

  it('rejects advancing base revision for a recreated draft after switching away and back', () => {
    const files = { settings: '/data/settings.json', secrets: '/data/secrets.json' };
    const vault = new Vault(files, new CrashDisk());
    vault.save((settings: Settings): Settings => ({
      ...settings,
      plugins: { ...settings.plugins, weather: { on: false, config: { interrupt: 'danger' } } },
    }));
    const r0 = vault.revision;
    vault.save(
      (settings: Settings): Settings => ({
        ...settings,
        plugins: { ...settings.plugins, weather: { on: false, config: { interrupt: 'never' } } },
      }),
      { revision: r0 },
    );
    const r1 = vault.revision;

    expect(
      reconcilePluginSave({
        activePluginId: 'weather',
        targetPluginId: 'weather',
        currentDraftId: 3,
        startedDraftId: 1,
        currentGeneration: 4,
        startedGeneration: 2,
        saveBaseRevision: r0,
        currentBaseRevision: r0,
        beforeConfig: { interrupt: 'danger' },
        submittedConfig: { interrupt: 'never' },
        responseConfig: { interrupt: 'never' },
        currentDraftConfig: { interrupt: 'danger' },
        responseEpoch: vault.epoch,
        responseVersion: vault.version,
        responseRevision: r1,
        liveEpoch: vault.epoch,
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'ignore' });

    expect(() =>
      vault.save(
        (settings: Settings): Settings => ({
          ...settings,
          plugins: { ...settings.plugins, weather: { on: true, config: { interrupt: 'danger' } } },
        }),
        { revision: r0 },
      ),
    ).toThrow(ConflictError);
    expect(vault.settings.plugins['weather']).toEqual({ on: false, config: { interrupt: 'never' } });

    expect(
      reconcilePluginSave({
        activePluginId: 'weather',
        targetPluginId: 'weather',
        currentDraftId: 1,
        startedDraftId: 1,
        currentGeneration: 3,
        startedGeneration: 2,
        saveBaseRevision: r0,
        currentBaseRevision: r0,
        beforeConfig: { interrupt: 'danger' },
        submittedConfig: { interrupt: 'never' },
        responseConfig: { interrupt: 'never' },
        currentDraftConfig: { interrupt: 'all' },
        responseEpoch: vault.epoch,
        responseVersion: vault.version,
        responseRevision: r1,
        liveEpoch: vault.epoch,
        liveVersion: 0,
      }),
    ).toEqual({ kind: 'advance-base', revision: r1 });
  });

  it('keeps epoch sequencing monotonic across sign-out so delayed old-session responses cannot retire a live epoch', () => {
    const e1 = applySettingsSnapshot(emptySettingsSnapshot<{ display: { on: boolean } }>(), {
      epoch: 'E1',
      revision: 'r0',
      version: 0,
      settings: { display: { on: true } },
    });
    const startedEpochSeq = e1.epochSeq;
    const afterSignOut = resetSettingsSnapshot(e1);
    expect(afterSignOut.epochSeq).toBe(2);
    expect(afterSignOut.minEpochSeq).toBe(2);

    expect(
      applySettingsSnapshot(
        afterSignOut,
        { epoch: 'E1', revision: 'r1', version: 1, settings: { display: { on: false } } },
        startedEpochSeq,
      ),
    ).toBe(afterSignOut);
    expect(
      applyDisplayUpdate(
        afterSignOut,
        {
          epoch: 'E1',
          previous: 'r0',
          revision: 'r1',
          version: 1,
          display: { on: false },
          changed: true,
        },
        startedEpochSeq,
      ),
    ).toBe(afterSignOut);

    const e2Loaded = applySettingsSnapshot(
      afterSignOut,
      { epoch: 'E2', revision: 'r0', version: 0, settings: { display: { on: true } } },
      afterSignOut.epochSeq,
    );
    const afterLateE1 = applySettingsSnapshot(
      e2Loaded,
      { epoch: 'E1', revision: 'r9', version: 9, settings: { display: { on: false } } },
      startedEpochSeq,
    );
    expect(afterLateE1).toBe(e2Loaded);
    expect(afterLateE1.epoch).toBe('E2');
    expect(afterLateE1.retiredEpochs).not.toContain('E2');

    const e2Next = applyDisplayUpdate(
      afterLateE1,
      {
        epoch: 'E2',
        previous: 'r0',
        revision: 'r1',
        version: 1,
        display: { on: false },
        changed: true,
      },
      afterLateE1.epochSeq,
    );
    expect(e2Next).toMatchObject({
      epoch: 'E2',
      revision: 'r1',
      version: 1,
      settings: { display: { on: false } },
    });

    const reloggedE1 = applySettingsSnapshot(
      afterSignOut,
      { epoch: 'E1', revision: 'r5', version: 5, settings: { display: { on: true } } },
      afterSignOut.epochSeq,
    );
    expect(
      applySettingsSnapshot(
        reloggedE1,
        { epoch: 'E1', revision: 'r6', version: 6, settings: { display: { on: false } } },
        startedEpochSeq,
      ),
    ).toBe(reloggedE1);
  });

  it('syncs live plugin statuses from state broadcasts and guards metadata writes against stale responses', () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    const base = emptyDashboardState<TestSettings, TestPlugin>();
    const earlyWs = applyServerStateSnapshot(base, {
      epoch: 'E1',
      version: 2,
      statuses: { clock: { status: 'running', message: null } },
    });
    expect(earlyWs.liveStatuses?.byPlugin).toEqual({ clock: { status: 'running', message: null } });
    expect(earlyWs.statusSeq).toBe(1);

    const initialSync = applySettingsSyncState(earlyWs, {
      epoch: 'E1',
      revision: 'r0',
      version: 0,
      settings: { display: { on: true } },
      lostSecrets: {},
      plugins: [{ id: 'clock', status: 'off', message: null }],
    });
    expect(initialSync.accepted).toBe(true);
    expect(initialSync.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
    expect(initialSync.state.liveStatuses?.byPlugin).toEqual({
      clock: { status: 'running', message: null },
    });

    const syncedV2 = applySettingsSyncState(initialSync.state, {
      epoch: 'E1',
      revision: 'r2',
      version: 2,
      settings: { display: { on: true } },
      lostSecrets: { github: ['old'] },
      plugins: [{ id: 'clock', status: 'running', message: null }],
    });
    expect(syncedV2.accepted).toBe(true);
    expect(syncedV2.state.liveStatuses?.byPlugin).toEqual({ clock: { status: 'running', message: null } });

    const turnedOff = applyServerStateSnapshot(syncedV2.state, {
      epoch: 'E1',
      version: 3,
      statuses: { clock: { status: 'off', message: null } },
    });
    expect(turnedOff.plugins[0]).toEqual({ id: 'clock', status: 'off', message: null });
    expect(turnedOff.snapshot.syncNeeded).toBe(true);

    const staleWs = applyServerStateSnapshot(turnedOff, {
      epoch: 'E1',
      version: 1,
      statuses: { clock: { status: 'running', message: null } },
    });
    expect(staleWs.plugins[0]).toEqual({ id: 'clock', status: 'off', message: null });

    const stalePluginSave = applyPluginSaveState(turnedOff, {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { on: false } },
      pluginId: 'clock',
      plugin: { id: 'clock', status: 'running', message: null },
      lostSecrets: ['stale'],
    });
    expect(stalePluginSave.accepted).toBe(false);
    expect(stalePluginSave.state).toBe(turnedOff);

    const behindTargetSave = applyPluginSaveState(initialSync.state, {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { on: true } },
      pluginId: 'clock',
      plugin: { id: 'clock', status: 'off', message: null },
      lostSecrets: ['missing'],
    });
    expect(behindTargetSave.accepted).toBe(true);
    expect(behindTargetSave.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
    expect(behindTargetSave.state.lostSecrets).toEqual({ clock: ['missing'] });

    const staleSync = applySettingsSyncState(
      syncedV2.state,
      {
        epoch: 'E0',
        revision: 'r9',
        version: 9,
        settings: { display: { on: false } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'off', message: null }],
      },
      0,
    );
    expect(staleSync.accepted).toBe(false);
    expect(staleSync.state.plugins).toBe(syncedV2.state.plugins);
    expect(staleSync.state.lostSecrets).toBe(syncedV2.state.lostSecrets);
  });

  it('ignores delayed auth-status checks superseded by newer checks or sign-out invalidation', async () => {
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const req401 = deferred<{ authenticated: boolean }>();
    const reqWs = deferred<{ authenticated: boolean }>();
    const reqLogin = deferred<{ authenticated: boolean }>();
    const queue = [req401.promise, reqWs.promise, reqLogin.promise];
    const seen: { authenticated: boolean; tag: string }[] = [];
    const runner = createAuthCheckRunner({
      fetchStatus: async () => {
        const next = queue.shift();
        if (!next) throw new Error('unexpected call');
        return next;
      },
      fallbackStatus: () => ({ authenticated: false }),
      onResult: (status, opts) => {
        seen.push({
          authenticated: status.authenticated,
          tag: opts.closeSocketIfUnauthenticated ? '401' : opts.reconnectIfAuthenticated ? 'ws' : 'login',
        });
      },
    });

    const p401 = runner.run({ reconnectIfAuthenticated: true, closeSocketIfUnauthenticated: true });
    const pWs = runner.run({ reconnectIfAuthenticated: true });
    reqWs.resolve({ authenticated: false });
    await pWs;

    const pLogin = runner.run();
    reqLogin.resolve({ authenticated: true });
    await pLogin;

    req401.resolve({ authenticated: false });
    await p401;
    expect(seen).toEqual([
      { authenticated: false, tag: 'ws' },
      { authenticated: true, tag: 'login' },
    ]);

    const inFlightTrue = deferred<{ authenticated: boolean }>();
    const inFlightReject = deferred<{ authenticated: boolean }>();
    const secondQueue = [inFlightTrue.promise, inFlightReject.promise];
    const afterInvalidate: boolean[] = [];
    const invalidatable = createAuthCheckRunner({
      fetchStatus: async () => {
        const next = secondQueue.shift();
        if (!next) throw new Error('unexpected call');
        return next;
      },
      fallbackStatus: () => ({ authenticated: false }),
      onResult: (status) => {
        afterInvalidate.push(status.authenticated);
      },
    });

    const pTrue = invalidatable.run();
    invalidatable.invalidate();
    inFlightTrue.resolve({ authenticated: true });
    await pTrue;

    const pReject = invalidatable.run();
    invalidatable.invalidate();
    inFlightReject.reject(new Error('network down'));
    await pReject;
    expect(afterInvalidate).toEqual([]);
  });

  it('preserves newer live plugin statuses against mismatched revisions and equal-version HTTP metadata', () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off' | 'held';
      message: string | null;
    }

    const initial = emptyDashboardState<TestSettings, TestPlugin>();
    const startedStatusSeq = initial.statusSeq;
    const wsRunning = applyServerStateSnapshot(initial, {
      epoch: 'E1',
      version: 1,
      statuses: { clock: { status: 'running', message: null } },
    });
    const mismatched = applySettingsSyncState(
      wsRunning,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'off', message: null }],
        pluginsRevision: 'r0',
      },
      initial.snapshot.epochSeq,
      startedStatusSeq,
    );
    expect(mismatched.accepted).toBe(true);
    expect(mismatched.mismatchedPlugins).toBe(true);
    expect(mismatched.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
    expect(mismatched.state.pluginsSyncNeeded).toBe(true);
    expect(dashboardNeedsSync(mismatched.state)).toBe(true);

    const mismatchBeforeWs = applySettingsSyncState(initial, {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { on: true } },
      lostSecrets: {},
      plugins: [{ id: 'clock', status: 'off', message: null }],
      pluginsRevision: 'r0',
    });
    expect(mismatchBeforeWs.mismatchedPlugins).toBe(true);
    expect(mismatchBeforeWs.state.pluginsSyncNeeded).toBe(true);
    expect(dashboardNeedsSync(mismatchBeforeWs.state)).toBe(true);

    const matched = applySettingsSyncState(
      mismatchBeforeWs.state,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r1',
      },
      undefined,
      undefined,
      { fullLoad: true },
    );
    expect(matched.mismatchedPlugins).toBe(false);
    expect(matched.state.pluginsSyncNeeded).toBe(false);
    expect(matched.state.fullLoadNeeded).toBe(false);
    expect(dashboardNeedsSync(matched.state)).toBe(false);
    expect(matched.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });

    const beforeHeldSeq = matched.state.statusSeq;
    const heldByWs = applyServerStateSnapshot(matched.state, {
      epoch: 'E1',
      version: 1,
      statuses: { clock: { status: 'held', message: 'Plugin timed out' } },
    });
    expect(heldByWs.plugins[0]).toEqual({ id: 'clock', status: 'held', message: 'Plugin timed out' });

    const lateSameVersionSync = applySettingsSyncState(
      heldByWs,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r1',
      },
      heldByWs.snapshot.epochSeq,
      beforeHeldSeq,
    );
    expect(lateSameVersionSync.state.plugins[0]).toEqual({
      id: 'clock',
      status: 'held',
      message: 'Plugin timed out',
    });

    const lateSameVersionSave = applyPluginSaveState(
      heldByWs,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        pluginId: 'clock',
        plugin: { id: 'clock', status: 'running', message: null },
        lostSecrets: [],
      },
      heldByWs.snapshot.epochSeq,
      beforeHeldSeq,
    );
    expect(lateSameVersionSave.state.plugins[0]).toEqual({
      id: 'clock',
      status: 'held',
      message: 'Plugin timed out',
    });

    const newerVersionSave = applyPluginSaveState(
      heldByWs,
      {
        epoch: 'E1',
        revision: 'r2',
        version: 2,
        settings: { display: { on: true } },
        pluginId: 'clock',
        plugin: { id: 'clock', status: 'running', message: null },
        lostSecrets: [],
      },
      heldByWs.snapshot.epochSeq,
      beforeHeldSeq,
    );
    expect(newerVersionSave.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
    expect(newerVersionSave.state.liveStatuses).toBeNull();

    const releasedAfterHeld = applyPluginsReplacedState(
      heldByWs,
      [{ id: 'clock', status: 'running', message: null }],
      heldByWs.snapshot.epochSeq,
      heldByWs.statusSeq,
    );
    expect(releasedAfterHeld.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
    const delayedRevertAfterRelease = applySettingsSyncState(
      releasedAfterHeld,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'held', message: 'Plugin timed out' }],
        pluginsRevision: 'r1',
      },
      heldByWs.snapshot.epochSeq,
      heldByWs.statusSeq,
    );
    expect(delayedRevertAfterRelease.state.plugins[0]).toEqual({
      id: 'clock',
      status: 'running',
      message: null,
    });
  });

  it('retries a full initial load when the server restarts before initial responses arrive', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let state = emptyDashboardState<TestSettings, TestPlugin>();
    let fullLoadNeeded = true;
    let logs: string[] = [];
    let media: string[] = [];
    let settingsCalls = 0;
    let logsCalls = 0;
    let mediaCalls = 0;

    const loadAll = async (snapshot: {
      epoch: string;
      revision: string;
      version: number;
      logs: string[];
      media: string[];
    }) => {
      const startedEpochSeq = state.snapshot.epochSeq;
      const startedStatusSeq = state.statusSeq;
      settingsCalls += 1;
      logsCalls += 1;
      mediaCalls += 1;
      const result = applySettingsSyncState(
        state,
        {
          epoch: snapshot.epoch,
          revision: snapshot.revision,
          version: snapshot.version,
          settings: { display: { on: true } },
          lostSecrets: {},
          plugins: [{ id: 'clock', status: 'running', message: null }],
          pluginsRevision: snapshot.revision,
        },
        startedEpochSeq,
        startedStatusSeq,
      );
      state = result.state;
      if (!result.accepted) return { accepted: false, mismatchedPlugins: false };
      fullLoadNeeded = false;
      logs = snapshot.logs;
      media = snapshot.media;
      return { accepted: true, mismatchedPlugins: result.mismatchedPlugins };
    };

    const e1StartedEpochSeq = state.snapshot.epochSeq;
    const e1StartedStatusSeq = state.statusSeq;
    settingsCalls += 1;
    logsCalls += 1;
    mediaCalls += 1;

    state = applyServerStateSnapshot(state, {
      epoch: 'E2',
      version: 0,
      statuses: { clock: { status: 'running', message: null } },
    });

    const rejectedE1 = applySettingsSyncState(
      state,
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'off', message: null }],
        pluginsRevision: 'r0',
      },
      e1StartedEpochSeq,
      e1StartedStatusSeq,
    );
    state = rejectedE1.state;
    expect(rejectedE1.accepted).toBe(false);
    expect(state.snapshot.syncNeeded).toBe(true);
    expect(fullLoadNeeded).toBe(true);
    expect(logs).toEqual([]);
    expect(media).toEqual([]);

    const runner = createSyncRunner({
      isNeeded: () => state.snapshot.syncNeeded || fullLoadNeeded,
      run: async () => {
        if (fullLoadNeeded) {
          await loadAll({
            epoch: 'E2',
            revision: 'r0',
            version: 0,
            logs: ['booted'],
            media: ['cover.png'],
          });
        }
      },
    });
    runner.trigger();
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsCalls).toBe(2);
    expect(logsCalls).toBe(2);
    expect(mediaCalls).toBe(2);
    expect(fullLoadNeeded).toBe(false);
    expect(state.snapshot.syncNeeded).toBe(false);
    expect(state.snapshot.epoch).toBe('E2');
    expect(logs).toEqual(['booted']);
    expect(media).toEqual(['cover.png']);
  });

  it('keeps initial-load retry alive across the first WebSocket state after a failed load', async () => {
    vi.useFakeTimers();
    try {
      interface TestSettings {
        display: { on: boolean };
      }
      interface TestPlugin {
        id: string;
        status: 'running' | 'off';
        message: string | null;
      }

      let state = emptyDashboardState<TestSettings, TestPlugin>();
      let calls = 0;
      let online = false;
      const runner = createSyncRunner({
        baseDelayMs: 500,
        isNeeded: () => dashboardNeedsSync(state),
        run: async () => {
          calls += 1;
          if (!online) throw new Error('offline');
          state = applySettingsSyncState(
            state,
            {
              epoch: 'E1',
              revision: 'r0',
              version: 0,
              settings: { display: { on: true } },
              lostSecrets: {},
              plugins: [{ id: 'clock', status: 'running', message: null }],
              pluginsRevision: 'r0',
            },
            state.snapshot.epochSeq,
            state.statusSeq,
            { fullLoad: true },
          ).state;
        },
      });

      runner.trigger();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(state.fullLoadNeeded).toBe(true);
      expect(dashboardNeedsSync(state)).toBe(true);

      state = applyServerStateSnapshot(state, {
        epoch: 'E1',
        version: 0,
        statuses: { clock: { status: 'running', message: null } },
      });
      expect(state.snapshot.syncNeeded).toBe(false);
      expect(state.fullLoadNeeded).toBe(true);
      expect(dashboardNeedsSync(state)).toBe(true);

      online = true;
      await vi.advanceTimersByTimeAsync(500);
      expect(calls).toBe(2);
      expect(state.fullLoadNeeded).toBe(false);
      expect(dashboardNeedsSync(state)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps synchronous WebSocket and HTTP transitions consistent and retries full load for E2', () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let current = emptyDashboardState<TestSettings, TestPlugin>();
    let logs: string[] = [];
    let media: string[] = [];
    let engineLabel = '';

    const startedEpochSeq = current.snapshot.epochSeq;
    const startedStatusSeq = current.statusSeq;

    current = applyServerStateSnapshot(current, {
      epoch: 'E2',
      version: 0,
      statuses: { clock: { status: 'running', message: null } },
    });

    const rejected = applySettingsSyncState(
      current,
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: false } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'off', message: null }],
        pluginsRevision: 'r0',
      },
      startedEpochSeq,
      startedStatusSeq,
      { fullLoad: true },
    );
    current = rejected.state;
    expect(rejected.accepted).toBe(false);
    expect(current.fullLoadNeeded).toBe(true);
    expect(logs).toEqual([]);
    expect(media).toEqual([]);
    expect(engineLabel).toBe('');

    const e2Loaded = applySettingsSyncState(
      current,
      {
        epoch: 'E2',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r0',
      },
      current.snapshot.epochSeq,
      current.statusSeq,
      { fullLoad: true },
    );
    current = e2Loaded.state;
    if (e2Loaded.accepted) {
      logs = ['e2-log'];
      media = ['e2-cover.png'];
      engineLabel = 'e2';
    }
    expect(e2Loaded.accepted).toBe(true);
    expect(current.fullLoadNeeded).toBe(false);
    expect(current.snapshot.epoch).toBe('E2');
    expect(logs).toEqual(['e2-log']);
    expect(media).toEqual(['e2-cover.png']);
    expect(engineLabel).toBe('e2');
  });

  it('tracks unresolved plugin metadata sync independently of contiguous display updates', () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    const base = emptyDashboardState<TestSettings, TestPlugin>();
    const mismatched = applySettingsSyncState(
      base,
      {
        epoch: 'E1',
        revision: 'r1',
        version: 1,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'off', message: null }],
        pluginsRevision: 'r0',
      },
      base.snapshot.epochSeq,
      base.statusSeq,
      { fullLoad: true },
    );
    expect(mismatched.state.fullLoadNeeded).toBe(false);
    expect(mismatched.state.pluginsSyncNeeded).toBe(true);
    expect(mismatched.state.snapshot.syncNeeded).toBe(false);
    expect(dashboardNeedsSync(mismatched.state)).toBe(true);

    const afterDisplay = {
      ...mismatched.state,
      snapshot: applyDisplayUpdate(mismatched.state.snapshot, {
        epoch: 'E1',
        previous: 'r1',
        revision: 'r2',
        version: 2,
        display: { on: false },
        changed: true,
      }),
    };
    expect(afterDisplay.snapshot.syncNeeded).toBe(false);
    expect(afterDisplay.pluginsSyncNeeded).toBe(true);
    expect(dashboardNeedsSync(afterDisplay)).toBe(true);

    const afterSettingsOnly = applySettingsSyncState(afterDisplay, {
      epoch: 'E1',
      revision: 'r3',
      version: 3,
      settings: { display: { on: false } },
      lostSecrets: {},
    });
    expect(afterSettingsOnly.state.pluginsSyncNeeded).toBe(true);
    expect(dashboardNeedsSync(afterSettingsOnly.state)).toBe(true);

    const synced = applySettingsSyncState(afterSettingsOnly.state, {
      epoch: 'E1',
      revision: 'r3',
      version: 3,
      settings: { display: { on: false } },
      lostSecrets: {},
      plugins: [{ id: 'clock', status: 'running', message: null }],
      pluginsRevision: 'r3',
    });
    expect(synced.state.pluginsSyncNeeded).toBe(false);
    expect(dashboardNeedsSync(synced.state)).toBe(false);
    expect(synced.state.plugins[0]).toEqual({ id: 'clock', status: 'running', message: null });
  });

  it('suppresses rejected requests from a previous session after a new session succeeds', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let rejectSession1!: (reason?: unknown) => void;
    const session1Promise = new Promise<never>((_resolve, reject) => {
      rejectSession1 = reject;
    });
    let authSession = 0;
    let authenticated = true;
    let dashboard = emptyDashboardState<TestSettings, TestPlugin>();
    const errors: string[] = [];

    const runLoad = async (promise: Promise<TestSettings>) => {
      const startedAuthSession = authSession;
      try {
        const settings = await promise;
        if (!authenticated || startedAuthSession !== authSession) return;
        dashboard = applySettingsSyncState(
          dashboard,
          {
            epoch: 'E2',
            revision: 'r0',
            version: 0,
            settings,
            lostSecrets: {},
            plugins: [{ id: 'clock', status: 'running', message: null }],
            pluginsRevision: 'r0',
          },
          dashboard.snapshot.epochSeq,
          dashboard.statusSeq,
          { fullLoad: true },
        ).state;
      } catch (cause) {
        if (!authenticated || startedAuthSession !== authSession) return;
        errors.push(cause instanceof Error ? cause.message : String(cause));
      }
    };

    const p1 = runLoad(session1Promise);
    authSession += 1;
    dashboard = resetDashboardState(dashboard);
    authenticated = true;

    await runLoad(Promise.resolve({ display: { on: true } }));
    expect(dashboard.snapshot.epoch).toBe('E2');
    expect(dashboard.fullLoadNeeded).toBe(false);
    expect(errors).toEqual([]);

    rejectSession1(new Error('old session failure'));
    await p1;
    expect(errors).toEqual([]);
    expect(dashboard.snapshot.epoch).toBe('E2');
    expect(dashboard.fullLoadNeeded).toBe(false);
  });

  it('lets a new session finish loading on a shared sync runner while an old request is hung', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let rejectE1!: (reason?: unknown) => void;
    const e1Load = new Promise<TestSettings>((_resolve, reject) => {
      rejectE1 = reject;
    });
    let resolveE2!: (value: TestSettings) => void;
    const e2Load = new Promise<TestSettings>((resolve) => {
      resolveE2 = resolve;
    });

    let authSession = 0;
    const authenticated = true;
    let dashboard = emptyDashboardState<TestSettings, TestPlugin>();
    const errors: string[] = [];
    let runs = 0;

    const runner = createSyncRunner({
      isNeeded: () => authenticated && dashboardNeedsSync(dashboard),
      onError: (cause) => {
        errors.push(cause instanceof Error ? cause.message : String(cause));
      },
      run: async () => {
        runs += 1;
        const startedAuthSession = authSession;
        const startedEpochSeq = dashboard.snapshot.epochSeq;
        const startedStatusSeq = dashboard.statusSeq;
        const epoch = startedAuthSession === 0 ? 'E1' : 'E2';
        const settings = await (startedAuthSession === 0 ? e1Load : e2Load);
        if (!authenticated || startedAuthSession !== authSession) return;
        dashboard = applySettingsSyncState(
          dashboard,
          {
            epoch,
            revision: 'r0',
            version: 0,
            settings,
            lostSecrets: {},
            plugins: [{ id: 'clock', status: 'running', message: null }],
            pluginsRevision: 'r0',
          },
          startedEpochSeq,
          startedStatusSeq,
          { fullLoad: true },
        ).state;
      },
    });

    runner.trigger();
    expect(runs).toBe(1);

    authSession += 1;
    dashboard = resetDashboardState(dashboard);
    runner.cancel();

    dashboard = applyServerStateSnapshot(dashboard, {
      epoch: 'E2',
      version: 0,
      statuses: { clock: { status: 'running', message: null } },
    });
    runner.trigger();
    expect(runs).toBe(2);

    resolveE2({ display: { on: true } });
    await Promise.resolve();
    await Promise.resolve();

    expect(dashboard.snapshot.epoch).toBe('E2');
    expect(dashboard.fullLoadNeeded).toBe(false);
    expect(dashboardNeedsSync(dashboard)).toBe(false);
    expect(errors).toEqual([]);

    rejectE1(new Error('hung E1 failed'));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toEqual([]);
    expect(dashboard.snapshot.epoch).toBe('E2');
    expect(dashboard.fullLoadNeeded).toBe(false);
    expect(runs).toBe(2);
  });

  it('suppresses synchronization during deferred sign-out so E1 data cannot repopulate before E2', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let resolveLogout!: () => void;
    const logoutPromise = new Promise<void>((resolve) => {
      resolveLogout = resolve;
    });

    let authAuthenticated = true;
    let signingOut = false;
    let dashboard = applySettingsSyncState(
      emptyDashboardState<TestSettings, TestPlugin>(),
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r0',
      },
      0,
      0,
      { fullLoad: true },
    ).state;
    let logs = ['e1'];
    let media = ['e1.png'];
    let e1Reads = 0;
    expect(logs).toEqual(['e1']);
    expect(media).toEqual(['e1.png']);

    const isEffectiveAuthenticated = () => authAuthenticated && !signingOut;
    const runner = createSyncRunner({
      isNeeded: () => isEffectiveAuthenticated() && dashboardNeedsSync(dashboard),
      run: async () => {
        if (dashboard.snapshot.epoch === '' && !signingOut && authAuthenticated) {
          e1Reads += 1;
          dashboard = applySettingsSyncState(
            dashboard,
            {
              epoch: 'E2',
              revision: 'r0',
              version: 0,
              settings: { display: { on: false } },
              lostSecrets: {},
              plugins: [{ id: 'clock', status: 'off', message: null }],
              pluginsRevision: 'r0',
            },
            dashboard.snapshot.epochSeq,
            dashboard.statusSeq,
            { fullLoad: true },
          ).state;
          logs = ['e2'];
          media = ['e2.png'];
        }
      },
    });

    const syncEffect = () => {
      if (isEffectiveAuthenticated() && dashboardNeedsSync(dashboard)) runner.trigger();
      else runner.cancel();
    };

    signingOut = true;
    dashboard = resetDashboardState(dashboard);
    logs = [];
    media = [];
    runner.cancel();

    expect(isEffectiveAuthenticated()).toBe(false);
    syncEffect();
    expect(e1Reads).toBe(0);
    expect(logs).toEqual([]);
    expect(media).toEqual([]);
    expect(dashboard.fullLoadNeeded).toBe(true);

    resolveLogout();
    await logoutPromise;
    authAuthenticated = false;
    signingOut = false;
    syncEffect();
    expect(e1Reads).toBe(0);

    authAuthenticated = true;
    syncEffect();
    await Promise.resolve();
    await Promise.resolve();

    expect(e1Reads).toBe(1);
    expect(dashboard.snapshot.epoch).toBe('E2');
    expect(dashboard.fullLoadNeeded).toBe(false);
    expect(logs).toEqual(['e2']);
    expect(media).toEqual(['e2.png']);
  });

  it('skips queued sync runs when no longer needed and suppresses errors from cancelled runs', async () => {
    vi.useFakeTimers();
    try {
      let needed = true;
      let calls = 0;
      let resolveFirst!: () => void;
      const firstRun = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });

      const queuedRunner = createSyncRunner({
        isNeeded: () => needed,
        run: async () => {
          calls += 1;
          await firstRun;
          needed = false;
        },
      });

      queuedRunner.trigger();
      queuedRunner.trigger();
      expect(calls).toBe(1);
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);

      let rejectCancelled!: (reason?: unknown) => void;
      const cancelledRun = new Promise<void>((_resolve, reject) => {
        rejectCancelled = reject;
      });
      let errorCalls = 0;
      let retryCalls = 0;
      const cancellable = createSyncRunner({
        baseDelayMs: 500,
        isNeeded: () => true,
        onError: () => {
          errorCalls += 1;
        },
        run: async () => {
          retryCalls += 1;
          if (retryCalls === 1) await cancelledRun;
        },
      });

      cancellable.trigger();
      cancellable.cancel();
      rejectCancelled(new Error('HTTP 503'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(5000);
      expect(errorCalls).toBe(0);
      expect(retryCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects delayed wall and media callbacks from a signed-out session and preserves concurrent uploads', async () => {
    let authenticated = true;
    let authSession = 0;
    let walls: readonly { readonly id: string; readonly name: string }[] = [{ id: 'w1', name: 'E1 Wall' }];
    let media: readonly { readonly id: string }[] = [{ id: 'A' }, { id: 'B' }];

    const makeWallsHandler = (capturedSession: number) => (next: typeof walls) => {
      if (!isActiveSession(authenticated, capturedSession, authSession)) return;
      walls = next;
    };
    const makeMediaHandler =
      (capturedSession: number) => (next: typeof media | ((prev: typeof media) => typeof media)) => {
        if (!isActiveSession(authenticated, capturedSession, authSession)) return;
        media = typeof next === 'function' ? next(media) : next;
      };

    let resolveRename!: (next: typeof walls) => void;
    const renamePromise = new Promise<typeof walls>((resolve) => {
      resolveRename = resolve;
    });
    const e1WallsChanged = makeWallsHandler(authSession);
    const pendingRename = renamePromise.then((next) => e1WallsChanged(next));

    let resolveDelete!: () => void;
    const deletePromise = new Promise<void>((resolve) => {
      resolveDelete = resolve;
    });
    const e1MediaChanged = makeMediaHandler(authSession);
    const pendingDelete = deletePromise.then(() =>
      e1MediaChanged((prev) => prev.filter((item) => item.id !== 'A')),
    );

    authenticated = false;
    authSession += 1;
    walls = [];
    media = [];

    authenticated = true;
    const e2WallsChanged = makeWallsHandler(authSession);
    const e2MediaChanged = makeMediaHandler(authSession);
    e2WallsChanged([{ id: 'w2', name: 'E2 Wall' }]);
    e2MediaChanged([{ id: 'C' }, { id: 'B' }]);

    resolveRename([{ id: 'w1', name: 'Old E1' }]);
    resolveDelete();
    await Promise.all([pendingRename, pendingDelete]);

    expect(walls).toEqual([{ id: 'w2', name: 'E2 Wall' }]);
    expect(media).toEqual([{ id: 'C' }, { id: 'B' }]);

    e2WallsChanged([{ id: 'w2', name: 'E2 Wall Renamed' }]);
    expect(walls).toEqual([{ id: 'w2', name: 'E2 Wall Renamed' }]);

    let resolveDeleteB!: () => void;
    const deleteBPromise = new Promise<void>((resolve) => {
      resolveDeleteB = resolve;
    });
    const pendingDeleteB = deleteBPromise.then(() =>
      e2MediaChanged((prev) => prev.filter((item) => item.id !== 'B')),
    );
    e2MediaChanged((prev) => [{ id: 'D' }, ...prev]);
    resolveDeleteB();
    await pendingDeleteB;
    expect(media).toEqual([{ id: 'D' }, { id: 'C' }]);
  });

  it('resets session state and rejects delayed callbacks when an auth check returns a different sessionId', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    let authenticated = false;
    let authSession = 0;
    let activeSessionId: string | null = null;
    let dashboard = emptyDashboardState<TestSettings, TestPlugin>();
    let walls: readonly { readonly id: string; readonly name: string }[] = [];
    let media: readonly { readonly id: string }[] = [];
    let banner: string | null = null;

    const clearSession = () => {
      authenticated = false;
      activeSessionId = null;
      authSession += 1;
      walls = [];
      media = [];
      banner = null;
      dashboard = resetDashboardState(dashboard);
    };

    const statuses: { authenticated: boolean; sessionId: string | null }[] = [
      { authenticated: true, sessionId: 'sess-E1' },
      { authenticated: true, sessionId: 'sess-E1' },
      { authenticated: true, sessionId: 'sess-E2' },
    ];
    const authRunner = createAuthCheckRunner({
      fetchStatus: async () => {
        const next = statuses.shift();
        if (!next) throw new Error('unexpected status check');
        return next;
      },
      fallbackStatus: () => ({ authenticated: false, sessionId: null }),
      onResult: (status) => {
        if (authSessionChanged(activeSessionId, status)) {
          clearSession();
          activeSessionId = status.sessionId;
          authenticated = true;
          return;
        }
        activeSessionId = status.authenticated ? status.sessionId : null;
        authenticated = status.authenticated;
      },
    });

    await authRunner.run();
    expect(authSession).toBe(0);
    expect(activeSessionId).toBe('sess-E1');

    dashboard = applySettingsSyncState(
      dashboard,
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r0',
      },
      dashboard.snapshot.epochSeq,
      dashboard.statusSeq,
      { fullLoad: true },
    ).state;
    walls = [{ id: 'w1', name: 'E1 Wall' }];
    media = [{ id: 'B' }];

    const capturedSession = authSession;
    const e1WallsChanged = (next: typeof walls) => {
      if (!isActiveSession(authenticated, capturedSession, authSession)) return;
      walls = next;
    };
    const e1Upload = (item: { readonly id: string }) => {
      if (!isActiveSession(authenticated, capturedSession, authSession)) return;
      media = [item, ...media];
    };
    const e1Error = (message: string) => {
      if (!isActiveSession(authenticated, capturedSession, authSession)) return;
      banner = message;
    };

    let resolveRename!: (next: typeof walls) => void;
    const renamePromise = new Promise<typeof walls>((resolve) => {
      resolveRename = resolve;
    });
    const pendingRename = renamePromise.then((next) => e1WallsChanged(next));

    let resolveUpload!: (item: { readonly id: string }) => void;
    const uploadPromise = new Promise<{ readonly id: string }>((resolve) => {
      resolveUpload = resolve;
    });
    const pendingUpload = uploadPromise.then((item) => e1Upload(item));

    let rejectError!: (reason?: unknown) => void;
    const errorPromise = new Promise<never>((_resolve, reject) => {
      rejectError = reject;
    });
    const pendingError = errorPromise.catch((cause: unknown) => {
      e1Error(cause instanceof Error ? cause.message : String(cause));
    });

    await authRunner.run();
    expect(authSession).toBe(0);
    expect(activeSessionId).toBe('sess-E1');
    expect(dashboard.fullLoadNeeded).toBe(false);
    expect(walls).toEqual([{ id: 'w1', name: 'E1 Wall' }]);

    await authRunner.run();
    expect(authSession).toBe(1);
    expect(activeSessionId).toBe('sess-E2');
    expect(authenticated).toBe(true);
    expect(dashboard.fullLoadNeeded).toBe(true);
    expect(walls).toEqual([]);
    expect(media).toEqual([]);
    expect(banner).toBeNull();

    walls = [{ id: 'w2', name: 'E2 Wall' }];
    media = [{ id: 'C' }, { id: 'B' }];

    resolveRename([{ id: 'w1', name: 'E1 Renamed' }]);
    resolveUpload({ id: 'X' });
    rejectError(new Error('E1 error'));
    await Promise.all([pendingRename, pendingUpload, pendingError]);

    expect(walls).toEqual([{ id: 'w2', name: 'E2 Wall' }]);
    expect(media).toEqual([{ id: 'C' }, { id: 'B' }]);
    expect(banner).toBeNull();
  });

  it('clears the previous session synchronously when an unauthenticated result precedes E2 before render', async () => {
    interface TestSettings {
      display: { on: boolean };
    }
    interface TestPlugin {
      id: string;
      status: 'running' | 'off';
      message: string | null;
    }

    expect(shouldClearAuthSession(false, null, { authenticated: false, sessionId: null })).toBe(false);
    expect(shouldClearAuthSession(true, null, { authenticated: false, sessionId: null })).toBe(true);
    expect(shouldClearAuthSession(false, 'sess-E1', { authenticated: false, sessionId: null })).toBe(true);
    expect(shouldClearAuthSession(true, 'sess-E1', { authenticated: true, sessionId: 'sess-E1' })).toBe(
      false,
    );
    expect(shouldClearAuthSession(true, 'sess-E1', { authenticated: true, sessionId: 'sess-E2' })).toBe(true);

    let wasAuthenticated = false;
    let authRef = false;
    let authSession = 0;
    let activeSessionId: string | null = null;
    let dashboard = emptyDashboardState<TestSettings, TestPlugin>();
    let walls: readonly { readonly id: string; readonly name: string }[] = [];
    let media: readonly { readonly id: string }[] = [];
    let banner: string | null = null;
    let clearCount = 0;

    const clearSession = () => {
      clearCount += 1;
      wasAuthenticated = false;
      authRef = false;
      activeSessionId = null;
      authSession += 1;
      walls = [];
      media = [];
      banner = null;
      dashboard = resetDashboardState(dashboard);
    };

    const statuses: { authenticated: boolean; sessionId: string | null }[] = [
      { authenticated: true, sessionId: 'sess-E1' },
      { authenticated: false, sessionId: null },
      { authenticated: true, sessionId: 'sess-E2' },
    ];
    const authRunner = createAuthCheckRunner({
      fetchStatus: async () => {
        const next = statuses.shift();
        if (!next) throw new Error('unexpected status check');
        return next;
      },
      fallbackStatus: () => ({ authenticated: false, sessionId: null }),
      onResult: (status) => {
        if (shouldClearAuthSession(wasAuthenticated, activeSessionId, status)) {
          clearSession();
        }
        if (!status.authenticated) {
          activeSessionId = null;
          authRef = false;
          return;
        }
        activeSessionId = status.sessionId;
        authRef = true;
        wasAuthenticated = true;
      },
    });

    await authRunner.run();
    expect(activeSessionId).toBe('sess-E1');
    expect(authSession).toBe(0);

    dashboard = applySettingsSyncState(
      dashboard,
      {
        epoch: 'E1',
        revision: 'r0',
        version: 0,
        settings: { display: { on: true } },
        lostSecrets: {},
        plugins: [{ id: 'clock', status: 'running', message: null }],
        pluginsRevision: 'r0',
      },
      dashboard.snapshot.epochSeq,
      dashboard.statusSeq,
      { fullLoad: true },
    ).state;
    walls = [{ id: 'w1', name: 'E1 Wall' }];
    media = [{ id: 'B' }];

    const capturedSession = authSession;
    const e1WallsChanged = (next: typeof walls) => {
      if (!isActiveSession(authRef, capturedSession, authSession)) return;
      walls = next;
    };
    const e1Upload = (item: { readonly id: string }) => {
      if (!isActiveSession(authRef, capturedSession, authSession)) return;
      media = [item, ...media];
    };
    const e1Error = (message: string) => {
      if (!isActiveSession(authRef, capturedSession, authSession)) return;
      banner = message;
    };

    await authRunner.run();
    expect(clearCount).toBe(1);
    expect(authSession).toBe(1);
    expect(activeSessionId).toBeNull();
    expect(authRef).toBe(false);
    expect(dashboard.fullLoadNeeded).toBe(true);
    expect(walls).toEqual([]);
    expect(media).toEqual([]);
    expect(banner).toBeNull();

    await authRunner.run();
    expect(clearCount).toBe(1);
    expect(authSession).toBe(1);
    expect(activeSessionId).toBe('sess-E2');
    expect(authRef).toBe(true);
    expect(dashboard.fullLoadNeeded).toBe(true);

    walls = [{ id: 'w2', name: 'E2 Wall' }];
    media = [{ id: 'C' }, { id: 'B' }];

    e1WallsChanged([{ id: 'w1', name: 'E1 Renamed' }]);
    e1Upload({ id: 'X' });
    e1Error('E1 error');

    expect(walls).toEqual([{ id: 'w2', name: 'E2 Wall' }]);
    expect(media).toEqual([{ id: 'C' }, { id: 'B' }]);
    expect(banner).toBeNull();
  });

  it('rejects stale wall and firmware reads superseded by loadAll, mutations, WS updates, or newer refreshes', () => {
    let wallsGuard = createStaleGuard();
    let firmwareGuard = createStaleGuard();
    let walls: readonly { readonly id: string; readonly name: string }[] = [];
    let firmware = '0.0.0';
    let errors: string[] = [];
    expect(walls).toEqual([]);
    expect(firmware).toBe('0.0.0');

    const refreshOneWalls = beginGuardedRead(wallsGuard);
    wallsGuard = refreshOneWalls.state;
    const refreshOneFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = refreshOneFirmware.state;

    const loadWalls = beginGuardedRead(wallsGuard);
    wallsGuard = loadWalls.state;
    const loadFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = loadFirmware.state;

    const loadWallsApplied = finishGuardedRead(wallsGuard, loadWalls.token);
    wallsGuard = loadWallsApplied.state;
    expect(loadWallsApplied.accepted).toBe(true);
    walls = [{ id: 'w2', name: 'Initial Wall' }];
    expect(walls).toEqual([{ id: 'w2', name: 'Initial Wall' }]);

    const loadFirmwareApplied = finishGuardedRead(firmwareGuard, loadFirmware.token);
    firmwareGuard = loadFirmwareApplied.state;
    expect(loadFirmwareApplied.accepted).toBe(true);
    firmware = '0.2.0';

    wallsGuard = recordGuardedWrite(wallsGuard);
    walls = [{ id: 'w2', name: 'Renamed Wall' }];

    const staleWallsApplied = finishGuardedRead(wallsGuard, refreshOneWalls.token);
    wallsGuard = staleWallsApplied.state;
    expect(staleWallsApplied.accepted).toBe(false);
    if (staleWallsApplied.accepted) walls = [{ id: 'w2', name: 'Stale Wall' }];

    const staleFirmwareApplied = finishGuardedRead(firmwareGuard, refreshOneFirmware.token);
    firmwareGuard = staleFirmwareApplied.state;
    expect(staleFirmwareApplied.accepted).toBe(false);
    if (staleFirmwareApplied.accepted) firmware = '0.1.7';

    expect(walls).toEqual([{ id: 'w2', name: 'Renamed Wall' }]);
    expect(firmware).toBe('0.2.0');

    const loadTwoWalls = beginGuardedRead(wallsGuard);
    wallsGuard = loadTwoWalls.state;
    const loadTwoFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = loadTwoFirmware.state;

    wallsGuard = recordGuardedWrite(wallsGuard);
    walls = [{ id: 'w2', name: 'WS Wall' }];

    const loadTwoWallsApplied = finishGuardedRead(wallsGuard, loadTwoWalls.token);
    wallsGuard = loadTwoWallsApplied.state;
    expect(loadTwoWallsApplied.accepted).toBe(false);

    const loadTwoFirmwareApplied = finishGuardedRead(firmwareGuard, loadTwoFirmware.token);
    firmwareGuard = loadTwoFirmwareApplied.state;
    expect(loadTwoFirmwareApplied.accepted).toBe(true);
    firmware = '0.2.1';

    expect(walls).toEqual([{ id: 'w2', name: 'WS Wall' }]);
    expect(firmware).toBe('0.2.1');

    const seqOneWalls = beginGuardedRead(wallsGuard);
    wallsGuard = seqOneWalls.state;
    const seqOneFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = seqOneFirmware.state;

    const seqTwoWalls = beginGuardedRead(wallsGuard);
    wallsGuard = seqTwoWalls.state;
    const seqTwoFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = seqTwoFirmware.state;

    const seqOneWallsApplied = finishGuardedRead(wallsGuard, seqOneWalls.token);
    wallsGuard = seqOneWallsApplied.state;
    expect(seqOneWallsApplied.accepted).toBe(true);
    walls = [{ id: 'w2', name: 'First Refresh' }];
    expect(walls).toEqual([{ id: 'w2', name: 'First Refresh' }]);
    const seqOneFirmwareApplied = finishGuardedRead(firmwareGuard, seqOneFirmware.token);
    firmwareGuard = seqOneFirmwareApplied.state;
    expect(seqOneFirmwareApplied.accepted).toBe(true);
    firmware = '0.2.2';
    expect(firmware).toBe('0.2.2');

    const seqTwoWallsApplied = finishGuardedRead(wallsGuard, seqTwoWalls.token);
    wallsGuard = seqTwoWallsApplied.state;
    expect(seqTwoWallsApplied.accepted).toBe(true);
    walls = [{ id: 'w2', name: 'Second Refresh' }];
    const seqTwoFirmwareApplied = finishGuardedRead(firmwareGuard, seqTwoFirmware.token);
    firmwareGuard = seqTwoFirmwareApplied.state;
    expect(seqTwoFirmwareApplied.accepted).toBe(true);
    firmware = '0.2.3';

    expect(walls).toEqual([{ id: 'w2', name: 'Second Refresh' }]);
    expect(firmware).toBe('0.2.3');

    const outOfOrderOneWalls = beginGuardedRead(wallsGuard);
    wallsGuard = outOfOrderOneWalls.state;
    const outOfOrderOneFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = outOfOrderOneFirmware.state;

    const outOfOrderTwoWalls = beginGuardedRead(wallsGuard);
    wallsGuard = outOfOrderTwoWalls.state;
    const outOfOrderTwoFirmware = beginGuardedRead(firmwareGuard);
    firmwareGuard = outOfOrderTwoFirmware.state;

    const outOfOrderTwoWallsApplied = finishGuardedRead(wallsGuard, outOfOrderTwoWalls.token);
    wallsGuard = outOfOrderTwoWallsApplied.state;
    expect(outOfOrderTwoWallsApplied.accepted).toBe(true);
    walls = [{ id: 'w2', name: 'Newer Refresh' }];
    const outOfOrderTwoFirmwareApplied = finishGuardedRead(firmwareGuard, outOfOrderTwoFirmware.token);
    firmwareGuard = outOfOrderTwoFirmwareApplied.state;
    expect(outOfOrderTwoFirmwareApplied.accepted).toBe(true);
    firmware = '0.2.4';

    const outOfOrderOneWallsApplied = finishGuardedRead(wallsGuard, outOfOrderOneWalls.token);
    wallsGuard = outOfOrderOneWallsApplied.state;
    expect(outOfOrderOneWallsApplied.accepted).toBe(false);
    const outOfOrderOneFirmwareApplied = finishGuardedRead(firmwareGuard, outOfOrderOneFirmware.token);
    firmwareGuard = outOfOrderOneFirmwareApplied.state;
    expect(outOfOrderOneFirmwareApplied.accepted).toBe(false);

    if (
      !isGuardedReadSuperseded(wallsGuard, outOfOrderOneWalls.token) ||
      !isGuardedReadSuperseded(firmwareGuard, outOfOrderOneFirmware.token)
    ) {
      errors = ['stale refresh error'];
    }
    expect(errors).toEqual([]);
    expect(walls).toEqual([{ id: 'w2', name: 'Newer Refresh' }]);
    expect(firmware).toBe('0.2.4');
  });

  it('retires the previous server epoch on restart, rejects late responses, and syncs the new epoch', () => {
    const oldState = applySettingsSnapshot(emptySettingsSnapshot<{ display: { on: boolean } }>(), {
      epoch: 'E1',
      revision: 'r5',
      version: 5,
      settings: { display: { on: true } },
    });
    const sawRestart = observeServerState(oldState, 'E2', 0);
    expect(sawRestart.syncNeeded).toBe(true);
    expect(sawRestart.retiredEpochs).toContain('E1');
    expect(
      applySettingsSnapshot(sawRestart, {
        epoch: 'E1',
        revision: 'r6',
        version: 6,
        settings: { display: { on: false } },
      }),
    ).toBe(sawRestart);
    expect(
      applyDisplayUpdate(sawRestart, {
        epoch: 'E1',
        previous: 'r5',
        revision: 'r6',
        version: 6,
        display: { on: false },
        changed: true,
      }),
    ).toBe(sawRestart);

    const earlyNewDisplay = applyDisplayUpdate(sawRestart, {
      epoch: 'E2',
      previous: 'r5',
      revision: 'r6',
      version: 1,
      display: { on: false },
      changed: true,
    });
    const synced = applySettingsSnapshot(earlyNewDisplay, {
      epoch: 'E2',
      revision: 'r5',
      version: 0,
      settings: { display: { on: true } },
    });
    expect(synced).toMatchObject({
      epoch: 'E2',
      revision: 'r6',
      version: 1,
      settings: { display: { on: false } },
      pending: [],
      syncNeeded: false,
    });
  });

  it('keeps buffered transitions intact across no-op and duplicate same-version display events', () => {
    const start = applySettingsSnapshot(emptySettingsSnapshot<{ display: { on: boolean } }>(), {
      epoch: 'E1',
      revision: 'r5',
      version: 5,
      settings: { display: { on: true } },
    });
    const buffered = applyDisplayUpdate(start, {
      epoch: 'E1',
      previous: 'r6',
      revision: 'r7',
      version: 7,
      display: { on: true },
      changed: true,
    });
    expect(buffered.syncNeeded).toBe(true);
    expect(
      applyDisplayUpdate(buffered, {
        epoch: 'E1',
        previous: 'r7',
        revision: 'r7',
        version: 7,
        display: { on: true },
        changed: false,
      }),
    ).toBe(buffered);
    expect(
      applyDisplayUpdate(buffered, {
        epoch: 'E1',
        previous: 'r7',
        revision: 'r7',
        version: 7,
        display: { on: false },
        changed: true,
      }),
    ).toBe(buffered);
    const settled = applySettingsSnapshot(buffered, {
      epoch: 'E1',
      revision: 'r6',
      version: 6,
      settings: { display: { on: false } },
    });
    expect(settled).toMatchObject({
      epoch: 'E1',
      revision: 'r7',
      version: 7,
      settings: { display: { on: true } },
      pending: [],
      syncNeeded: false,
    });
  });

  it('requests synchronization on ordinary version gaps under the queue limit', () => {
    const withState = observeServerState(emptySettingsSnapshot<{ display: { seconds: number } }>(), 'E1', 5);
    const afterSeven = applyDisplayUpdate(withState, {
      epoch: 'E1',
      previous: 'r6',
      revision: 'r7',
      version: 7,
      display: { seconds: 30 },
      changed: true,
    });
    const lateFive = applySettingsSnapshot(afterSeven, {
      epoch: 'E1',
      revision: 'r5',
      version: 5,
      settings: { display: { seconds: 10 } },
    });
    expect(lateFive).toMatchObject({
      epoch: 'E1',
      revision: 'r5',
      version: 5,
      targetVersion: 7,
      syncNeeded: true,
    });
    expect(lateFive.pending).toHaveLength(1);
    expect(
      applySettingsSnapshot(lateFive, {
        epoch: 'E1',
        revision: 'r7',
        version: 7,
        settings: { display: { seconds: 30 } },
      }),
    ).toMatchObject({
      epoch: 'E1',
      revision: 'r7',
      version: 7,
      pending: [],
      syncNeeded: false,
    });
  });

  it('replays 16 buffered display events cleanly and requests a resync on the 17th', () => {
    const start = applySettingsSnapshot(emptySettingsSnapshot<{ display: { seconds: number } }>(), {
      epoch: 'E1',
      revision: 'r1',
      version: 1,
      settings: { display: { seconds: 1 } },
    });
    let sixteen = start;
    for (let version = 3; version <= 2 + maxPendingDisplay; version += 1) {
      sixteen = applyDisplayUpdate(sixteen, {
        epoch: 'E1',
        previous: `r${version - 1}`,
        revision: `r${version}`,
        version,
        display: { seconds: version },
        changed: true,
      });
    }
    expect(sixteen.pending).toHaveLength(maxPendingDisplay);
    expect(sixteen.syncNeeded).toBe(true);
    expect(
      applySettingsSnapshot(sixteen, {
        epoch: 'E1',
        revision: 'r2',
        version: 2,
        settings: { display: { seconds: 2 } },
      }),
    ).toMatchObject({
      epoch: 'E1',
      revision: 'r18',
      version: 18,
      settings: { display: { seconds: 18 } },
      pending: [],
      syncNeeded: false,
    });

    const seventeen = applyDisplayUpdate(sixteen, {
      epoch: 'E1',
      previous: 'r18',
      revision: 'r19',
      version: 19,
      display: { seconds: 19 },
      changed: true,
    });
    expect(seventeen.pending).toHaveLength(maxPendingDisplay);
    expect(seventeen.syncNeeded).toBe(true);
    const stillBehind = applySettingsSnapshot(seventeen, {
      epoch: 'E1',
      revision: 'r2',
      version: 2,
      settings: { display: { seconds: 2 } },
    });
    expect(stillBehind.version).toBe(2);
    expect(stillBehind.syncNeeded).toBe(true);
    expect(
      applySettingsSnapshot(stillBehind, {
        epoch: 'E1',
        revision: 'r19',
        version: 19,
        settings: { display: { seconds: 19 } },
      }),
    ).toMatchObject({
      epoch: 'E1',
      revision: 'r19',
      version: 19,
      settings: { display: { seconds: 19 } },
      pending: [],
      syncNeeded: false,
    });
  });
});
