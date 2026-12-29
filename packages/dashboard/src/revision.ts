import { isSecretRef, type WaitingWalls, type WallsOrder } from './types.ts';

export type WallsOrderState = WallsOrder | null;

export interface WallsRequestMark {
  readonly mark: number;
  readonly order: WallsOrder | null;
  readonly pairByNumber?: boolean;
  readonly unsure?: boolean;
  readonly waiting?: WaitingWalls;
  readonly wallIds?: ReadonlySet<string>;
  readonly lastZeroNumberedOrder?: WallsOrder | null;
  readonly lastWallLeftOrders?: ReadonlyMap<string, WallsOrder>;
}

export function emptyWallsOrderState(): WallsOrderState {
  return null;
}

export function takeWallsList(current: WallsOrder | null, incoming: WallsOrder): boolean {
  if (current === null) return true;
  if (incoming.start !== current.start) return incoming.start > current.start;
  return incoming.n > current.n;
}

export function isFreshWallChangeList(asked: WallsRequestMark, incoming: WallsOrder): boolean {
  return takeWallsList(asked.order, incoming);
}

export function pairFeedbackStart(
  validatedAnswerOrder: WallsOrder | null | undefined,
  issuedOrder: WallsOrder | null | undefined,
  fallbackStart: number | null = null,
): number | null {
  return validatedAnswerOrder?.start ?? issuedOrder?.start ?? fallbackStart;
}

export function isCurrentPairFeedbackStart(
  feedbackStart: number | null,
  currentOrder: WallsOrder | null,
): boolean {
  return feedbackStart === null || currentOrder === null || currentOrder.start === feedbackStart;
}

export function canAcceptPairConfirm(input: {
  readonly wallId: string;
  readonly answerOrder: WallsOrder;
  readonly requestOrder: WallsOrder | null;
  readonly currentOrder: WallsOrder | null;
  readonly currentWaitingNumbered: number;
  readonly currentHasWall: boolean;
  readonly lastZeroNumberedOrder: WallsOrder | null;
  readonly lastWallLeftOrder?: WallsOrder | undefined;
}): boolean {
  if (input.currentOrder !== null && input.currentOrder.start !== input.answerOrder.start) {
    return false;
  }
  if (input.currentWaitingNumbered <= 0 || !input.currentHasWall) {
    return false;
  }
  const originOrder = input.requestOrder ?? input.answerOrder;
  if (
    input.lastZeroNumberedOrder !== null &&
    input.lastZeroNumberedOrder.start >= input.answerOrder.start &&
    (takeWallsList(originOrder, input.lastZeroNumberedOrder) ||
      takeWallsList(input.answerOrder, input.lastZeroNumberedOrder))
  ) {
    return false;
  }
  if (
    input.lastWallLeftOrder !== undefined &&
    input.lastWallLeftOrder.start >= input.answerOrder.start &&
    (takeWallsList(originOrder, input.lastWallLeftOrder) ||
      takeWallsList(input.answerOrder, input.lastWallLeftOrder))
  ) {
    return false;
  }
  return true;
}

export function isActiveSession(
  authenticated: boolean,
  capturedSession: number,
  currentSession: number,
): boolean {
  return authenticated && capturedSession === currentSession;
}

export function authSessionChanged(
  previousSessionId: string | null,
  next: { readonly authenticated: boolean; readonly sessionId: string | null },
): boolean {
  if (!next.authenticated) return false;
  return previousSessionId !== null && previousSessionId !== next.sessionId;
}

export function shouldClearAuthSession(
  wasAuthenticated: boolean,
  previousSessionId: string | null,
  next: { readonly authenticated: boolean; readonly sessionId: string | null },
): boolean {
  if (!next.authenticated) {
    return wasAuthenticated || previousSessionId !== null;
  }
  return authSessionChanged(previousSessionId, next);
}

export interface StaleGuardState {
  readonly readSeq: number;
  readonly appliedReadSeq: number;
  readonly writeSeq: number;
}

export interface StaleGuardToken {
  readonly readSeq: number;
  readonly writeSeq: number;
}

