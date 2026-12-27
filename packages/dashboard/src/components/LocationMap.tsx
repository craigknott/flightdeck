import { circleMarker, map, tileLayer, type CircleMarker, type LatLng, type Map } from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import type { Coordinates } from '../types.ts';

const detailZoom = 15;

function centerOn(view: Map, { latitude, longitude }: Coordinates): void {
  view.setView([latitude, longitude], Math.max(detailZoom, view.getZoom()), { animate: false });
}

function mapCoordinates({ lat, lng }: LatLng): Coordinates {
  return { latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)) };
}

export default function LocationMap({
  position,
  near,
  focus,
  disabled,
  onMapPress,
  onPick,
}: {
  readonly position: Coordinates | null;
  readonly near: Coordinates | null;
  readonly focus: Coordinates | null;
  readonly disabled: boolean;
  readonly onMapPress: () => void;
  readonly onPick: (coordinates: Coordinates) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ map: Map; marker: CircleMarker } | null>(null);
  const initialView = useRef({ center: position ?? near, zoom: position ? detailZoom : near ? 11 : 2 });
  const [tileError, setTileError] = useState(false);

  useEffect(() => {
    if (!container.current) return;
    const { center, zoom } = initialView.current;
    const view = map(container.current, { scrollWheelZoom: false, worldCopyJump: true }).setView(
      center ? [center.latitude, center.longitude] : [20, 0],
      zoom,
    );
    view.attributionControl.setPrefix(false);
    const marker = circleMarker([0, 0], {
      color: '#17212b',
      fillColor: '#f7c85b',
      fillOpacity: 1,
      weight: 3,
      radius: 8,
      interactive: false,
    });
    instance.current = { map: view, marker };
    tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      referrerPolicy: 'origin',
      attribution:
        '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
    })
      .on('loading', () => setTileError(false))
      .on('tileerror', () => setTileError(true))
      .addTo(view);
    return () => {
      view.remove();
      instance.current = null;
    };
  }, []);

  useEffect(() => {
    const view = instance.current?.map;
    if (!view || disabled) return;
    const pick = ({ latlng }: { readonly latlng: LatLng }) => onPick(mapCoordinates(latlng.wrap()));
    view.on('click', pick);
    return () => void view.off('click', pick);
  }, [disabled, onPick]);

  useEffect(() => {
    if (!instance.current) return;
    const { map: view, marker } = instance.current;
    if (!position) {
      marker.remove();
      return;
    }
    marker.setLatLng([position.latitude, position.longitude]).addTo(view);
  }, [position]);

  useEffect(() => {
    const view = instance.current?.map;
    if (view && focus) centerOn(view, focus);
  }, [focus]);

  return (
    <div className="location-map-wrap" onPointerDown={onMapPress}>
      <p className="field-desc">Pan and zoom, then tap to set the pin. Map tiles load from OpenStreetMap.</p>
      <div className="location-map-frame">
        <div ref={container} className="location-map" role="region" aria-label="Location map" />
        <span className="location-map-center" aria-hidden="true" />
      </div>
      {tileError && (
        <p className="field-error" role="status">
          Some map tiles could not load. You can still use current location or enter coordinates.
        </p>
      )}
      <div className="row-controls">
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled}
          onClick={() => {
            const view = instance.current?.map;
            if (view) onPick(mapCoordinates(view.getCenter().wrap()));
          }}
        >
          Use map center
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled || !position}
          onClick={() => {
            const view = instance.current?.map;
            if (view && position) centerOn(view, position);
          }}
        >
          Center on pin
        </button>
      </div>
    </div>
  );
}
