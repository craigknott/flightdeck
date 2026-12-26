import { useEffect, useRef, useState } from 'react';
import type { LiveSocket } from '../api.ts';
import type { LiveConnection } from '../types.ts';

const cols = 128;
const rows = 64;
const cell = 5;
const outWidth = cols * cell;
const outHeight = rows * cell;
const frameBytes = cols * rows * 2;
const floorR = 13;
const floorG = 14;
const floorB = 18;

const diodeMask = (() => {
  const weights = new Float32Array(cell * cell);
  const center = (cell - 1) / 2;
  const radius = cell * 0.44;
  for (let py = 0; py < cell; py += 1) {
    for (let px = 0; px < cell; px += 1) {
      const dist = Math.hypot(px - center, py - center);
      if (dist <= radius) {
        const edge = Math.max(0, 1 - (dist / radius) * 0.25);
        weights[py * cell + px] = Math.min(1, edge);
      } else if (dist <= radius + 0.55) {
        weights[py * cell + px] = Math.max(0, 1 - (dist - radius) / 0.55) * 0.55;
      } else {
        weights[py * cell + px] = 0;
      }
    }
  }
  return weights;
})();

function renderFrame(target: Uint8ClampedArray, frame: Uint8Array | null, ledMode: boolean): void {
  const hasFrame = frame !== null && frame.byteLength === frameBytes;
  const view = hasFrame ? new DataView(frame.buffer, frame.byteOffset, frame.byteLength) : null;

  if (!ledMode) {
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const idx = (y * cols + x) * 2;
        const pixel = view ? view.getUint16(idx, true) : 0;
        const r5 = (pixel >> 11) & 0x1f;
        const g6 = (pixel >> 5) & 0x3f;
        const b5 = pixel & 0x1f;
        const r = pixel === 0 ? floorR : (r5 * 255 + 15) / 31;
        const g = pixel === 0 ? floorG : (g6 * 255 + 31) / 63;
        const b = pixel === 0 ? floorB : (b5 * 255 + 15) / 31;
        for (let py = 0; py < cell; py += 1) {
          let offset = ((y * cell + py) * outWidth + x * cell) * 4;
          for (let px = 0; px < cell; px += 1) {
            target[offset] = r;
            target[offset + 1] = g;
            target[offset + 2] = b;
            target[offset + 3] = 255;
            offset += 4;
          }
        }
      }
    }
    return;
  }

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const idx = (y * cols + x) * 2;
      const pixel = view ? view.getUint16(idx, true) : 0;
      const r5 = (pixel >> 11) & 0x1f;
      const g6 = (pixel >> 5) & 0x3f;
      const b5 = pixel & 0x1f;
      const lit = pixel !== 0;
      const rr = lit ? (r5 * 255 + 15) / 31 : 22;
      const gg = lit ? (g6 * 255 + 31) / 63 : 24;
      const bb = lit ? (b5 * 255 + 15) / 31 : 30;
      for (let py = 0; py < cell; py += 1) {
        let offset = ((y * cell + py) * outWidth + x * cell) * 4;
        for (let px = 0; px < cell; px += 1) {
          const w = diodeMask[py * cell + px] ?? 0;
          if (w === 0) {
            target[offset] = 5;
            target[offset + 1] = 6;
            target[offset + 2] = 9;
          } else {
            target[offset] = floorR + (rr - floorR) * w;
            target[offset + 1] = floorG + (gg - floorG) * w;
            target[offset + 2] = floorB + (bb - floorB) * w;
          }
          target[offset + 3] = 255;
          offset += 4;
        }
      }
    }
  }
}

export interface LedMatrixProps {
  readonly socket: LiveSocket | null;
  readonly connection: LiveConnection;
  readonly powerOn: boolean;
}

export function LedMatrix({ socket, connection, powerOn }: LedMatrixProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<ImageData | null>(null);
  const [ledMode, setLedMode] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!imageRef.current) {
      imageRef.current = ctx.createImageData(outWidth, outHeight);
    }
    const image = imageRef.current;
    const paint = (frame: Uint8Array | null) => {
      renderFrame(image.data, frame, ledMode);
      ctx.putImageData(image, 0, 0);
    };
    paint(socket?.lastFrame ?? null);
    if (!socket) return;
    return socket.subscribeFrame((frame) => {
      paint(frame);
    });
  }, [socket, ledMode]);

  const statusLabel =
    connection === 'live'
      ? 'Live'
      : connection === 'reconnecting'
        ? 'Reconnecting'
        : connection === 'closed'
          ? 'Disconnected'
          : 'Connecting';
  const dotClass = connection === 'live' ? 'green' : connection === 'closed' ? 'red' : 'amber';

  return (
    <div className="bezel">
      <div className="bezel-screen">
        <canvas
          ref={canvasRef}
          width={outWidth}
          height={outHeight}
          className="led-canvas"
          aria-label="Live FlightWall LED preview"
          data-connection={connection}
        />
      </div>
      <div className="bezel-footer">
        <span className="bezel-status">
          <span className={`dot ${dotClass}`} />
          <span>{statusLabel}</span>
          {!powerOn && <span className="badge amber">Panel off</span>}
        </span>
        <span className="bezel-meta">
          <span className="mono">128×64</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setLedMode((prev) => !prev)}>
            {ledMode ? 'LED view' : 'Pixel view'}
          </button>
        </span>
      </div>
    </div>
  );
}
