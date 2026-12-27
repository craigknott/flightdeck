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
import { type WallCap, wallCaps, type WallHub, type WallReport } from './hub.ts';
import type { Pipe } from './link.ts';
import type { FirmwareOffer } from './wire.ts';

export interface WallServerOptions {
  readonly hub: WallHub;
  readonly firmware: FirmwareStore;
  readonly allowedHosts?: readonly string[];
}

const lingerMs = 2000;
const integerPattern = /^-?\d+$/;
const startsPattern = /^[0-9a-fA-F]{0,24}$/;
const filmsPattern = /^(?:[0-9a-f]{8}(?:,[0-9a-f]{8})?)?$/;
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

function sendFile(res: ServerResponse, bytes: Uint8Array): void {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(bytes.length),
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  res.end(bytes);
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

function parseCaps(raw: string | null): WallCap[] {
  const named = (raw ?? '').split(',');
  return wallCaps.filter((cap) => named.includes(cap));
}

function parseFilms(raw: string | null): string[] | undefined {
  if (raw === null || !filmsPattern.test(raw)) return undefined;
  return raw.split(',').filter(Boolean);
}

const hasSignature = (target: string): boolean => target.includes('&sig=');

const paramsOf = (target: string): URLSearchParams =>
  new URLSearchParams(target.slice(target.indexOf('?') + 1));

function reportOf(params: URLSearchParams): WallReport {
  return {
    signal: parseIntParam(params.get('rssi'), -200, 0),
    heap: parseIntParam(params.get('heap'), 0, 100_000_000),
    lowestHeap: parseIntParam(params.get('low'), 0, 100_000_000),
    largestBlock: parseIntParam(params.get('blk'), 0, 100_000_000),
    channel: parseIntParam(params.get('ch'), 1, 14),
    rejoins: parseIntParam(params.get('rc'), 0, 4_294_967_295),
    dropReason: parseIntParam(params.get('dr'), 0, 255),
    uptime: parseIntParam(params.get('up'), 0, 4_294_967_295),
    slowest: parseIntParam(params.get('slow'), 0, 60_000),
    films: parseFilms(params.get('film')),
  };
}

function reached(req: IncomingMessage): string {
  return `${normalizeAddress(req.socket.localAddress)}:${String(req.socket.localPort)}`;
}

function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  hub: WallHub,
  address: string,
  target: string,
): void {
  const parsedId = wallId.safeParse(paramsOf(target).get('id') ?? '');
  if (!parsedId.success) {
    reply(res, 400, 'invalid wall id');
    return;
  }
  const id = parsedId.data;
  const entry = hasSignature(target) ? hub.enter(id, target) : undefined;
  if (hasSignature(target) && !entry) {
    reply(res, 401, 'unauthorized');
    return;
  }
  const params = paramsOf(entry?.signed ?? target);
  const dialled = entry ? params.get('at') : null;
  if (dialled !== null && dialled !== reached(req)) {
    reply(res, 401, 'unauthorized');
    return;
  }
  const caps = parseCaps(params.get('caps'));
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
    finish: () => {
      if (res.destroyed) return;
      res.end();
      setTimeout(() => res.destroy(), lingerMs).unref();
    },
  };

  const films = parseFilms(params.get('film')) ?? [];
  const hello = { id, address, version, signal, heap, starts };
  const link = hub.connect(
    caps.length > 0 || entry ? { ...hello, caps, ...(entry ? { keys: entry.keys, films } : {}) } : hello,
    pipe,
  );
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

function onceStillThere(req: IncomingMessage, res: ServerResponse, open: () => void): void {
  setImmediate(() =>
    setImmediate(() => {
      if (req.destroyed || req.socket.destroyed || req.socket.readableEnded) {
        res.destroy();
        return;
      }
      try {
        open();
      } catch {
        if (res.headersSent || res.destroyed) res.destroy();
        else reply(res, 500, 'server error');
      }
    }),
  );
}

export function createWallServer(options: WallServerOptions): Server {
  return createServer((req, res) => {
    try {
      answer(req, res, options);
    } catch {
      if (res.headersSent || res.destroyed) res.destroy();
      else reply(res, 500, 'server error');
    }
  });
}

function answer(
  req: IncomingMessage,
  res: ServerResponse,
  { hub, firmware, allowedHosts }: WallServerOptions,
): void {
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

  const target = req.url ?? '/';

  if (url.pathname === '/challenge') {
    const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
    const nonce = parsedId.success ? hub.challenge(parsedId.data) : undefined;
    if (nonce === undefined) reply(res, 404, 'not found');
    else reply(res, 200, nonce);
    return;
  }

  if (url.pathname === '/alive') {
    const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
    if (!parsedId.success) {
      reply(res, 400, 'invalid wall id');
      return;
    }
    const id = parsedId.data;
    if (hasSignature(target) || hub.secures(id)) {
      const signed = hub.signedBy(id, target);
      if (signed === undefined) {
        reply(res, 401, 'unauthorized');
        return;
      }
      hub.report(id, reportOf(paramsOf(signed)));
      reply(res, 200, 'ok');
      return;
    }
    const matches = hub.list().some((wall) => wall.id === id && wall.address === address);
    if (matches) hub.report(id, reportOf(url.searchParams));
    reply(res, 200, 'ok');
    return;
  }

  if (url.pathname === '/button') {
    const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
    const signed = parsedId.success ? hub.signedBy(parsedId.data, target) : undefined;
    if (!parsedId.success || signed === undefined) {
      reply(res, 401, 'unauthorized');
      return;
    }
    const presses = paramsOf(signed).get('e');
    if (presses !== '1' && presses !== '2') {
      reply(res, 400, 'bad request');
      return;
    }
    hub.press(parsedId.data, presses === '1' ? 1 : 2);
    reply(res, 200, 'ok');
    return;
  }

  if (url.pathname === '/wall') {
    onceStillThere(req, res, () => handleStream(req, res, hub, address, target));
    return;
  }

  if (url.pathname === '/film') {
    const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
    const signed = parsedId.success ? hub.signedBy(parsedId.data, target) : undefined;
    if (!parsedId.success || signed === undefined) {
      reply(res, 401, 'unauthorized');
      return;
    }
    const body = hub.giveFilm(parsedId.data, paramsOf(signed).get('f') ?? '');
    if (body) sendFile(res, body);
    else reply(res, 404, 'not found');
    return;
  }

  if (url.pathname === '/firmware.bin') {
    let expected: FirmwareOffer | undefined;
    if (hasSignature(target)) {
      const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
      const signed = parsedId.success ? hub.signedBy(parsedId.data, target) : undefined;
      if (!parsedId.success || signed === undefined) {
        reply(res, 401, 'unauthorized');
        return;
      }
      expected = hub.signedFirmware(parsedId.data);
    } else expected = hub.expectedFirmware(address);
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
    sendFile(res, bundle.bytes);
    return;
  }

  reply(res, 404, 'not found');
}
