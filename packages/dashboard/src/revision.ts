import { isSecretRef } from './types.ts';

export function revisionAfter(current: string, previous: string, next: string): string {
  return current === previous ? next : current;
}

export interface DisplayEvent<D> {
  readonly epoch: string;
  readonly previous: string;
  readonly revision: string;
  readonly version: number;
  readonly display: D;
}

export interface DisplayUpdateInput<D> extends DisplayEvent<D> {
  readonly changed?: boolean;
}

export interface SettingsSnapshot<S extends { readonly display: unknown }> {
  readonly settings: S | null;
  readonly revision: string;
  readonly epoch: string;
  readonly epochSeq: number;
  readonly minEpochSeq: number;
  readonly version: number;
  readonly targetVersion: number;
  readonly pending: readonly DisplayEvent<S['display']>[];
  readonly retiredEpochs: readonly string[];
  readonly syncNeeded: boolean;
}

export interface PluginStatusEntry<Status extends string = string> {
  readonly status: Status;
  readonly message: string | null;
}

export interface PluginSummary<Status extends string = string> {
  readonly id: string;
  readonly status: Status;
  readonly message: string | null;
}

export interface DashboardSnapshotState<S extends { readonly display: unknown }, P extends PluginSummary> {
  readonly snapshot: SettingsSnapshot<S>;
  readonly plugins: readonly P[];
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
  readonly pendingStatuses?: Readonly<Record<string, PluginStatusEntry<P['status']>>> | undefined;
}

export const maxPendingDisplay = 16;
const maxRetiredEpochs = 16;

export function emptySettingsSnapshot<S extends { readonly display: unknown }>(): SettingsSnapshot<S> {
  return {
    settings: null,
    revision: '',
    epoch: '',
    epochSeq: 0,
    minEpochSeq: 0,
    version: -1,
    targetVersion: -1,
    pending: [],
    retiredEpochs: [],
    syncNeeded: false,
  };
}

export function resetSettingsSnapshot<S extends { readonly display: unknown }>(
  current: SettingsSnapshot<S>,
): SettingsSnapshot<S> {
  const nextSeq = current.epochSeq + 1;
  return {
    ...emptySettingsSnapshot<S>(),
    epochSeq: nextSeq,
    minEpochSeq: nextSeq,
  };
}

export function emptyDashboardState<
  S extends { readonly display: unknown },
  P extends PluginSummary,
>(): DashboardSnapshotState<S, P> {
  return {
    snapshot: emptySettingsSnapshot<S>(),
    plugins: [],
    lostSecrets: {},
  };
}

export function resetDashboardState<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
): DashboardSnapshotState<S, P> {
  return {
    snapshot: resetSettingsSnapshot(current.snapshot),
    plugins: [],
    lostSecrets: {},
  };
}

export function shouldResetPluginDraft(
  activePluginId: string | null,
  targetPluginId: string,
  currentGeneration: number,
  startedGeneration: number,
): boolean {
  return activePluginId === targetPluginId && currentGeneration === startedGeneration;
}

export type PluginSaveOutcome =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'reset-saved'; readonly revision: string }
  | { readonly kind: 'sync-live' }
  | { readonly kind: 'advance-base'; readonly revision: string };

function collectSecretRefs(
  value: unknown,
  path: readonly (string | number)[] = [],
  out: [readonly (string | number)[], string][] = [],
): [readonly (string | number)[], string][] {
  if (isSecretRef(value)) {
    out.push([path, value.$secret]);
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      collectSecretRefs(value[i], [...path, i], out);
    }
    return out;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).toSorted()) {
      collectSecretRefs(record[key], [...path, key], out);
    }
  }
  return out;
}

