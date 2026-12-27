import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  forgetPluginData,
  refreshPlugin,
  releasePlugin,
  reloadPlugins,
  runPluginAction,
  savePlugin,
  showNow,
} from '../api.ts';
import { GoogleHomeSetup } from '../components/GoogleHomeSetup.tsx';
import { Icon } from '../components/Icon.tsx';
import { defaultForSchema, SchemaForm } from '../components/SchemaForm.tsx';
import { reconcilePluginSave } from '../revision.ts';
import type {
  ConfigIssue,
  EngineState,
  MediaInfo,
  PluginActionInfo,
  PluginConfigEntry,
  PluginInfo,
  Settings,
} from '../types.ts';

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatStatus(status: PluginInfo['status']): string {
  switch (status) {
    case 'running':
      return 'Running';
    case 'off':
      return 'Off';
    case 'needs-setup':
      return 'Needs setup';
    case 'broken':
      return 'Broken';
    case 'held':
      return 'Held';
  }
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replaceAll("'", "'\\''")}'`;
}

function defaultPinnedInput(
  pluginId: string,
  actionKey: string,
  pluginConfig: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (pluginId === 'presence' && actionKey === 'presence/update') {
    const people = pluginConfig['people'];
    if (Array.isArray(people)) {
      for (const entry of people) {
        if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
          const obj = entry as Record<string, unknown>;
          const id = obj['id'];
          const name = obj['name'];
          if (
            typeof id === 'string' &&
            typeof name === 'string' &&
            id.trim() !== '' &&
            name.trim() !== '' &&
            /[a-z0-9]/i.test(id)
          ) {
            return { person: id.trim() };
          }
        }
      }
    }
  }
  return {};
}

interface ActionRunnerProps {
  readonly pluginId: string;
  readonly pluginConfig: Readonly<Record<string, unknown>>;
  readonly action: PluginActionInfo;
  readonly onCreateHookToken: (scope: string, input: unknown, example?: unknown) => void;
  readonly onError: (message: string, status?: number) => void;
}

function ActionRunner({ pluginId, pluginConfig, action, onCreateHookToken, onError }: ActionRunnerProps) {
  const actionName = action.key.split('/')[1] ?? action.key;
  const [input, setInput] = useState<Record<string, unknown>>(() => {
    const seed = action.input ? defaultForSchema(action.input) : {};
    return typeof seed === 'object' && seed !== null && !Array.isArray(seed)
      ? (seed as Record<string, unknown>)
      : {};
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const hookUrl = `${window.location.origin}/hooks/${action.key}`;
  const curlSnippet = `curl -X POST ${shellSingleQuote(hookUrl)} \\\n  -H "Authorization: Bearer YOUR_HOOK_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d ${shellSingleQuote(JSON.stringify(action.hook?.example ?? {}))}`;

  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await runPluginAction(pluginId, actionName, input);
      setResult(JSON.stringify(response.result, null, 2));
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Action failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="action-row">
      <div className="row-head">
        <div>
          <div style={{ fontWeight: 500 }}>{action.name}</div>
          {action.summary && <p className="field-desc">{action.summary}</p>}
        </div>
        <span className="badge mono">{action.key}</span>
      </div>

      {action.input?.properties && Object.keys(action.input.properties).length > 0 && (
        <SchemaForm
          schema={action.input}
          value={input}
          onChange={setInput}
          pluginId={pluginId}
          splitAdvanced={false}
        />
      )}

      <div className="row-controls">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run()}>
          <Icon name="play" size={13} />
          <span>{busy ? 'Running...' : 'Run action'}</span>
        </button>
        {action.hook && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() =>
              onCreateHookToken(
                `hook:${action.key}`,
                defaultPinnedInput(pluginId, action.key, pluginConfig),
                action.hook?.example,
              )
            }
          >
            <Icon name="key" size={13} />
            <span>Create hook token</span>
          </button>
        )}
      </div>

      {result !== null && <pre className="code-block">{result}</pre>}

      {action.hook && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          <p className="field-desc">{action.hook.guide}</p>
          <div className="row-head">
            <span className="signal-key">POST {hookUrl}</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                void navigator.clipboard.writeText(curlSnippet).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1800);
                });
              }}
            >
              <Icon name={copied ? 'check' : 'copy'} size={13} />
              <span>{copied ? 'Copied' : 'Copy curl'}</span>
            </button>
          </div>
          <pre className="code-block">{curlSnippet}</pre>
        </div>
      )}
    </div>
  );
}

