import type { Condition, PluginInfo } from '../types.ts';
import { Icon } from './Icon.tsx';

const weekdayItems: readonly (readonly [number, string])[] = [
  [1, 'Mon'],
  [2, 'Tue'],
  [3, 'Wed'],
  [4, 'Thu'],
  [5, 'Fri'],
  [6, 'Sat'],
  [7, 'Sun'],
];

export interface ConditionEditorProps {
  readonly conditions: readonly Condition[];
  readonly plugins: readonly PluginInfo[];
  readonly onChange: (next: Condition[]) => void;
}

export function ConditionEditor({ conditions, plugins, onChange }: ConditionEditorProps) {
  const signalOptions = plugins.flatMap((plugin) =>
    plugin.signals.map((signal) => ({
      key: signal.key,
      label: `${plugin.name}: ${signal.name}`,
      type: signal.type,
    })),
  );

  const defaultSignalKey = signalOptions[0]?.key ?? 'presence/anyone-home';

  const addCondition = () => {
    onChange([...conditions, { type: 'signal', signal: defaultSignalKey, test: 'is', value: true }]);
  };

  const replace = (index: number, next: Condition) => {
    onChange(conditions.map((item, idx) => (idx === index ? next : item)));
  };

  const remove = (index: number) => {
    onChange(conditions.filter((_, idx) => idx !== index));
  };

  const switchType = (index: number, type: Condition['type']) => {
    if (type === 'signal') {
      replace(index, { type: 'signal', signal: defaultSignalKey, test: 'is', value: true });
    } else if (type === 'time') {
      replace(index, { type: 'time', from: '07:00', to: '22:00' });
    } else if (type === 'days') {
      replace(index, { type: 'days', days: [1, 2, 3, 4, 5] });
    } else if (type === 'dates') {
      replace(index, { type: 'dates', from: '12-01', to: '12-31' });
    } else {
      replace(index, { type: 'sun', is: 'down' });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {conditions.map((cond, index) => (
        <div key={index} className="cond-row">
          <select
            className="select"
            aria-label="Condition type"
            style={{ width: 112, flex: 'none' }}
            value={cond.type}
            onChange={(event) => switchType(index, event.target.value as Condition['type'])}
          >
            <option value="signal">Signal</option>
            <option value="time">Time</option>
            <option value="days">Days</option>
            <option value="dates">Dates</option>
            <option value="sun">Sun</option>
          </select>

          {cond.type === 'signal' && (
            <>
              <select
                className="select"
                aria-label="Signal"
                style={{ width: 210, flex: '1 1 160px' }}
                value={cond.signal}
                onChange={(event) => replace(index, { ...cond, signal: event.target.value })}
              >
                {!signalOptions.some((opt) => opt.key === cond.signal) && (
                  <option value={cond.signal}>{cond.signal}</option>
                )}
                {signalOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <select
                className="select"
                aria-label="Comparison"
                style={{ width: 96, flex: 'none' }}
                value={cond.test}
                onChange={(event) =>
                  replace(index, { ...cond, test: event.target.value as 'is' | 'is-not' | 'above' | 'below' })
                }
              >
                <option value="is">is</option>
                <option value="is-not">is not</option>
                <option value="above">above</option>
                <option value="below">below</option>
              </select>
              <select
                className="select"
                aria-label="Value type"
                style={{ width: 92, flex: 'none' }}
                value={typeof cond.value}
                onChange={(event) => {
                  const kind = event.target.value;
                  replace(index, {
                    ...cond,
                    value: kind === 'boolean' ? true : kind === 'number' ? 0 : '',
                  });
                }}
              >
                <option value="boolean">Yes/No</option>
                <option value="number">Number</option>
                <option value="string">Text</option>
              </select>
              {typeof cond.value === 'boolean' ? (
                <select
                  className="select"
                  aria-label="Boolean value"
                  style={{ width: 84, flex: 'none' }}
                  value={cond.value ? 'true' : 'false'}
                  onChange={(event) => replace(index, { ...cond, value: event.target.value === 'true' })}
                >
                  <option value="true">True</option>
                  <option value="false">False</option>
                </select>
              ) : typeof cond.value === 'number' ? (
                <input
                  className="input mono"
                  aria-label="Numeric value"
                  type="number"
                  style={{ width: 92, flex: 'none' }}
                  value={cond.value}
                  onChange={(event) => {
                    const num = Number(event.target.value);
                    replace(index, { ...cond, value: Number.isFinite(num) ? num : 0 });
                  }}
                />
              ) : (
                <input
                  className="input"
                  aria-label="Text value"
                  type="text"
                  style={{ width: 130, flex: '1 1 110px' }}
                  value={cond.value}
                  onChange={(event) => replace(index, { ...cond, value: event.target.value })}
                />
              )}
            </>
          )}

          {cond.type === 'time' && (
            <>
              <input
                className="input mono"
                aria-label="From time"
                type="text"
                placeholder="07:00"
                style={{ width: 86, flex: 'none' }}
                value={cond.from}
                onChange={(event) => replace(index, { ...cond, from: event.target.value })}
              />
              <span style={{ color: 'var(--text-soft)', fontSize: 12 }}>to</span>
              <input
                className="input mono"
                aria-label="To time"
                type="text"
                placeholder="22:00"
                style={{ width: 86, flex: 'none' }}
                value={cond.to}
                onChange={(event) => replace(index, { ...cond, to: event.target.value })}
              />
            </>
          )}

          {cond.type === 'days' && (
            <div className="pill-group">
              {weekdayItems.map(([day, label]) => {
                const active = cond.days.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    className={`pill${active ? ' active' : ''}`}
                    onClick={() => {
                      const next = active
                        ? cond.days.filter((entry) => entry !== day)
                        : [...cond.days, day].toSorted((a, b) => a - b);
                      if (next.length > 0) replace(index, { ...cond, days: next });
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {cond.type === 'dates' && (
            <>
              <input
                className="input mono"
                aria-label="From date"
                type="text"
                placeholder="12-01"
                style={{ width: 108, flex: 'none' }}
                value={cond.from}
                onChange={(event) => replace(index, { ...cond, from: event.target.value })}
              />
              <span style={{ color: 'var(--text-soft)', fontSize: 12 }}>to</span>
              <input
                className="input mono"
                aria-label="To date"
                type="text"
                placeholder="12-31"
                style={{ width: 108, flex: 'none' }}
                value={cond.to}
                onChange={(event) => replace(index, { ...cond, to: event.target.value })}
              />
            </>
          )}

          {cond.type === 'sun' && (
            <select
              className="select"
              aria-label="Sun position"
              style={{ width: 120, flex: 'none' }}
              value={cond.is}
              onChange={(event) => replace(index, { ...cond, is: event.target.value as 'up' | 'down' })}
            >
              <option value="up">Sun is up</option>
              <option value="down">Sun is down</option>
            </select>
          )}

          <button
            type="button"
            className="btn btn-sm btn-ghost btn-icon"
            aria-label="Remove condition"
            style={{ marginLeft: 'auto' }}
            onClick={() => remove(index)}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      ))}

      <div>
        <button type="button" className="btn btn-sm" onClick={addCondition}>
          <Icon name="plus" size={14} />
          <span>Add condition</span>
        </button>
      </div>
    </div>
  );
}