export function hasSecretRefChange(
  before: Readonly<Record<string, unknown>> | null,
  submitted: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>> | null,
  currentDraft?: Readonly<Record<string, unknown>>,
): boolean {
  if (after === null) return true;
  const afterRefs = collectSecretRefs(after);
  const afterKey = JSON.stringify(afterRefs);
  if (JSON.stringify(collectSecretRefs(before ?? {})) !== afterKey) return true;
  if (JSON.stringify(collectSecretRefs(submitted)) !== afterKey) return true;
  if (currentDraft !== undefined) {
    const validIds = new Set(afterRefs.map(([, id]) => id));
    for (const [, id] of collectSecretRefs(currentDraft)) {
      if (!validIds.has(id)) return true;
    }
  }
  return false;
}

export function reconcilePluginSave(input: {
  readonly activePluginId: string | null;
  readonly targetPluginId: string;
  readonly currentDraftId: number;
  readonly startedDraftId: number;
  readonly currentGeneration: number;
  readonly startedGeneration: number;
  readonly saveBaseRevision: string;
  readonly currentBaseRevision: string;
  readonly beforeConfig: Readonly<Record<string, unknown>> | null;
  readonly submittedConfig: Readonly<Record<string, unknown>>;
  readonly responseConfig: Readonly<Record<string, unknown>> | null;
  readonly currentDraftConfig?: Readonly<Record<string, unknown>>;
  readonly responseEpoch: string;
  readonly responseVersion: number;
  readonly responseRevision: string;
  readonly liveEpoch: string;
  readonly liveVersion: number;
}): PluginSaveOutcome {
  if (input.activePluginId !== input.targetPluginId) return { kind: 'ignore' };
  if (input.currentDraftId !== input.startedDraftId) return { kind: 'ignore' };
  if (input.responseConfig === null) return { kind: 'ignore' };
  const isFresh =
    input.liveEpoch === '' ||
    (input.responseEpoch === input.liveEpoch && input.responseVersion >= input.liveVersion);
  if (!isFresh) {
    return input.currentGeneration === input.startedGeneration ? { kind: 'sync-live' } : { kind: 'ignore' };
  }
  if (input.currentGeneration === input.startedGeneration) {
    return { kind: 'reset-saved', revision: input.responseRevision };
  }
  if (
    input.currentBaseRevision === input.saveBaseRevision &&
    !hasSecretRefChange(
      input.beforeConfig,
      input.submittedConfig,
      input.responseConfig,
      input.currentDraftConfig,
    )
  ) {
    return { kind: 'advance-base', revision: input.responseRevision };
  }
  return { kind: 'ignore' };
}

export interface SyncRunner {
  trigger(): void;
  cancel(): void;
}

export function createSyncRunner(options: {
  readonly run: () => Promise<void>;
  readonly isNeeded: () => boolean;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly onError?: (cause: unknown) => void;
}): SyncRunner {
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 10_000;
  let inFlight = false;
  let queued = false;
  let cancelled = false;
  let delayMs = baseDelayMs;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (ms: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!cancelled && options.isNeeded()) void execute();
    }, ms);
  };

  const execute = async (): Promise<void> => {
    if (cancelled) return;
    if (inFlight) {
      queued = true;
      return;
    }
    clearTimer();
    inFlight = true;
    queued = false;
    try {
      await options.run();
      delayMs = baseDelayMs;
    } catch (cause) {
      options.onError?.(cause);
      if (!cancelled && options.isNeeded()) {
        const wait = queued ? baseDelayMs : delayMs;
        delayMs = Math.min(maxDelayMs, delayMs * 2);
        queued = false;
        schedule(wait);
      }
      return;
    } finally {
      inFlight = false;
    }
    if (!cancelled && queued) {
      queued = false;
      void execute();
    }
  };

  return {
    trigger: () => {
      cancelled = false;
      if (inFlight) {
        queued = true;
        return;
      }
      void execute();
    },
    cancel: () => {
      cancelled = true;
      queued = false;
      delayMs = baseDelayMs;
      clearTimer();
    },
  };
}

function retireEpoch(retired: readonly string[], oldEpoch: string): readonly string[] {
  if (!oldEpoch || retired.includes(oldEpoch)) return retired;
  return [...retired, oldEpoch].slice(-maxRetiredEpochs);
}

