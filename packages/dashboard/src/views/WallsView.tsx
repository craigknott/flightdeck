import { useState } from 'react';
import { ApiError, approveWall, removeWall, updateWall } from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import type { FirmwareStatus, WallInfo } from '../types.ts';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export interface WallsViewProps {
  readonly walls: readonly WallInfo[];
  readonly firmware: FirmwareStatus;
  readonly onWallsChanged: (walls: readonly WallInfo[]) => void;
  readonly onRefresh: () => void;
  readonly onError: (message: string, status?: number) => void;
}

export function WallsView({ walls, firmware, onWallsChanged, onRefresh, onError }: WallsViewProps) {
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const pending = walls.filter((wall) => !wall.approved);
  const approved = walls.filter((wall) => wall.approved);

  const handleApprove = async (wall: WallInfo) => {
    const name = (nameDrafts[wall.id] ?? wall.name ?? 'FlightWall').trim() || 'FlightWall';
    setBusyId(wall.id);
    try {
      const res = await approveWall(wall.id, name, wall.address);
      onWallsChanged(res.walls);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not approve wall.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRename = async (wall: WallInfo) => {
    const name = (nameDrafts[wall.id] ?? wall.name ?? '').trim();
    if (!name) return;
    setBusyId(wall.id);
    try {
      const res = await updateWall(wall.id, { name });
      onWallsChanged(res.walls);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not rename wall.');
    } finally {
      setBusyId(null);
    }
  };

  const handleOfferUpdate = async (wall: WallInfo, version: string | null) => {
    setBusyId(wall.id);
    try {
      const res = await updateWall(wall.id, { update: version });
      onWallsChanged(res.walls);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not schedule update.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (wall: WallInfo) => {
    setBusyId(wall.id);
    try {
      const res = await removeWall(wall.id);
      onWallsChanged(res.walls);
    } catch (cause) {
      if (cause instanceof ApiError) onError(cause.message, cause.status);
      else onError('Could not remove wall.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Walls</h1>
          <p className="view-subtitle">Approve local FlightWall displays and manage firmware updates.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" onClick={onRefresh}>
            <Icon name="refresh" size={14} />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      {firmware.error && (
        <div className="alert-banner warn">
          <span>Firmware folder issue: {firmware.error}</span>
        </div>
      )}

      {firmware.available && (
        <div className="alert-banner ok">
          <span>
            Staged firmware <strong className="mono">{firmware.available.version}</strong> (
            {formatBytes(firmware.available.size)}) is ready to offer to approved walls.
          </span>
        </div>
      )}

      {pending.length > 0 && (
        <section className="pane" style={{ paddingTop: 0 }}>
          <h3 className="section-title">
            <span>Waiting for approval</span>
            <span className="badge amber">{pending.length}</span>
          </h3>
          <div className="row-list">
            {pending.map((wall) => (
              <div key={wall.id} className="row-item" data-wall-id={wall.id}>
                <div className="row-head">
                  <div>
                    <div className="pairing-code">{wall.number ?? '------'}</div>
                    <div className="signal-key">
                      ID {wall.id}
                      {wall.address ? ` · ${wall.address}` : ''}
                      {wall.version ? ` · fw ${wall.version}` : ''}
                      {wall.moved ? ' · moved address' : ''}
                    </div>
                  </div>
                  <div className="row-controls">
                    <input
                      className="input"
                      aria-label={`Wall name for ${wall.id}`}
                      style={{ width: 180 }}
                      placeholder="Office Wall"
                      value={nameDrafts[wall.id] ?? wall.name ?? 'FlightWall'}
                      onChange={(event) =>
                        setNameDrafts((prev) => ({ ...prev, [wall.id]: event.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busyId === wall.id}
                      onClick={() => void handleApprove(wall)}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busyId === wall.id}
                      onClick={() => void handleRemove(wall)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="pane" style={{ paddingTop: pending.length > 0 ? 18 : 0 }}>
        <h3 className="section-title">
          <span>Approved walls</span>
          <span className="mono">{approved.length}</span>
        </h3>
        {approved.length === 0 ? (
          <p className="empty">
            No approved walls yet. Point a FlightWall Mini at your server on port 8770 to pair it here.
          </p>
        ) : (
          <div className="row-list">
            {approved.map((wall) => {
              const canOffer = firmware.available !== null && wall.version !== firmware.available.version;
              const isQueued = firmware.available !== null && wall.update === firmware.available.version;
              return (
                <div key={wall.id} className="row-item" data-wall-id={wall.id}>
                  <div className="row-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <span className={`dot ${wall.connected ? 'green' : 'red'}`} />
                      <strong style={{ fontSize: 15 }}>{wall.name ?? wall.id}</strong>
                      <span className={`badge ${wall.connected ? 'ok' : ''}`}>
                        {wall.connected ? 'Connected' : 'Offline'}
                      </span>
                      <span className="signal-key">ID {wall.id}</span>
                    </div>
                    <div className="row-controls">
                      <input
                        className="input"
                        aria-label={`Rename ${wall.name ?? wall.id}`}
                        style={{ width: 150, minHeight: 32 }}
                        value={nameDrafts[wall.id] ?? wall.name ?? ''}
                        onChange={(event) =>
                          setNameDrafts((prev) => ({ ...prev, [wall.id]: event.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId === wall.id}
                        onClick={() => void handleRename(wall)}
                      >
                        Rename
                      </button>
                      {canOffer && firmware.available && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busyId === wall.id}
                          onClick={() =>
                            void handleOfferUpdate(
                              wall,
                              isQueued ? null : (firmware.available?.version ?? null),
                            )
                          }
                        >
                          <Icon name="upload" size={13} />
                          <span>
                            {isQueued ? 'Cancel update' : `Update to ${firmware.available.version}`}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busyId === wall.id}
                        onClick={() => void handleRemove(wall)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  <div className="wall-meta-grid">
                    <div>
                      <span className="wall-stat-label">Address</span>
                      <span className="wall-stat-val">{wall.address ?? '—'}</span>
                    </div>
                    <div>
                      <span className="wall-stat-label">Firmware</span>
                      <span className="wall-stat-val">{wall.version ?? '—'}</span>
                    </div>
                    <div>
                      <span className="wall-stat-label">Wi-Fi RSSI</span>
                      <span className="wall-stat-val">
                        {wall.signal !== null ? `${wall.signal} dBm` : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="wall-stat-label">Free heap</span>
                      <span className="wall-stat-val">
                        {wall.heap !== null ? formatBytes(wall.heap) : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="wall-stat-label">Frames sent</span>
                      <span className="wall-stat-val">{wall.pictures}</span>
                    </div>
                    <div>
                      <span className="wall-stat-label">Bytes sent</span>
                      <span className="wall-stat-val">{formatBytes(wall.bytes)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
