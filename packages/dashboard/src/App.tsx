import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  getAuthStatus,
  getLogs,
  getPlugins,
  getSettings,
  getState,
  getWalls,
  listMedia,
  LiveSocket,
  patchSettings,
  readFirmwareStatus,
  readWallsUpdate,
  setUnauthorizedHandler,
  signOut,
  unreadableAnswerMessage,
  uploadMedia,
} from './api.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { Icon, type IconName } from './components/Icon.tsx';
import {
  applyDisplayUpdate,
  applyPluginSaveState,
  applyPluginsReplacedState,
  applyServerStateSnapshot,
  applySettingsSyncState,
  type AuthCheckRunner,
  beginGuardedRead,
  canAcceptPairConfirm,
  createAuthCheckRunner,
  createStaleGuard,
  createSyncRunner,
  dashboardNeedsSync,
  type DashboardSnapshotState,
  emptyDashboardState,
  emptyWallsOrderState,
  finishGuardedRead,
  isActiveSession,
  isCurrentPairFeedbackStart,
  isFreshWallChangeList,
  isGuardedReadOutdated,
  isGuardedReadSuperseded,
  recordGuardedWrite,
  resetDashboardState,
  shouldClearAuthSession,
  type SyncRunner,
  takeWallsList,
  type WallsOrderState,
  type WallsRequestMark,
} from './revision.ts';
import type {
  AuthStatus,
  DisplaySettings,
  EngineState,
  FirmwareStatus,
  LiveConnection,
  LogEntry,
  MediaInfo,
  NavTab,
  PluginConfigEntry,
  PluginInfo,
  Settings,
  SettingsResponse,
  SettingsSubTab,
  WaitingWalls,
  WallInfo,
  WallsOrder,
  WallsUpdate,
} from './types.ts';
import { AutomationsView } from './views/AutomationsView.tsx';
import { LiveView } from './views/LiveView.tsx';
import { PlaylistView } from './views/PlaylistView.tsx';
import { PluginsView } from './views/PluginsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import {
  type PairConfirmPrompt,
  type PairFormError,
  type PairRequestHandle,
  WallsView,
} from './views/WallsView.tsx';