function drainPending<S extends { readonly display: D }, D>(state: SettingsSnapshot<S>): SettingsSnapshot<S> {
  let current = state;
  const ordered = [...state.pending]
    .filter((event) => event.epoch === state.epoch && event.version > current.version)
    .toSorted((left, right) => left.version - right.version);
  const remaining: DisplayEvent<D>[] = [];
  for (const event of ordered) {
    if (event.version === current.version + 1 && event.previous === current.revision) {
      current = {
        ...current,
        revision: event.revision,
        version: event.version,
        settings: current.settings ? { ...current.settings, display: event.display } : current.settings,
        pending: [],
      };
    } else if (event.version > current.version) {
      remaining.push(event);
    }
  }
  const targetVersion = Math.max(current.targetVersion, current.version);
  const syncNeeded =
    current.version < targetVersion ? true : remaining.length === 0 ? false : current.syncNeeded;
  return {
    ...current,
    targetVersion,
    pending: remaining.slice(-maxPendingDisplay),
    syncNeeded,
  };
}

export function observeServerState<S extends { readonly display: unknown }>(
  current: SettingsSnapshot<S>,
  epoch: string,
  version: number,
): SettingsSnapshot<S> {
  if (!epoch || current.retiredEpochs.includes(epoch)) return current;
  if (current.epoch === '') {
    return {
      ...current,
      epoch,
      epochSeq: current.epochSeq + 1,
      minEpochSeq: current.minEpochSeq,
      targetVersion: Math.max(current.targetVersion, version),
    };
  }
  if (epoch !== current.epoch) {
    return {
      ...current,
      epoch,
      epochSeq: current.epochSeq + 1,
      minEpochSeq: current.minEpochSeq,
      version: -1,
      targetVersion: version,
      pending: [],
      retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
      syncNeeded: true,
    };
  }
  const targetVersion = Math.max(current.targetVersion, version);
  if (current.settings !== null && version > current.version) {
    return { ...current, targetVersion, syncNeeded: true };
  }
  if (targetVersion !== current.targetVersion) {
    return { ...current, targetVersion };
  }
  return current;
}

export function applySettingsSnapshotResult<S extends { readonly display: unknown }>(
  current: SettingsSnapshot<S>,
  next: {
    readonly settings: S;
    readonly revision: string;
    readonly epoch: string;
    readonly version: number;
  },
  startedEpochSeq = current.epochSeq,
): { readonly snapshot: SettingsSnapshot<S>; readonly accepted: boolean } {
  if (!next.epoch || startedEpochSeq < current.minEpochSeq || current.retiredEpochs.includes(next.epoch)) {
    return { snapshot: current, accepted: false };
  }
  if (current.epoch !== '' && next.epoch !== current.epoch) {
    if (startedEpochSeq < current.epochSeq) {
      return {
        snapshot:
          current.settings === null && !current.syncNeeded ? { ...current, syncNeeded: true } : current,
        accepted: false,
      };
    }
    return {
      snapshot: {
        settings: next.settings,
        revision: next.revision,
        epoch: next.epoch,
        epochSeq: current.epochSeq + 1,
        minEpochSeq: current.minEpochSeq,
        version: next.version,
        targetVersion: next.version,
        pending: [],
        retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
        syncNeeded: false,
      },
      accepted: true,
    };
  }
  const epochSeq = current.epoch === '' ? current.epochSeq + 1 : current.epochSeq;
  if (current.settings !== null && next.version < current.version) {
    return { snapshot: current, accepted: false };
  }
  if (current.settings !== null && next.version === current.version) {
    return {
      snapshot: drainPending({
        ...current,
        epoch: next.epoch,
        epochSeq,
        minEpochSeq: current.minEpochSeq,
        targetVersion: Math.max(current.targetVersion, next.version),
      }),
      accepted: true,
    };
  }
  return {
    snapshot: drainPending({
      settings: next.settings,
      revision: next.revision,
      epoch: next.epoch,
      epochSeq,
      minEpochSeq: current.minEpochSeq,
      version: next.version,
      targetVersion: Math.max(current.targetVersion, next.version),
      pending: current.pending.filter((event) => event.epoch === next.epoch && event.version > next.version),
      retiredEpochs: current.retiredEpochs,
      syncNeeded: current.syncNeeded,
    }),
    accepted: true,
  };
}

