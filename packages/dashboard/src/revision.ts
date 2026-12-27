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
    return { ...current, epoch, targetVersion: Math.max(current.targetVersion, version) };
  }
  if (epoch !== current.epoch) {
    return {
      ...current,
      epoch,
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
): SettingsSnapshot<S> {
  if (!next.epoch || current.retiredEpochs.includes(next.epoch)) return current;
  if (current.epoch !== '' && next.epoch !== current.epoch) {
    return {
      settings: next.settings,
      revision: next.revision,
      epoch: next.epoch,
      version: next.version,
      targetVersion: next.version,
      pending: [],
      retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
      syncNeeded: false,
    };
  }
  if (current.settings !== null && next.version < current.version) return current;
  if (current.settings !== null && next.version === current.version) {
    return drainPending({
      ...current,
      epoch: next.epoch,
      targetVersion: Math.max(current.targetVersion, next.version),
    });
  }
  return drainPending({
    settings: next.settings,
    revision: next.revision,
    epoch: next.epoch,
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
    return {
      ...current,
      epoch: update.epoch,
      version: -1,
      targetVersion: update.version,
      pending: [event],
      retiredEpochs: retireEpoch(current.retiredEpochs, current.epoch),
      syncNeeded: true,
    };
  }
  const epoch = current.epoch || update.epoch;
  if (update.version <= current.version) return current;
  if (
    current.settings !== null &&
    update.version === current.version + 1 &&
    current.revision === update.previous
  ) {
    return drainPending({
      ...current,
      epoch,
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
  if (merged.length > maxPendingDisplay) {
    return {
      ...current,
      epoch,
      targetVersion: Math.max(current.targetVersion, update.version),
      pending: merged.slice(-maxPendingDisplay),
      syncNeeded: true,
    };
  }
  return { ...current, epoch, pending: merged };
}