export interface PluginsViewProps {
  readonly plugins: readonly PluginInfo[];
  readonly configs: Readonly<Record<string, PluginConfigEntry>>;
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
  readonly revision: string;
  readonly settingsEpoch: string;
  readonly settingsVersion: number;
  readonly epochSeq: number;
  readonly statusSeq: number;
  readonly snapshotVersion: number;
  readonly state: EngineState;
  readonly media: readonly MediaInfo[];
  readonly onUploadMedia: (file: File) => Promise<MediaInfo>;
  readonly onPluginSaved: (payload: {
    readonly epoch: string;
    readonly revision: string;
    readonly version: number;
    readonly settings: Settings;
    readonly pluginId: string;
    readonly plugin: PluginInfo | null;
    readonly config: PluginConfigEntry | null;
    readonly lostSecrets: readonly string[];
    readonly startedEpochSeq: number;
    readonly startedStatusSeq: number;
  }) => void;
  readonly onPluginsReplaced: (
    plugins: readonly PluginInfo[],
    startedEpochSeq: number,
    startedStatusSeq: number,
  ) => void;
  readonly onAddToPlaylist: (screenKey: string) => Promise<void>;
  readonly onCreateHookToken: (scope: string, input: unknown, example?: unknown) => void;
  readonly onError: (message: string, status?: number) => void;
}

