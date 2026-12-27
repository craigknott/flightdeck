export function revisionAfter(current: string, previous: string, next: string): string {
  return current === previous ? next : current;
}

export interface SettingsSnapshot<S extends { readonly display: unknown }> {
  readonly settings: S | null;
  readonly revision: string;
}

export function applyDisplayUpdate<S extends { readonly display: D }, D>(
  current: SettingsSnapshot<S>,
  previous: string,
  next: string,
  display: D,
): SettingsSnapshot<S> {
  if (current.revision !== previous) return current;
  return {
    revision: next,
    settings: current.settings ? { ...current.settings, display } : current.settings,
  };
}
