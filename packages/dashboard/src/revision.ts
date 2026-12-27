export function revisionAfter(current: string, previous: string, next: string): string {
  return current === previous ? next : current;
}

export interface DisplayEvent<D> {
  readonly previous: string;
  readonly revision: string;
  readonly version: number;
  readonly display: D;
}

export interface SettingsSnapshot<S extends { readonly display: unknown }> {
  readonly settings: S | null;
  readonly revision: string;
  readonly version: number;
  readonly pending: readonly DisplayEvent<S['display']>[];
}

const maxPendingDisplay = 16;

function drainPending<S extends { readonly display: D }, D>(state: SettingsSnapshot<S>): SettingsSnapshot<S> {
  let current = state;
  const ordered = [...state.pending]
    .filter((event) => event.version > current.version)
    .toSorted((left, right) => left.version - right.version);
  const remaining: DisplayEvent<D>[] = [];
  for (const event of ordered) {
    if (event.version === current.version + 1 && event.previous === current.revision) {
      current = {
        revision: event.revision,
        version: event.version,
        settings: current.settings ? { ...current.settings, display: event.display } : current.settings,
        pending: [],
      };
    } else if (event.version > current.version) {
      remaining.push(event);
    }
  }
  return { ...current, pending: remaining.slice(-maxPendingDisplay) };
}

export function resetSettingsSnapshot<S extends { readonly display: unknown }>(snapshot: {
  readonly settings: S | null;
  readonly revision: string;
  readonly version: number;
}): SettingsSnapshot<S> {
  return {
    settings: snapshot.settings,
    revision: snapshot.revision,
    version: snapshot.version,
    pending: [],
  };
}

export function applySettingsSnapshot<S extends { readonly display: unknown }>(
  current: SettingsSnapshot<S>,
  next: { readonly settings: S; readonly revision: string; readonly version: number },
): SettingsSnapshot<S> {
  if (current.settings !== null && next.version <= current.version) return current;
  return drainPending({
    settings: next.settings,
    revision: next.revision,
    version: next.version,
    pending: current.pending,
  });
}

export function applyDisplayUpdate<S extends { readonly display: D }, D>(
  current: SettingsSnapshot<S>,
  previous: string,
  next: string,
  version: number,
  display: D,
): SettingsSnapshot<S> {
  if (version <= current.version) return current;
  const event: DisplayEvent<D> = { previous, revision: next, version, display };
  if (version === current.version + 1 && current.revision === previous) {
    return drainPending({
      revision: next,
      version,
      settings: current.settings ? { ...current.settings, display } : current.settings,
      pending: current.pending,
    });
  }
  const pending = [...current.pending.filter((item) => item.version !== version), event]
    .toSorted((left, right) => left.version - right.version)
    .slice(-maxPendingDisplay);
  return { ...current, pending };
}
