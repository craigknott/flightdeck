import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { Coordinates, PlaceSettings } from '../types.ts';

const LocationMap = lazy(() =>
  import('./LocationMap.tsx').catch(() => ({
    default: () => (
      <p className="field-error" role="status">
        The map could not load. Enter coordinates or reload to try the map again.
      </p>
    ),
  })),
);

export type LocationDraft = Pick<PlaceSettings, 'latitude' | 'longitude'>;

export const emptyLocation: LocationDraft = { latitude: null, longitude: null };

export function coordinatesOf({ latitude, longitude }: LocationDraft): Coordinates | null {
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return null;
  }
  return { latitude, longitude };
}

export function hasPartialLocation({ latitude, longitude }: LocationDraft): boolean {
  return (latitude === null) !== (longitude === null);
}

export function LocationPicker({
  value,
  near,
  onChange,
  disabled = false,
}: {
  readonly value: LocationDraft;
  readonly near?: Coordinates | null;
  readonly onChange: (value: LocationDraft) => void;
  readonly disabled?: boolean;
}) {
  const [showMap, setShowMap] = useState(false);
  const [mapFocus, setMapFocus] = useState<Coordinates | null>(null);
  const [locating, setLocating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const request = useRef(0);

  useEffect(() => {
    if (disabled) {
      request.current += 1;
      setLocating(false);
    }
  }, [disabled]);

  useEffect(() => {
    return () => {
      request.current += 1;
    };
  }, []);

  const cancelLocationRequest = () => {
    request.current += 1;
    setLocating(false);
    setMapFocus(null);
  };

  const change = (next: LocationDraft) => {
    cancelLocationRequest();
    setMessage(null);
    onChange(next);
  };

  const locate = () => {
    if (!window.isSecureContext) {
      setMessage('Current location requires HTTPS or localhost. You can still use the map or coordinates.');
      return;
    }
    if (!navigator.geolocation) {
      setMessage('This browser cannot provide your location. Use the map or enter coordinates.');
      return;
    }
    const started = ++request.current;
    setLocating(true);
    setMessage(null);
    navigator.geolocation.getCurrentPosition(
      ({ coords: { latitude, longitude } }) => {
        if (request.current !== started) return;
        setLocating(false);
        setMapFocus({ latitude, longitude });
        onChange({ latitude, longitude });
      },
      ({ code }) => {
        if (request.current !== started) return;
        setLocating(false);
        setMessage(
          code === 1
            ? 'Location access was denied. Allow it in your browser or use the map.'
            : 'Could not find your location. Try again or use the map.',
        );
      },
      { enableHighAccuracy: true, timeout: 12_000 },
    );
  };

  return (
    <div className="location-picker">
      <div className="row-controls">
        <button
          type="button"
          className="btn"
          aria-busy={locating}
          disabled={disabled || locating}
          onClick={locate}
        >
          Use current location
        </button>
        <button
          type="button"
          className="btn"
          aria-expanded={showMap}
          disabled={disabled}
          onClick={() => setShowMap(!showMap)}
        >
          {showMap ? 'Hide map' : 'Choose on map'}
        </button>
        <button
          type="button"
          className="btn"
          disabled={disabled || (value.latitude === null && value.longitude === null)}
          onClick={() => change(emptyLocation)}
        >
          Clear coordinates
        </button>
      </div>
      {!showMap && <p className="field-desc">The map loads tiles from OpenStreetMap.</p>}
      {showMap && (
        <Suspense fallback={<p className="field-desc">Loading map…</p>}>
          <LocationMap
            position={coordinatesOf(value)}
            near={near ?? null}
            focus={mapFocus}
            disabled={disabled}
            onMapPress={cancelLocationRequest}
            onPick={change}
          />
        </Suspense>
      )}
      {locating && (
        <p className="field-desc" role="status">
          Finding location…
        </p>
      )}
      {message && (
        <p className="field-error" role="status">
          {message}
        </p>
      )}
      <div className="field-grid">
        {(['latitude', 'longitude'] as const).map((axis) => {
          const label = axis === 'latitude' ? 'Latitude' : 'Longitude';
          const limit = axis === 'latitude' ? 90 : 180;
          return (
            <label className="field" key={axis}>
              <span className="field-label">{label}</span>
              <input
                className="input mono"
                type="number"
                min={-limit}
                max={limit}
                step="any"
                placeholder="Optional"
                disabled={disabled}
                value={value[axis] ?? ''}
                onChange={(event) => {
                  const raw = event.target.value;
                  change({ ...value, [axis]: raw === '' ? null : Number(raw) });
                }}
              />
            </label>
          );
        })}
      </div>
      {hasPartialLocation(value) && <p className="field-error">Enter both latitude and longitude.</p>}
    </div>
  );
}