export function PluginsView({
  plugins,
  configs,
  lostSecrets,
  revision,
  settingsEpoch,
  settingsVersion,
  epochSeq,
  statusSeq,
  snapshotVersion,
  state,
  media,
  onUploadMedia,
  onPluginSaved,
  onPluginsReplaced,
  onAddToPlaylist,
  onCreateHookToken,
  onError,
}: PluginsViewProps) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('all');
  const [selectedId, setSelectedId] = useState<string>(() => plugins[0]?.id ?? '');
  const [mobileDetail, setMobileDetail] = useState(false);
  const [draftOn, setDraftOn] = useState(false);
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>({});
  const [baseRevision, setBaseRevision] = useState(revision);
  const [formEpoch, setFormEpoch] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [issues, setIssues] = useState<readonly ConfigIssue[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const [sampleByScreen, setSampleByScreen] = useState<Record<string, number>>({});

  const categories = useMemo(
    () => [...new Set(plugins.map((plugin) => plugin.category))].toSorted(),
    [plugins],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (category !== 'all' && plugin.category !== category) return false;
      if (!q) return true;
      return (
        plugin.name.toLowerCase().includes(q) ||
        plugin.id.toLowerCase().includes(q) ||
        plugin.summary.toLowerCase().includes(q)
      );
    });
  }, [plugins, search, category]);

  const activePlugin =
    plugins.find((plugin) => plugin.id === selectedId) ?? filtered[0] ?? plugins[0] ?? null;
  const activePluginIdRef = useRef<string | null>(null);
  const draftIdRef = useRef(0);
  const draftGenerationRef = useRef(0);
  const draftConfigRef = useRef<Record<string, unknown>>(draftConfig);
  const dirtyRef = useRef(false);
  const baseRevisionRef = useRef(revision);
  const liveEpochRef = useRef(settingsEpoch);
  const liveVersionRef = useRef(settingsVersion);
  const liveRevisionRef = useRef(revision);
  const liveConfigsRef = useRef(configs);
  const epochSeqRef = useRef(epochSeq);
  const statusSeqRef = useRef(statusSeq);
  const saveSeqRef = useRef(0);
  const lastSyncedRef = useRef<{
    readonly pluginId: string | null;
    readonly snapshotVersion: number;
    readonly savedKey: string;
  }>({
    pluginId: null,
    snapshotVersion: -1,
    savedKey: '',
  });
  activePluginIdRef.current = activePlugin?.id ?? null;
  draftConfigRef.current = draftConfig;
  dirtyRef.current = dirty;
  baseRevisionRef.current = baseRevision;
  liveEpochRef.current = settingsEpoch;
  liveVersionRef.current = settingsVersion;
  liveRevisionRef.current = revision;
  liveConfigsRef.current = configs;
  epochSeqRef.current = epochSeq;
  statusSeqRef.current = statusSeq;

  const activeSavedConfig = activePlugin ? configs[activePlugin.id] : undefined;
  const activeSavedKey = activeSavedConfig ? JSON.stringify(activeSavedConfig) : '';

  useEffect(() => {
    if (!activePlugin) return;
    const switchedOrReloaded =
      activePlugin.id !== lastSyncedRef.current.pluginId ||
      snapshotVersion !== lastSyncedRef.current.snapshotVersion;
    if (!switchedOrReloaded && (dirtyRef.current || activeSavedKey === lastSyncedRef.current.savedKey))
      return;
    lastSyncedRef.current = { pluginId: activePlugin.id, snapshotVersion, savedKey: activeSavedKey };
    draftIdRef.current += 1;
    draftGenerationRef.current += 1;
    const saved = activeSavedConfig;
    const nextConfig = saved ? structuredClone(saved.config) : {};
    draftConfigRef.current = nextConfig;
    setDraftOn(saved?.on ?? false);
    setDraftConfig(nextConfig);
    setBaseRevision(revision);
    setFormEpoch((prev) => prev + 1);
    setDirty(false);
    setIssues([]);
  }, [activePlugin?.id, activeSavedKey, snapshotVersion]);

  useEffect(() => {
    setNotice(null);
    setConfirmForget(false);
  }, [activePlugin?.id]);

  useEffect(() => {
    if (!dirty && lastSyncedRef.current.savedKey === activeSavedKey) setBaseRevision(revision);
  }, [dirty, revision, activeSavedKey]);

  const selectPlugin = (id: string) => {
    setSelectedId(id);
    setMobileDetail(true);
  };

  const handleSave = async () => {
    if (!activePlugin) return;
    const targetId = activePlugin.id;
    const targetName = activePlugin.name;
    const startedDraftId = draftIdRef.current;
    const startedGen = draftGenerationRef.current;
    const saveBaseRevision = baseRevision;
    const startedEpochSeq = epochSeqRef.current;
    const startedStatusSeq = statusSeqRef.current;
    const beforeConfig = liveConfigsRef.current[targetId]?.config ?? null;
    const submittedConfig = draftConfig;
    const saveId = ++saveSeqRef.current;
    setBusy(true);
    setIssues([]);
    setNotice(null);
    try {
      const res = await savePlugin(targetId, {
        on: draftOn,
        config: submittedConfig,
        revision: saveBaseRevision,
      });
      const outcome = reconcilePluginSave({
        activePluginId: activePluginIdRef.current,
        targetPluginId: targetId,
        currentDraftId: draftIdRef.current,
        startedDraftId,
        currentGeneration: draftGenerationRef.current,
        startedGeneration: startedGen,
        saveBaseRevision,
        currentBaseRevision: baseRevisionRef.current,
        beforeConfig,
        submittedConfig,
        responseConfig: res.config?.config ?? null,
        currentDraftConfig: draftConfigRef.current,
        responseEpoch: res.epoch,
        responseVersion: res.version,
        responseRevision: res.revision,
        liveEpoch: liveEpochRef.current,
        liveVersion: liveVersionRef.current,
      });
      if (outcome.kind === 'reset-saved') {
        if (res.config) {
          draftIdRef.current += 1;
          draftGenerationRef.current += 1;
          const savedConfig = structuredClone(res.config.config);
          draftConfigRef.current = savedConfig;
          setDraftOn(res.config.on);
          setDraftConfig(savedConfig);
          lastSyncedRef.current = {
            pluginId: targetId,
            snapshotVersion,
            savedKey: JSON.stringify(res.config),
          };
        }
        setBaseRevision(outcome.revision);
        setFormEpoch((prev) => prev + 1);
        setDirty(false);
        setNotice(`Saved ${targetName}.`);
      } else if (outcome.kind === 'sync-live') {
        draftIdRef.current += 1;
        draftGenerationRef.current += 1;
        const liveConfig = liveConfigsRef.current[targetId];
        const nextConfig = liveConfig ? structuredClone(liveConfig.config) : {};
        draftConfigRef.current = nextConfig;
        setDraftOn(liveConfig?.on ?? false);
        setDraftConfig(nextConfig);
        lastSyncedRef.current = {
          pluginId: targetId,
          snapshotVersion,
          savedKey: liveConfig ? JSON.stringify(liveConfig) : '',
        };
        setBaseRevision(liveRevisionRef.current);
        setFormEpoch((prev) => prev + 1);
        setDirty(false);
        setNotice(null);
      } else if (outcome.kind === 'advance-base') {
        setBaseRevision(outcome.revision);
      }
      onPluginSaved({
        epoch: res.epoch,
        revision: res.revision,
        version: res.version,
        settings: res.settings,
        pluginId: targetId,
        plugin: res.plugin,
        config: res.config,
        lostSecrets: res.lostSecrets,
        startedEpochSeq,
        startedStatusSeq,
      });
    } catch (cause) {
      if (cause instanceof ApiError) {
        if (activePluginIdRef.current === targetId && cause.issues.length > 0) setIssues(cause.issues);
        onError(cause.message, cause.status);
      } else {
        onError('Could not save plugin settings.');
      }
    } finally {
      if (saveSeqRef.current === saveId) setBusy(false);
    }
  };

  const handleReload = async () => {
    setBusy(true);
    const startedEpochSeq = epochSeqRef.current;
    const startedStatusSeq = statusSeqRef.current;
    try {
      const res = await reloadPlugins();
      onPluginsReplaced(res.plugins, startedEpochSeq, startedStatusSeq);
      setNotice('Plugins reloaded.');
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not reload plugins.');
    } finally {
      setBusy(false);
    }
  };

  const handleRelease = async () => {
    if (!activePlugin) return;
    setBusy(true);
    const startedEpochSeq = epochSeqRef.current;
    const startedStatusSeq = statusSeqRef.current;
    try {
      const res = await releasePlugin(activePlugin.id);
      onPluginsReplaced(res.plugins, startedEpochSeq, startedStatusSeq);
      setNotice(`Released ${activePlugin.name}.`);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not release plugin.');
    } finally {
      setBusy(false);
    }
  };

  const handleRefresh = async () => {
    if (!activePlugin) return;
    setBusy(true);
    try {
      await refreshPlugin(activePlugin.id);
      setNotice(`Requested refresh for ${activePlugin.name}.`);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not refresh plugin.');
    } finally {
      setBusy(false);
    }
  };

  const handleForget = async () => {
    if (!activePlugin) return;
    setBusy(true);
    try {
      await forgetPluginData(activePlugin.id);
      setConfirmForget(false);
      setNotice(`Cleared saved data for ${activePlugin.name}.`);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not clear plugin data.');
    } finally {
      setBusy(false);
    }
  };

  const activeJobs = activePlugin ? (state.jobs[activePlugin.id] ?? []) : [];
  const activeLost = activePlugin ? (lostSecrets[activePlugin.id] ?? []) : [];
  const visibleActions = activePlugin ? activePlugin.actions.filter((action) => !action.hidden) : [];

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Plugins</h1>
          <p className="view-subtitle">{plugins.length} plugins installed.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void handleReload()}>
            <Icon name="refresh" size={14} />
            <span>Reload plugins</span>
          </button>
        </div>
      </header>

      <div className={`plugins-layout${mobileDetail ? ' show-detail' : ' show-list'}`}>
        <aside className="plugins-sidebar">
          <input
            className="input"
            type="search"
            aria-label="Search plugins"
            placeholder="Search plugins..."
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <select
            className="select"
            aria-label="Filter by category"
            value={category}
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="all">All categories</option>
            {categories.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <div className="plugin-list">
            {filtered.map((plugin) => (
              <button
                key={plugin.id}
                type="button"
                className={`plugin-item${activePlugin?.id === plugin.id ? ' active' : ''}`}
                onClick={() => selectPlugin(plugin.id)}
              >
                <div className="plugin-item-text">
                  <div className="plugin-item-name">{plugin.name}</div>
                  <div className="plugin-item-cat">{plugin.category}</div>
                </div>
                <span className={`badge ${plugin.status}`}>{formatStatus(plugin.status)}</span>
              </button>
            ))}
            {filtered.length === 0 && <p className="empty">No matching plugins.</p>}
          </div>
        </aside>

        {activePlugin && (
          <section className="plugin-detail">
            <button
              type="button"
              className="btn btn-sm btn-ghost back-btn"
              onClick={() => setMobileDetail(false)}
            >
              <Icon name="back" size={14} />
              <span>All plugins</span>
            </button>

            <div className="plugin-head">
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <h2>{activePlugin.name}</h2>
                  <span className={`badge ${activePlugin.status}`}>{formatStatus(activePlugin.status)}</span>
                </div>
                <p>{activePlugin.summary}</p>
              </div>
              <div className="row-controls">
                <span style={{ fontSize: 13, color: 'var(--text-soft)' }}>
                  {draftOn ? 'Enabled' : 'Disabled'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={draftOn}
                  aria-label={`Enable ${activePlugin.name}`}
                  className={`toggle${draftOn ? ' on' : ''}`}
                  onClick={() => {
                    draftGenerationRef.current += 1;
                    setDraftOn((prev) => !prev);
                    setDirty(true);
                  }}
                >
                  <span className="toggle-thumb" />
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void handleSave()}
                >
                  {busy ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>

            {notice && (
              <div className="alert-banner ok" style={{ marginTop: 14, marginBottom: 0 }}>
                <span>{notice}</span>
              </div>
            )}

            {dirty && (
              <div className="alert-banner warn" style={{ marginTop: 14, marginBottom: 0 }}>
                <span>You have unsaved changes for {activePlugin.name}.</span>
              </div>
            )}

            {activePlugin.message && (
              <div
                className={`alert-banner ${
                  activePlugin.status === 'broken' || activePlugin.status === 'held' ? 'error' : 'warn'
                }`}
                style={{ marginTop: 14, marginBottom: 0 }}
              >
                <span>{activePlugin.message}</span>
                {activePlugin.status === 'held' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void handleRelease()}
                  >
                    Release plugin
                  </button>
                )}
              </div>
            )}

            {activePlugin.problems.length > 0 && (
              <div className="alert-banner warn" style={{ marginTop: 14, marginBottom: 0 }}>
                <span>{activePlugin.problems.join(' · ')}</span>
              </div>
            )}

            <div className="pane">
              <div className="chip-row">
                <span style={{ fontSize: 12, color: 'var(--text-dim)', marginRight: 4 }}>Network:</span>
                {activePlugin.network.length === 0 ? (
                  <span className="badge ok">Local only</span>
                ) : (
                  activePlugin.network.map((host) => (
                    <span key={host} className="badge mono">
                      {host}
                    </span>
                  ))
                )}
                {activePlugin.credits.map((credit) =>
                  isSafeHttpUrl(credit.url) ? (
                    <a
                      key={credit.url}
                      href={credit.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="badge"
                    >
                      {credit.name}
                    </a>
                  ) : null,
                )}
              </div>
            </div>

            {activePlugin.screens.length > 0 && (
              <div className="pane">
                <h3 className="section-title">Screens</h3>
                <div className="preview-strip">
                  {activePlugin.screens.map((screen) => {
                    const [pluginPart = activePlugin.id, screenPart = ''] = screen.key.split('/');
                    const sampleIdx = sampleByScreen[screen.key] ?? 0;
                    const src = `/api/preview/screen/${encodeURIComponent(pluginPart)}/${encodeURIComponent(screenPart)}?sample=${sampleIdx}&scale=3&led=1`;
                    return (
                      <div key={screen.key} className="preview-item">
                        <img src={src} alt={`${screen.name} preview`} className="preview-img" />
                        <div className="row-head">
                          <span style={{ fontSize: 13, fontWeight: 500 }}>{screen.name}</span>
                          {screen.samples.length > 1 && (
                            <select
                              className="select"
                              aria-label={`${screen.name} sample`}
                              style={{ width: 'auto', minHeight: 28, padding: '2px 8px', fontSize: 12 }}
                              value={sampleIdx}
                              onChange={(event) =>
                                setSampleByScreen((prev) => ({
                                  ...prev,
                                  [screen.key]: Number(event.target.value),
                                }))
                              }
                            >
                              {screen.samples.map((label, idx) => (
                                <option key={label} value={idx}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                        <div className="row-controls">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              void showNow({ screen: screen.key, sample: sampleIdx, seconds: 20 }).catch(
                                (cause: unknown) => {
                                  if (cause instanceof ApiError) onError(cause.message, cause.status);
                                  else onError('Could not show screen.');
                                },
                              )
                            }
                          >
                            <Icon name="play" size={12} />
                            <span>Show now</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void onAddToPlaylist(screen.key)}
                          >
                            <Icon name="plus" size={12} />
                            <span>Playlist</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="pane">
              <h3 className="section-title">Configuration</h3>
              {activePlugin.form ? (
                <SchemaForm
                  schema={activePlugin.form}
                  value={draftConfig}
                  onChange={(next) => {
                    draftGenerationRef.current += 1;
                    draftConfigRef.current = next;
                    setDraftConfig(next);
                    setDirty(true);
                  }}
                  pluginId={activePlugin.id}
                  media={media}
                  onUploadMedia={onUploadMedia}
                  issues={issues}
                  lostSecrets={activeLost}
                  resetKey={`${activePlugin.id}:${formEpoch}`}
                />
              ) : (
                <p className="field-desc">Settings are unavailable while this plugin is broken.</p>
              )}
            </div>

            {activePlugin.id === 'presence' && (
              <GoogleHomeSetup
                ready={
                  activePlugin.status === 'running' &&
                  activePlugin.actions.some((action) => action.key === 'presence/update-household')
                }
                onError={onError}
              />
            )}

            {visibleActions.length > 0 && (
              <div className="pane">
                <h3 className="section-title">Actions and hooks</h3>
                {visibleActions.map((action) => (
                  <ActionRunner
                    key={action.key}
                    pluginId={activePlugin.id}
                    pluginConfig={configs[activePlugin.id]?.config ?? draftConfig}
                    action={action}
                    onCreateHookToken={onCreateHookToken}
                    onError={onError}
                  />
                ))}
              </div>
            )}

            <div className="pane">
              <h3 className="section-title">Maintenance</h3>
              {activeJobs.length > 0 && (
                <div className="signal-list" style={{ marginBottom: 14 }}>
                  {activeJobs.map((job) => (
                    <div key={job.id} className="signal-row">
                      <span className="mono" style={{ fontSize: 12 }}>
                        {job.id}
                      </span>
                      <span className={`badge${job.error ? ' error' : job.running ? ' amber' : ''}`}>
                        {job.error ? `Error: ${job.error}` : job.running ? 'Running' : 'Idle'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="row-controls">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => void handleRefresh()}
                >
                  <Icon name="refresh" size={13} />
                  <span>Refresh now</span>
                </button>
                {!confirmForget ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    onClick={() => setConfirmForget(true)}
                  >
                    <Icon name="trash" size={13} />
                    <span>Forget saved data</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={busy}
                      onClick={() => void handleForget()}
                    >
                      Confirm clear data
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => setConfirmForget(false)}
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
