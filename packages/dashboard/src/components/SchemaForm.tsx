import { useEffect, useMemo, useState } from 'react';
import { ApiError, searchPluginOptions } from '../api.ts';
import {
  type Choice,
  type ConfigIssue,
  isSecretRef,
  type JsonSchemaNode,
  type MediaInfo,
  type SecretRef,
} from '../types.ts';
import { Icon } from './Icon.tsx';

const weekdays: readonly (readonly [number, string])[] = [
  [1, 'Mon'],
  [2, 'Tue'],
  [3, 'Wed'],
  [4, 'Thu'],
  [5, 'Fri'],
  [6, 'Sat'],
  [7, 'Sun'],
];

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function schemaTypeOf(node: JsonSchemaNode): string | undefined {
  if (typeof node.type === 'string') return node.type;
  if (Array.isArray(node.type)) {
    for (const entry of node.type) {
      if (typeof entry === 'string' && entry !== 'null') return entry;
    }
  }
  return undefined;
}

export function defaultForSchema(node: JsonSchemaNode | undefined): unknown {
  if (!node) return undefined;
  if ('default' in node && node.default !== undefined) {
    return structuredClone(node.default);
  }
  const kind = schemaTypeOf(node);
  if (kind === 'object' && node.properties) {
    const out: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(node.properties)) {
      const def = defaultForSchema(prop);
      if (def !== undefined) out[key] = def;
    }
    return out;
  }
  if (kind === 'array') return [];
  if (kind === 'boolean') return false;
  if (kind === 'string') return '';
  if (node.widget === 'coordinates') return null;
  return undefined;
}

function matchesShowWhen(
  showWhen: Readonly<Record<string, string | boolean>> | undefined,
  siblings: Readonly<Record<string, unknown>>,
  properties: Readonly<Record<string, JsonSchemaNode>>,
): boolean {
  if (!showWhen) return true;
  for (const [key, expected] of Object.entries(showWhen)) {
    const actual = key in siblings ? siblings[key] : properties[key]?.default;
    if (actual !== expected) return false;
  }
  return true;
}

function issuesAtPath(issues: readonly ConfigIssue[], path: string): string[] {
  return issues.filter((issue) => issue.path.join('.') === path).map((issue) => issue.message);
}

function issuesUnderPath(issues: readonly ConfigIssue[], prefix: string): boolean {
  return issues.some((issue) => {
    const joined = issue.path.join('.');
    return joined === prefix || joined.startsWith(`${prefix}.`);
  });
}

interface SecretFieldProps {
  readonly label: string;
  readonly value: unknown;
  readonly isLost: boolean;
  readonly placeholder?: string;
  readonly onChange: (next: string | SecretRef) => void;
}

function SecretField({ label, value, isLost, placeholder, onChange }: SecretFieldProps) {
  const [savedRef, setSavedRef] = useState<SecretRef | null>(() => (isSecretRef(value) ? value : null));
  const [editing, setEditing] = useState<boolean>(() => !isSecretRef(value));
  const [cleared, setCleared] = useState(false);

  useEffect(() => {
    if (isSecretRef(value)) {
      setSavedRef(value);
      setEditing(false);
      setCleared(false);
    }
  }, [value]);

  if (!editing && isSecretRef(value)) {
    return (
      <div className="secret-box">
        <div className="secret-status">
          <span className={`badge ${isLost ? 'broken' : 'ok'}`}>
            <Icon name="lock" size={12} />
            <span>{isLost ? 'Saved secret missing' : 'Saved secret kept'}</span>
          </span>
          <div className="row-controls">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setEditing(true);
                setCleared(false);
                onChange('');
              }}
            >
              Replace
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={() => {
                setEditing(false);
                setCleared(true);
                onChange('');
              }}
            >
              Clear
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (cleared) {
    return (
      <div className="secret-status">
        <span className="badge amber">Will clear when saved</span>
        <div className="row-controls">
          {savedRef && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setCleared(false);
                setEditing(false);
                onChange(savedRef);
              }}
            >
              Keep saved
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setCleared(false);
              setEditing(true);
            }}
          >
            Enter new
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="secret-box">
      <div className="unit-row">
        <input
          className="input"
          aria-label={label}
          type="password"
          autoComplete="new-password"
          value={typeof value === 'string' ? value : ''}
          placeholder={placeholder ?? (savedRef ? 'Enter replacement secret' : 'Enter secret value')}
          onChange={(event) => onChange(event.target.value)}
        />
        {savedRef && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setEditing(false);
              setCleared(false);
              onChange(savedRef);
            }}
          >
            Keep saved
          </button>
        )}
      </div>
    </div>
  );
}

