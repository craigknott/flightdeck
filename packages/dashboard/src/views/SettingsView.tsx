import { type FormEvent, useEffect, useState } from 'react';
import {
  ApiError,
  changePassword,
  createToken,
  deleteMedia,
  listSessions,
  listTokens,
  patchSettings,
  revokeOtherSessions,
  revokeSession,
  revokeToken,
  updateDisplay,
} from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import { hasPartialLocation, LocationPicker } from '../components/LocationPicker.tsx';
import type {
  DisplaySettings,
  MediaInfo,
  PlaceSettings,
  PluginInfo,
  SessionInfo,
  Settings,
  SettingsResponse,
  SettingsSubTab,
  TokenInfo,
  WallInfo,
} from '../types.ts';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

export interface SettingsViewProps {
  readonly hosted?: boolean;
  readonly settings: Settings;
  readonly walls: readonly WallInfo[];
  readonly wallsUnsure: boolean;
  readonly revision: string;
  readonly epochSeq: number;
  readonly snapshotVersion: number;
  readonly plugins: readonly PluginInfo[];
  readonly media: readonly MediaInfo[];
  readonly initialSubTab: SettingsSubTab;
  readonly prefillToken: {
    readonly scope: string;
    readonly input: unknown;
    readonly example?: unknown;
  } | null;
  readonly onClearPrefill: () => void;
  readonly onOpenWalls: () => void;
  readonly onSaved: (res: SettingsResponse, startedEpochSeq: number) => void;
  readonly onDisplayUpdated: (
    update: {
      readonly epoch: string;
      readonly previous: string;
      readonly revision: string;
      readonly version: number;
      readonly display: DisplaySettings;
      readonly changed: boolean;
    },
    startedEpochSeq: number,
  ) => void;
  readonly onUploadMedia: (file: File) => Promise<MediaInfo>;
  readonly onMediaChanged: (
    next: readonly MediaInfo[] | ((prev: readonly MediaInfo[]) => readonly MediaInfo[]),
  ) => void;
  readonly onError: (message: string, status?: number) => void;
}