export function createStaleGuard(): StaleGuardState {
  return { readSeq: 0, appliedReadSeq: 0, writeSeq: 0 };
}

export function beginGuardedRead(state: StaleGuardState): {
  readonly state: StaleGuardState;
  readonly token: StaleGuardToken;
} {
  const readSeq = state.readSeq + 1;
  return {
    state: { ...state, readSeq },
    token: { readSeq, writeSeq: state.writeSeq },
  };
}

export function recordGuardedWrite(state: StaleGuardState): StaleGuardState {
  return {
    ...state,
    writeSeq: state.writeSeq + 1,
    appliedReadSeq: state.readSeq,
  };
}

export function finishGuardedRead(
  state: StaleGuardState,
  token: StaleGuardToken,
): { readonly accepted: boolean; readonly state: StaleGuardState } {
  if (token.writeSeq !== state.writeSeq || token.readSeq <= state.appliedReadSeq) {
    return { accepted: false, state };
  }
  return {
    accepted: true,
    state: { ...state, appliedReadSeq: token.readSeq },
  };
}

export function isGuardedReadSuperseded(state: StaleGuardState, token: StaleGuardToken): boolean {
  return token.readSeq <= state.appliedReadSeq;
}

export function isGuardedReadOutdated(state: StaleGuardState, token: StaleGuardToken): boolean {
  return token.writeSeq !== state.writeSeq || token.readSeq < state.appliedReadSeq;
}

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

export interface LiveStatuses<Status extends string = string> {
  readonly epoch: string;
  readonly version: number;
  readonly seq: number;
  readonly byPlugin: Readonly<Record<string, PluginStatusEntry<Status>>>;
}

export interface DashboardSnapshotState<S extends { readonly display: unknown }, P extends PluginSummary> {
  readonly snapshot: SettingsSnapshot<S>;
  readonly plugins: readonly P[];
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
  readonly statusSeq: number;
  readonly liveStatuses: LiveStatuses<P['status']> | null;
  readonly fullLoadNeeded: boolean;
  readonly pluginsSyncNeeded: boolean;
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
    statusSeq: 0,
    liveStatuses: null,
    fullLoadNeeded: true,
    pluginsSyncNeeded: false,
  };
}

export function resetDashboardState<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
): DashboardSnapshotState<S, P> {
  return {
    snapshot: resetSettingsSnapshot(current.snapshot),
    plugins: [],
    lostSecrets: {},
    statusSeq: current.statusSeq + 1,
    liveStatuses: null,
    fullLoadNeeded: true,
    pluginsSyncNeeded: false,
  };
}

export function dashboardNeedsSync<S extends { readonly display: unknown }, P extends PluginSummary>(
  state: DashboardSnapshotState<S, P>,
): boolean {
  return state.snapshot.syncNeeded || state.pluginsSyncNeeded || state.fullLoadNeeded;
}

export interface AuthCheckOptions {
  readonly reconnectIfAuthenticated?: boolean;
  readonly closeSocketIfUnauthenticated?: boolean;
}

export interface AuthCheckRunner {
  run(options?: AuthCheckOptions): Promise<void>;
  invalidate(): void;
}

