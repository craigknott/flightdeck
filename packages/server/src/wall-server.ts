import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { wallId } from './access.ts';
import type { FirmwareStore } from './firmware.ts';
import {
  hasCorsHeaders,
  hasProxyHeaders,
  isAllowedWallHost,
  isNamedHost,
  isPrivateIp,
  normalizeAddress,
} from './hosts.ts';
import { type WallCap, wallCaps, type WallHello, type WallHub, type WallReport } from './hub.ts';
import { lastWordMs, type PictureLink, type Pipe } from './link.ts';
import type { FirmwareOffer } from './wire.ts';

export interface WallServerOptions {
  readonly hub: WallHub;
  readonly firmware: FirmwareStore;
  readonly allowedHosts?: readonly string[];
  readonly unixSocket?: boolean;
}

interface Answer {
  readonly status: number;
  readonly text: string;
}

export { lastWordMs };
export const wallUpgrade = 'flightdeck-wall';
const lineMost = 512;
const lingerMs = 2000;
const ok: Answer = { status: 200, text: 'ok' };
const badRequest: Answer = { status: 400, text: 'bad request' };
const badId: Answer = { status: 400, text: 'invalid wall id' };
const unauthorized: Answer = { status: 401, text: 'unauthorized' };
const forbidden: Answer = { status: 403, text: 'forbidden' };
const notFound: Answer = { status: 404, text: 'not found' };
const busy: Answer = { status: 503, text: 'busy' };
const integerPattern = /^-?\d+$/;
const startsPattern = /^[0-9a-fA-F]{0,24}$/;
const filmPattern = /^[0-9a-f]{8}$/;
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

function remoteAddressOf(req: IncomingMessage, unixSocket?: boolean): string {
  if (unixSocket === true && req.socket.remoteAddress === undefined) return 'local';
  return normalizeAddress(req.socket.remoteAddress);
}

function helloOf(
  req: IncomingMessage,
  hub: WallHub,
  target: string,
  unixSocket?: boolean,
): WallHello | Answer {
  const parsedId = wallId.safeParse(paramsOf(target).get('id') ?? '');
  if (!parsedId.success) return badId;
  const id = parsedId.data;
  const entry = hasSignature(target) ? hub.enter(id, target) : undefined;
  if (hasSignature(target) && !entry) return unauthorized;
  const params = paramsOf(entry?.signed ?? target);
  const dialled = entry ? params.get('at') : null;
  if (dialled !== null && (unixSocket === true || dialled !== reached(req))) return unauthorized;
  const caps = parseCaps(params.get('caps'));
  const hello: WallHello = {
    id,
    address: remoteAddressOf(req, unixSocket),
    version: parseVersion(params.get('v')),
    signal: parseIntParam(params.get('rssi'), -200, 0),
    heap: parseIntParam(params.get('heap'), 0, 100_000_000),
    starts: parseStarts(params.get('starts')),
  };
  if (caps.length === 0 && !entry) return hello;
  const films = parseFilms(params.get('film')) ?? [];
  return { ...hello, caps, ...(entry ? { keys: entry.keys, films } : {}) };
}