export function SettingsView({
  hosted = false,
  settings,
  walls,
  wallsUnsure,
  revision,
  epochSeq,
  snapshotVersion,
  plugins,
  media,
  initialSubTab,
  prefillToken,
  onClearPrefill,
  onOpenWalls,
  onSaved,
  onDisplayUpdated,
  onUploadMedia,
  onMediaChanged,
  onError,
}: SettingsViewProps) {
  const [tab, setTab] = useState<SettingsSubTab>(initialSubTab);
  const [place, setPlace] = useState<PlaceSettings>(settings.place);
  const [locationSource, setLocationSource] = useState(settings.locationSource);
  const [placeBaseRevision, setPlaceBaseRevision] = useState(revision);
  const [placeDirty, setPlaceDirty] = useState(false);
  const [display, setDisplay] = useState<DisplaySettings>(settings.display);
  const [displayBaseRevision, setDisplayBaseRevision] = useState(revision);
  const [displayDirty, setDisplayDirty] = useState(false);
  const [generalBusy, setGeneralBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [tokens, setTokens] = useState<readonly TokenInfo[]>([]);
  const [tokName, setTokName] = useState(() =>
    prefillToken ? prefillToken.scope.replace(/^hook:/, '') : '',
  );
  const [tokScope, setTokScope] = useState(() => prefillToken?.scope ?? 'hooks');
  const [tokInput, setTokInput] = useState(() =>
    prefillToken ? JSON.stringify(prefillToken.input ?? {}, null, 2) : '{}',
  );
  const [tokExampleHint, setTokExampleHint] = useState<string | null>(() =>
    prefillToken?.example !== undefined ? JSON.stringify(prefillToken.example, null, 2) : null,
  );
  const [tokInUrl, setTokInUrl] = useState(false);
  const [tokBusy, setTokBusy] = useState(false);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [mediaBusy, setMediaBusy] = useState(false);

  const [sessions, setSessions] = useState<readonly SessionInfo[]>([]);
  const [pwBefore, setPwBefore] = useState('');
  const [pwAfter, setPwAfter] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [secBusy, setSecBusy] = useState(false);

  useEffect(() => {
    setPlace(settings.place);
    setLocationSource(settings.locationSource);
    setPlaceBaseRevision(revision);
    setPlaceDirty(false);
    setDisplay(settings.display);
    setDisplayBaseRevision(revision);
    setDisplayDirty(false);
  }, [snapshotVersion]);

  useEffect(() => {
    if (!placeDirty) {
      setPlace(settings.place);
      setLocationSource(settings.locationSource);
      setPlaceBaseRevision(revision);
    }
  }, [settings.place, settings.locationSource, revision, placeDirty]);

  useEffect(() => {
    if (!displayDirty) {
      setDisplay(settings.display);
      setDisplayBaseRevision(revision);
    }
  }, [settings.display, revision, displayDirty]);

  useEffect(() => {
    setTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    if (!prefillToken) return;
    setTab('tokens');
    setTokScope(prefillToken.scope);
    setTokInput(JSON.stringify(prefillToken.input ?? {}, null, 2));
    setTokExampleHint(
      prefillToken.example !== undefined ? JSON.stringify(prefillToken.example, null, 2) : null,
    );
    setTokName(prefillToken.scope.replace(/^hook:/, ''));
    onClearPrefill();
  }, [prefillToken, onClearPrefill]);

  useEffect(() => {
    if (tab === 'tokens') {
      listTokens()
        .then((res) => setTokens(res.tokens))
        .catch((cause: unknown) => {
          if (cause instanceof ApiError) onError(cause.message, cause.status);
        });
    } else if (tab === 'security') {
      listSessions()
        .then((res) => setSessions(res.sessions))
        .catch((cause: unknown) => {
          if (cause instanceof ApiError) onError(cause.message, cause.status);
        });
    }
  }, [tab, onError]);

  const hookScopes = plugins.flatMap((plugin) =>
    plugin.actions
      .filter((action) => action.hook !== null)
      .map((action) => ({
        value: `hook:${action.key}`,
        label: `Hook: ${plugin.name} · ${action.name}`,
      })),
  );

  const transitionOptions = plugins.flatMap((plugin) =>
    plugin.transitions.map((entry) => ({
      key: entry.key,
      label: `${plugin.name}: ${entry.name}`,
    })),
  );

  const wallsWithPins = wallsUnsure ? [] : walls.filter((wall) => wall.location !== null);
  const locationWalls = wallsWithPins.filter(
    (wall) => locationSource === 'auto' || wall.id === locationSource,
  );
  const sourceWall = locationWalls.length === 1 ? locationWalls[0] : undefined;
  const customLocationWall = locationSource !== 'auto' && locationSource !== 'manual';
  const unavailableSource = !wallsUnsure && customLocationWall && !sourceWall;

  const savePlace = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (hasPartialLocation(place)) return;
    setGeneralBusy(true);
    setNotice(null);
    const startedEpochSeq = epochSeq;
    try {
      const res = await patchSettings({ revision: placeBaseRevision, place, locationSource });
      const prevPlaceRev = placeBaseRevision;
      setPlaceBaseRevision(res.revision);
      if (displayBaseRevision === prevPlaceRev) setDisplayBaseRevision(res.revision);
      setPlaceDirty(false);
      onSaved(
        {
          epoch: res.epoch,
          revision: res.revision,
          version: res.version,
          settings: res.settings,
          lostSecrets: res.lostSecrets,
        },
        startedEpochSeq,
      );
      setNotice('Place settings saved.');
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not save place settings.');
    } finally {
      setGeneralBusy(false);
    }
  };

  const saveDisplayDefaults = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setGeneralBusy(true);
    setNotice(null);
    const startedEpochSeq = epochSeq;
    try {
      const res = await updateDisplay({
        revision: displayBaseRevision,
        themeStrength: display.themeStrength,
        transition: display.transition,
        clock: display.clock,
        seconds: display.seconds,
        frameRate: display.frameRate,
      });
      const prevDisplayRev = displayBaseRevision;
      setDisplayBaseRevision(res.revision);
      if (placeBaseRevision === prevDisplayRev) setPlaceBaseRevision(res.revision);
      setDisplayDirty(false);
      onDisplayUpdated(
        {
          epoch: res.epoch,
          previous: res.previous,
          revision: res.revision,
          version: res.version,
          display: res.display,
          changed: res.changed,
        },
        startedEpochSeq,
      );
      setNotice('Display defaults saved.');
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not save display defaults.');
    } finally {
      setGeneralBusy(false);
    }
  };

  const handleCreateToken = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNotice(null);
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(tokInput.trim() || '{}') as unknown;
    } catch {
      onError('Pinned input must be valid JSON.');
      return;
    }
    if (typeof parsedInput !== 'object' || parsedInput === null || Array.isArray(parsedInput)) {
      onError('Pinned input must be a JSON object.');
      return;
    }
    setTokBusy(true);
    try {
      const res = await createToken({
        name: tokName.trim() || 'API Token',
        scope: tokScope,
        input: parsedInput as Record<string, unknown>,
        inUrl: tokInUrl,
        expires: null,
      });
      setRevealedSecret(res.secret);
      setTokens((prev) => [res.token, ...prev]);
      setTokName('');
      setTokInput('{}');
      setTokExampleHint(null);
      setTokInUrl(false);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not create token.');
    } finally {
      setTokBusy(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    try {
      await revokeToken(id);
      setTokens((prev) => prev.filter((tok) => tok.id !== id));
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not revoke token.');
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setMediaBusy(true);
    setNotice(null);
    try {
      await onUploadMedia(file);
      setNotice('Picture uploaded.');
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not upload picture.');
    } finally {
      setMediaBusy(false);
    }
  };

  const handleDeleteMedia = async (id: string) => {
    try {
      await deleteMedia(id);
      onMediaChanged((prev) => prev.filter((item) => item.id !== id));
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not delete picture.');
    }
  };

  const handlePasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setNotice(null);
    if (pwAfter.length < 10) {
      onError('New password must be at least 10 characters.');
      return;
    }
    if (pwAfter !== pwConfirm) {
      onError('The new passwords do not match.');
      return;
    }
    setSecBusy(true);
    try {
      await changePassword(pwBefore, pwAfter);
      setPwBefore('');
      setPwAfter('');
      setPwConfirm('');
      setNotice('Password updated.');
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not update password.');
    } finally {
      setSecBusy(false);
    }
  };

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Settings</h1>
          <p className="view-subtitle">Location, tokens, uploaded pictures, and account security.</p>
        </div>
      </header>

      <div className="subtabs" role="tablist">
        {(['general', 'tokens', 'media', 'security'] as const).map((entry) => (
          <button
            key={entry}
            type="button"
            role="tab"
            aria-selected={tab === entry}
            className={`subtab${tab === entry ? ' active' : ''}`}
            onClick={() => {
              setTab(entry);
              setNotice(null);
            }}
          >
            {entry === 'general'
              ? 'General'
              : entry === 'tokens'
                ? 'Tokens'
                : entry === 'media'
                  ? 'Media'
                  : 'Security'}
          </button>
        ))}
      </div>

      {notice && (
        <div className="alert-banner ok">
          <span>{notice}</span>
        </div>
      )}

      {tab === 'general' && (
        <>
          <form className="pane schema-form" style={{ paddingTop: 0 }} onSubmit={(e) => void savePlace(e)}>
            <div className="section-title">
              <h3 className="section-heading">Shared place</h3>
              <button type="button" className="btn btn-sm" onClick={onOpenWalls}>
                Manage wall locations
              </button>
            </div>
            <p className="field-desc">
              Weather, flights, and location-based automations use one location for the shared show.
            </p>
            <label className="field">
              <span className="field-label">Location source</span>
              <select
                className="select"
                value={locationSource}
                disabled={generalBusy}
                aria-describedby={wallsUnsure ? undefined : 'show-location-source'}
                onChange={(event) => {
                  setLocationSource(event.target.value);
                  setPlaceDirty(true);
                }}
              >
                <option value="auto">Automatic</option>
                <option value="manual">Manual coordinates</option>
                {wallsWithPins.map((wall) => (
                  <option key={wall.id} value={wall.id}>
                    {wall.name ?? wall.id} ({wall.id})
                  </option>
                ))}
                {wallsUnsure && customLocationWall && (
                  <option value={locationSource}>{locationSource}</option>
                )}
                {unavailableSource && (
                  <option value={locationSource}>Selected wall has no saved location</option>
                )}
              </select>
            </label>
            {!wallsUnsure && (
              <p id="show-location-source" className="field-desc">
                {sourceWall
                  ? `${sourceWall.name ?? sourceWall.id} supplies the show’s coordinates.`
                  : 'The show uses the manual coordinates below. Automatic uses a wall pin when exactly one wall has a saved location.'}
              </p>
            )}
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Place name</span>
                <input
                  className="input"
                  value={place.name}
                  onChange={(event) => {
                    setPlace({ ...place, name: event.target.value });
                    setPlaceDirty(true);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">Time zone</span>
                <input
                  className="input mono"
                  value={place.timezone}
                  onChange={(event) => {
                    setPlace({ ...place, timezone: event.target.value });
                    setPlaceDirty(true);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">Units</span>
                <select
                  className="select"
                  value={place.units}
                  onChange={(event) => {
                    setPlace({ ...place, units: event.target.value as 'imperial' | 'metric' });
                    setPlaceDirty(true);
                  }}
                >
                  <option value="imperial">Imperial (°F, mi)</option>
                  <option value="metric">Metric (°C, km)</option>
                </select>
              </label>
              <label className="field">
                <span className="field-label">Locale</span>
                <input
                  className="input mono"
                  value={place.locale}
                  onChange={(event) => {
                    setPlace({ ...place, locale: event.target.value });
                    setPlaceDirty(true);
                  }}
                />
              </label>
            </div>
            <div className="location-picker">
              <div className="field-label">Manual coordinates</div>
              <LocationPicker
                key={snapshotVersion}
                value={place}
                disabled={generalBusy}
                onChange={({ latitude, longitude }) => {
                  setPlace((previous) => ({ ...previous, latitude, longitude }));
                  setPlaceDirty(true);
                }}
              />
            </div>
            <div className="field-row">
              <div>
                <div className="field-label">12-hour clock</div>
                <p className="field-desc">Turn off for 24-hour time formatting.</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={place.hour12}
                aria-label="12-hour clock"
                className={`toggle${place.hour12 ? ' on' : ''}`}
                onClick={() => {
                  setPlace({ ...place, hour12: !place.hour12 });
                  setPlaceDirty(true);
                }}
              >
                <span className="toggle-thumb" />
              </button>
            </div>
            <div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={generalBusy || hasPartialLocation(place)}
              >
                Save place
              </button>
            </div>
          </form>

          <form className="pane schema-form" onSubmit={(e) => void saveDisplayDefaults(e)}>
            <h3 className="section-title">Display defaults</h3>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">
                  Theme background strength ({Math.round(display.themeStrength * 100)}%)
                </span>
                <input
                  type="range"
                  className="slider"
                  min={0}
                  max={1}
                  step={0.05}
                  value={display.themeStrength}
                  onChange={(event) => {
                    setDisplay({ ...display, themeStrength: Number(event.target.value) });
                    setDisplayDirty(true);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">Transition</span>
                <select
                  className="select"
                  value={display.transition}
                  onChange={(event) => {
                    setDisplay({ ...display, transition: event.target.value });
                    setDisplayDirty(true);
                  }}
                >
                  <option value="auto">Automatic</option>
                  <option value="none">None</option>
                  {transitionOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">Default screen duration (seconds)</span>
                <input
                  className="input mono"
                  type="number"
                  min={3}
                  max={300}
                  value={display.seconds}
                  onChange={(event) => {
                    setDisplay({
                      ...display,
                      seconds: Math.max(3, Math.min(300, Number(event.target.value) || 10)),
                    });
                    setDisplayDirty(true);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">Frame rate (FPS)</span>
                <input
                  className="input mono"
                  type="number"
                  min={4}
                  max={20}
                  value={display.frameRate}
                  onChange={(event) => {
                    setDisplay({
                      ...display,
                      frameRate: Math.max(4, Math.min(20, Number(event.target.value) || 12)),
                    });
                    setDisplayDirty(true);
                  }}
                />
              </label>
            </div>
            <div className="field-row">
              <div>
                <div className="field-label">Show clock corner</div>
                <p className="field-desc">Pass the formatted time to screens that display it.</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={display.clock}
                aria-label="Show clock corner"
                className={`toggle${display.clock ? ' on' : ''}`}
                onClick={() => {
                  setDisplay({ ...display, clock: !display.clock });
                  setDisplayDirty(true);
                }}
              >
                <span className="toggle-thumb" />
              </button>
            </div>
            <div>
              <button type="submit" className="btn btn-primary" disabled={generalBusy}>
                Save display defaults
              </button>
            </div>
          </form>
        </>
      )}

      {tab === 'tokens' && (
        <>
          {revealedSecret && (
            <div className="token-reveal" style={{ marginBottom: 18 }}>
              <strong style={{ color: 'var(--green)' }}>
                Copy this token now — it will not be shown again
              </strong>
              <pre className="code-block" data-testid="revealed-token-secret">
                {revealedSecret}
              </pre>
              <div className="row-controls">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(revealedSecret).then(() => {
                      setCopiedSecret(true);
                      window.setTimeout(() => setCopiedSecret(false), 1800);
                    });
                  }}
                >
                  <Icon name={copiedSecret ? 'check' : 'copy'} size={13} />
                  <span>{copiedSecret ? 'Copied' : 'Copy token'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setRevealedSecret(null)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          <form
            className="pane schema-form"
            style={{ paddingTop: 0 }}
            onSubmit={(e) => void handleCreateToken(e)}
          >
            <h3 className="section-title">Create token</h3>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Token name</span>
                <input
                  className="input"
                  placeholder="Alex Phone"
                  value={tokName}
                  onChange={(event) => setTokName(event.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Scope</span>
                <select
                  className="select"
                  value={tokScope}
                  onChange={(event) => {
                    setTokScope(event.target.value);
                    setTokInput('{}');
                    setTokExampleHint(null);
                  }}
                >
                  <option value="hooks">All hooks</option>
                  <option value="control">Control dashboard</option>
                  <option value="read">Read only</option>
                  {hookScopes.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span className="field-label">Pinned JSON input (always overrides caller body)</span>
              <p className="field-desc">
                Stored with this token and forced on every request. Leave {'{}'} so callers supply all fields;
                for Presence, pin only {'{"person":"..."}'}.
              </p>
              <textarea
                className="textarea mono"
                value={tokInput}
                onChange={(event) => setTokInput(event.target.value)}
              />
              {tokExampleHint && (
                <div style={{ marginTop: 4 }}>
                  <span className="field-desc">Example caller request body (not pinned):</span>
                  <pre className="code-block" style={{ marginTop: 4 }}>
                    {tokExampleHint}
                  </pre>
                </div>
              )}
            </label>
            <div className="field-row">
              <div>
                <div className="field-label">Allow token in URL query string</div>
                <p className="field-desc">
                  Only enable for clients that cannot send an Authorization header.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={tokInUrl}
                aria-label="Allow token in URL"
                className={`toggle${tokInUrl ? ' on' : ''}`}
                onClick={() => setTokInUrl((prev) => !prev)}
              >
                <span className="toggle-thumb" />
              </button>
            </div>
            <div>
              <button type="submit" className="btn btn-primary" disabled={tokBusy}>
                {tokBusy ? 'Creating...' : 'Create token'}
              </button>
            </div>
          </form>

          <section className="pane">
            <h3 className="section-title">Active tokens</h3>
            {tokens.length === 0 ? (
              <p className="empty">No tokens created yet.</p>
            ) : (
              <div className="row-list">
                {tokens.map((tok) => (
                  <div key={tok.id} className="row-item">
                    <div className="row-head">
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{tok.name}</strong>
                          <span className="badge mono">{tok.scope}</span>
                          {tok.inUrl && <span className="badge amber">URL allowed</span>}
                        </div>
                        <div className="signal-key">
                          Created {formatDate(tok.created)}
                          {Object.keys(tok.input).length > 0 ? ` · pinned ${JSON.stringify(tok.input)}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void handleRevokeToken(tok.id)}
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {tab === 'media' && (
        <section className="pane" style={{ paddingTop: 0 }}>
          <div className="section-title">
            <span>Uploaded pictures</span>
            <label
              className="btn btn-sm btn-primary"
              style={{ cursor: mediaBusy ? 'not-allowed' : 'pointer' }}
            >
              <Icon name="upload" size={13} />
              <span>{mediaBusy ? 'Uploading...' : 'Upload picture'}</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                style={{ display: 'none' }}
                disabled={mediaBusy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  void handleUpload(file);
                }}
              />
            </label>
          </div>
          {media.length === 0 ? (
            <p className="empty">
              No pictures uploaded yet. PNG, JPEG, WebP, and GIF up to 10 MB are supported.
            </p>
          ) : (
            <div className="media-grid">
              {media.map((item) => (
                <div key={item.id} className="media-card">
                  <img
                    src={`/api/media/${encodeURIComponent(item.id)}`}
                    alt={item.id}
                    className="media-preview"
                  />
                  <div className="row-head">
                    <span className="signal-key" style={{ maxWidth: 120 }}>
                      {item.id}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger btn-icon"
                      aria-label={`Delete ${item.id}`}
                      onClick={() => void handleDeleteMedia(item.id)}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                  <span className="field-desc">{formatBytes(item.size)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {tab === 'security' && (
        <>
          {!hosted && (
            <form
              className="pane schema-form"
              style={{ paddingTop: 0 }}
              onSubmit={(e) => void handlePasswordChange(e)}
            >
              <h3 className="section-title">Change password</h3>
              <div className="field-grid">
                <label className="field">
                  <span className="field-label">Current password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="current-password"
                    value={pwBefore}
                    onChange={(event) => setPwBefore(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">New password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={pwAfter}
                    onChange={(event) => setPwAfter(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Confirm new password</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    value={pwConfirm}
                    onChange={(event) => setPwConfirm(event.target.value)}
                  />
                </label>
              </div>
              <div>
                <button type="submit" className="btn btn-primary" disabled={secBusy}>
                  {secBusy ? 'Updating...' : 'Update password'}
                </button>
              </div>
            </form>
          )}

          <section className="pane" style={hosted ? { paddingTop: 0 } : undefined}>
            <div className="section-title">
              <span>Active sessions</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void revokeOtherSessions()
                    .then(() => listSessions())
                    .then((res) => setSessions(res.sessions))
                    .catch((cause: unknown) => {
                      if (cause instanceof ApiError) onError(cause.message, cause.status);
                    });
                }}
              >
                Sign out other devices
              </button>
            </div>
            <div className="row-list">
              {sessions.map((session) => (
                <div key={session.id} className="row-item">
                  <div className="row-head">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong>{session.label || 'Browser session'}</strong>
                        {session.current && <span className="badge ok">This device</span>}
                      </div>
                      <div className="signal-key">Last seen {formatDate(session.seen)}</div>
                    </div>
                    {!session.current && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => {
                          void revokeSession(session.id)
                            .then(() => setSessions((prev) => prev.filter((item) => item.id !== session.id)))
                            .catch((cause: unknown) => {
                              if (cause instanceof ApiError) onError(cause.message, cause.status);
                            });
                        }}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