export function createAuthCheckRunner<Status extends { readonly authenticated: boolean }>(options: {
  readonly fetchStatus: () => Promise<Status>;
  readonly fallbackStatus: () => Status;
  readonly onResult: (status: Status, opts: AuthCheckOptions) => void;
}): AuthCheckRunner {
  let seq = 0;
  return {
    run: async (opts = {}) => {
      const mySeq = ++seq;
      try {
        const status = await options.fetchStatus();
        if (mySeq !== seq) return;
        options.onResult(status, opts);
      } catch {
        if (mySeq !== seq) return;
        options.onResult(options.fallbackStatus(), opts);
      }
    },
    invalidate: () => {
      seq += 1;
    },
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
  let generation = 0;
  let activeGeneration = 0;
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

  const schedule = (ms: number, scheduledGen: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!cancelled && scheduledGen === generation && options.isNeeded()) void execute();
    }, ms);
  };

  const execute = async (): Promise<void> => {
    if (cancelled || !options.isNeeded()) return;
    if (activeGeneration === generation && activeGeneration !== 0) {
      queued = true;
      return;
    }
    clearTimer();
    const myGen = ++generation;
    activeGeneration = myGen;
    queued = false;
    try {
      await options.run();
      if (cancelled || myGen !== generation) return;
      delayMs = baseDelayMs;
    } catch (cause) {
      if (cancelled || myGen !== generation) return;
      options.onError?.(cause);
      if (!cancelled && myGen === generation && options.isNeeded()) {
        const wait = queued ? baseDelayMs : delayMs;
        delayMs = Math.min(maxDelayMs, delayMs * 2);
        queued = false;
        schedule(wait, myGen);
      }
      return;
    } finally {
      if (activeGeneration === myGen) activeGeneration = 0;
    }
    if (!cancelled && myGen === generation && queued && options.isNeeded()) {
      queued = false;
      void execute();
    } else {
      queued = false;
    }
  };

  return {
    trigger: () => {
      cancelled = false;
      if (!options.isNeeded()) return;
      if (activeGeneration === generation && activeGeneration !== 0) {
        queued = true;
        return;
      }
      void execute();
    },
    cancel: () => {
      cancelled = true;
      generation += 1;
      activeGeneration = 0;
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

function hasNewerLiveStatuses<Status extends string>(
  live: LiveStatuses<Status> | null,
  epoch: string,
  version: number,
  startedStatusSeq: number,
): live is LiveStatuses<Status> {
  if (live === null || !epoch || live.epoch !== epoch) return false;
  return live.version > version || (live.version === version && live.seq > startedStatusSeq);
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
    const nextSeq = current.statusSeq + 1;
    const liveEpoch = input.epoch ?? snapshot.epoch;
    const liveVersion = input.version ?? Math.max(snapshot.version, snapshot.targetVersion);
    const liveStatuses: LiveStatuses<P['status']> = {
      epoch: liveEpoch,
      version: liveVersion,
      seq: nextSeq,
      byPlugin: input.statuses,
    };
    const plugins =
      current.plugins.length > 0 ? mergePluginStatuses(current.plugins, input.statuses) : current.plugins;
    return { ...current, snapshot, plugins, statusSeq: nextSeq, liveStatuses };
  }
  if (epochChanged) {
    return { ...current, snapshot, statusSeq: current.statusSeq + 1, liveStatuses: null };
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
    readonly pluginsRevision?: string | undefined;
  },
  startedEpochSeq = current.snapshot.epochSeq,
  startedStatusSeq = current.statusSeq,
  options?: { readonly fullLoad?: boolean },
): {
  readonly state: DashboardSnapshotState<S, P>;
  readonly accepted: boolean;
  readonly mismatchedPlugins: boolean;
} {
  const { snapshot, accepted } = applySettingsSnapshotResult(current.snapshot, input, startedEpochSeq);
  if (!accepted) {
    return {
      state: snapshot === current.snapshot ? current : { ...current, snapshot },
      accepted: false,
      mismatchedPlugins: false,
    };
  }
  const mismatchedPlugins =
    input.plugins !== undefined &&
    input.pluginsRevision !== undefined &&
    input.pluginsRevision !== input.revision;
  const atTarget = input.version >= snapshot.targetVersion;
  const newerLive = hasNewerLiveStatuses(
    current.liveStatuses,
    snapshot.epoch,
    input.version,
    startedStatusSeq,
  );
  let nextPlugins = current.plugins;
  if (input.plugins !== undefined) {
    if ((!mismatchedPlugins && atTarget) || current.plugins.length === 0) {
      nextPlugins = newerLive
        ? mergePluginStatuses(input.plugins, current.liveStatuses.byPlugin)
        : input.plugins;
    }
  }
  const nextPluginsSyncNeeded =
    input.plugins !== undefined
      ? mismatchedPlugins
        ? true
        : atTarget
          ? false
          : current.pluginsSyncNeeded
      : current.pluginsSyncNeeded;
  const nextFullLoadNeeded = options?.fullLoad ? false : current.fullLoadNeeded;
  const keepLive =
    current.liveStatuses !== null &&
    current.liveStatuses.epoch === snapshot.epoch &&
    current.liveStatuses.version >= snapshot.version;
  return {
    state: {
      snapshot,
      plugins: nextPlugins,
      lostSecrets: input.lostSecrets,
      statusSeq: current.statusSeq,
      liveStatuses: keepLive ? current.liveStatuses : null,
      fullLoadNeeded: nextFullLoadNeeded,
      pluginsSyncNeeded: nextPluginsSyncNeeded,
    },
    accepted: true,
    mismatchedPlugins,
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
  startedStatusSeq = current.statusSeq,
): { readonly state: DashboardSnapshotState<S, P>; readonly accepted: boolean } {
  const { snapshot, accepted } = applySettingsSnapshotResult(current.snapshot, input, startedEpochSeq);
  if (!accepted) {
    return {
      state: snapshot === current.snapshot ? current : { ...current, snapshot },
      accepted: false,
    };
  }
  const atTarget = input.version >= snapshot.targetVersion;
  const newerLive = hasNewerLiveStatuses(
    current.liveStatuses,
    snapshot.epoch,
    input.version,
    startedStatusSeq,
  );
  const updatedPlugin = input.plugin;
  let nextPlugins = current.plugins;
  if (updatedPlugin !== null && atTarget) {
    const liveEntry = newerLive ? current.liveStatuses.byPlugin[input.pluginId] : undefined;
    const mergedPlugin =
      liveEntry && (updatedPlugin.status !== liveEntry.status || updatedPlugin.message !== liveEntry.message)
        ? { ...updatedPlugin, status: liveEntry.status, message: liveEntry.message }
        : updatedPlugin;
    nextPlugins = current.plugins.map((item) => (item.id === input.pluginId ? mergedPlugin : item));
  }
  const nextLost = { ...current.lostSecrets };
  if (input.lostSecrets.length === 0) delete nextLost[input.pluginId];
  else nextLost[input.pluginId] = input.lostSecrets;
  const keepLive =
    current.liveStatuses !== null &&
    current.liveStatuses.epoch === snapshot.epoch &&
    current.liveStatuses.version >= snapshot.version;
  return {
    state: {
      snapshot,
      plugins: nextPlugins,
      lostSecrets: nextLost,
      statusSeq: current.statusSeq,
      liveStatuses: keepLive ? current.liveStatuses : null,
      fullLoadNeeded: current.fullLoadNeeded,
      pluginsSyncNeeded: current.pluginsSyncNeeded,
    },
    accepted: true,
  };
}

export function applyPluginsReplacedState<S extends { readonly display: unknown }, P extends PluginSummary>(
  current: DashboardSnapshotState<S, P>,
  nextPlugins: readonly P[],
  startedEpochSeq: number,
  startedStatusSeq = current.statusSeq,
): DashboardSnapshotState<S, P> {
  if (startedEpochSeq < current.snapshot.minEpochSeq) return current;
  const version = Math.max(current.snapshot.version, current.snapshot.targetVersion);
  const newerLive = hasNewerLiveStatuses(
    current.liveStatuses,
    current.snapshot.epoch,
    version,
    startedStatusSeq,
  );
  const plugins = newerLive ? mergePluginStatuses(nextPlugins, current.liveStatuses.byPlugin) : nextPlugins;
  const nextSeq = current.statusSeq + 1;
  let liveStatuses = current.liveStatuses;
  if (!newerLive) {
    if (current.snapshot.epoch) {
      const byPlugin: Record<string, PluginStatusEntry<P['status']>> = {};
      for (const plugin of plugins) {
        byPlugin[plugin.id] = { status: plugin.status, message: plugin.message };
      }
      liveStatuses = { epoch: current.snapshot.epoch, version, seq: nextSeq, byPlugin };
    } else {
      liveStatuses = null;
    }
  }
  return { ...current, plugins, statusSeq: nextSeq, liveStatuses };
}