const navItems: readonly { readonly id: NavTab; readonly label: string; readonly icon: IconName }[] = [
  { id: 'live', label: 'Live', icon: 'live' },
  { id: 'playlist', label: 'Playlist', icon: 'playlist' },
  { id: 'plugins', label: 'Plugins', icon: 'plugins' },
  { id: 'automations', label: 'Automations', icon: 'automations' },
  { id: 'walls', label: 'Walls', icon: 'walls' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

const emptyConfigs: Readonly<Record<string, PluginConfigEntry>> = {};
const maxReloadAttempts = 3;
const invalidWallsMessage = 'The server sent a list of walls that this page cannot read. Reload the page.';

class RetrySyncSignal extends Error {}

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [sessionToken, setSessionToken] = useState(0);
  const [tab, setTab] = useState<NavTab>('live');
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>('general');
  const [prefillToken, setPrefillToken] = useState<{
    readonly scope: string;
    readonly input: unknown;
    readonly example?: unknown;
  } | null>(null);
  const [wsEpoch, setWsEpoch] = useState(0);
  const [snapshotVersion, setSnapshotVersion] = useState(0);
  const [connection, setConnection] = useState<LiveConnection>('connecting');
  const [engineState, setEngineState] = useState<EngineState | null>(null);
  const [dashboard, setDashboard] = useState<DashboardSnapshotState<Settings, PluginInfo>>(() =>
    emptyDashboardState<Settings, PluginInfo>(),
  );
  const { snapshot: settingsSnapshot, plugins, lostSecrets } = dashboard;
  const { settings, revision } = settingsSnapshot;
  const configs = settings?.plugins ?? emptyConfigs;
  const [walls, setWalls] = useState<readonly WallInfo[]>([]);
  const [pairByNumber, setPairByNumber] = useState(false);
  const [waitingWalls, setWaitingWalls] = useState<WaitingWalls>({ total: 0, numbered: 0 });
  const [firmware, setFirmware] = useState<FirmwareStatus>({ available: null, error: null });
  const [media, setMedia] = useState<readonly MediaInfo[]>([]);
  const [logs, setLogs] = useState<readonly LogEntry[]>([]);
  const [banner, setBanner] = useState<{
    readonly message: string;
    readonly conflict: boolean;
    readonly fromPairing?: boolean;
    readonly pairingStart?: number | null;
  } | null>(null);
  const socketRef = useRef<LiveSocket | null>(null);
  const dashboardRef = useRef(dashboard);
  const authRef = useRef(false);
  const signingOutRef = useRef(false);
  const authSessionRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const wasAuthenticatedRef = useRef(false);
  const lastHostedRef = useRef<boolean | undefined>(undefined);
  const syncRunnerRef = useRef<SyncRunner | null>(null);
  const authCheckRunnerRef = useRef<AuthCheckRunner | null>(null);
  const fullLoadSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const wallsOrderRef = useRef<WallsOrderState>(emptyWallsOrderState());
  const wallsRef = useRef<readonly WallInfo[]>([]);
  const waitingWallsRef = useRef<WaitingWalls>({ total: 0, numbered: 0 });
  const lastZeroNumberedOrderRef = useRef<WallsOrder | null>(null);
  const lastWallLeftOrdersRef = useRef<Map<string, WallsOrder>>(new Map());
  const [wallsStart, setWallsStart] = useState<number | null>(null);
  const [wallsUnsure, setWallsUnsure] = useState(false);
  const wallsUnsureRef = useRef(false);
  const pairByNumberRef = useRef(false);
  const [busyWallCounts, setBusyWallCounts] = useState<Readonly<Record<string, number>>>({});
  const [pairBusyCount, setPairBusyCount] = useState(0);
  const [pairFormError, setPairFormError] = useState<PairFormError | null>(null);
  const [pairConfirm, setPairConfirm] = useState<PairConfirmPrompt | null>(null);
  const unsureMarkRef = useRef(0);
  const liveAskedRef = useRef<WallsRequestMark>({ mark: 0, order: null });
  const firmwareGuardRef = useRef(createStaleGuard());
  const mediaGuardRef = useRef(createStaleGuard());
  const isAuthenticated = auth?.authenticated === true && !signingOut && !signingOutRef.current;
  authRef.current = isAuthenticated;

  const updateDashboard = useCallback(
    <R,>(
      transition: (current: DashboardSnapshotState<Settings, PluginInfo>) => {
        readonly state: DashboardSnapshotState<Settings, PluginInfo>;
        readonly result: R;
      },
    ): R => {
      const { state: next, result } = transition(dashboardRef.current);
      if (next !== dashboardRef.current) {
        dashboardRef.current = next;
        setDashboard(next);
      }
      return result;
    },
    [],
  );

  const mutateDashboard = useCallback(
    (
      updater: (
        current: DashboardSnapshotState<Settings, PluginInfo>,
      ) => DashboardSnapshotState<Settings, PluginInfo>,
    ): DashboardSnapshotState<Settings, PluginInfo> => {
      const next = updater(dashboardRef.current);
      if (next !== dashboardRef.current) {
        dashboardRef.current = next;
        setDashboard(next);
      }
      return next;
    },
    [],
  );

  const reportError = useCallback((message: string, status?: number) => {
    errorSeqRef.current += 1;
    setBanner({ message, conflict: status === 409 });
  }, []);

  const handleViewError = useCallback(
    (message: string, status?: number) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
      reportError(message, status);
    },
    [sessionToken, reportError],
  );

  const applyWallsList = useCallback(
    (
      raw: unknown,
      source: 'refresh' | 'load' | 'change' | 'quiet' | 'live',
      asked: WallsRequestMark,
    ): boolean => {
      const next = readWallsUpdate(raw);
      if (!next || !isFreshWallChangeList(asked, next.wallsOrder)) {
        if (source === 'refresh' || source === 'change') reportError(invalidWallsMessage);
        return false;
      }
      if (asked.mark === unsureMarkRef.current) {
        wallsUnsureRef.current = false;
        setWallsUnsure(false);
      }
      if (takeWallsList(wallsOrderRef.current, next.wallsOrder)) {
        const previousOrder = wallsOrderRef.current;
        const previousWalls = wallsRef.current;
        const wasPairByNumber = pairByNumberRef.current;
        if (previousOrder !== null && previousOrder.start !== next.wallsOrder.start) {
          lastWallLeftOrdersRef.current.clear();
        } else {
          const nextWallIds = new Set(next.walls.map((wall) => wall.id));
          for (const previousWall of previousWalls) {
            if (!nextWallIds.has(previousWall.id)) {
              lastWallLeftOrdersRef.current.set(previousWall.id, next.wallsOrder);
            }
          }
        }
        if (!next.pairByNumber || next.waiting.numbered === 0) {
          lastZeroNumberedOrderRef.current = next.wallsOrder;
        }
        wallsOrderRef.current = next.wallsOrder;
        wallsRef.current = next.walls;
        waitingWallsRef.current = next.waiting;
        pairByNumberRef.current = next.pairByNumber;
        setWallsStart(next.wallsOrder.start);
        setWalls(next.walls);
        setPairByNumber(next.pairByNumber);
        setWaitingWalls(next.waiting);
        if (!next.pairByNumber) {
          setPairFormError(null);
          setPairConfirm(null);
        } else {
          setPairFormError((prev) => (prev !== null && prev.start !== next.wallsOrder.start ? null : prev));
          setPairConfirm((prev) =>
            prev !== null &&
            (prev.start !== next.wallsOrder.start ||
              next.waiting.numbered === 0 ||
              !next.walls.some((wall) => wall.id === prev.id))
              ? null
              : prev,
          );
        }
        setBanner((prev) =>
          prev?.fromPairing &&
          ((wasPairByNumber && !next.pairByNumber) || prev.pairingStart !== next.wallsOrder.start)
            ? null
            : prev,
        );
      }
      return true;
    },
    [reportError],
  );

  const handleMediaChanged = useCallback(
    (next: readonly MediaInfo[] | ((prev: readonly MediaInfo[]) => readonly MediaInfo[])) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
      mediaGuardRef.current = recordGuardedWrite(mediaGuardRef.current);
      setMedia(next);
    },
    [sessionToken],
  );

  const clearSessionState = useCallback(() => {
    wasAuthenticatedRef.current = false;
    authRef.current = false;
    activeSessionIdRef.current = null;
    const nextSession = authSessionRef.current + 1;
    authSessionRef.current = nextSession;
    setSessionToken(nextSession);
    authCheckRunnerRef.current?.invalidate();
    socketRef.current?.close();
    socketRef.current = null;
    syncRunnerRef.current?.cancel();
    fullLoadSeqRef.current += 1;
    unsureMarkRef.current += 1;
    wallsOrderRef.current = emptyWallsOrderState();
    wallsRef.current = [];
    waitingWallsRef.current = { total: 0, numbered: 0 };
    lastZeroNumberedOrderRef.current = null;
    lastWallLeftOrdersRef.current.clear();
    liveAskedRef.current = { mark: unsureMarkRef.current, order: null };
    wallsUnsureRef.current = false;
    pairByNumberRef.current = false;
    setWallsStart(null);
    setWallsUnsure(false);
    setBusyWallCounts({});
    setPairBusyCount(0);
    setPairFormError(null);
    setPairConfirm(null);
    firmwareGuardRef.current = recordGuardedWrite(firmwareGuardRef.current);
    mediaGuardRef.current = recordGuardedWrite(mediaGuardRef.current);
    setEngineState(null);
    setLogs([]);
    setMedia([]);
    setWalls([]);
    setPairByNumber(false);
    setWaitingWalls({ total: 0, numbered: 0 });
    setFirmware({ available: null, error: null });
    errorSeqRef.current += 1;
    setBanner(null);
    mutateDashboard(resetDashboardState);
  }, [mutateDashboard]);

  if (authCheckRunnerRef.current === null) {
    authCheckRunnerRef.current = createAuthCheckRunner<AuthStatus>({
      fetchStatus: getAuthStatus,
      fallbackStatus: () => ({
        ...(lastHostedRef.current !== undefined ? { hosted: lastHostedRef.current } : {}),
        unavailable: true,
        setupRequired: false,
        authenticated: false,
        role: null,
        sessionId: null,
      }),
      onResult: (status, opts) => {
        if (!status.unavailable && status.hosted !== undefined) {
          lastHostedRef.current = status.hosted;
        }
        const nextStatus =
          status.hosted === undefined && lastHostedRef.current !== undefined
            ? { ...status, hosted: lastHostedRef.current }
            : status;
        const cleared = shouldClearAuthSession(
          wasAuthenticatedRef.current,
          activeSessionIdRef.current,
          nextStatus,
        );
        if (cleared) {
          clearSessionState();
        }
        if (!nextStatus.authenticated) {
          activeSessionIdRef.current = null;
          authRef.current = false;
          if (opts.closeSocketIfUnauthenticated) {
            socketRef.current?.close();
            socketRef.current = null;
          }
          setAuth(nextStatus);
          return;
        }
        activeSessionIdRef.current = nextStatus.sessionId;
        authRef.current = !signingOutRef.current;
        wasAuthenticatedRef.current = !signingOutRef.current;
        setAuth(nextStatus);
        if (!cleared && opts.reconnectIfAuthenticated && !socketRef.current) {
          setWsEpoch((prev) => prev + 1);
        }
      },
    });
  }

  const loadAll = useCallback(
    async (assignedLoadSeq?: number, assignedErrorSeq?: number) => {
      const startedEpochSeq = dashboardRef.current.snapshot.epochSeq;
      const startedStatusSeq = dashboardRef.current.statusSeq;
      const startedAuthSession = authSessionRef.current;
      const startedErrorSeq = assignedErrorSeq ?? errorSeqRef.current;
      const askedWalls: WallsRequestMark = {
        mark: unsureMarkRef.current,
        order: wallsOrderRef.current,
      };
      const myLoadSeq = assignedLoadSeq ?? fullLoadSeqRef.current + 1;
      if (assignedLoadSeq === undefined) {
        fullLoadSeqRef.current = myLoadSeq;
      }
      const isSameSession = () => authRef.current && startedAuthSession === authSessionRef.current;
      const isCurrentLoad = () => isSameSession() && myLoadSeq === fullLoadSeqRef.current;
      const firmwareRead = beginGuardedRead(firmwareGuardRef.current);
      firmwareGuardRef.current = firmwareRead.state;
      const mediaRead = beginGuardedRead(mediaGuardRef.current);
      mediaGuardRef.current = mediaRead.state;
      let stateWallsOk = false;
      let wallsListOk = false;
      const stateTask = getState().then((res) => {
        if (isSameSession()) {
          stateWallsOk = applyWallsList(res, 'load', askedWalls);
        }
        return res;
      });
      const wallsTask = getWalls().then((res) => {
        if (isSameSession()) {
          wallsListOk = applyWallsList(res, 'load', askedWalls);
          if (wallsListOk) {
            const nextFirmware =
              typeof res === 'object' && res !== null
                ? readFirmwareStatus((res as { readonly firmware?: unknown }).firmware)
                : undefined;
            if (nextFirmware) {
              const firmwareApplied = finishGuardedRead(firmwareGuardRef.current, firmwareRead.token);
              firmwareGuardRef.current = firmwareApplied.state;
              if (firmwareApplied.accepted) {
                setFirmware(nextFirmware);
              }
            }
          }
        }
        return res;
      });
      const logsTask = getLogs(200);
      const settingsTask = getSettings();
      const pluginsTask = getPlugins();
      const mediaTask = listMedia();
      await Promise.allSettled([stateTask, logsTask, settingsTask, pluginsTask, wallsTask, mediaTask]);
      let responses: Awaited<
        ReturnType<
          typeof Promise.all<
            [
              typeof stateTask,
              typeof logsTask,
              typeof settingsTask,
              typeof pluginsTask,
              typeof wallsTask,
              typeof mediaTask,
            ]
          >
        >
      >;
      try {
        responses = await Promise.all([stateTask, logsTask, settingsTask, pluginsTask, wallsTask, mediaTask]);
      } catch (cause) {
        if (!isCurrentLoad()) {
          return { accepted: false, mismatchedPlugins: false, cancelled: true };
        }
        throw cause;
      }
      const [stateRes, logsRes, settingsRes, pluginsRes, wallsRes, mediaRes] = responses;
      if (!isCurrentLoad()) {
        return { accepted: false, mismatchedPlugins: false, cancelled: true };
      }
      const syncPayload = {
        settings: settingsRes.settings,
        revision: settingsRes.revision,
        epoch: settingsRes.epoch,
        version: settingsRes.version,
        lostSecrets: settingsRes.lostSecrets,
        plugins: pluginsRes.plugins,
        pluginsRevision: pluginsRes.revision,
      };
      const applied = updateDashboard((current) => {
        const res = applySettingsSyncState(current, syncPayload, startedEpochSeq, startedStatusSeq, {
          fullLoad: true,
        });
        return { state: res.state, result: res };
      });
      if (!applied.accepted) {
        return { accepted: false, mismatchedPlugins: false, cancelled: false };
      }
      setEngineState((prev) =>
        prev !== null && dashboardRef.current.statusSeq > startedStatusSeq ? prev : stateRes,
      );
      setLogs(logsRes.logs);
      const mediaApplied = finishGuardedRead(mediaGuardRef.current, mediaRead.token);
      mediaGuardRef.current = mediaApplied.state;
      if (mediaApplied.accepted) setMedia(mediaRes.media);
      setSnapshotVersion((prev) => prev + 1);
      if (errorSeqRef.current === startedErrorSeq) {
        setBanner(null);
        const wallsReadable = stateWallsOk && wallsListOk;
        const wallsFirmware =
          typeof wallsRes === 'object' && wallsRes !== null
            ? readFirmwareStatus((wallsRes as { readonly firmware?: unknown }).firmware)
            : undefined;
        const stateFirmware =
          typeof stateRes === 'object' && stateRes !== null
            ? readFirmwareStatus((stateRes as { readonly firmware?: unknown }).firmware)
            : undefined;
        if (!wallsReadable) {
          reportError(invalidWallsMessage);
        } else if (
          (!wallsFirmware || !stateFirmware) &&
          !isGuardedReadOutdated(firmwareGuardRef.current, firmwareRead.token)
        ) {
          reportError(unreadableAnswerMessage);
        }
      }
      return { accepted: true, mismatchedPlugins: applied.mismatchedPlugins, cancelled: false };
    },
    [updateDashboard, applyWallsList, reportError],
  );

  if (syncRunnerRef.current === null) {
    syncRunnerRef.current = createSyncRunner({
      run: async () => {
        if (dashboardRef.current.fullLoadNeeded) {
          const result = await loadAll();
          if (!authRef.current || result.cancelled) return;
          if (!result.accepted || result.mismatchedPlugins || dashboardNeedsSync(dashboardRef.current)) {
            throw new RetrySyncSignal();
          }
          return;
        }
        const startedEpochSeq = dashboardRef.current.snapshot.epochSeq;
        const startedStatusSeq = dashboardRef.current.statusSeq;
        const startedAuthSession = authSessionRef.current;
        let pair: Awaited<
          ReturnType<typeof Promise.all<[ReturnType<typeof getSettings>, ReturnType<typeof getPlugins>]>>
        >;
        try {
          pair = await Promise.all([getSettings(), getPlugins()]);
        } catch (cause) {
          if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
          throw cause;
        }
        const [res, pluginsRes] = pair;
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        const syncPayload = {
          settings: res.settings,
          revision: res.revision,
          epoch: res.epoch,
          version: res.version,
          lostSecrets: res.lostSecrets,
          plugins: pluginsRes.plugins,
          pluginsRevision: pluginsRes.revision,
        };
        const applied = updateDashboard((current) => {
          const next = applySettingsSyncState(current, syncPayload, startedEpochSeq, startedStatusSeq);
          return { state: next.state, result: next };
        });
        if (applied.mismatchedPlugins || dashboardNeedsSync(dashboardRef.current)) {
          throw new RetrySyncSignal();
        }
      },
      isNeeded: () => authRef.current && dashboardNeedsSync(dashboardRef.current),
      onError: (cause) => {
        if (cause instanceof RetrySyncSignal || !authRef.current) return;
        if (cause instanceof ApiError) reportError(cause.message, cause.status);
        else if (dashboardRef.current.fullLoadNeeded) reportError('Could not load Flightdeck data.');
      },
    });
  }

  const handleReloadLatest = useCallback(async () => {
    const startedAuthSession = authSessionRef.current;
    const startedErrorSeq = errorSeqRef.current;
    const myLoadSeq = fullLoadSeqRef.current + 1;
    fullLoadSeqRef.current = myLoadSeq;
    const isCurrentReload = () =>
      authRef.current &&
      startedAuthSession === authSessionRef.current &&
      myLoadSeq === fullLoadSeqRef.current;
    try {
      for (let attempt = 0; attempt < maxReloadAttempts; attempt += 1) {
        const result = await loadAll(myLoadSeq, startedErrorSeq);
        if (result.cancelled || !isCurrentReload()) return;
        if (result.accepted) {
          if (result.mismatchedPlugins || dashboardNeedsSync(dashboardRef.current)) {
            syncRunnerRef.current?.trigger();
          }
          return;
        }
      }
      if (!isCurrentReload()) return;
      if (dashboardNeedsSync(dashboardRef.current)) {
        syncRunnerRef.current?.trigger();
      }
      reportError('Could not reload latest settings while updates were in flight. Try again.', 409);
    } catch (cause) {
      if (!isCurrentReload()) return;
      if (cause instanceof ApiError) reportError(cause.message, cause.status);
      else reportError('Could not load Flightdeck data.');
    }
  }, [loadAll, reportError]);

  const clearPrefill = useCallback(() => {
    setPrefillToken(null);
  }, []);

  const refreshWalls = useCallback(
    async (quiet = false) => {
      const startedAuthSession = authSessionRef.current;
      const askedWalls: WallsRequestMark = {
        mark: unsureMarkRef.current,
        order: wallsOrderRef.current,
      };
      const firmwareRead = beginGuardedRead(firmwareGuardRef.current);
      firmwareGuardRef.current = firmwareRead.state;
      try {
        const res = await getWalls();
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        if (!applyWallsList(res, quiet ? 'quiet' : 'refresh', askedWalls)) return;
        const nextFirmware =
          typeof res === 'object' && res !== null
            ? readFirmwareStatus((res as { readonly firmware?: unknown }).firmware)
            : undefined;
        if (!nextFirmware) {
          if (!quiet && !isGuardedReadOutdated(firmwareGuardRef.current, firmwareRead.token)) {
            reportError(unreadableAnswerMessage);
          }
          return;
        }
        const firmwareApplied = finishGuardedRead(firmwareGuardRef.current, firmwareRead.token);
        firmwareGuardRef.current = firmwareApplied.state;
        if (firmwareApplied.accepted) {
          setFirmware(nextFirmware);
        }
      } catch (cause) {
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        if (isGuardedReadSuperseded(firmwareGuardRef.current, firmwareRead.token)) {
          return;
        }
        if (quiet) return;
        if (cause instanceof ApiError) reportError(cause.message, cause.status);
        else reportError('Could not refresh walls.');
      }
    },
    [applyWallsList, reportError],
  );

  const handleWallsChanged = useCallback(
    (next: WallsUpdate, asked: WallsRequestMark) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
      applyWallsList(next, 'change', asked);
    },
    [sessionToken, applyWallsList],
  );

  const handleOutcomeUnknown = useCallback(() => {
    if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
    unsureMarkRef.current += 1;
    wallsUnsureRef.current = true;
    setWallsUnsure(true);
    setPairFormError(null);
    setPairConfirm(null);
    setBanner((prev) => (prev?.fromPairing ? null : prev));
    void refreshWalls(true);
  }, [sessionToken, refreshWalls]);

  const readWallsMark = useCallback(
    (): WallsRequestMark => ({
      mark: unsureMarkRef.current,
      order: wallsOrderRef.current,
      pairByNumber: pairByNumberRef.current,
      unsure: wallsUnsureRef.current,
      waiting: waitingWallsRef.current,
      wallIds: new Set(wallsRef.current.map((wall) => wall.id)),
      lastZeroNumberedOrder: lastZeroNumberedOrderRef.current,
      lastWallLeftOrders: lastWallLeftOrdersRef.current,
    }),
    [],
  );

  const beginWallBusy = useCallback(
    (id: string): (() => void) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) {
        return () => undefined;
      }
      const startedAuthSession = authSessionRef.current;
      let finished = false;
      setBusyWallCounts((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
      return () => {
        if (finished) return;
        finished = true;
        if (authSessionRef.current !== startedAuthSession) return;
        setBusyWallCounts((prev) => {
          const remaining = (prev[id] ?? 0) - 1;
          if (remaining > 0) return { ...prev, [id]: remaining };
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      };
    },
    [sessionToken],
  );

  const handleSetPairFormError = useCallback(
    (next: PairFormError | null) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
      setPairFormError(next);
      if (next !== null) {
        setBanner((prev) => (prev?.fromPairing ? null : prev));
      }
    },
    [sessionToken],
  );

  const handleSetPairConfirm = useCallback(
    (next: PairConfirmPrompt | null) => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) return;
      setPairConfirm(next);
    },
    [sessionToken],
  );

  const beginPairBusy = useCallback(
    (again = false): PairRequestHandle => {
      if (!isActiveSession(authRef.current, sessionToken, authSessionRef.current)) {
        return {
          end: () => undefined,
          setConfirm: () => undefined,
          setError: () => undefined,
          setBannerError: () => undefined,
        };
      }
      const startedAuthSession = authSessionRef.current;
      const requestOrder = wallsOrderRef.current;
      let finished = false;
      setPairFormError(null);
      if (!again) setPairConfirm(null);
      setBanner((prev) => (prev?.fromPairing ? null : prev));
      setPairBusyCount((prev) => prev + 1);
      return {
        end: () => {
          if (finished) return;
          finished = true;
          if (authSessionRef.current !== startedAuthSession) return;
          setPairBusyCount((prev) => (prev > 1 ? prev - 1 : 0));
        },
        setConfirm: (prompt: PairConfirmPrompt | null, start?: number | null) => {
          if (!authRef.current || authSessionRef.current !== startedAuthSession) return;
          if (prompt === null) {
            if (start !== undefined && !isCurrentPairFeedbackStart(start, wallsOrderRef.current)) return;
            setPairConfirm((prev) =>
              prev !== null && start !== undefined && prev.start !== start ? prev : null,
            );
            return;
          }
          if (wallsUnsureRef.current || !pairByNumberRef.current) return;
          if (wallsOrderRef.current !== null && wallsOrderRef.current.start !== prompt.start) return;
          const answerOrder =
            prompt.order ?? (prompt.start !== null ? { start: prompt.start, n: requestOrder?.n ?? 1 } : null);
          if (answerOrder !== null) {
            if (
              !canAcceptPairConfirm({
                wallId: prompt.id,
                answerOrder,
                requestOrder,
                currentOrder: wallsOrderRef.current,
                currentWaitingNumbered: waitingWallsRef.current.numbered,
                currentHasWall: wallsRef.current.some((wall) => wall.id === prompt.id),
                lastZeroNumberedOrder: lastZeroNumberedOrderRef.current,
                lastWallLeftOrder: lastWallLeftOrdersRef.current.get(prompt.id),
              })
            ) {
              return;
            }
          } else if (
            waitingWallsRef.current.numbered === 0 ||
            !wallsRef.current.some((wall) => wall.id === prompt.id)
          ) {
            return;
          }
          setPairConfirm(prompt);
        },
        setError: (message: string, start: number | null) => {
          if (!authRef.current || authSessionRef.current !== startedAuthSession) return;
          if (wallsUnsureRef.current || !pairByNumberRef.current) return;
          if (wallsOrderRef.current !== null && wallsOrderRef.current.start !== start) return;
          setPairFormError({ message, start });
        },
        setBannerError: (message: string, status: number | undefined, start: number | null) => {
          if (!authRef.current || authSessionRef.current !== startedAuthSession) return;
          if (!isCurrentPairFeedbackStart(start, wallsOrderRef.current)) {
            return;
          }
          errorSeqRef.current += 1;
          setBanner({ message, conflict: status === 409, fromPairing: true, pairingStart: start });
        },
      };
    },
    [sessionToken],
  );

  const checkAuth = useCallback(async () => {
    await authCheckRunnerRef.current?.run();
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (signingOutRef.current) return;
      void authCheckRunnerRef.current?.run({
        reconnectIfAuthenticated: true,
        closeSocketIfUnauthenticated: true,
      });
    });
    void checkAuth();
    return () => setUnauthorizedHandler(null);
  }, [checkAuth]);

  useEffect(() => {
    if (isAuthenticated && authRef.current && sessionToken === authSessionRef.current) {
      wasAuthenticatedRef.current = true;
    }
  }, [isAuthenticated, sessionToken]);

  useEffect(() => {
    if (sessionToken !== authSessionRef.current) return;
    if (!isAuthenticated) {
      socketRef.current?.close();
      socketRef.current = null;
      return;
    }

    liveAskedRef.current = { mark: unsureMarkRef.current, order: wallsOrderRef.current };
    const live = new LiveSocket({
      onState: (nextState, extra) => {
        setEngineState(nextState);
        if (
          extra.walls !== undefined ||
          extra.wallsOrder !== undefined ||
          extra.waiting !== undefined ||
          extra.pairByNumber !== undefined
        ) {
          applyWallsList(extra, 'live', liveAskedRef.current);
        }
        mutateDashboard((prev) =>
          applyServerStateSnapshot(prev, {
            epoch: extra.epoch,
            version: extra.version,
            statuses: nextState.statuses,
          }),
        );
      },
      onWalls: (nextWalls, extra) => {
        applyWallsList(
          {
            walls: nextWalls,
            wallsOrder: extra?.wallsOrder,
            pairByNumber: extra?.pairByNumber,
            waiting: extra?.waiting,
          },
          'live',
          liveAskedRef.current,
        );
      },
      onDisplay: (update) => {
        mutateDashboard((prev) => {
          const snapshot = applyDisplayUpdate(prev.snapshot, update);
          return snapshot === prev.snapshot ? prev : { ...prev, snapshot };
        });
      },
      onLog: (entry) =>
        setLogs((prev) => {
          const next = [...prev, entry];
          return next.length > 500 ? next.slice(-500) : next;
        }),
      onConnection: (status) => {
        if (status === 'connecting' || status === 'reconnecting') {
          liveAskedRef.current = { mark: unsureMarkRef.current, order: wallsOrderRef.current };
        }
        setConnection(status);
      },
      onRevoked: () => {
        socketRef.current = null;
        if (signingOutRef.current) return;
        void authCheckRunnerRef.current?.run({ reconnectIfAuthenticated: true });
      },
    });
    socketRef.current = live;
    live.connect();

    return () => {
      live.close();
      if (socketRef.current === live) socketRef.current = null;
    };
  }, [isAuthenticated, sessionToken, wsEpoch, mutateDashboard, applyWallsList]);

  useEffect(() => {
    if (
      isAuthenticated &&
      authRef.current &&
      sessionToken === authSessionRef.current &&
      tab === 'walls' &&
      !dashboardRef.current.fullLoadNeeded
    ) {
      void refreshWalls();
    }
  }, [isAuthenticated, sessionToken, tab, refreshWalls]);

  const needsSync = dashboardNeedsSync(dashboard);

  useEffect(() => {
    if (sessionToken !== authSessionRef.current) return;
    if (isAuthenticated && authRef.current && needsSync) {
      syncRunnerRef.current?.trigger();
    } else if (!isAuthenticated || !needsSync) {
      syncRunnerRef.current?.cancel();
    }
  }, [
    isAuthenticated,
    sessionToken,
    needsSync,
    settingsSnapshot.epoch,
    settingsSnapshot.targetVersion,
    settingsSnapshot.version,
  ]);

  useEffect(
    () => () => {
      fullLoadSeqRef.current += 1;
      syncRunnerRef.current?.cancel();
    },
    [],
  );

  const handleSettingsSaved = useCallback(
    (res: SettingsResponse, startedEpochSeq: number) => {
      mutateDashboard((prev) => applySettingsSyncState(prev, res, startedEpochSeq).state);
    },
    [mutateDashboard],
  );

  const handleDisplayUpdated = useCallback(
    (
      update: {
        readonly epoch: string;
        readonly previous: string;
        readonly revision: string;
        readonly version: number;
        readonly display: DisplaySettings;
        readonly changed: boolean;
      },
      startedEpochSeq: number,
    ) => {
      mutateDashboard((prev) => {
        const snapshot = applyDisplayUpdate(prev.snapshot, update, startedEpochSeq);
        return snapshot === prev.snapshot ? prev : { ...prev, snapshot };
      });
    },
    [mutateDashboard],
  );

  const handleUploadMedia = useCallback(async (file: File): Promise<MediaInfo> => {
    const startedAuthSession = authSessionRef.current;
    const res = await uploadMedia(file);
    if (authRef.current && startedAuthSession === authSessionRef.current) {
      mediaGuardRef.current = recordGuardedWrite(mediaGuardRef.current);
      setMedia((prev) => [res.media, ...prev]);
    }
    return res.media;
  }, []);

  const handleAddToPlaylist = useCallback(
    async (screenKey: string) => {
      if (!settings) return;
      const startedAuthSession = authSessionRef.current;
      try {
        const entry = {
          id: `item-${Date.now().toString(36)}`,
          screen: screenKey,
          on: true,
          seconds: null,
          most: null,
          when: [],
        };
        const startedEpochSeq = dashboardRef.current.snapshot.epochSeq;
        const res = await patchSettings({ revision, playlist: [...settings.playlist, entry] });
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        handleSettingsSaved(
          {
            epoch: res.epoch,
            revision: res.revision,
            version: res.version,
            settings: res.settings,
            lostSecrets: res.lostSecrets,
          },
          startedEpochSeq,
        );
        setTab('playlist');
      } catch (cause) {
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        if (cause instanceof ApiError) reportError(cause.message, cause.status);
        else reportError('Could not add screen to playlist.');
      }
    },
    [settings, revision, handleSettingsSaved, reportError],
  );

  const handleCreateHookToken = useCallback((scope: string, input: unknown, example?: unknown) => {
    setPrefillToken({ scope, input, example });
    setSettingsSubTab('tokens');
    setTab('settings');
  }, []);

  const handleSignOut = async () => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    clearSessionState();
    try {
      try {
        await signOut();
      } catch {
        void 0;
      }
      await checkAuth();
    } finally {
      signingOutRef.current = false;
      setSigningOut(false);
    }
  };

  if (auth === null || signingOut) {
    return (
      <div className="auth-page">
        <p className="field-desc">{signingOut ? 'Signing out...' : 'Loading Flightdeck...'}</p>
      </div>
    );
  }

  if (!auth.authenticated) {
    return (
      <AuthGate
        hosted={auth.hosted === true}
        unavailable={auth.unavailable === true}
        setupRequired={auth.setupRequired}
        onAuthenticated={() => void checkAuth()}
        onRetry={() => void checkAuth()}
      />
    );
  }

  const pendingWalls = wallsUnsure
    ? 0
    : pairByNumber
      ? waitingWalls.total
      : walls.filter((wall) => !wall.approved).length;
  const connDot = connection === 'live' ? 'green' : connection === 'closed' ? 'red' : 'amber';
  const connText =
    connection === 'live' ? 'Connected' : connection === 'reconnecting' ? 'Reconnecting' : 'Connecting';

  return (
    <div className="shell">
      <aside className="rail" aria-label="Main navigation">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <span className="brand-dot lit" />
            <span className="brand-dot" />
            <span className="brand-dot" />
            <span className="brand-dot lit" />
          </span>
          <span>Flightdeck</span>
        </div>

        <nav className="rail-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => {
                setBanner(null);
                setTab(item.id);
              }}
            >
              <Icon name={item.icon} size={16} />
              <span>{item.label}</span>
              {item.id === 'walls' && pendingWalls > 0 && <span className="nav-badge">{pendingWalls}</span>}
            </button>
          ))}
        </nav>

        <div className="rail-footer">
          <div className="conn-pill">
            <span className={`dot ${connDot}`} />
            <span>{connText}</span>
          </div>
          <button type="button" className="nav-item" onClick={() => void handleSignOut()}>
            <Icon name="logout" size={16} />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="mobile-bar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <span className="brand-dot lit" />
              <span className="brand-dot" />
              <span className="brand-dot" />
              <span className="brand-dot lit" />
            </span>
            <span>Flightdeck</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className={`dot ${connDot}`} title={connText} />
            <button
              type="button"
              className="btn btn-sm btn-ghost btn-icon"
              aria-label="Sign out"
              onClick={() => void handleSignOut()}
            >
              <Icon name="logout" size={15} />
            </button>
          </div>
        </header>

        {banner && (
          <div style={{ padding: '14px 20px 0', maxWidth: 1120, width: '100%', margin: '0 auto' }}>
            <div className={`alert-banner ${banner.conflict ? 'warn' : 'error'}`} role="alert">
              <span>{banner.message}</span>
              <div className="row-controls">
                {banner.conflict && (
                  <button type="button" className="btn btn-sm" onClick={() => void handleReloadLatest()}>
                    Reload latest
                  </button>
                )}
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => setBanner(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}

        {!engineState || !settings ? (
          <div className="view-wrap">
            <p className="field-desc">Loading console...</p>
          </div>
        ) : (
          <>
            {tab === 'live' && (
              <LiveView
                socket={socketRef.current}
                connection={connection}
                state={engineState}
                displaySettings={settings.display}
                revision={revision}
                epochSeq={settingsSnapshot.epochSeq}
                plugins={plugins}
                logs={logs}
                onDisplayUpdated={handleDisplayUpdated}
                onError={handleViewError}
              />
            )}
            {tab === 'playlist' && (
              <PlaylistView
                settings={settings}
                revision={revision}
                epochSeq={settingsSnapshot.epochSeq}
                snapshotVersion={snapshotVersion}
                plugins={plugins}
                onSaved={handleSettingsSaved}
                onError={handleViewError}
              />
            )}
            {tab === 'plugins' && (
              <PluginsView
                plugins={plugins}
                configs={configs}
                lostSecrets={lostSecrets}
                revision={revision}
                settingsEpoch={settingsSnapshot.epoch}
                settingsVersion={settingsSnapshot.version}
                epochSeq={settingsSnapshot.epochSeq}
                statusSeq={dashboard.statusSeq}
                snapshotVersion={snapshotVersion}
                state={engineState}
                media={media}
                onUploadMedia={handleUploadMedia}
                onPluginSaved={({
                  epoch: nextEpoch,
                  revision: nextRev,
                  version: nextVer,
                  settings: nextSettings,
                  pluginId,
                  plugin,
                  lostSecrets: nextLost,
                  startedEpochSeq,
                  startedStatusSeq,
                }) => {
                  mutateDashboard(
                    (prev) =>
                      applyPluginSaveState(
                        prev,
                        {
                          epoch: nextEpoch,
                          revision: nextRev,
                          version: nextVer,
                          settings: nextSettings,
                          pluginId,
                          plugin,
                          lostSecrets: nextLost,
                        },
                        startedEpochSeq,
                        startedStatusSeq,
                      ).state,
                  );
                }}
                onPluginsReplaced={(nextPlugins, startedEpochSeq, startedStatusSeq) =>
                  mutateDashboard((prev) =>
                    applyPluginsReplacedState(prev, nextPlugins, startedEpochSeq, startedStatusSeq),
                  )
                }
                onAddToPlaylist={handleAddToPlaylist}
                onCreateHookToken={handleCreateHookToken}
                onError={handleViewError}
              />
            )}
            {tab === 'automations' && (
              <AutomationsView
                settings={settings}
                revision={revision}
                epochSeq={settingsSnapshot.epochSeq}
                snapshotVersion={snapshotVersion}
                activeIds={engineState.automations}
                plugins={plugins}
                onSaved={handleSettingsSaved}
                onError={handleViewError}
              />
            )}
            {tab === 'walls' && (
              <WallsView
                key={sessionToken}
                walls={walls}
                wallsStart={wallsStart}
                firmware={firmware}
                pairByNumber={pairByNumber}
                waiting={waitingWalls}
                unsure={wallsUnsure}
                busy={{
                  walls: busyWallCounts,
                  pair: pairBusyCount > 0,
                  pairError: pairFormError,
                  setPairError: handleSetPairFormError,
                  confirmPair: pairConfirm,
                  setConfirmPair: handleSetPairConfirm,
                  beginWall: beginWallBusy,
                  beginPair: beginPairBusy,
                }}
                sharedPlace={settings.place}
                wallsMark={readWallsMark}
                onWallsChanged={handleWallsChanged}
                onOutcomeUnknown={handleOutcomeUnknown}
                onRefresh={() => void refreshWalls()}
                onOpenSharedPlace={() => {
                  setSettingsSubTab('general');
                  setTab('settings');
                }}
                onError={handleViewError}
              />
            )}
            {tab === 'settings' && (
              <SettingsView
                hosted={auth.hosted === true}
                settings={settings}
                walls={walls}
                wallsUnsure={wallsUnsure}
                revision={revision}
                epochSeq={settingsSnapshot.epochSeq}
                snapshotVersion={snapshotVersion}
                plugins={plugins}
                media={media}
                initialSubTab={settingsSubTab}
                prefillToken={prefillToken}
                onClearPrefill={clearPrefill}
                onOpenWalls={() => setTab('walls')}
                onSaved={handleSettingsSaved}
                onDisplayUpdated={handleDisplayUpdated}
                onUploadMedia={handleUploadMedia}
                onMediaChanged={handleMediaChanged}
                onError={handleViewError}
              />
            )}
          </>
        )}
      </div>

      <nav className="bottom-nav" aria-label="Mobile navigation">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`bottom-tab${tab === item.id ? ' active' : ''}`}
            aria-current={tab === item.id ? 'page' : undefined}
            onClick={() => {
              setBanner(null);
              setTab(item.id);
            }}
          >
            <Icon name={item.icon} size={18} />
            <span>{item.label}</span>
            {item.id === 'walls' && pendingWalls > 0 && <span className="nav-badge">{pendingWalls}</span>}
          </button>
        ))}
      </nav>
    </div>
  );
}