function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  hub: WallHub,
  target: string,
  unixSocket?: boolean,
): void {
  const hello = helloOf(req, hub, target, unixSocket);
  if ('status' in hello) {
    reply(res, hello.status, hello.text);
    return;
  }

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
      if (res.destroyed || res.writableFinished) return;
      return new Promise<void>((resolveFinish) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          res.off('finish', done);
          res.off('error', done);
          resolveFinish();
        };
        const timer = setTimeout(() => {
          res.destroy();
          done();
        }, lastWordMs);
        timer.unref();
        res.once('close', () => {
          clearTimeout(timer);
          done();
        });
        res.once('finish', done);
        res.once('error', done);
        res.end();
      });
    },
  };

  const link = hub.connect(hello, pipe);
  if (!link) {
    reply(res, busy.status, busy.text);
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
    hub.gone(hello.id, link);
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

function hearSigned(hub: WallHub, id: string, target: string): Answer {
  const signed = hub.signedBy(id, target);
  if (signed === undefined) return unauthorized;
  const params = paramsOf(signed);
  if (signed.startsWith('/alive?')) {
    hub.report(id, reportOf(params));
    return ok;
  }
  if (signed.startsWith('/film?')) {
    const film = params.get('f') ?? '';
    const from = parseIntParam(params.get('from'), 0, 100_000_000);
    if (!filmPattern.test(film) || from === null) return badRequest;
    hub.sendPiece(id, film, from);
    return ok;
  }
  const presses = params.get('e');
  if (!signed.startsWith('/button?') || (presses !== '1' && presses !== '2')) return badRequest;
  hub.press(id, presses === '1' ? 1 : 2);
  return ok;
}

function hangUp(socket: Socket, { status, text }: Answer): void {
  const head = [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(text)}`,
    'Connection: close',
  ];
  socket.end(`${head.join('\r\n')}\r\n\r\n${text}`);
  setTimeout(() => socket.destroy(), lingerMs).unref();
}

function handleUpgrade(
  req: IncomingMessage,
  head: Buffer,
  server: Server,
  { hub, allowedHosts, unixSocket }: WallServerOptions,
): void {
  const { socket } = req;
  const target = req.url ?? '/';
  const hasBody = 'content-length' in req.headers || 'transfer-encoding' in req.headers;
  const wrong = target.startsWith('/wall?') ? (hasBody ? badRequest : undefined) : notFound;
  const refused = refusalOf(req, hub, allowedHosts, unixSocket) ?? wrong;
  if (refused) {
    hangUp(socket, refused);
    return;
  }

  let id = '';
  let link: PictureLink | undefined;
  let isEnding = false;
  let pending = head.toString('latin1');
  const take = (text: string) => {
    if (isEnding) return;
    pending += text;
    for (let end = pending.indexOf('\n'); link && end >= 0; end = pending.indexOf('\n')) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (hearSigned(hub, id, line) !== ok) {
        socket.destroy();
        return;
      }
    }
    if (pending.length > lineMost) socket.destroy();
  };
  const guarded = (step: () => void) => {
    try {
      step();
    } catch {
      socket.destroy();
    }
  };
  socket.on('data', (chunk: Buffer) => guarded(() => take(chunk.toString('latin1'))));
  socket.on('end', () => {
    if (!isEnding) socket.destroy();
  });

  const open = () => {
    if (!server.listening) socket.destroy();
    if (socket.destroyed) return;
    const hello = helloOf(req, hub, target, unixSocket);
    if ('status' in hello) {
      hangUp(socket, hello);
      return;
    }
    let isOpen = false;
    const write = (data: Uint8Array): boolean => {
      if (socket.destroyed || socket.writableEnded) return false;
      if (!isOpen) {
        socket.write(
          `HTTP/1.1 101 ${STATUS_CODES[101]}\r\nConnection: Upgrade\r\nUpgrade: ${wallUpgrade}\r\n\r\n`,
        );
      }
      isOpen = true;
      return socket.write(data);
    };
    socket.setNoDelay(true);
    socket.setTimeout(0);
    const made = hub.connect(hello, {
      write,
      close: () => socket.destroy(),
      finish: () => {
        isEnding = true;
        if (socket.destroyed || socket.writableFinished) return;
        return new Promise<void>((resolveFinish) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            socket.off('finish', done);
            socket.off('error', done);
            resolveFinish();
          };
          const timer = setTimeout(() => {
            socket.destroy();
            done();
          }, lastWordMs);
          timer.unref();
          socket.once('close', () => {
            clearTimeout(timer);
            done();
          });
          socket.once('finish', done);
          socket.once('error', done);
          socket.end();
        });
      },
    });
    if (!made) {
      hangUp(socket, busy);
      return;
    }
    id = hello.id;
    link = made;
    socket.on('drain', () => made.drained());
    socket.on('close', () => hub.gone(id, made));
    if (socket.destroyed) hub.gone(id, made);
    take('');
  };
  setImmediate(() => setImmediate(() => guarded(open)));
}

export function createWallServer(options: WallServerOptions): Server {
  const server = createServer(
    { shouldUpgradeCallback: (req) => req.headers.upgrade === wallUpgrade },
    (req, res) => {
      try {
        answer(req, res, options);
      } catch {
        if (res.headersSent || res.destroyed) res.destroy();
        else reply(res, 500, 'server error');
      }
    },
  );
  const upgraded = new Set<Duplex>();
  const closeOthers = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    closeOthers();
    for (const socket of upgraded) socket.destroy();
  };
  server.on('upgrade', (req, socket, head) => {
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    socket.on('error', () => socket.destroy());
    try {
      handleUpgrade(req, head, server, options);
    } catch {
      socket.destroy();
    }
  });
  return server;
}

function refusalOf(
  req: IncomingMessage,
  hub: WallHub,
  allowedHosts?: readonly string[],
  unixSocket?: boolean,
): Answer | undefined {
  if (req.method !== 'GET') return { status: 405, text: 'method not allowed' };
  if (
    !(unixSocket === true && req.socket.remoteAddress === undefined) &&
    !isPrivateIp(req.socket.remoteAddress)
  ) {
    return forbidden;
  }
  if (hasProxyHeaders(req.headers) || hasCorsHeaders(req.headers)) return forbidden;
  const isKnown = hub.pairsByNumber ? isNamedHost : isAllowedWallHost;
  return isKnown(req.headers.host, allowedHosts) ? undefined : forbidden;
}

function answer(
  req: IncomingMessage,
  res: ServerResponse,
  { hub, firmware, allowedHosts, unixSocket }: WallServerOptions,
): void {
  res.useChunkedEncodingByDefault = false;
  const refused = refusalOf(req, hub, allowedHosts, unixSocket);
  if (refused) {
    reply(res, refused.status, refused.text, refused.status === 405 ? { Allow: 'GET' } : {});
    return;
  }
  const address = remoteAddressOf(req, unixSocket);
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
      const { status, text } = hearSigned(hub, id, target);
      reply(res, status, text);
      return;
    }
    const matches = hub.list().some((wall) => wall.id === id && wall.address === address);
    if (matches) hub.report(id, reportOf(url.searchParams));
    reply(res, 200, 'ok');
    return;
  }

  if (url.pathname === '/button') {
    const parsedId = wallId.safeParse(url.searchParams.get('id') ?? '');
    const { status, text } = parsedId.success ? hearSigned(hub, parsedId.data, target) : unauthorized;
    reply(res, status, text);
    return;
  }

  if (url.pathname === '/wall') {
    onceStillThere(req, res, () => handleStream(req, res, hub, target, unixSocket));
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
