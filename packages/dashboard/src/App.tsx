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
  setUnauthorizedHandler,
  signOut,
  uploadMedia,
} from './api.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { Icon, type IconName } from './components/Icon.tsx';
import {
  applyDisplayUpdate,
  applyPluginSaveState,
  applyServerStateSnapshot,
  applySettingsSnapshotResult,
  applySettingsSyncState,
  createSyncRunner,
  type DashboardSnapshotState,
  emptyDashboardState,
  resetDashboardState,
  type SyncRunner,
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
  WallInfo,
} from './types.ts';
import { AutomationsView } from './views/AutomationsView.tsx';
import { LiveView } from './views/LiveView.tsx';
import { PlaylistView } from './views/PlaylistView.tsx';
import { PluginsView } from './views/PluginsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import { WallsView } from './views/WallsView.tsx';

const navItems: readonly { readonly id: NavTab; readonly label: string; readonly icon: IconName }[] = [
  { id: 'live', label: 'Live', icon: 'live' },
  { id: 'playlist', label: 'Playlist', icon: 'playlist' },
  { id: 'plugins', label: 'Plugins', icon: 'plugins' },
  { id: 'automations', label: 'Automations', icon: 'automations' },
  { id: 'walls', label: 'Walls', icon: 'walls' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

const emptyConfigs: Readonly<Record<string, PluginConfigEntry>> = {};

export function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);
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
  const [firmware, setFirmware] = useState<FirmwareStatus>({ available: null, error: null });
  const [media, setMedia] = useState<readonly MediaInfo[]>([]);
  const [logs, setLogs] = useState<readonly LogEntry[]>([]);
  const [banner, setBanner] = useState<{ readonly message: string; readonly conflict: boolean } | null>(null);
  const socketRef = useRef<LiveSocket | null>(null);
  const dashboardRef = useRef(dashboard);
  const authRef = useRef(false);
  const authSessionRef = useRef(0);
  const wasAuthenticatedRef = useRef(false);
  const epochSeqRef = useRef(0);
  const syncNeededRef = useRef(false);
  const syncRunnerRef = useRef<SyncRunner | null>(null);
  dashboardRef.current = dashboard;
  authRef.current = auth?.authenticated === true;
  epochSeqRef.current = settingsSnapshot.epochSeq;
  syncNeededRef.current = settingsSnapshot.syncNeeded;

  const reportError = useCallback((message: string, status?: number) => {
    setBanner({ message, conflict: status === 409 });
  }, []);

  const clearSessionState = useCallback(() => {
    wasAuthenticatedRef.current = false;
    authRef.current = false;
    authSessionRef.current += 1;
    socketRef.current?.close();
    socketRef.current = null;
    syncRunnerRef.current?.cancel();
    setEngineState(null);
    setBanner(null);
    setDashboard((prev) => resetDashboardState(prev));
  }, []);

  if (syncRunnerRef.current === null) {
    syncRunnerRef.current = createSyncRunner({
      run: async () => {
        const startedEpochSeq = epochSeqRef.current;
        const startedAuthSession = authSessionRef.current;
        const [res, pluginsRes] = await Promise.all([getSettings(), getPlugins()]);
        if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
        setDashboard(
          (prev) =>
            applySettingsSyncState(
              prev,
              {
                settings: res.settings,
                revision: res.revision,
                epoch: res.epoch,
                version: res.version,
                lostSecrets: res.lostSecrets,
                plugins: pluginsRes.plugins,
              },
              startedEpochSeq,
            ).state,
        );
      },
      isNeeded: () => authRef.current && syncNeededRef.current,
      onError: (cause) => {
        if (cause instanceof ApiError) reportError(cause.message, cause.status);
      },
    });
  }

  const clearPrefill = useCallback(() => {
    setPrefillToken(null);
  }, []);

  const loadAll = useCallback(async () => {
    const startedEpochSeq = epochSeqRef.current;
    const startedAuthSession = authSessionRef.current;
    const [stateRes, logsRes, settingsRes, pluginsRes, wallsRes, mediaRes] = await Promise.all([
      getState(),
      getLogs(200),
      getSettings(),
      getPlugins(),
      getWalls(),
      listMedia(),
    ]);
    if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
    const accepted = applySettingsSnapshotResult(
      dashboardRef.current.snapshot,
      {
        settings: settingsRes.settings,
        revision: settingsRes.revision,
        epoch: settingsRes.epoch,
        version: settingsRes.version,
      },
      startedEpochSeq,
    ).accepted;
    setDashboard(
      (prev) =>
        applySettingsSyncState(
          prev,
          {
            settings: settingsRes.settings,
            revision: settingsRes.revision,
            epoch: settingsRes.epoch,
            version: settingsRes.version,
            lostSecrets: settingsRes.lostSecrets,
            plugins: pluginsRes.plugins,
          },
          startedEpochSeq,
        ).state,
    );
    if (!accepted) return;
    setEngineState(stateRes);
    setLogs(logsRes.logs);
    setWalls(wallsRes.walls);
    setFirmware(wallsRes.firmware);
    setMedia(mediaRes.media);
    setSnapshotVersion((prev) => prev + 1);
    setBanner(null);
  }, []);

  const refreshWalls = useCallback(async () => {
    const startedAuthSession = authSessionRef.current;
    try {
      const res = await getWalls();
      if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
      setWalls(res.walls);
      setFirmware(res.firmware);
    } catch (cause) {
      if (!authRef.current || startedAuthSession !== authSessionRef.current) return;
      if (cause instanceof ApiError) reportError(cause.message, cause.status);
      else reportError('Could not refresh walls.');
    }
  }, [reportError]);

  const checkAuth = useCallback(async () => {
    try {
      const status = await getAuthStatus();
      setAuth(status);
    } catch {
      setAuth({ setupRequired: false, authenticated: false, role: null, sessionId: null });
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      void getAuthStatus()
        .then((status) => {
          setAuth(status);
          if (!status.authenticated) {
            socketRef.current?.close();
            socketRef.current = null;
          } else if (!socketRef.current) {
            setWsEpoch((prev) => prev + 1);
          }
        })
        .catch(() => {
          socketRef.current?.close();
          socketRef.current = null;
          setAuth({ setupRequired: false, authenticated: false, role: null, sessionId: null });
        });
    });
    void checkAuth();
    return () => setUnauthorizedHandler(null);
  }, [checkAuth]);

  useEffect(() => {
    if (auth?.authenticated) {
      wasAuthenticatedRef.current = true;
      return;
    }
    if (wasAuthenticatedRef.current) {
      clearSessionState();
    }
  }, [auth?.authenticated, clearSessionState]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    void loadAll().catch((cause: unknown) => {
      if (cause instanceof ApiError) reportError(cause.message, cause.status);
      else reportError('Could not load Flightdeck data.');
    });
  }, [auth?.authenticated, loadAll, reportError]);

  useEffect(() => {
    if (!auth?.authenticated) {
      socketRef.current?.close();
      socketRef.current = null;
      return;
    }

    const live = new LiveSocket({
      onState: (nextState, extra) => {
        setEngineState(nextState);
        if (extra.walls) setWalls(extra.walls);
        setDashboard((prev) =>
          applyServerStateSnapshot(prev, {
            epoch: extra.epoch,
            version: extra.version,
            statuses: nextState.statuses,
          }),
        );
      },
      onWalls: (nextWalls) => setWalls(nextWalls),
      onDisplay: (update) => {
        setDashboard((prev) => {
          const snapshot = applyDisplayUpdate(prev.snapshot, update);
          return snapshot === prev.snapshot ? prev : { ...prev, snapshot };
        });
      },
      onLog: (entry) =>
        setLogs((prev) => {
          const next = [...prev, entry];
          return next.length > 500 ? next.slice(-500) : next;
        }),
      onConnection: (status) => setConnection(status),
      onRevoked: () => {
        socketRef.current = null;
        void getAuthStatus()
          .then((status) => {
            setAuth(status);
            if (status.authenticated) {
              setWsEpoch((prev) => prev + 1);
            }
          })
          .catch(() => {
            setAuth({ setupRequired: false, authenticated: false, role: null, sessionId: null });
          });
      },
    });
    socketRef.current = live;
    live.connect();

    return () => {
      live.close();
      if (socketRef.current === live) socketRef.current = null;
    };
  }, [auth?.authenticated, wsEpoch]);

  useEffect(() => {
    if (auth?.authenticated && tab === 'walls') {
      void refreshWalls();
    }
  }, [auth?.authenticated, tab, refreshWalls]);

  useEffect(() => {
    if (auth?.authenticated && settingsSnapshot.syncNeeded) {
      syncRunnerRef.current?.trigger();
    } else {
      syncRunnerRef.current?.cancel();
    }
  }, [
    auth?.authenticated,
    settingsSnapshot.syncNeeded,
    settingsSnapshot.epoch,
    settingsSnapshot.targetVersion,
    settingsSnapshot.version,
  ]);

  useEffect(() => () => syncRunnerRef.current?.cancel(), []);

  const handleSettingsSaved = useCallback((res: SettingsResponse, startedEpochSeq: number) => {
    setDashboard((prev) => applySettingsSyncState(prev, res, startedEpochSeq).state);
  }, []);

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
      setDashboard((prev) => {
        const snapshot = applyDisplayUpdate(prev.snapshot, update, startedEpochSeq);
        return snapshot === prev.snapshot ? prev : { ...prev, snapshot };
      });
    },
    [],
  );

  const handleUploadMedia = useCallback(async (file: File): Promise<MediaInfo> => {
    const res = await uploadMedia(file);
    setMedia((prev) => [res.media, ...prev]);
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
        const startedEpochSeq = epochSeqRef.current;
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
    clearSessionState();
    try {
      await signOut();
    } catch {
      void 0;
    }
    await checkAuth();
  };

  if (auth === null) {
    return (
      <div className="auth-page">
        <p className="field-desc">Loading Flightdeck...</p>
      </div>
    );
  }

  if (!auth.authenticated) {
    return <AuthGate setupRequired={auth.setupRequired} onAuthenticated={() => void checkAuth()} />;
  }

  const pendingWalls = walls.filter((wall) => !wall.approved).length;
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
                  <button type="button" className="btn btn-sm" onClick={() => void loadAll()}>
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
                onError={reportError}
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
                onError={reportError}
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
                }) => {
                  setDashboard(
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
                      ).state,
                  );
                }}
                onPluginsReplaced={(nextPlugins, startedEpochSeq) =>
                  setDashboard((prev) =>
                    startedEpochSeq < prev.snapshot.minEpochSeq
                      ? prev
                      : { ...prev, plugins: nextPlugins, pendingStatuses: undefined },
                  )
                }
                onAddToPlaylist={handleAddToPlaylist}
                onCreateHookToken={handleCreateHookToken}
                onError={reportError}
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
                onError={reportError}
              />
            )}
            {tab === 'walls' && (
              <WallsView
                walls={walls}
                firmware={firmware}
                onWallsChanged={setWalls}
                onRefresh={() => void refreshWalls()}
                onError={reportError}
              />
            )}
            {tab === 'settings' && (
              <SettingsView
                settings={settings}
                revision={revision}
                epochSeq={settingsSnapshot.epochSeq}
                snapshotVersion={snapshotVersion}
                plugins={plugins}
                media={media}
                initialSubTab={settingsSubTab}
                prefillToken={prefillToken}
                onClearPrefill={clearPrefill}
                onSaved={handleSettingsSaved}
                onDisplayUpdated={handleDisplayUpdated}
                onUploadMedia={handleUploadMedia}
                onMediaChanged={setMedia}
                onError={reportError}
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
