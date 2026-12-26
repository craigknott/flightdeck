import { useEffect, useState } from 'react';
import { ApiError, patchSettings } from '../api.ts';
import { ConditionEditor } from '../components/ConditionEditor.tsx';
import { Icon } from '../components/Icon.tsx';
import type { Automation, Effect, PluginInfo, Settings, SettingsResponse } from '../types.ts';

function newId(): string {
  return `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export interface AutomationsViewProps {
  readonly settings: Settings;
  readonly revision: string;
  readonly activeIds: readonly string[];
  readonly plugins: readonly PluginInfo[];
  readonly onSaved: (res: SettingsResponse) => void;
  readonly onError: (message: string, status?: number) => void;
}

export function AutomationsView({
  settings,
  revision,
  activeIds,
  plugins,
  onSaved,
  onError,
}: AutomationsViewProps) {
  const [draft, setDraft] = useState<Automation[]>(() => structuredClone([...settings.automations]));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionText, setActionText] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!dirty) setDraft(structuredClone([...settings.automations]));
  }, [settings.automations, dirty]);

  const themeOptions = plugins.flatMap((plugin) =>
    plugin.themes.map((theme) => ({ key: theme.key, label: `${plugin.name}: ${theme.name}` })),
  );
  const screenOptions = plugins.flatMap((plugin) =>
    plugin.screens.map((screen) => ({ key: screen.key, label: `${plugin.name} · ${screen.name}` })),
  );
  const actionOptions = plugins.flatMap((plugin) =>
    plugin.actions.map((action) => ({ key: action.key, label: `${plugin.name}: ${action.name}` })),
  );

  const update = (next: Automation[]) => {
    setDraft(next);
    setDirty(true);
    setNotice(null);
  };

  const addAutomation = () => {
    update([
      ...draft,
      {
        id: newId(),
        name: 'New automation',
        on: true,
        match: 'all',
        when: [{ type: 'time', from: '22:00', to: '07:00' }],
        then: [{ type: 'brightness', percent: 25 }],
      },
    ]);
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

  const switchEffect = (ruleIdx: number, effIdx: number, type: Effect['type']) => {
    const rule = draft[ruleIdx];
    if (!rule) return;
    let nextEffect: Effect;
    if (type === 'power') nextEffect = { type: 'power', on: false };
    else if (type === 'brightness') nextEffect = { type: 'brightness', percent: 40 };
    else if (type === 'theme') nextEffect = { type: 'theme', theme: 'auto' };
    else if (type === 'show') {
      nextEffect = { type: 'show', screen: screenOptions[0]?.key ?? 'clock/digital', seconds: 20 };
    } else {
      nextEffect = { type: 'action', action: actionOptions[0]?.key ?? 'messages/say', input: {} };
    }
    update(
      draft.map((item, i) =>
        i === ruleIdx
          ? { ...item, then: item.then.map((eff, j) => (j === effIdx ? nextEffect : eff)) }
          : item,
      ),
    );
  };

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await patchSettings({ revision, automations: draft });
      setDirty(false);
      setNotice('Automations saved.');
      onSaved({ revision: res.revision, settings: res.settings, lostSecrets: res.lostSecrets });
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not save automations.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Automations</h1>
          <p className="view-subtitle">Later matching rules override earlier ones.</p>
        </div>
        <div className="header-actions">
          {dirty && <span className="badge amber">Unsaved changes</span>}
          <button type="button" className="btn" onClick={addAutomation}>
            <Icon name="plus" size={14} />
            <span>Add rule</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !dirty}
            onClick={() => void save()}
          >
            {busy ? 'Saving...' : 'Save'}
          </button>
        </div>
      </header>

      {notice && (
        <div className="alert-banner ok">
          <span>{notice}</span>
        </div>
      )}

      {draft.length === 0 ? (
        <p className="empty">No automations yet. Add a rule to dim at night or react to presence.</p>
      ) : (
        <div className="row-list">
          {draft.map((rule, rIdx) => {
            const isActive = activeIds.includes(rule.id);
            return (
              <div key={rule.id} className="row-item">
                <div className="row-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 220px' }}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rule.on}
                      aria-label={`Toggle ${rule.name}`}
                      className={`toggle${rule.on ? ' on' : ''}`}
                      onClick={() =>
                        update(draft.map((item, i) => (i === rIdx ? { ...item, on: !item.on } : item)))
                      }
                    >
                      <span className="toggle-thumb" />
                    </button>
                    <input
                      className="input"
                      aria-label="Rule name"
                      style={{ maxWidth: 260 }}
                      value={rule.name}
                      onChange={(event) =>
                        update(
                          draft.map((item, i) => (i === rIdx ? { ...item, name: event.target.value } : item)),
                        )
                      }
                    />
                    {isActive && <span className="badge ok">Active</span>}
                  </div>
                  <div className="row-controls">
                    <select
                      className="select"
                      aria-label="Match mode"
                      style={{ width: 112 }}
                      value={rule.match}
                      onChange={(event) =>
                        update(
                          draft.map((item, i) =>
                            i === rIdx ? { ...item, match: event.target.value as 'all' | 'any' } : item,
                          ),
                        )
                      }
                    >
                      <option value="all">Match all</option>
                      <option value="any">Match any</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label="Move rule up"
                      disabled={rIdx === 0}
                      onClick={() => move(rIdx, -1)}
                    >
                      <Icon name="up" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label="Move rule down"
                      disabled={rIdx === draft.length - 1}
                      onClick={() => move(rIdx, 1)}
                    >
                      <Icon name="down" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger btn-icon"
                      aria-label="Remove rule"
                      onClick={() => update(draft.filter((_, i) => i !== rIdx))}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>

                <div className="schema-group">
                  <div className="field">
                    <span className="field-label">When</span>
                    <ConditionEditor
                      conditions={rule.when}
                      plugins={plugins}
                      onChange={(when) =>
                        update(draft.map((item, i) => (i === rIdx ? { ...item, when } : item)))
                      }
                    />
                  </div>

                  <div className="field">
                    <span className="field-label">Then</span>
                    {rule.then.map((eff, eIdx) => {
                      const jsonKey = `${rule.id}:${eIdx}`;
                      return (
                        <div key={eIdx} className="cond-row">
                          <select
                            className="select"
                            aria-label="Effect type"
                            style={{ width: 130, flex: 'none' }}
                            value={eff.type}
                            onChange={(event) =>
                              switchEffect(rIdx, eIdx, event.target.value as Effect['type'])
                            }
                          >
                            <option value="power">Power</option>
                            <option value="brightness">Brightness</option>
                            <option value="theme">Theme</option>
                            <option value="show">Show screen</option>
                            <option value="action">Run action</option>
                          </select>

                          {eff.type === 'power' && (
                            <select
                              className="select"
                              style={{ width: 110, flex: 'none' }}
                              value={eff.on ? 'on' : 'off'}
                              onChange={(event) =>
                                update(
                                  draft.map((item, i) =>
                                    i === rIdx
                                      ? {
                                          ...item,
                                          then: item.then.map((entry, j) =>
                                            j === eIdx
                                              ? { type: 'power', on: event.target.value === 'on' }
                                              : entry,
                                          ),
                                        }
                                      : item,
                                  ),
                                )
                              }
                            >
                              <option value="on">Allow on</option>
                              <option value="off">Turn off</option>
                            </select>
                          )}

                          {eff.type === 'brightness' && (
                            <div className="unit-row">
                              <input
                                className="input mono"
                                type="number"
                                min={0}
                                max={100}
                                style={{ width: 88 }}
                                value={eff.percent}
                                onChange={(event) => {
                                  const percent = Math.max(0, Math.min(100, Number(event.target.value) || 0));
                                  update(
                                    draft.map((item, i) =>
                                      i === rIdx
                                        ? {
                                            ...item,
                                            then: item.then.map((entry, j) =>
                                              j === eIdx ? { type: 'brightness', percent } : entry,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                }}
                              />
                              <span className="unit-tag">%</span>
                            </div>
                          )}

                          {eff.type === 'theme' && (
                            <select
                              className="select"
                              style={{ flex: '1 1 180px' }}
                              value={eff.theme}
                              onChange={(event) =>
                                update(
                                  draft.map((item, i) =>
                                    i === rIdx
                                      ? {
                                          ...item,
                                          then: item.then.map((entry, j) =>
                                            j === eIdx ? { type: 'theme', theme: event.target.value } : entry,
                                          ),
                                        }
                                      : item,
                                  ),
                                )
                              }
                            >
                              <option value="auto">Automatic</option>
                              <option value="none">None</option>
                              {themeOptions.map((opt) => (
                                <option key={opt.key} value={opt.key}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          )}

                          {eff.type === 'show' && (
                            <>
                              <select
                                className="select"
                                style={{ flex: '1 1 180px' }}
                                value={eff.screen}
                                onChange={(event) =>
                                  update(
                                    draft.map((item, i) =>
                                      i === rIdx
                                        ? {
                                            ...item,
                                            then: item.then.map((entry, j) =>
                                              j === eIdx ? { ...eff, screen: event.target.value } : entry,
                                            ),
                                          }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                {!screenOptions.some((opt) => opt.key === eff.screen) && (
                                  <option value={eff.screen}>{eff.screen}</option>
                                )}
                                {screenOptions.map((opt) => (
                                  <option key={opt.key} value={opt.key}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              <input
                                className="input mono"
                                type="number"
                                min={3}
                                max={3600}
                                style={{ width: 82, flex: 'none' }}
                                value={eff.seconds}
                                onChange={(event) => {
                                  const seconds = Math.max(
                                    3,
                                    Math.min(3600, Number(event.target.value) || 20),
                                  );
                                  update(
                                    draft.map((item, i) =>
                                      i === rIdx
                                        ? {
                                            ...item,
                                            then: item.then.map((entry, j) =>
                                              j === eIdx ? { ...eff, seconds } : entry,
                                            ),
                                          }
                                        : item,
                                    ),
                                  );
                                }}
                              />
                              <span className="unit-tag">s</span>
                            </>
                          )}

                          {eff.type === 'action' && (
                            <>
                              <select
                                className="select"
                                style={{ flex: '1 1 180px' }}
                                value={eff.action}
                                onChange={(event) =>
                                  update(
                                    draft.map((item, i) =>
                                      i === rIdx
                                        ? {
                                            ...item,
                                            then: item.then.map((entry, j) =>
                                              j === eIdx ? { ...eff, action: event.target.value } : entry,
                                            ),
                                          }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                {!actionOptions.some((opt) => opt.key === eff.action) && (
                                  <option value={eff.action}>{eff.action}</option>
                                )}
                                {actionOptions.map((opt) => (
                                  <option key={opt.key} value={opt.key}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              <input
                                className="input mono"
                                aria-label="Action JSON input"
                                style={{ flex: '1 1 160px' }}
                                value={actionText[jsonKey] ?? JSON.stringify(eff.input)}
                                onChange={(event) => {
                                  const raw = event.target.value;
                                  setActionText((prev) => ({ ...prev, [jsonKey]: raw }));
                                  try {
                                    const parsed = JSON.parse(raw) as unknown;
                                    if (
                                      typeof parsed === 'object' &&
                                      parsed !== null &&
                                      !Array.isArray(parsed)
                                    ) {
                                      update(
                                        draft.map((item, i) =>
                                          i === rIdx
                                            ? {
                                                ...item,
                                                then: item.then.map((entry, j) =>
                                                  j === eIdx
                                                    ? {
                                                        ...eff,
                                                        input: parsed as Record<string, unknown>,
                                                      }
                                                    : entry,
                                                ),
                                              }
                                            : item,
                                        ),
                                      );
                                    }
                                  } catch {
                                    return;
                                  }
                                }}
                              />
                            </>
                          )}

                          {rule.then.length > 1 && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost btn-icon"
                              aria-label="Remove effect"
                              style={{ marginLeft: 'auto' }}
                              onClick={() =>
                                update(
                                  draft.map((item, i) =>
                                    i === rIdx
                                      ? { ...item, then: item.then.filter((_, j) => j !== eIdx) }
                                      : item,
                                  ),
                                )
                              }
                            >
                              <Icon name="trash" size={14} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                    <div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          update(
                            draft.map((item, i) =>
                              i === rIdx
                                ? { ...item, then: [...item.then, { type: 'brightness', percent: 50 }] }
                                : item,
                            ),
                          )
                        }
                      >
                        <Icon name="plus" size={14} />
                        <span>Add effect</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
