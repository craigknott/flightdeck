import { useEffect, useState } from 'react';
import { ApiError, patchSettings } from '../api.ts';
import { ConditionEditor } from '../components/ConditionEditor.tsx';
import { Icon } from '../components/Icon.tsx';
import type { Automation, Condition, Effect, PluginInfo, Settings, SettingsResponse } from '../types.ts';

let keyCounter = 0;

function nextKey(prefix: string): string {
  keyCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${keyCounter}`;
}

interface DraftEffect {
  readonly key: string;
  readonly effect: Effect;
  readonly rawJson: string;
  readonly jsonError: string | null;
}

interface DraftRule {
  readonly id: string;
  readonly name: string;
  readonly on: boolean;
  readonly match: 'all' | 'any';
  readonly when: readonly Condition[];
  readonly then: readonly DraftEffect[];
}

function toDraftRules(rules: readonly Automation[]): DraftRule[] {
  return rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    on: rule.on,
    match: rule.match,
    when: structuredClone([...rule.when]),
    then: rule.then.map((effect) => ({
      key: nextKey('eff'),
      effect: structuredClone(effect),
      rawJson: effect.type === 'action' ? JSON.stringify(effect.input) : '{}',
      jsonError: null,
    })),
  }));
}

function fromDraftRules(rules: readonly DraftRule[]): Automation[] {
  return rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    on: rule.on,
    match: rule.match,
    when: rule.when,
    then: rule.then.map((entry) => entry.effect),
  }));
}

export interface AutomationsViewProps {
  readonly settings: Settings;
  readonly revision: string;
  readonly epochSeq: number;
  readonly snapshotVersion: number;
  readonly activeIds: readonly string[];
  readonly plugins: readonly PluginInfo[];
  readonly onSaved: (res: SettingsResponse, startedEpochSeq: number) => void;
  readonly onError: (message: string, status?: number) => void;
}

export function AutomationsView({
  settings,
  revision,
  epochSeq,
  snapshotVersion,
  activeIds,
  plugins,
  onSaved,
  onError,
}: AutomationsViewProps) {
  const [draft, setDraft] = useState<DraftRule[]>(() => toDraftRules(settings.automations));
  const [baseRevision, setBaseRevision] = useState(revision);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setDraft(toDraftRules(settings.automations));
    setBaseRevision(revision);
    setDirty(false);
    setNotice(null);
  }, [snapshotVersion]);

  useEffect(() => {
    if (!dirty) {
      setDraft(toDraftRules(settings.automations));
      setBaseRevision(revision);
    }
  }, [settings.automations, revision, dirty]);

  const themeOptions = plugins.flatMap((plugin) =>
    plugin.themes.map((theme) => ({ key: theme.key, label: `${plugin.name}: ${theme.name}` })),
  );
  const screenOptions = plugins.flatMap((plugin) =>
    plugin.screens.map((screen) => ({ key: screen.key, label: `${plugin.name} · ${screen.name}` })),
  );
  const actionOptions = plugins.flatMap((plugin) =>
    plugin.actions.map((action) => ({ key: action.key, label: `${plugin.name}: ${action.name}` })),
  );

  const hasJsonErrors = draft.some((rule) => rule.then.some((entry) => entry.jsonError !== null));

  const update = (next: DraftRule[]) => {
    setDraft(next);
    setDirty(true);
    setNotice(null);
  };

  const addAutomation = () => {
    update([
      ...draft,
      {
        id: nextKey('rule'),
        name: 'New automation',
        on: true,
        match: 'all',
        when: [{ type: 'time', from: '22:00', to: '07:00' }],
        then: [
          {
            key: nextKey('eff'),
            effect: { type: 'brightness', percent: 25 },
            rawJson: '{}',
            jsonError: null,
          },
        ],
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

  const updateEffect = (ruleIdx: number, effKey: string, updater: (prev: DraftEffect) => DraftEffect) => {
    update(
      draft.map((rule, i) =>
        i === ruleIdx
          ? {
              ...rule,
              then: rule.then.map((entry) => (entry.key === effKey ? updater(entry) : entry)),
            }
          : rule,
      ),
    );
  };

  const switchEffect = (ruleIdx: number, effKey: string, type: Effect['type']) => {
    let nextEffect: Effect;
    if (type === 'power') nextEffect = { type: 'power', on: false };
    else if (type === 'brightness') nextEffect = { type: 'brightness', percent: 40 };
    else if (type === 'theme') nextEffect = { type: 'theme', theme: 'auto' };
    else if (type === 'show') {
      nextEffect = { type: 'show', screen: screenOptions[0]?.key ?? 'clock/digital', seconds: 20 };
    } else {
      nextEffect = { type: 'action', action: actionOptions[0]?.key ?? 'messages/say', input: {} };
    }
    updateEffect(ruleIdx, effKey, (prev) => ({
      ...prev,
      effect: nextEffect,
      rawJson: '{}',
      jsonError: null,
    }));
  };

  const save = async () => {
    if (hasJsonErrors) {
      onError('Fix invalid action JSON before saving.');
      return;
    }
    setBusy(true);
    setNotice(null);
    const startedEpochSeq = epochSeq;
    try {
      const res = await patchSettings({ revision: baseRevision, automations: fromDraftRules(draft) });
      setBaseRevision(res.revision);
      setDirty(false);
      setNotice('Automations saved.');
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
            disabled={busy || !dirty || hasJsonErrors}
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
                    {rule.then.map((entry) => {
                      const eff = entry.effect;
                      return (
                        <div key={entry.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div className="cond-row">
                            <select
                              className="select"
                              aria-label="Effect type"
                              style={{ width: 130, flex: 'none' }}
                              value={eff.type}
                              onChange={(event) =>
                                switchEffect(rIdx, entry.key, event.target.value as Effect['type'])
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
                                  updateEffect(rIdx, entry.key, (prev) => ({
                                    ...prev,
                                    effect: { type: 'power', on: event.target.value === 'on' },
                                  }))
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
                                    const percent = Math.max(
                                      0,
                                      Math.min(100, Number(event.target.value) || 0),
                                    );
                                    updateEffect(rIdx, entry.key, (prev) => ({
                                      ...prev,
                                      effect: { type: 'brightness', percent },
                                    }));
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
                                  updateEffect(rIdx, entry.key, (prev) => ({
                                    ...prev,
                                    effect: { type: 'theme', theme: event.target.value },
                                  }))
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
                                    updateEffect(rIdx, entry.key, (prev) => ({
                                      ...prev,
                                      effect: { ...eff, screen: event.target.value },
                                    }))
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
                                    updateEffect(rIdx, entry.key, (prev) => ({
                                      ...prev,
                                      effect: { ...eff, seconds },
                                    }));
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
                                    updateEffect(rIdx, entry.key, (prev) => ({
                                      ...prev,
                                      effect: { ...eff, action: event.target.value },
                                    }))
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
                                  value={entry.rawJson}
                                  onChange={(event) => {
                                    const raw = event.target.value;
                                    try {
                                      const parsed = JSON.parse(raw) as unknown;
                                      if (
                                        typeof parsed === 'object' &&
                                        parsed !== null &&
                                        !Array.isArray(parsed)
                                      ) {
                                        updateEffect(rIdx, entry.key, (prev) => ({
                                          ...prev,
                                          rawJson: raw,
                                          jsonError: null,
                                          effect: { ...eff, input: parsed as Record<string, unknown> },
                                        }));
                                      } else {
                                        updateEffect(rIdx, entry.key, (prev) => ({
                                          ...prev,
                                          rawJson: raw,
                                          jsonError: 'Action input must be a JSON object.',
                                        }));
                                      }
                                    } catch {
                                      updateEffect(rIdx, entry.key, (prev) => ({
                                        ...prev,
                                        rawJson: raw,
                                        jsonError: 'Enter valid JSON.',
                                      }));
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
                                        ? {
                                            ...item,
                                            then: item.then.filter((cand) => cand.key !== entry.key),
                                          }
                                        : item,
                                    ),
                                  )
                                }
                              >
                                <Icon name="trash" size={14} />
                              </button>
                            )}
                          </div>
                          {entry.jsonError && <p className="field-error">{entry.jsonError}</p>}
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
                                ? {
                                    ...item,
                                    then: [
                                      ...item.then,
                                      {
                                        key: nextKey('eff'),
                                        effect: { type: 'brightness', percent: 50 },
                                        rawJson: '{}',
                                        jsonError: null,
                                      },
                                    ],
                                  }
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
