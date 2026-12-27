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
  readonly version: number;
  readonly targetVersion: number;
  readonly pending: readonly DisplayEvent<S['display']>[];
  readonly retiredEpochs: readonly string[];
  readonly syncNeeded: boolean;
}

export const maxPendingDisplay = 16;
const maxRetiredEpochs = 16;

export function emptySettingsSnapshot<S extends { readonly display: unknown }>(): SettingsSnapshot<S> {
  return {
    settings: null,
    revision: '',
    epoch: '',
    epochSeq: 0,
    version: -1,
    targetVersion: -1,
    pending: [],
    retiredEpochs: [],
    syncNeeded: false,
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

export function reconcilePluginSave(input: {
  readonly activePluginId: string | null;
  readonly targetPluginId: string;
  readonly currentGeneration: number;
  readonly startedGeneration: number;
  readonly saveBaseRevision: string;
  readonly currentBaseRevision: string;
  readonly responseEpoch: string;
  readonly responseVersion: number;
  readonly responseRevision: string;
  readonly liveEpoch: string;
  readonly liveVersion: number;
}): PluginSaveOutcome {
  if (input.activePluginId !== input.targetPluginId) return { kind: 'ignore' };
  const isFresh =
    input.liveEpoch === '' ||
    (input.responseEpoch === input.liveEpoch && input.responseVersion >= input.liveVersion);
  if (!isFresh) {
    return input.currentGeneration === input.startedGeneration ? { kind: 'sync-live' } : { kind: 'ignore' };
  }
  if (input.currentGeneration === input.startedGeneration) {
    return { kind: 'reset-saved', revision: input.responseRevision };
  }
  if (input.currentBaseRevision === input.saveBaseRevision) {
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
      targetVersion: Math.max(current.targetVersion, version),
    };
  }
  if (epoch !== current.epoch) {
    return {
      ...current,
      epoch,
      epochSeq: current.epochSeq + 1,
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
  if (!next.epoch || current.retiredEpochs.includes(next.epoch)) return current;
  if (current.epoch !== '' && next.epoch !== current.epoch) {
    if (startedEpochSeq < current.epochSeq) {
      if (current.settings === null && !current.syncNeeded) {
        return { ...current, syncNeeded: true };
      }
      return current;
    }
    return {
      settings: next.settings,
      revision: next.revision,
      epoch: next.epoch,
      epochSeq: current.epochSeq + 1,
      version: next.version,
      targetVersion: next.version,
      pending: [],
      retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
      syncNeeded: false,
    };
  }
  const epochSeq = current.epoch === '' ? current.epochSeq + 1 : current.epochSeq;
  if (current.settings !== null && next.version < current.version) return current;
  if (current.settings !== null && next.version === current.version) {
    return drainPending({
      ...current,
      epoch: next.epoch,
      epochSeq,
      targetVersion: Math.max(current.targetVersion, next.version),
    });
  }
  return drainPending({
    settings: next.settings,
    revision: next.revision,
    epoch: next.epoch,
    epochSeq,
    version: next.version,
    targetVersion: Math.max(current.targetVersion, next.version),
    pending: current.pending.filter((event) => event.epoch === next.epoch && event.version > next.version),
    retiredEpochs: current.retiredEpochs,
    syncNeeded: current.syncNeeded,
  });
}

export function applyDisplayUpdate<S extends { readonly display: D }, D>(
  current: SettingsSnapshot<S>,
  update: DisplayUpdateInput<D>,
  startedEpochSeq = current.epochSeq,
): SettingsSnapshot<S> {
  if (update.changed === false || !update.epoch || current.retiredEpochs.includes(update.epoch)) {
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
      targetVersion,
      pending: merged,
      syncNeeded: true,
    };
  }
  return { ...current, epoch, epochSeq, targetVersion, pending: merged };
}
