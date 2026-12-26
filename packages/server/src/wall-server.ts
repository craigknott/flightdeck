import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { wallId } from './access.ts';
import type { FirmwareStore } from './firmware.ts';
import {
  hasCorsHeaders,
  hasProxyHeaders,
  isAllowedWallHost,
  isPrivateIp,
  normalizeAddress,
} from './hosts.ts';
import type { WallHub } from './hub.ts';
import type { Pipe } from './link.ts';

export interface WallServerOptions {
  readonly hub: WallHub;
  readonly firmware: FirmwareStore;
  readonly allowedHosts?: readonly string[];
}

const integerPattern = /^-?\d+$/;
const startsPattern = /^[0-9a-fA-F]{0,24}$/;
const versionPattern = /^[0-9A-Za-z._-]{1,32}$/;

function reply(
  res: ServerResponse,
  status: number,
  body: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  res.useChunkedEncodingByDefault = false;
  const payload = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store',
    Connection: 'close',
    ...extraHeaders,
  });
  res.end(payload);
}

function parseIntParam(raw: string | null, min: number, max: number): number | null {
  if (raw === null || !integerPattern.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function parseVersion(raw: string | null): string {
  const trimmed = raw?.trim() ?? '';
  return versionPattern.test(trimmed) ? trimmed : 'unknown';
}

function parseStarts(raw: string | null): string {
  const trimmed = raw?.trim() ?? '';
  return startsPattern.test(trimmed) ? trimmed.toLowerCase() : '';
}

function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  hub: WallHub,
  address: string,
  params: URLSearchParams,
): void {
  const parsedId = wallId.safeParse(params.get('id') ?? '');
  if (!parsedId.success) {
    reply(res, 400, 'invalid wall id');
    return;
  }
  const id = parsedId.data;
  const version = parseVersion(params.get('v'));
  const signal = parseIntParam(params.get('rssi'), -200, 0);
  const heap = parseIntParam(params.get('heap'), 0, 100_000_000);
  const starts = parseStarts(params.get('starts'));

  let headersSent = false;
  const open = () => {
    if (headersSent || res.destroyed || res.writableEnded) return;
    headersSent = true;
    res.useChunkedEncodingByDefault = false;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
  };
  const pipe: Pipe = {
    write: (data) => {
      if (res.destroyed || res.writableEnded) return false;
      open();
      try {
        return res.write(data);
      } catch {
        return false;
      }
    },
    close: () => {
      if (!res.destroyed) res.destroy();
    },
  };

  const link = hub.connect({ id, address, version, signal, heap, starts }, pipe);
  if (!link) {
    reply(res, 503, 'busy');
    return;
  }
  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  if (!headersSent && !res.destroyed) {
    open();
    res.flushHeaders();
  }
  let closed = false;
  const gone = () => {
    if (closed) return;
    closed = true;
    hub.gone(id, link);
  };
  res.on('drain', () => link.drained());
  req.on('close', gone);
  res.on('close', gone);
  res.on('error', gone);
}

export function createWallServer({ hub, firmware, allowedHosts }: WallServerOptions): Server {
  return createServer((req, res) => {
    res.useChunkedEncodingByDefault = false;
    if (req.method !== 'GET') {
      reply(res, 405, 'method not allowed', { Allow: 'GET' });
      return;
    }
    const address = normalizeAddress(req.socket.remoteAddress);
    if (!isPrivateIp(address)) {
      reply(res, 403, 'forbidden');
      return;
    }
    if (hasProxyHeaders(req.headers) || hasCorsHeaders(req.headers)) {
      reply(res, 403, 'forbidden');
      return;
    }
    if (!isAllowedWallHost(req.headers.host, allowedHosts)) {
      reply(res, 403, 'forbidden');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://wall.local');
    } catch {
      reply(res, 400, 'bad request');
      return;
    }

    if (url.pathname === '/healthz') {
      reply(res, 200, 'ok');
      return;
    }

    if (url.pathname === '/alive') {
      const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
      if (!parsedId.success) {
        reply(res, 400, 'invalid wall id');
        return;
      }
      const id = parsedId.data;
      const matches = hub.list().some((wall) => wall.id === id && wall.address === address);
      if (matches) {
        hub.report(id, {
          signal: parseIntParam(url.searchParams.get('rssi'), -200, 0),
          heap: parseIntParam(url.searchParams.get('heap'), 0, 100_000_000),
          lowestHeap: parseIntParam(url.searchParams.get('low'), 0, 100_000_000),
        });
      }
      reply(res, 200, 'ok');
      return;
    }

    if (url.pathname === '/wall') {
      handleStream(req, res, hub, address, url.searchParams);
      return;
    }

    if (url.pathname === '/firmware.bin') {
      const expected = hub.expectedFirmware(address);
      if (!expected) {
        reply(res, 403, 'forbidden');
        return;
      }
      const bundle = firmware.read();
      if (!bundle) {
        reply(res, 404, 'not found');
        return;
      }
      if (
        bundle.offer.version !== expected.version ||
        bundle.offer.sha256 !== expected.sha256 ||
        bundle.offer.size !== expected.size
      ) {
        reply(res, 409, 'firmware changed');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bundle.bytes.length),
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(bundle.bytes);
      return;
    }

    reply(res, 404, 'not found');
  });
}
