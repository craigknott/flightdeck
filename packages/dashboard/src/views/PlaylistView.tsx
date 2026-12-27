import { useEffect, useState } from 'react';
import { ApiError, patchSettings } from '../api.ts';
import { ConditionEditor } from '../components/ConditionEditor.tsx';
import { Icon } from '../components/Icon.tsx';
import type { PlaylistEntry, PluginInfo, Settings, SettingsResponse } from '../types.ts';

function newEntryId(): string {
  return `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export interface PlaylistViewProps {
  readonly settings: Settings;
  readonly revision: string;
  readonly epochSeq: number;
  readonly snapshotVersion: number;
  readonly plugins: readonly PluginInfo[];
  readonly onSaved: (res: SettingsResponse, startedEpochSeq: number) => void;
  readonly onError: (message: string, status?: number) => void;
}

export function PlaylistView({
  settings,
  revision,
  epochSeq,
  snapshotVersion,
  plugins,
  onSaved,
  onError,
}: PlaylistViewProps) {
  const [draft, setDraft] = useState<PlaylistEntry[]>(() => [...settings.playlist]);
  const [baseRevision, setBaseRevision] = useState(revision);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [pickScreen, setPickScreen] = useState('');

  useEffect(() => {
    setDraft([...settings.playlist]);
    setBaseRevision(revision);
    setDirty(false);
    setNotice(null);
  }, [snapshotVersion]);

  useEffect(() => {
    if (!dirty) {
      setDraft([...settings.playlist]);
      setBaseRevision(revision);
    }
  }, [settings.playlist, revision, dirty]);

  const screenList = plugins.flatMap((plugin) =>
    plugin.screens.map((screen) => ({
      key: screen.key,
      name: screen.name,
      pluginName: plugin.name,
      enabled: plugin.status === 'running',
    })),
  );

  const selectedToAdd = screenList.some((entry) => entry.key === pickScreen)
    ? pickScreen
    : (screenList[0]?.key ?? '');

  const update = (next: PlaylistEntry[]) => {
    setDraft(next);
    setDirty(true);
    setNotice(null);
  };

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.length) return;
    const copy = [...draft];
    const current = copy[index];
    const swapped = copy[target];
    if (!current || !swapped) return;
    copy[index] = swapped;
    copy[target] = current;
    update(copy);
  };

  const save = async () => {
    setBusy(true);
    setNotice(null);
    const startedEpochSeq = epochSeq;
    try {
      const res = await patchSettings({ revision: baseRevision, playlist: draft });
      setBaseRevision(res.revision);
      setDirty(false);
      setNotice('Playlist saved.');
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
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not save playlist.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Playlist</h1>
          <p className="view-subtitle">Order screens and set optional rules for when each one shows.</p>
        </div>
        <div className="header-actions">
          {dirty && <span className="badge amber">Unsaved changes</span>}
          {dirty && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setDraft([...settings.playlist]);
                setDirty(false);
                setNotice(null);
              }}
            >
              Reset
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !dirty}
            onClick={() => void save()}
          >
            {busy ? 'Saving...' : 'Save playlist'}
          </button>
        </div>
      </header>

      {notice && (
        <div className="alert-banner ok">
          <span>{notice}</span>
        </div>
      )}

      <section className="pane" style={{ paddingTop: 0 }}>
        <div className="inline-add">
          <select
            className="select"
            aria-label="Screen to add"
            value={selectedToAdd}
            onChange={(event) => setPickScreen(event.target.value)}
          >
            {screenList.map((screen) => (
              <option key={screen.key} value={screen.key}>
                {screen.pluginName} · {screen.name}
                {screen.enabled ? '' : ' (plugin off)'}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn"
            disabled={!selectedToAdd}
            onClick={() => {
              if (!selectedToAdd) return;
              update([
                ...draft,
                { id: newEntryId(), screen: selectedToAdd, on: true, seconds: null, most: null, when: [] },
              ]);
            }}
          >
            <Icon name="plus" size={14} />
            <span>Add screen</span>
          </button>
        </div>
      </section>

      {draft.length === 0 ? (
        <p className="empty">Your playlist is empty. Add a screen above to start rotating.</p>
      ) : (
        <div className="row-list">
          {draft.map((entry, idx) => {
            const meta = screenList.find((screen) => screen.key === entry.screen);
            const isOpen = expanded.has(entry.id);
            return (
              <div key={entry.id} className="row-item">
                <div className="row-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={entry.on}
                      aria-label={`Toggle ${meta?.name ?? entry.screen}`}
                      className={`toggle${entry.on ? ' on' : ''}`}
                      onClick={() =>
                        update(draft.map((item, i) => (i === idx ? { ...item, on: !item.on } : item)))
                      }
                    >
                      <span className="toggle-thumb" />
                    </button>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 500 }}>
                        {meta ? `${meta.pluginName} · ${meta.name}` : entry.screen}
                      </div>
                      <div className="signal-key">
                        {entry.screen}
                        {entry.when.length > 0
                          ? ` · ${entry.when.length} condition${entry.when.length === 1 ? '' : 's'}`
                          : ''}
                      </div>
                    </div>
                  </div>

                  <div className="row-controls">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => toggleExpand(entry.id)}
                    >
                      <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} size={14} />
                      <span>Options</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label="Move up"
                      disabled={idx === 0}
                      onClick={() => move(idx, -1)}
                    >
                      <Icon name="up" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label="Move down"
                      disabled={idx === draft.length - 1}
                      onClick={() => move(idx, 1)}
                    >
                      <Icon name="down" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger btn-icon"
                      aria-label="Remove entry"
                      onClick={() => update(draft.filter((_, i) => i !== idx))}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="schema-group" style={{ marginTop: 4 }}>
                    <div className="field-grid">
                      <label className="field">
                        <span className="field-label">Seconds per item (optional)</span>
                        <input
                          className="input mono"
                          type="number"
                          min={3}
                          max={3600}
                          placeholder={`Default (${settings.display.seconds}s)`}
                          value={entry.seconds ?? ''}
                          onChange={(event) => {
                            const raw = event.target.value;
                            const next = raw === '' ? null : Math.max(3, Math.min(3600, Number(raw)));
                            update(
                              draft.map((item, i) =>
                                i === idx ? { ...item, seconds: Number.isFinite(next) ? next : null } : item,
                              ),
                            );
                          }}
                        />
                      </label>
                      <label className="field">
                        <span className="field-label">Max items per turn (optional)</span>
                        <input
                          className="input mono"
                          type="number"
                          min={1}
                          max={50}
                          placeholder="Default (2)"
                          value={entry.most ?? ''}
                          onChange={(event) => {
                            const raw = event.target.value;
                            const next = raw === '' ? null : Math.max(1, Math.min(50, Number(raw)));
                            update(
                              draft.map((item, i) =>
                                i === idx ? { ...item, most: Number.isFinite(next) ? next : null } : item,
                              ),
                            );
                          }}
                        />
                      </label>
                    </div>
                    <div className="field">
                      <span className="field-label">Show only when</span>
                      <ConditionEditor
                        conditions={entry.when}
                        plugins={plugins}
                        onChange={(when) =>
                          update(draft.map((item, i) => (i === idx ? { ...item, when } : item)))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