interface OptionsPickerProps {
  readonly pluginId: string;
  readonly listName: string;
  readonly multiple: boolean;
  readonly value: unknown;
  readonly placeholder?: string;
  readonly onChange: (next: string | string[]) => void;
}

function OptionsPicker({ pluginId, listName, multiple, value, placeholder, onChange }: OptionsPickerProps) {
  const [query, setQuery] = useState('');
  const [choices, setChoices] = useState<readonly Choice[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = useMemo<string[]>(() => {
    if (multiple) {
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    }
    return typeof value === 'string' && value.length > 0 ? [value] : [];
  }, [multiple, value]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const handle = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      searchPluginOptions(pluginId, listName, query)
        .then((res) => {
          if (active) setChoices(res.options);
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof ApiError ? cause.message : 'Could not load options.');
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(handle);
    };
  }, [open, pluginId, listName, query]);

  const toggleChoice = (val: string) => {
    if (multiple) {
      const next = selected.includes(val) ? selected.filter((entry) => entry !== val) : [...selected, val];
      onChange(next);
    } else {
      onChange(val);
      setOpen(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {selected.length > 0 && (
        <div className="chip-row">
          {selected.map((val) => {
            const found = choices.find((choice) => choice.value === val);
            return (
              <span key={val} className="badge blue">
                <span>{found?.label ?? val}</span>
                <button
                  type="button"
                  aria-label={`Remove ${found?.label ?? val}`}
                  style={{
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    padding: 0,
                    marginLeft: 2,
                    lineHeight: 1,
                  }}
                  onClick={() => {
                    if (multiple) {
                      onChange(selected.filter((entry) => entry !== val));
                    } else {
                      onChange('');
                    }
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="unit-row">
        <input
          className="input"
          type="search"
          value={query}
          placeholder={placeholder ?? 'Search options...'}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setOpen(true);
            setQuery(event.target.value);
          }}
        />
        <button type="button" className="btn btn-sm" onClick={() => setOpen((prev) => !prev)}>
          {open ? 'Hide' : 'Browse'}
        </button>
      </div>

      {open && (
        <div className="pick-results">
          {loading && (
            <div className="field-desc" style={{ padding: 10 }}>
              Searching...
            </div>
          )}
          {error && (
            <div className="field-error" style={{ padding: 10 }}>
              {error}
            </div>
          )}
          {!loading && !error && choices.length === 0 && (
            <div className="field-desc" style={{ padding: 10 }}>
              No matching options.
            </div>
          )}
          {!loading &&
            choices.map((choice) => {
              const isSelected = selected.includes(choice.value);
              return (
                <button
                  key={choice.value}
                  type="button"
                  className="pick-option"
                  onClick={() => toggleChoice(choice.value)}
                >
                  <span>
                    <span style={{ fontWeight: 500 }}>{choice.label}</span>
                    {choice.detail && (
                      <span className="field-desc" style={{ marginLeft: 8 }}>
                        {choice.detail}
                      </span>
                    )}
                  </span>
                  {isSelected && <Icon name="check" size={14} />}
                </button>
              );
            })}
        </div>
      )}
    </div>
  );
}

interface MediaFieldProps {
  readonly label: string;
  readonly value: string;
  readonly media: readonly MediaInfo[];
  readonly onUploadMedia?: (file: File) => Promise<MediaInfo>;
  readonly onChange: (next: string) => void;
}

function MediaField({ label, value, media, onUploadMedia, onChange }: MediaFieldProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file || !onUploadMedia) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await onUploadMedia(file);
      onChange(saved.id);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="media-picker">
        {value && <img src={`/api/media/${encodeURIComponent(value)}`} alt={label} className="media-thumb" />}
        <select
          className="select"
          aria-label={label}
          style={{ flex: '1 1 160px', width: 'auto' }}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">No picture selected</option>
          {value && !media.some((entry) => entry.id === value) && <option value={value}>{value}</option>}
          {media.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.id}
            </option>
          ))}
        </select>
        {onUploadMedia && (
          <label className="btn btn-sm" style={{ cursor: busy ? 'not-allowed' : 'pointer' }}>
            <Icon name="upload" size={14} />
            <span>{busy ? 'Uploading...' : 'Upload'}</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: 'none' }}
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                void handleFile(file);
              }}
            />
          </label>
        )}
        {value && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onChange('')}>
            Clear
          </button>
        )}
      </div>
      {error && <p className="field-error">{error}</p>}
    </div>
  );
}