export function applySettingsSnapshot<S extends { readonly display: unknown }>(
  current: SettingsSnapshot<S>,
  next: {
    readonly settings: S;
    readonly revision: string;
    readonly epoch: string;
    readonly version: number;
  },
  startedEpochSeq = current.epochSeq,
): SettingsSnapshot<S> {
  return applySettingsSnapshotResult(current, next, startedEpochSeq).snapshot;
}

export function applyDisplayUpdate<S extends { readonly display: D }, D>(
  current: SettingsSnapshot<S>,
  update: DisplayUpdateInput<D>,
  startedEpochSeq = current.epochSeq,
): SettingsSnapshot<S> {
  if (
    update.changed === false ||
    !update.epoch ||
    startedEpochSeq < current.minEpochSeq ||
    current.retiredEpochs.includes(update.epoch)
  ) {
    return current;
  }
  const event: DisplayEvent<D> = {
    epoch: update.epoch,
    previous: update.previous,
    revision: update.revision,
    version: update.version,
    display: update.display,
  };
  if (current.epoch !== '' && update.epoch !== current.epoch) {
    if (startedEpochSeq < current.epochSeq) return current;
    return {
      ...current,
      epoch: update.epoch,
      epochSeq: current.epochSeq + 1,
      minEpochSeq: current.minEpochSeq,
      version: -1,
      targetVersion: update.version,
      pending: [event],
      retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
      syncNeeded: true,
    };
  }
  const epoch = current.epoch || update.epoch;
  const epochSeq = current.epoch === '' ? current.epochSeq + 1 : current.epochSeq;
  if (update.version <= current.version) return current;
  if (
    current.settings !== null &&
    update.version === current.version + 1 &&
    current.revision === update.previous
  ) {
    return drainPending({
      ...current,
      epoch,
      epochSeq,
      minEpochSeq: current.minEpochSeq,
      revision: update.revision,
      version: update.version,
      targetVersion: Math.max(current.targetVersion, update.version),
      settings: { ...current.settings, display: update.display },
      pending: current.pending,
    });
  }
  if (current.pending.some((item) => item.epoch === epoch && item.version === update.version)) {
    return current;
  }
  const merged = [...current.pending.filter((item) => item.epoch === epoch), event].toSorted(
    (left, right) => left.version - right.version,
  );
  const targetVersion = Math.max(current.targetVersion, update.version);
  if (merged.length > maxPendingDisplay) {
    return {
      ...current,
      epoch,
      epochSeq,
      minEpochSeq: current.minEpochSeq,
      targetVersion,
      pending: merged.slice(-maxPendingDisplay),
      syncNeeded: true,
    };
  }
  if (current.settings !== null) {
    return {
      ...current,
      epoch,
      epochSeq,
      minEpochSeq: current.minEpochSeq,
      targetVersion,
      pending: merged,
      syncNeeded: true,
    };
  }
  return { ...current, epoch, epochSeq, minEpochSeq: current.minEpochSeq, targetVersion, pending: merged };
}

export function mergePluginStatuses<P extends PluginSummary>(
  plugins: readonly P[],
  statuses: Readonly<Record<string, PluginStatusEntry<P['status']>>> | undefined,
): readonly P[] {
  if (!statuses) return plugins;
  let changed = false;
  const next = plugins.map((plugin) => {
    const entry = statuses[plugin.id];
    if (!entry) return plugin;
    if (plugin.status === entry.status && plugin.message === entry.message) return plugin;
    changed = true;
    return { ...plugin, status: entry.status, message: entry.message };
  });
  return changed ? next : plugins;
}

