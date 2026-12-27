import { useState } from 'react';
import { ApiError, type LiveSocket, showNow, skipScreen, updateDisplay } from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import { LedMatrix } from '../components/LedMatrix.tsx';
import type {
  DisplaySettings,
  EngineState,
  LiveConnection,
  LogEntry,
  PluginInfo,
  SignalInfo,
} from '../types.ts';

function formatSignalValue(signal: SignalInfo): string {
  if (signal.value === null || signal.value === undefined) return '—';
  if (typeof signal.value === 'boolean') return signal.value ? 'Yes' : 'No';
  if (typeof signal.value === 'number') {
    return signal.unit ? `${signal.value} ${signal.unit}` : String(signal.value);
  }
  return signal.value;
}

function formatLogTime(timestamp: number): string {
  const date = new Date(timestamp);
  return date.toTimeString().slice(0, 8);
}

export interface LiveViewProps {
  readonly socket: LiveSocket | null;
  readonly connection: LiveConnection;
  readonly state: EngineState;
  readonly displaySettings: DisplaySettings;
  readonly revision: string;
  readonly epochSeq: number;
  readonly plugins: readonly PluginInfo[];
  readonly logs: readonly LogEntry[];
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
  readonly onError: (message: string, status?: number) => void;
}

export function LiveView({
  socket,
  connection,
  state,
  displaySettings,
  revision,
  epochSeq,
  plugins,
  logs,
  onDisplayUpdated,
  onError,
}: LiveViewProps) {
  const [busy, setBusy] = useState(false);
  const [draftBrightness, setDraftBrightness] = useState<number | null>(null);
  const [selectedScreen, setSelectedScreen] = useState('');
  const [showSeconds, setShowSeconds] = useState(20);
  const [logFilter, setLogFilter] = useState<'all' | 'warn' | 'error'>('all');

  const availableScreens = plugins.flatMap((plugin) =>
    plugin.screens.map((screen) => ({
      key: screen.key,
      label: `${plugin.name} · ${screen.name}`,
      enabled: plugin.status === 'running',
    })),
  );

  const effectiveScreen = availableScreens.some((screen) => screen.key === selectedScreen)
    ? selectedScreen
    : (availableScreens.find((screen) => screen.enabled)?.key ?? availableScreens[0]?.key ?? '');

  const themeOptions = plugins.flatMap((plugin) =>
    plugin.themes.map((theme) => ({
      key: theme.key,
      label: `${plugin.name}: ${theme.name}`,
    })),
  );

  const brightnessValue = draftBrightness ?? displaySettings.brightness;
  const filteredLogs = logs
    .filter((entry) => {
      if (logFilter === 'error') return entry.level === 'error';
      if (logFilter === 'warn') return entry.level === 'warn' || entry.level === 'error';
      return true;
    })
    .slice()
    .reverse();

  const applyDisplay = async (patch: Partial<DisplaySettings>) => {
    setBusy(true);
    const startedEpochSeq = epochSeq;
    try {
      const result = await updateDisplay({ ...patch, revision });
      onDisplayUpdated(
        {
          epoch: result.epoch,
          previous: result.previous,
          revision: result.revision,
          version: result.version,
          display: result.display,
          changed: result.changed,
        },
        startedEpochSeq,
      );
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not update display.');
    } finally {
      setBusy(false);
    }
  };

  const handleSkip = async () => {
    setBusy(true);
    try {
      await skipScreen();
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not skip screen.');
    } finally {
      setBusy(false);
    }
  };

  const handleShowNow = async () => {
    if (!effectiveScreen) return;
    setBusy(true);
    try {
      await showNow({ screen: effectiveScreen, seconds: Math.max(3, Math.min(3600, showSeconds)) });
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not show screen.');
    } finally {
      setBusy(false);
    }
  };

  const kindLabel =
    state.showing.kind === 'alert'
      ? 'Alert'
      : state.showing.kind === 'asked'
        ? 'Pinned'
        : state.showing.kind === 'idle'
          ? 'Idle'
          : 'Rotation';

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Live console</h1>
          <p className="view-subtitle">Real-time feed from your Flightdeck renderer.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void handleSkip()}>
            <Icon name="skip" size={14} />
            <span>Skip screen</span>
          </button>
        </div>
      </header>

      <LedMatrix socket={socket} connection={connection} powerOn={state.display.on} />

      <div className="now-bar">
        <div className="now-title">
          <h2>{state.showing.title}</h2>
          <span className={`badge ${state.showing.kind === 'alert' ? 'alert' : ''}`}>{kindLabel}</span>
          {state.showing.plugin && <span className="badge">{state.showing.plugin}</span>}
        </div>
        {state.automations.length > 0 && (
          <span className="badge blue">
            {state.automations.length} automation{state.automations.length === 1 ? '' : 's'} active
          </span>
        )}
      </div>

      <div className="controls-grid">
        <div className="control-group">
          <span className="control-label">
            <span>Power</span>
            {state.display.by.on && <span style={{ color: 'var(--blue)' }}>{state.display.by.on}</span>}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 36 }}>
            <button
              type="button"
              role="switch"
              aria-checked={displaySettings.on}
              aria-label="Panel power"
              className={`toggle${displaySettings.on ? ' on' : ''}`}
              disabled={busy}
              onClick={() => void applyDisplay({ on: !displaySettings.on })}
            >
              <span className="toggle-thumb" />
            </button>
            <span style={{ fontSize: 13 }}>{displaySettings.on ? 'On' : 'Off'}</span>
          </div>
        </div>

        <div className="control-group">
          <span className="control-label">
            <span>Brightness</span>
            <span className="mono">
              {brightnessValue}%{state.display.by.brightness ? ` (${state.display.brightness}% by rule)` : ''}
            </span>
          </span>
          <input
            type="range"
            className="slider"
            aria-label="Brightness"
            min={0}
            max={100}
            value={brightnessValue}
            onChange={(event) => setDraftBrightness(Number(event.target.value))}
            onMouseUp={(event) => {
              const val = Number(event.currentTarget.value);
              setDraftBrightness(null);
              void applyDisplay({ brightness: val });
            }}
            onTouchEnd={(event) => {
              const val = Number(event.currentTarget.value);
              setDraftBrightness(null);
              void applyDisplay({ brightness: val });
            }}
            onKeyUp={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const val = Number(event.currentTarget.value);
                setDraftBrightness(null);
                void applyDisplay({ brightness: val });
              }
            }}
          />
        </div>

        <label className="control-group">
          <span className="control-label">
            <span>Theme</span>
            {state.display.by.theme && <span style={{ color: 'var(--blue)' }}>{state.display.by.theme}</span>}
          </span>
          <select
            className="select"
            value={displaySettings.theme}
            disabled={busy}
            onChange={(event) => void applyDisplay({ theme: event.target.value })}
          >
            <option value="auto">Automatic (calendar)</option>
            <option value="none">None</option>
            {themeOptions.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <section className="pane">
        <h3 className="section-title">Show now</h3>
        <div className="show-now-row">
          <select
            className="select"
            aria-label="Screen to show now"
            value={effectiveScreen}
            onChange={(event) => setSelectedScreen(event.target.value)}
          >
            {availableScreens.map((screen) => (
              <option key={screen.key} value={screen.key}>
                {screen.label}
                {screen.enabled ? '' : ' (sample)'}
              </option>
            ))}
          </select>
          <input
            className="input mono"
            aria-label="Duration in seconds"
            type="number"
            min={3}
            max={3600}
            value={showSeconds}
            onChange={(event) => setShowSeconds(Number(event.target.value) || 20)}
          />
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !effectiveScreen}
            onClick={() => void handleShowNow()}
          >
            <Icon name="play" size={14} />
            <span>Show now</span>
          </button>
        </div>
      </section>

      <div className="live-split">
        <section>
          <h3 className="section-title">
            <span>Live signals</span>
            <span className="mono">{state.signals.length}</span>
          </h3>
          {state.signals.length === 0 ? (
            <p className="empty">No signals published yet. Enable plugins such as Presence or Weather.</p>
          ) : (
            <div className="signal-list">
              {state.signals.map((signal) => (
                <div key={signal.key} className="signal-row" data-signal-key={signal.key}>
                  <div className="signal-info">
                    <div className="signal-name">{signal.name}</div>
                    <div className="signal-key">{signal.key}</div>
                  </div>
                  <span
                    className={`badge mono${
                      signal.value === true ? ' ok' : signal.value === null ? '' : ' blue'
                    }`}
                  >
                    {formatSignalValue(signal)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section>
          <div className="section-title">
            <span>Activity log</span>
            <div className="pill-group">
              {(['all', 'warn', 'error'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  className={`pill${logFilter === level ? ' active' : ''}`}
                  style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
                  onClick={() => setLogFilter(level)}
                >
                  {level === 'all' ? 'All' : level === 'warn' ? 'Warnings' : 'Errors'}
                </button>
              ))}
            </div>
          </div>
          {filteredLogs.length === 0 ? (
            <p className="empty">No log entries yet.</p>
          ) : (
            <div className="log-list">
              {filteredLogs.slice(0, 80).map((entry, idx) => (
                <div key={`${entry.at}-${idx}`} className={`log-row ${entry.level}`}>
                  <span className="log-time">{formatLogTime(entry.at)}</span>
                  <span className="log-plugin">{entry.plugin}</span>
                  <span className="log-msg">{entry.message}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