export interface SchemaFormProps {
  readonly schema: JsonSchemaNode;
  readonly value: Readonly<Record<string, unknown>>;
  readonly onChange: (next: Record<string, unknown>) => void;
  readonly pluginId?: string;
  readonly media?: readonly MediaInfo[];
  readonly onUploadMedia?: (file: File) => Promise<MediaInfo>;
  readonly issues?: readonly ConfigIssue[];
  readonly lostSecrets?: readonly string[];
  readonly pathPrefix?: string;
  readonly splitAdvanced?: boolean;
}

export function SchemaForm({
  schema,
  value,
  onChange,
  pluginId,
  media = [],
  onUploadMedia,
  issues = [],
  lostSecrets = [],
  pathPrefix = '',
  splitAdvanced = true,
}: SchemaFormProps) {
  const properties = schema.properties ?? {};
  const entries = Object.entries(properties);
  const fullPrefix = (key: string) => (pathPrefix ? `${pathPrefix}.${key}` : key);

  const hasAdvancedIssue = useMemo(
    () =>
      splitAdvanced &&
      entries.some(([key, node]) => node.advanced === true && issuesUnderPath(issues, fullPrefix(key))),
    [entries, issues, pathPrefix, splitAdvanced],
  );
  const [showAdvanced, setShowAdvanced] = useState(hasAdvancedIssue);

  useEffect(() => {
    if (hasAdvancedIssue) setShowAdvanced(true);
  }, [hasAdvancedIssue]);

  const setKey = (key: string, nextVal: unknown) => {
    const next: Record<string, unknown> = { ...value };
    if (nextVal === undefined) {
      delete next[key];
    } else {
      next[key] = nextVal;
    }
    onChange(next);
  };

  const renderField = (key: string, node: JsonSchemaNode) => {
    if (!matchesShowWhen(node.showWhen, value, properties)) return null;
    const path = fullPrefix(key);
    const label = node.title ?? key;
    const rawValue = key in value ? value[key] : defaultForSchema(node);
    const fieldIssues = issuesAtPath(issues, path);
    const kind = schemaTypeOf(node);
    const isLost = lostSecrets.includes(path);

    if (node.secret) {
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <SecretField
            label={label}
            value={key in value ? value[key] : ''}
            isLost={isLost}
            placeholder={node.placeholder}
            onChange={(next) => setKey(key, next)}
          />
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (node.widget === 'coordinates') {
      const coords = isObjectRecord(rawValue) ? rawValue : null;
      const lat = typeof coords?.['latitude'] === 'number' ? String(coords['latitude']) : '';
      const lon = typeof coords?.['longitude'] === 'number' ? String(coords['longitude']) : '';
      return (
        <div key={key} className="field">
          <div className="field-row">
            <span className="field-label">{label}</span>
            {coords && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setKey(key, null)}>
                Clear
              </button>
            )}
          </div>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="field-grid">
            <input
              className="input mono"
              aria-label={`${label} latitude`}
              type="number"
              step="any"
              placeholder="Latitude"
              value={lat}
              onChange={(event) => {
                const raw = event.target.value;
                if (raw === '' && lon === '') {
                  setKey(key, null);
                  return;
                }
                const nextLat = Number(raw);
                const curLon = lon === '' ? 0 : Number(lon);
                if (Number.isFinite(nextLat)) {
                  setKey(key, { latitude: nextLat, longitude: Number.isFinite(curLon) ? curLon : 0 });
                }
              }}
            />
            <input
              className="input mono"
              aria-label={`${label} longitude`}
              type="number"
              step="any"
              placeholder="Longitude"
              value={lon}
              onChange={(event) => {
                const raw = event.target.value;
                if (raw === '' && lat === '') {
                  setKey(key, null);
                  return;
                }
                const nextLon = Number(raw);
                const curLat = lat === '' ? 0 : Number(lat);
                if (Number.isFinite(nextLon)) {
                  setKey(key, { latitude: Number.isFinite(curLat) ? curLat : 0, longitude: nextLon });
                }
              }}
            />
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (kind === 'boolean') {
      const checked = rawValue === true;
      return (
        <div key={key} className="field">
          <div className="field-row">
            <div>
              <div className="field-label">{label}</div>
              {node.description && <p className="field-desc">{node.description}</p>}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={checked}
              aria-label={label}
              className={`toggle${checked ? ' on' : ''}`}
              onClick={() => setKey(key, !checked)}
            >
              <span className="toggle-thumb" />
            </button>
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (node.options && pluginId) {
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <OptionsPicker
            pluginId={pluginId}
            listName={node.options}
            multiple={kind === 'array'}
            value={rawValue}
            placeholder={node.placeholder}
            onChange={(next) => setKey(key, next)}
          />
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (node.widget === 'picture') {
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <MediaField
            label={label}
            value={typeof rawValue === 'string' ? rawValue : ''}
            media={media}
            onUploadMedia={onUploadMedia}
            onChange={(next) => setKey(key, next)}
          />
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (node.widget === 'days') {
      const selected = Array.isArray(rawValue)
        ? rawValue.filter((entry): entry is number => typeof entry === 'number')
        : [];
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="pill-group">
            {weekdays.map(([day, name]) => {
              const active = selected.includes(day);
              return (
                <button
                  key={day}
                  type="button"
                  className={`pill${active ? ' active' : ''}`}
                  onClick={() => {
                    const next = active
                      ? selected.filter((entry) => entry !== day)
                      : [...selected, day].toSorted((a, b) => a - b);
                    setKey(key, next);
                  }}
                >
                  {name}
                </button>
              );
            })}
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (kind === 'array' && node.items?.enum) {
      const selected = Array.isArray(rawValue)
        ? rawValue.filter((entry): entry is string => typeof entry === 'string')
        : [];
      const options = node.items.enum.map((entry) => String(entry));
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="pill-group">
            {options.map((option) => {
              const active = selected.includes(option);
              return (
                <button
                  key={option}
                  type="button"
                  className={`pill${active ? ' active' : ''}`}
                  onClick={() => {
                    const next = active
                      ? selected.filter((entry) => entry !== option)
                      : [...selected, option];
                    setKey(key, next);
                  }}
                >
                  {node.labels?.[option] ?? option}
                </button>
              );
            })}
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (node.enum && kind === 'string') {
      const options = node.enum.map((entry) => String(entry));
      const current = typeof rawValue === 'string' ? rawValue : (options[0] ?? '');
      return (
        <label key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <select className="select" value={current} onChange={(event) => setKey(key, event.target.value)}>
            {options.map((option) => (
              <option key={option} value={option}>
                {node.labels?.[option] ?? option}
              </option>
            ))}
          </select>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </label>
      );
    }

    if (node.widget === 'color') {
      const current = typeof rawValue === 'string' ? rawValue : '';
      const validHex = /^#[0-9a-fA-F]{6}$/.test(current);
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="color-row">
            <input
              type="color"
              className="color-swatch"
              aria-label={`${label} picker`}
              value={validHex ? current : '#f5a623'}
              onChange={(event) => setKey(key, event.target.value)}
            />
            <input
              type="text"
              className="input mono"
              aria-label={label}
              placeholder="#ffaa14"
              value={current}
              onChange={(event) => setKey(key, event.target.value)}
            />
            {current && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setKey(key, '')}>
                Clear
              </button>
            )}
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    if (kind === 'number' || kind === 'integer') {
      const displayVal = typeof rawValue === 'number' && Number.isFinite(rawValue) ? String(rawValue) : '';
      return (
        <label key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="unit-row">
            <input
              className="input mono"
              type="number"
              min={node.minimum}
              max={node.maximum}
              step={node.multipleOf ?? (kind === 'integer' ? 1 : 'any')}
              placeholder={node.placeholder}
              value={displayVal}
              onChange={(event) => {
                const raw = event.target.value;
                if (raw === '') {
                  setKey(key, undefined);
                  return;
                }
                const parsed = Number(raw);
                if (Number.isFinite(parsed)) setKey(key, parsed);
              }}
            />
            {node.unit && <span className="unit-tag">{node.unit}</span>}
          </div>
          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </label>
      );
    }

    if (kind === 'object' && node.properties) {
      const nested = isObjectRecord(rawValue) ? rawValue : {};
      return (
        <div key={key} className="field">
          <span className="field-label">{label}</span>
          {node.description && <p className="field-desc">{node.description}</p>}
          <div className="schema-group">
            <SchemaForm
              schema={node}
              value={nested}
              onChange={(next) => setKey(key, next)}
              pluginId={pluginId}
              media={media}
              onUploadMedia={onUploadMedia}
              issues={issues}
              lostSecrets={lostSecrets}
              pathPrefix={path}
              splitAdvanced={false}
            />
          </div>
        </div>
      );
    }

    if (kind === 'array' && node.items) {
      const items: unknown[] = Array.isArray(rawValue) ? (rawValue as unknown[]) : [];
      const itemSchema = node.items;
      const itemName = node.itemName ?? 'Item';
      const canAdd = node.maxItems === undefined || items.length < node.maxItems;
      const itemIsObject = schemaTypeOf(itemSchema) === 'object' && itemSchema.properties !== undefined;

      return (
        <div key={key} className="field">
          <div className="field-row">
            <div>
              <div className="field-label">{label}</div>
              {node.description && <p className="field-desc">{node.description}</p>}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canAdd}
              onClick={() => {
                const seed = defaultForSchema(itemSchema) ?? (itemIsObject ? {} : '');
                setKey(key, [...items, seed]);
              }}
            >
              <Icon name="plus" size={14} />
              <span>Add {itemName}</span>
            </button>
          </div>

          <div className="schema-list">
            {items.map((item, idx) => (
              <div key={idx} className="schema-list-item">
                <div className="schema-list-head">
                  <span className="field-label" style={{ fontSize: 12, color: 'var(--text-soft)' }}>
                    {itemName} {idx + 1}
                  </span>
                  <div className="row-controls">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label={`Move ${itemName} ${idx + 1} up`}
                      disabled={idx === 0}
                      onClick={() => {
                        const copy = [...items];
                        const prev = copy[idx - 1];
                        copy[idx - 1] = copy[idx];
                        copy[idx] = prev;
                        setKey(key, copy);
                      }}
                    >
                      <Icon name="up" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-icon"
                      aria-label={`Move ${itemName} ${idx + 1} down`}
                      disabled={idx === items.length - 1}
                      onClick={() => {
                        const copy = [...items];
                        const next = copy[idx + 1];
                        copy[idx + 1] = copy[idx];
                        copy[idx] = next;
                        setKey(key, copy);
                      }}
                    >
                      <Icon name="down" size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger btn-icon"
                      aria-label={`Remove ${itemName} ${idx + 1}`}
                      onClick={() =>
                        setKey(
                          key,
                          items.filter((_, i) => i !== idx),
                        )
                      }
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>
                {itemIsObject ? (
                  <SchemaForm
                    schema={itemSchema}
                    value={isObjectRecord(item) ? item : {}}
                    onChange={(nextObj) => {
                      setKey(
                        key,
                        items.map((entry, i) => (i === idx ? nextObj : entry)),
                      );
                    }}
                    pluginId={pluginId}
                    media={media}
                    onUploadMedia={onUploadMedia}
                    issues={issues}
                    lostSecrets={lostSecrets}
                    pathPrefix={`${path}.${idx}`}
                    splitAdvanced={false}
                  />
                ) : (
                  <input
                    className="input"
                    type={
                      schemaTypeOf(itemSchema) === 'number' || schemaTypeOf(itemSchema) === 'integer'
                        ? 'number'
                        : 'text'
                    }
                    value={typeof item === 'string' || typeof item === 'number' ? String(item) : ''}
                    onChange={(event) => {
                      const raw = event.target.value;
                      const nextVal =
                        schemaTypeOf(itemSchema) === 'number' || schemaTypeOf(itemSchema) === 'integer'
                          ? Number(raw)
                          : raw;
                      setKey(
                        key,
                        items.map((entry, i) => (i === idx ? nextVal : entry)),
                      );
                    }}
                  />
                )}
              </div>
            ))}
          </div>

          {fieldIssues.map((msg, idx) => (
            <p key={idx} className="field-error">
              {msg}
            </p>
          ))}
        </div>
      );
    }

    const strVal = typeof rawValue === 'string' ? rawValue : '';
    const inputPlaceholder =
      node.placeholder ??
      (node.widget === 'date' ? 'YYYY-MM-DD or MM-DD' : node.widget === 'time' ? 'HH:MM' : undefined);

    return (
      <label key={key} className="field">
        <span className="field-label">{label}</span>
        {node.description && <p className="field-desc">{node.description}</p>}
        {node.widget === 'textarea' ? (
          <textarea
            className="textarea"
            placeholder={inputPlaceholder}
            maxLength={node.maxLength}
            value={strVal}
            onChange={(event) => setKey(key, event.target.value)}
          />
        ) : (
          <input
            className={`input${node.widget === 'date' || node.widget === 'time' ? ' mono' : ''}`}
            type="text"
            placeholder={inputPlaceholder}
            maxLength={node.maxLength}
            value={strVal}
            onChange={(event) => setKey(key, event.target.value)}
          />
        )}
        {fieldIssues.map((msg, idx) => (
          <p key={idx} className="field-error">
            {msg}
          </p>
        ))}
      </label>
    );
  };

  if (entries.length === 0) {
    return <p className="field-desc">No configurable settings.</p>;
  }

  const normalEntries = splitAdvanced ? entries.filter(([, node]) => !node.advanced) : entries;
  const advancedEntries = splitAdvanced ? entries.filter(([, node]) => node.advanced === true) : [];

  return (
    <div className="schema-form">
      {normalEntries.map(([key, node]) => renderField(key, node))}
      {advancedEntries.length > 0 && (
        <div style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
          <button
            type="button"
            className="advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((prev) => !prev)}
          >
            <Icon name={showAdvanced ? 'chevron-down' : 'chevron-right'} size={14} />
            <span>Advanced settings</span>
          </button>
          {showAdvanced && (
            <div className="schema-form" style={{ marginTop: 12 }}>
              {advancedEntries.map(([key, node]) => renderField(key, node))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