export function applyServerStateSnapshot<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
  input: {
    readonly epoch?: string | undefined;
    readonly version?: number | undefined;
    readonly statuses?: Readonly<Record<string, PluginStatusEntry<P['status']>>> | undefined;
  },
): DashboardSnapshotState<S, P> {
  const snapshot =
    input.epoch !== undefined && input.version !== undefined
      ? observeServerState(current.snapshot, input.epoch, input.version)
      : current.snapshot;
  const epochChanged = snapshot.epoch !== current.snapshot.epoch;
  const statusFresh =
    input.epoch === undefined ||
    input.version === undefined ||
    (input.epoch === snapshot.epoch &&
      input.version >= snapshot.version &&
      input.version >= snapshot.targetVersion);
  if (statusFresh && input.statuses) {
    if (current.plugins.length > 0) {
      const plugins = mergePluginStatuses(current.plugins, input.statuses);
      if (
        snapshot === current.snapshot &&
        plugins === current.plugins &&
        current.pendingStatuses === undefined
      ) {
        return current;
      }
      return { ...current, snapshot, plugins, pendingStatuses: undefined };
    }
    return { ...current, snapshot, pendingStatuses: input.statuses };
  }
  if (epochChanged && current.pendingStatuses !== undefined) {
    return { ...current, snapshot, pendingStatuses: undefined };
  }
  return snapshot === current.snapshot ? current : { ...current, snapshot };
}

export function applySettingsSyncState<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
  input: {
    readonly settings: S;
    readonly revision: string;
    readonly epoch: string;
    readonly version: number;
    readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
    readonly plugins?: readonly P[] | undefined;
  },
  startedEpochSeq = current.snapshot.epochSeq,
): { readonly state: DashboardSnapshotState<S, P>; readonly accepted: boolean } {
  const { snapshot, accepted } = applySettingsSnapshotResult(current.snapshot, input, startedEpochSeq);
  if (!accepted) {
    return {
      state: snapshot === current.snapshot ? current : { ...current, snapshot },
      accepted: false,
    };
  }
  const atTarget = input.version >= snapshot.targetVersion;
  let nextPlugins = current.plugins;
  if (input.plugins !== undefined) {
    if (atTarget) nextPlugins = input.plugins;
    else if (current.plugins.length === 0) {
      nextPlugins = mergePluginStatuses(input.plugins, current.pendingStatuses);
    }
  }
  const nextPendingStatuses = atTarget && input.plugins !== undefined ? undefined : current.pendingStatuses;
  return {
    state: {
      snapshot,
      plugins: nextPlugins,
      lostSecrets: input.lostSecrets,
      pendingStatuses: nextPendingStatuses,
    },
    accepted: true,
  };
}

export function applyPluginSaveState<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
  input: {
    readonly epoch: string;
    readonly revision: string;
    readonly version: number;
    readonly settings: S;
    readonly pluginId: string;
    readonly plugin: P | null;
    readonly lostSecrets: readonly string[];
  },
  startedEpochSeq = current.snapshot.epochSeq,
): { readonly state: DashboardSnapshotState<S, P>; readonly accepted: boolean } {
  const { snapshot, accepted } = applySettingsSnapshotResult(current.snapshot, input, startedEpochSeq);
  if (!accepted) {
    return {
      state: snapshot === current.snapshot ? current : { ...current, snapshot },
      accepted: false,
    };
  }
  const atTarget = input.version >= snapshot.targetVersion;
  const updatedPlugin = input.plugin;
  const nextPlugins =
    updatedPlugin !== null && atTarget
      ? current.plugins.map((item) => (item.id === input.pluginId ? updatedPlugin : item))
      : current.plugins;
  const nextLost = { ...current.lostSecrets };
  if (input.lostSecrets.length === 0) delete nextLost[input.pluginId];
  else nextLost[input.pluginId] = input.lostSecrets;
  return {
    state: {
      snapshot,
      plugins: nextPlugins,
      lostSecrets: nextLost,
      pendingStatuses: atTarget ? undefined : current.pendingStatuses,
    },
    accepted: true,
  };
}
