import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  approveWall,
  dismissWall,
  isConsistentPairWallAnswer,
  pairWall,
  readWallsUpdate,
  removeWall,
  unreadableAnswerMessage,
  updateWall,
} from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import {
  coordinatesOf,
  emptyLocation,
  hasPartialLocation,
  LocationPicker,
  type LocationDraft,
} from '../components/LocationPicker.tsx';
import {
  canAcceptPairConfirm,
  isCurrentPairFeedbackStart,
  isFreshWallChangeList,
  pairFeedbackStart,
  type WallsRequestMark,
} from '../revision.ts';
import type {
  Coordinates,
  FirmwareStatus,
  WaitingWalls,
  WallInfo,
  WallsOrder,
  WallsUpdate,
} from '../types.ts';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  if (days > 0) return `${days} d ${hours} h`;
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
}

const authReasons = new Set([2, 14, 15, 202, 204]);
const maxPairNumberLength = 256;

function dropReasonLabel(reason: number): string {
  if (reason === 0) return 'None';
  if (reason === 200) return 'Signal lost';
  if (reason === 201) return 'Network not found';
  if (authReasons.has(reason)) return 'Password refused';
  return `Code ${reason}`;
}

function linkLabel(wall: WallInfo): { readonly text: string; readonly tone: string; readonly title: string } {
  if (wall.secured) {
    return { text: 'Signed', tone: 'ok', title: 'This wall proves who it is with its own key.' };
  }
  if (wall.caps.includes('hmac')) {
    return {
      text: 'Key pending',
      tone: 'amber',
      title: 'This wall gets its key once it is approved at the address it connects from.',
    };
  }
  return {
    text: 'Unsigned',
    tone: '',
    title: 'This wall is trusted by its address. Firmware 0.2.0 or newer adds a key.',
  };
}

export interface PairFormError {
  readonly message: string;
  readonly start: number | null;
}

export interface PairConfirmPrompt {
  readonly id: string;
  readonly number: string;
  readonly draftName: string;
  readonly start: number | null;
  readonly order?: WallsOrder;
}

export interface PairRequestHandle {
  readonly end: () => void;
  readonly setConfirm: (prompt: PairConfirmPrompt | null, start?: number | null) => void;
  readonly setError: (message: string, start: number | null) => void;
  readonly setBannerError: (message: string, status: number | undefined, start: number | null) => void;
}

export interface WallsBusyState {
  readonly walls: Readonly<Record<string, number>>;
  readonly pair: boolean;
  readonly pairError: PairFormError | null;
  readonly setPairError: (error: PairFormError | null) => void;
  readonly confirmPair: PairConfirmPrompt | null;
  readonly setConfirmPair: (prompt: PairConfirmPrompt | null) => void;
  readonly beginWall: (id: string) => () => void;
  readonly beginPair: (again?: boolean) => PairRequestHandle;
}

export interface WallsViewProps {
  readonly walls: readonly WallInfo[];
  readonly wallsStart?: number | null;
  readonly firmware: FirmwareStatus;
  readonly pairByNumber: boolean;
  readonly waiting: WaitingWalls;
  readonly unsure: boolean;
  readonly busy: WallsBusyState;
  readonly sharedPlace: LocationDraft;
  readonly wallsMark: () => WallsRequestMark;
  readonly onWallsChanged: (update: WallsUpdate, asked: WallsRequestMark) => void;
  readonly onOutcomeUnknown: () => void;
  readonly onRefresh: () => void;
  readonly onOpenSharedPlace: () => void;
  readonly onError: (message: string, status?: number) => void;
}

function WallLocationForm({
  location,
  near,
  busy,
  onSave,
  onCancel,
  onOpenSharedPlace,
}: {
  readonly location: Coordinates | null;
  readonly near: Coordinates | null;
  readonly busy: boolean;
  readonly onSave: (location: Coordinates | null) => void;
  readonly onCancel: () => void;
  readonly onOpenSharedPlace: () => void;
}) {
  const [draft, setDraft] = useState<LocationDraft>(location ?? emptyLocation);
  const partial = hasPartialLocation(draft);
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const position = coordinatesOf(draft);
    if (position || (!partial && draft.latitude === null)) onSave(position);
  };

  return (
    <form className="schema-form wall-location-form" onSubmit={save}>
      <div className="row-controls">
        <p className="field-desc">
          The shared show uses this pin automatically when it’s the only saved wall location.
        </p>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onOpenSharedPlace}>
          Open shared place settings
        </button>
      </div>
      <LocationPicker value={draft} near={near} onChange={setDraft} disabled={busy} />
      <div className="row-controls">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || partial}>
          {busy ? 'Saving…' : 'Save location'}
        </button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function WallsView({
  walls,
  wallsStart,
  firmware,
  pairByNumber,
  waiting,
  unsure,
  busy,
  sharedPlace,
  wallsMark,
  onWallsChanged,
  onOutcomeUnknown,
  onRefresh,
  onOpenSharedPlace,
  onError,
}: WallsViewProps) {
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [locationId, setLocationId] = useState<string | null>(null);
  const [pairNumber, setPairNumber] = useState('');
  const [pairName, setPairName] = useState('');
  const pairBusy = busy.pair;
  const pairError = busy.pairError;
  const setPairError = busy.setPairError;
  const confirmPair = busy.confirmPair;
  const setConfirmPair = busy.setConfirmPair;
  const currentMark = wallsMark();
  const currentUnsureMark = currentMark.mark;
  const currentWallsStart = wallsStart !== undefined ? wallsStart : (currentMark.order?.start ?? null);
  const lastUnsureMarkRef = useRef(currentUnsureMark);
  const lastWallsStartRef = useRef<number | null>(currentWallsStart);
  const sharedCoordinates = coordinatesOf(sharedPlace);

  useEffect(() => {
    const markChanged = lastUnsureMarkRef.current !== currentUnsureMark;
    lastUnsureMarkRef.current = currentUnsureMark;
    const startChanged =
      lastWallsStartRef.current !== null &&
      currentWallsStart !== null &&
      lastWallsStartRef.current !== currentWallsStart;
    if (currentWallsStart !== null) {
      lastWallsStartRef.current = currentWallsStart;
    }
    if (unsure || markChanged) {
      setConfirmPair(null);
      setPairError(null);
      setPairNumber('');
      setPairName('');
      setLocationId(null);
      setNameDrafts({});
      if (unsure) return;
    }
    if (!pairByNumber) {
      setConfirmPair(null);
      setPairError(null);
      setPairNumber('');
      setPairName('');
    } else {
      if (confirmPair !== null && confirmPair.start !== currentWallsStart) {
        setConfirmPair(null);
      }
      if (pairError !== null && pairError.start !== currentWallsStart) {
        setPairError(null);
      }
      const hasCurrentFeedback =
        (confirmPair !== null && confirmPair.start === currentWallsStart) ||
        (pairError !== null && pairError.start === currentWallsStart);
      if (startChanged && !hasCurrentFeedback) {
        setPairNumber('');
        setPairName('');
      }
    }
    setLocationId((prev) =>
      prev !== null && walls.some((wall) => wall.id === prev && wall.approved) ? prev : null,
    );
    setNameDrafts((prev) => {
      const ids = new Set(walls.map((wall) => wall.id));
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, draft] of Object.entries(prev)) {
        if (!ids.has(id)) {
          changed = true;
        } else {
          next[id] = draft;
        }
      }
      return changed ? next : prev;
    });
  }, [unsure, currentUnsureMark, pairByNumber, currentWallsStart, walls, confirmPair, pairError]);

  useEffect(() => {
    if (confirmPair === null) return;
    if (
      unsure ||
      !pairByNumber ||
      waiting.numbered === 0 ||
      confirmPair.start !== currentWallsStart ||
      !walls.some((wall) => wall.id === confirmPair.id)
    ) {
      setConfirmPair(null);
    }
  }, [unsure, pairByNumber, waiting.numbered, currentWallsStart, walls, confirmPair]);

  const confirmWall =
    !unsure &&
    pairByNumber &&
    waiting.numbered > 0 &&
    confirmPair !== null &&
    confirmPair.start === currentWallsStart
      ? walls.find((wall) => wall.id === confirmPair.id)
      : undefined;
  const visibleConfirmPair =
    confirmPair !== null && confirmWall !== undefined
      ? { ...confirmPair, name: confirmWall.name ?? 'FlightWall' }
      : null;
  const visiblePairError =
    !unsure && pairByNumber && pairError !== null && pairError.start === currentWallsStart
      ? pairError.message
      : null;
  const visibleLocationId =
    !unsure && locationId !== null && walls.some((wall) => wall.id === locationId && wall.approved)
      ? locationId
      : null;

  const pending = pairByNumber ? [] : walls.filter((wall) => !wall.approved);
  const approved = walls.filter((wall) => wall.approved);
  const unnumbered = Math.max(0, waiting.total - waiting.numbered);
  const waitingSummary =
    waiting.total === 0
      ? 'No walls waiting to pair.'
      : waiting.total === 1
        ? '1 wall waiting to pair.'
        : `${waiting.total} walls waiting to pair.`;

  const applyChangeList = (update: WallsUpdate, asked: WallsRequestMark): WallsUpdate => {
    const checked = readWallsUpdate(update);
    if (!checked || !isFreshWallChangeList(asked, checked.wallsOrder)) {
      throw new ApiError(200, unreadableAnswerMessage);
    }
    onWallsChanged(checked, asked);
    return checked;
  };

  const takeFailure = (cause: unknown, asked: WallsRequestMark): WallsUpdate | undefined => {
    const checked = cause instanceof ApiError && cause.walls ? readWallsUpdate(cause.walls) : undefined;
    if (checked && isFreshWallChangeList(asked, checked.wallsOrder)) {
      onWallsChanged(checked, asked);
      return checked;
    }
    setConfirmPair(null);
    setPairError(null);
    setPairNumber('');
    setPairName('');
    setLocationId(null);
    setNameDrafts({});
    onOutcomeUnknown();
    return undefined;
  };

  const reportFailure = (cause: unknown, fallback: string, asked: WallsRequestMark) => {
    takeFailure(cause, asked);
    if (cause instanceof ApiError) onError(cause.message, cause.status);
    else onError(fallback);
  };

  const submitPair = async (number: string, name: string, again: boolean) => {
    const pairHandle = busy.beginPair(again);
    const asked = wallsMark();
    const issuedStart = asked.order?.start ?? currentWallsStart;
    try {
      const res = await pairWall(number, name, again);
      if (!isConsistentPairWallAnswer({ again }, res)) {
        throw new ApiError(200, unreadableAnswerMessage);
      }
      const checked = applyChangeList(res, asked);
      const feedbackStart = pairFeedbackStart(checked.wallsOrder, asked.order, issuedStart);
      const current = wallsMark();
      const sameStartAsFeedback = isCurrentPairFeedbackStart(feedbackStart, current.order);
      if (res.state === 'confirm') {
        const stillKnown = !(current.unsure ?? unsure);
        const stillPairsByNumber = current.pairByNumber ?? pairByNumber;
        const currentWaitingNumbered = current.waiting?.numbered ?? res.waiting.numbered;
        const currentHasWall = current.wallIds
          ? current.wallIds.has(res.id)
          : res.walls.some((wall) => wall.id === res.id);
        if (
          stillKnown &&
          current.mark === asked.mark &&
          stillPairsByNumber &&
          sameStartAsFeedback &&
          res.waiting.numbered > 0 &&
          canAcceptPairConfirm({
            wallId: res.id,
            answerOrder: checked.wallsOrder,
            requestOrder: asked.order,
            currentOrder: current.order,
            currentWaitingNumbered,
            currentHasWall,
            lastZeroNumberedOrder: current.lastZeroNumberedOrder ?? null,
            lastWallLeftOrder: current.lastWallLeftOrders?.get(res.id),
          })
        ) {
          pairHandle.setConfirm({
            id: res.id,
            number,
            draftName: name,
            start: feedbackStart,
            order: checked.wallsOrder,
          });
        } else if (sameStartAsFeedback) {
          pairHandle.setConfirm(null, feedbackStart);
        }
        return;
      }
      if (sameStartAsFeedback) {
        pairHandle.setConfirm(null, feedbackStart);
        setPairNumber('');
        setPairName('');
      }
    } catch (cause) {
      const acceptedFailure = takeFailure(cause, asked);
      const feedbackStart = pairFeedbackStart(acceptedFailure?.wallsOrder, asked.order, issuedStart);
      const current = wallsMark();
      const stillKnown = !(current.unsure ?? unsure);
      const stillPairsByNumber = current.pairByNumber ?? pairByNumber;
      if (isCurrentPairFeedbackStart(feedbackStart, current.order)) {
        pairHandle.setConfirm(null, feedbackStart);
        if (
          acceptedFailure !== undefined &&
          stillKnown &&
          current.mark === asked.mark &&
          stillPairsByNumber &&
          cause instanceof ApiError &&
          (cause.status === 400 || cause.status === 404 || cause.status === 429 || cause.status === 503)
        ) {
          pairHandle.setError(cause.message, feedbackStart);
        } else if (cause instanceof ApiError) {
          pairHandle.setBannerError(cause.message, cause.status, feedbackStart);
        } else {
          pairHandle.setBannerError('Could not pair wall.', undefined, feedbackStart);
        }
      }
    } finally {
      pairHandle.end();
    }
  };

  const handlePairSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const errorStart = wallsMark().order?.start ?? currentWallsStart;
    if (pairNumber.length > maxPairNumberLength) {
      setConfirmPair(null);
      setPairError({ message: 'Enter the six-digit number shown on the wall.', start: errorStart });
      return;
    }
    const cleaned = pairNumber.replaceAll(/\s/g, '');
    if (!/^\d{6}$/.test(cleaned)) {
      setConfirmPair(null);
      setPairError({ message: 'Enter the six-digit number shown on the wall.', start: errorStart });
      return;
    }
    const trimmedName = pairName.trim();
    if (!trimmedName) {
      setConfirmPair(null);
      setPairError({ message: 'Enter a name for the wall.', start: errorStart });
      return;
    }
    void submitPair(pairNumber, trimmedName, false);
  };

  const isWallBusy = (id: string): boolean => (busy.walls[id] ?? 0) > 0;

  const dropSentDraft = (id: string, sentDraft: string | undefined) => {
    if (sentDraft === undefined) return;
    setNameDrafts((prev) => {
      if (prev[id] !== sentDraft) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleApprove = async (wall: WallInfo) => {
    const sentDraft = nameDrafts[wall.id];
    const name = (sentDraft ?? wall.name ?? 'FlightWall').trim() || 'FlightWall';
    const endWallBusy = busy.beginWall(wall.id);
    const asked = wallsMark();
    try {
      const res = await approveWall(wall.id, name, wall.address);
      applyChangeList(res, asked);
      dropSentDraft(wall.id, sentDraft);
    } catch (cause) {
      reportFailure(cause, 'Could not approve wall.', asked);
    } finally {
      endWallBusy();
    }
  };

  const handleRename = async (wall: WallInfo) => {
    const sentDraft = nameDrafts[wall.id];
    const name = (sentDraft ?? wall.name ?? '').trim();
    if (!name) return;
    const endWallBusy = busy.beginWall(wall.id);
    const asked = wallsMark();
    try {
      const res = await updateWall(wall.id, { name });
      applyChangeList(res, asked);
      dropSentDraft(wall.id, sentDraft);
    } catch (cause) {
      reportFailure(cause, 'Could not rename wall.', asked);
    } finally {
      endWallBusy();
    }
  };

  const handleSaveLocation = async (id: string, location: Coordinates | null) => {
    const endWallBusy = busy.beginWall(id);
    const asked = wallsMark();
    try {
      const res = await updateWall(id, { location });
      applyChangeList(res, asked);
      setLocationId((current) => (current === id ? null : current));
    } catch (cause) {
      reportFailure(cause, 'Could not save wall location.', asked);
    } finally {
      endWallBusy();
    }
  };

  const handleOfferUpdate = async (wall: WallInfo, version: string | null) => {
    const endWallBusy = busy.beginWall(wall.id);
    const asked = wallsMark();
    try {
      const res = await updateWall(wall.id, { update: version });
      applyChangeList(res, asked);
    } catch (cause) {
      reportFailure(cause, 'Could not schedule update.', asked);
    } finally {
      endWallBusy();
    }
  };

  const handleDismiss = async (wall: WallInfo) => {
    const endWallBusy = busy.beginWall(wall.id);
    const asked = wallsMark();
    try {
      const res = await dismissWall(wall.id);
      applyChangeList(res, asked);
    } catch (cause) {
      reportFailure(cause, 'Could not dismiss wall.', asked);
    } finally {
      endWallBusy();
    }
  };

  const handleRemove = async (wall: WallInfo) => {
    const endWallBusy = busy.beginWall(wall.id);
    const asked = wallsMark();
    try {
      const res = await removeWall(wall.id);
      applyChangeList(res, asked);
    } catch (cause) {
      reportFailure(cause, 'Could not remove wall.', asked);
    } finally {
      endWallBusy();
    }
  };

  if (unsure) {
    return (
      <div className="view-wrap">
        <header className="view-header">
          <div>
            <h1>Walls</h1>
          </div>
          <div className="header-actions">
            <button type="button" className="btn" onClick={onRefresh}>
              <Icon name="refresh" size={14} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        <div className="alert-banner warn" role="status" data-walls-unsure="true">
          <span>
            A change got no answer from the server, so the state of the walls is not known. Press Refresh to
            read it again.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="view-wrap">
      <header className="view-header">
        <div>
          <h1>Walls</h1>
          <p className="view-subtitle">
            {pairByNumber
              ? 'Pair displays by their number, set their physical locations, and manage firmware.'
              : 'Approve displays, set their physical locations, and manage firmware.'}
          </p>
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

      {pairByNumber && (
        <section className="pane" style={{ paddingTop: 0 }}>
          <h3 className="section-title">
            <span>Pair a wall</span>
            <span className={`badge${waiting.total > 0 ? ' amber' : ''}`}>{waiting.total}</span>
          </h3>
          <div className="pane-surface" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <p className="field-desc" style={{ color: 'var(--text)' }}>
                {waitingSummary}
              </p>
              {unnumbered > 0 && (
                <p className="field-desc">
                  {unnumbered === 1
                    ? '1 wall is waiting for a number and will get one soon.'
                    : `${unnumbered} walls are waiting for a number and will get one soon.`}
                </p>
              )}
            </div>
            <form className="pair-form" onSubmit={handlePairSubmit}>
              <label className="field">
                <span className="field-label">Pairing number</span>
                <input
                  className="input mono"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="483 291"
                  disabled={pairBusy}
                  value={pairNumber}
                  onChange={(event) => {
                    setPairNumber(event.target.value);
                    setConfirmPair(null);
                    setPairError(null);
                  }}
                />
              </label>
              <label className="field">
                <span className="field-label">Wall name</span>
                <input
                  className="input"
                  placeholder="Office Wall"
                  maxLength={60}
                  disabled={pairBusy}
                  value={pairName}
                  onChange={(event) => {
                    setPairName(event.target.value);
                    setPairError(null);
                  }}
                />
              </label>
              <button type="submit" className="btn btn-primary" disabled={pairBusy}>
                {pairBusy ? 'Pairing…' : 'Pair wall'}
              </button>
            </form>
            {visibleConfirmPair && (
              <div className="alert-banner warn pair-confirm" role="status" style={{ marginBottom: 0 }}>
                <span className="pair-confirm-text">
                  <strong>{visibleConfirmPair.name}</strong> already has an entry. Pair it again?
                </span>
                <div className="row-controls">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={pairBusy}
                    onClick={() =>
                      void submitPair(visibleConfirmPair.number, visibleConfirmPair.draftName, true)
                    }
                  >
                    {pairBusy ? 'Pairing…' : 'Pair again'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={pairBusy}
                    onClick={() => setConfirmPair(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {visiblePairError && (
              <div className="alert-banner error" role="alert" style={{ marginBottom: 0 }}>
                <span>{visiblePairError}</span>
              </div>
            )}
          </div>
        </section>
      )}

      {!pairByNumber && pending.length > 0 && (
        <section className="pane" style={{ paddingTop: 0 }}>
          <h3 className="section-title">
            <span>Waiting for approval</span>
            <span className="badge amber">{pending.length}</span>
          </h3>
          <div className="row-list">
            {pending.map((wall) => {
              const wallBusy = isWallBusy(wall.id);
              return (
                <div key={wall.id} className="row-item" data-wall-id={wall.id}>
                  <div className="row-head">
                    <div>
                      <div className="pairing-code">{wall.number ?? '------'}</div>
                      <div className="signal-key">
                        ID {wall.id}
                        {wall.address ? ` · ${wall.address}` : ''}
                        {wall.version ? ` · fw ${wall.version}` : ''}
                        {wall.lostKey ? ' · connected without its key' : wall.moved ? ' · moved address' : ''}
                      </div>
                    </div>
                    <div className="row-controls">
                      <input
                        className="input"
                        aria-label={`Wall name for ${wall.id}`}
                        style={{ width: 180 }}
                        placeholder="Office Wall"
                        disabled={wallBusy}
                        value={nameDrafts[wall.id] ?? wall.name ?? 'FlightWall'}
                        onChange={(event) =>
                          setNameDrafts((prev) => ({ ...prev, [wall.id]: event.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={wallBusy}
                        onClick={() => void handleApprove(wall)}
                      >
                        {wall.lostKey ? 'Approve again' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={wallBusy}
                        onClick={() => void handleDismiss(wall)}
                      >
                        Dismiss
                      </button>
                      {wall.moved && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={wallBusy}
                          onClick={() => void handleRemove(wall)}
                        >
                          Remove wall
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="pane" style={{ paddingTop: pairByNumber || pending.length > 0 ? 18 : 0 }}>
        <h3 className="section-title">
          <span>{pairByNumber ? 'Walls' : 'Approved walls'}</span>
          <span className="mono">{approved.length}</span>
        </h3>
        {approved.length === 0 ? (
          <p className="empty">
            {pairByNumber
              ? 'No walls yet. Point a wall at this server, then type the six-digit number shown on its panel above.'
              : "No approved walls yet. A wall with Flightdeck firmware finds this server by itself during setup. A wall with the original firmware needs this server's address and wall port."}
          </p>
        ) : (
          <div className="row-list">
            {approved.map((wall) => {
              const wallBusy = isWallBusy(wall.id);
              const canOffer = firmware.available !== null && wall.version !== firmware.available.version;
              const isQueued = firmware.available !== null && wall.update === firmware.available.version;
              const link = linkLabel(wall);
              const dotClass =
                pairByNumber && wall.pairing === 'waiting'
                  ? 'amber'
                  : pairByNumber && wall.pairing === 'stalled'
                    ? 'red'
                    : wall.connected
                      ? 'green'
                      : 'red';
              return (
                <div key={wall.id} className="row-item" data-wall-id={wall.id}>
                  <div className="row-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <span className={`dot ${dotClass}`} />
                      <strong style={{ fontSize: 15 }}>{wall.name ?? wall.id}</strong>
                      {pairByNumber ? (
                        wall.pairing === 'waiting' ? (
                          <span className="badge amber" data-wall-pairing="waiting">
                            Waiting for the wall
                          </span>
                        ) : wall.pairing === 'stalled' ? (
                          <span className="badge error" data-wall-pairing="stalled">
                            Did not finish
                          </span>
                        ) : wall.secured && wall.pairing === null ? (
                          <>
                            <span className={`badge ${wall.connected ? 'ok' : ''}`}>
                              {wall.connected ? 'Connected' : 'Offline'}
                            </span>
                            <span
                              className="badge ok"
                              title="This wall proves who it is with its own key."
                              data-wall-pairing="paired"
                            >
                              Paired
                            </span>
                          </>
                        ) : (
                          <span className="badge" data-wall-pairing="no-key">
                            No key
                          </span>
                        )
                      ) : (
                        <>
                          <span className={`badge ${wall.connected ? 'ok' : ''}`}>
                            {wall.connected ? 'Connected' : 'Offline'}
                          </span>
                          <span
                            className={`badge ${link.tone}`}
                            title={link.title}
                            data-wall-link={link.text}
                          >
                            {link.text}
                          </span>
                        </>
                      )}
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
                        disabled={wallBusy}
                        onClick={() => void handleRename(wall)}
                      >
                        Rename
                      </button>
                      {!pairByNumber &&
                        wall.connected &&
                        wall.address !== null &&
                        wall.caps.includes('hmac') &&
                        !wall.secured &&
                        !wall.bound && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            title="The wall gets its key once you approve the address it connects from. Check that this is the address of your wall. To check it by the number on the wall instead, remove the wall and approve it again."
                            disabled={wallBusy}
                            onClick={() => void handleApprove(wall)}
                          >
                            Approve {wall.address}
                          </button>
                        )}
                      {canOffer && firmware.available && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={wallBusy}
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
                        disabled={wallBusy}
                        onClick={() => void handleRemove(wall)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {pairByNumber && wall.pairing === 'stalled' && (
                    <p className="field-desc">
                      Type the new number shown on the panel to pair it again, or remove this entry.
                    </p>
                  )}
                  {pairByNumber && wall.pairing === null && !wall.secured && (
                    <p className="field-desc">
                      Pair this wall by typing the six-digit number shown on its panel above.
                    </p>
                  )}
                  <div className="row-controls">
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-expanded={visibleLocationId === wall.id}
                      disabled={wallBusy}
                      onClick={() => setLocationId(visibleLocationId === wall.id ? null : wall.id)}
                    >
                      {wall.location ? 'Edit location' : 'Set location'}
                    </button>
                    <span className="field-desc mono">
                      {wall.location
                        ? `${wall.location.latitude.toFixed(5)}, ${wall.location.longitude.toFixed(5)}`
                        : 'No location set'}
                    </span>
                  </div>
                  {visibleLocationId === wall.id && (
                    <WallLocationForm
                      location={wall.location}
                      near={sharedCoordinates}
                      busy={wallBusy}
                      onSave={(location) => void handleSaveLocation(wall.id, location)}
                      onCancel={() => setLocationId(null)}
                      onOpenSharedPlace={onOpenSharedPlace}
                    />
                  )}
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
                    {wall.lowestHeap !== null && (
                      <div>
                        <span className="wall-stat-label">Lowest heap</span>
                        <span className="wall-stat-val">{formatBytes(wall.lowestHeap)}</span>
                      </div>
                    )}
                    {wall.largestBlock !== null && (
                      <div>
                        <span className="wall-stat-label">Largest block</span>
                        <span className="wall-stat-val">{formatBytes(wall.largestBlock)}</span>
                      </div>
                    )}
                    {wall.channel !== null && (
                      <div>
                        <span className="wall-stat-label">Wi-Fi channel</span>
                        <span className="wall-stat-val">{wall.channel}</span>
                      </div>
                    )}
                    {wall.rejoins !== null && (
                      <div>
                        <span className="wall-stat-label">Wi-Fi rejoins</span>
                        <span className="wall-stat-val">{wall.rejoins}</span>
                      </div>
                    )}
                    {wall.dropReason !== null && (
                      <div>
                        <span className="wall-stat-label">Last Wi-Fi drop</span>
                        <span className="wall-stat-val">{dropReasonLabel(wall.dropReason)}</span>
                      </div>
                    )}
                    {wall.uptime !== null && (
                      <div>
                        <span className="wall-stat-label">Uptime</span>
                        <span className="wall-stat-val">{formatUptime(wall.uptime)}</span>
                      </div>
                    )}
                    <div>
                      <span className="wall-stat-label">Frames sent</span>
                      <span className="wall-stat-val">{wall.pictures}</span>
                    </div>
                    {wall.cards !== null && (
                      <div>
                        <span className="wall-stat-label">Cards sent</span>
                        <span className="wall-stat-val">{wall.cards}</span>
                      </div>
                    )}
                    {wall.theme !== null && (
                      <div>
                        <span className="wall-stat-label">Theme</span>
                        <span className="wall-stat-val">
                          {wall.theme === 'stored' ? 'Kept on the wall' : 'Sent as pictures'}
                        </span>
                      </div>
                    )}
                    {wall.theme === 'stored' && wall.slowest !== null && (
                      <div>
                        <span className="wall-stat-label">Slowest theme picture</span>
                        <span className="wall-stat-val">{`${wall.slowest} ms`}</span>
                      </div>
                    )}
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
