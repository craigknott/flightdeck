import * as net from 'node:net';
import {
  destroySocket,
  endSocket,
  flattenCloseErrors,
  hasSocketCloseFailed,
  hasSocketDestroyFailed,
  socketCloseFailure,
} from './sockets.ts';
import type { Lookup } from './types.ts';

export interface RouterOptions {
  readonly domain: string;
  readonly frontDoor: { readonly name: string; readonly port: number };
  readonly lookup: Lookup;
  readonly headTimeoutMs?: number;
  readonly maxHeadBytes?: number;
  readonly flushMs?: number;
  readonly lingerMs?: number;
  readonly maxConnections?: number;
  readonly maxUndecided?: number;
  readonly maxFrontDoor?: number;
  readonly maxPerHome?: number;
  readonly upstreamHost?: string;
}

const DEFAULT_HEAD_TIMEOUT_MS = 5000;
const DEFAULT_MAX_HEAD_BYTES = 4096;
const DEFAULT_FLUSH_MS = 30_000;
const DEFAULT_LINGER_MS = 2000;
const DEFAULT_MAX_CONNECTIONS = 4096;
const DEFAULT_MAX_FRONT_DOOR = 1024;
const DEFAULT_MAX_PER_HOME = 256;
const CLIENT_KEEP_ALIVE_MS = 60_000;
const MAX_LINGER_BYTES = 16_384;
const LONGEST_TIMER_MS = 2_147_483_647;
const DEFAULT_UPSTREAM_HOST = '127.0.0.1';
export const defaultRouterCloseTimeoutMs = 2_000;

interface ShareState {
  undecided: number;
  frontDoor: number;
  readonly perHome: Map<string, number>;
  readonly maxUndecided: number;
  readonly maxFrontDoor: number;
  readonly maxPerHome: number;
}

type ShareBucket =
  | { readonly kind: 'none' }
  | { readonly kind: 'undecided' }
  | { readonly kind: 'frontDoor' }
  | { readonly kind: 'home'; readonly name: string };

type TargetShare =
  | { readonly kind: 'frontDoor' }
  | { readonly kind: 'home'; readonly name: string }
  | { readonly kind: 'untargeted' };

interface DestroyAttempt {
  readonly waits: readonly Promise<void>[];
  readonly errors: readonly unknown[];
}

interface TrackedConnection {
  readonly closeTracked: () => DestroyAttempt;
}

const activeConnectionsByRouter = new WeakMap<net.Server, Set<TrackedConnection>>();
const recordedFailuresByRouter = new WeakMap<net.Server, Set<Error>>();

const WALL_PATHS = new Set([
  '/wall',
  '/challenge',
  '/healthz',
  '/alive',
  '/button',
  '/film',
  '/firmware.bin',
]);

const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const LABEL_PATTERN = /^[a-z0-9]{1,63}$/;
const PORT_SUFFIX_PATTERN = /:\d+$/;
const OWS_TRIM_PATTERN = /^[ \t]+|[ \t]+$/g;

function buildReply(status: number, reason: string, body: string): Buffer {
  const length = Buffer.byteLength(body, 'utf8');
  return Buffer.from(
    `HTTP/1.0 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`,
    'utf8',
  );
}

const REPLY_400 = buildReply(400, 'Bad Request', 'bad request');
const REPLY_404 = buildReply(404, 'Not Found', 'not found');
const REPLY_503 = buildReply(503, 'Service Unavailable', 'service unavailable');

function normalizeConfiguredName(raw: string): string {
  const trimmed = raw.replace(OWS_TRIM_PATTERN, '').toLowerCase();
  return trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
}

function normalizeHostValue(raw: string): string {
  const withoutPort = raw.replace(OWS_TRIM_PATTERN, '').toLowerCase().replace(PORT_SUFFIX_PATTERN, '');
  return withoutPort.endsWith('.') ? withoutPort.slice(0, -1) : withoutPort;
}

function isValidTarget(target: string): boolean {
  if (!target.startsWith('/')) return false;
  for (let i = 0; i < target.length; i += 1) {
    const code = target.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function hasInvalidHeaderChars(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

type ParsedHead =
  { readonly ok: true; readonly host: string; readonly path: string } | { readonly ok: false };

function parseHead(headBytes: Buffer): ParsedHead {
  const lines = headBytes.toString('latin1').split('\r\n');
  const requestLine = lines[0];
  if (requestLine === undefined || hasInvalidHeaderChars(requestLine)) {
    return { ok: false };
  }
  const parts = requestLine.split(' ');
  if (parts.length !== 3) {
    return { ok: false };
  }
  const [method, target, version] = parts;
  if (
    method === undefined ||
    target === undefined ||
    version === undefined ||
    !TOKEN_PATTERN.test(method) ||
    !isValidTarget(target) ||
    (version !== 'HTTP/1.0' && version !== 'HTTP/1.1')
  ) {
    return { ok: false };
  }

  let hostValue: string | undefined;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || line.length === 0) {
      return { ok: false };
    }
    if (line.startsWith(' ') || line.startsWith('\t') || hasInvalidHeaderChars(line)) {
      return { ok: false };
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      return { ok: false };
    }
    const name = line.slice(0, colon);
    if (!TOKEN_PATTERN.test(name)) {
      return { ok: false };
    }
    if (name.toLowerCase() === 'host') {
      if (hostValue !== undefined) {
        return { ok: false };
      }
      hostValue = line.slice(colon + 1);
    }
  }

  if (hostValue === undefined) {
    return { ok: false };
  }

  const queryIndex = target.indexOf('?');
  const path = queryIndex >= 0 ? target.slice(0, queryIndex) : target;
  return { ok: true, host: normalizeHostValue(hostValue), path };
}

type Resolution =
  | { readonly kind: 'forward'; readonly port: number; readonly share: TargetShare }
  | { readonly kind: 'reply'; readonly payload: Buffer; readonly share: TargetShare }
  | { readonly kind: 'refuse' };

function resolveTarget(
  host: string,
  path: string,
  domainSuffix: string,
  frontDoorName: string,
  frontDoorPort: number,
  lookup: Lookup,
  shares: ShareState,
): Resolution {
  if (frontDoorName.length > 0 && host === frontDoorName) {
    if (shares.frontDoor >= shares.maxFrontDoor) {
      return { kind: 'refuse' };
    }
    return { kind: 'forward', port: frontDoorPort, share: { kind: 'frontDoor' } };
  }
  if (domainSuffix.length <= 1 || !host.endsWith(domainSuffix)) {
    return { kind: 'reply', payload: REPLY_404, share: { kind: 'untargeted' } };
  }
  const label = host.slice(0, host.length - domainSuffix.length);
  if (!LABEL_PATTERN.test(label)) {
    return { kind: 'reply', payload: REPLY_404, share: { kind: 'untargeted' } };
  }
  if ((shares.perHome.get(label) ?? 0) >= shares.maxPerHome) {
    return { kind: 'refuse' };
  }
  let route;
  try {
    route = lookup(label);
  } catch {
    return { kind: 'reply', payload: REPLY_503, share: { kind: 'untargeted' } };
  }
  switch (route.state) {
    case 'unknown':
      return { kind: 'reply', payload: REPLY_404, share: { kind: 'untargeted' } };
    case 'starting':
    case 'stopped':
      return { kind: 'reply', payload: REPLY_503, share: { kind: 'home', name: label } };
    case 'running':
      return {
        kind: 'forward',
        port: WALL_PATHS.has(path) ? route.ports.wall : route.ports.dashboard,
        share: { kind: 'home', name: label },
      };
  }
}

function handleConnection(
  client: net.Socket,
  domainSuffix: string,
  frontDoorName: string,
  frontDoorPort: number,
  lookup: Lookup,
  headTimeoutMs: number,
  maxHeadBytes: number,
  flushMs: number,
  lingerMs: number,
  upstreamHost: string,
  shares: ShareState,
  trackedConnections: Set<TrackedConnection>,
  recordFailure: (err: Error | undefined) => void,
): void {
  shares.undecided += 1;
  let bucket: ShareBucket = { kind: 'undecided' };
  const releaseBucket = () => {
    if (bucket.kind === 'none') return;
    if (bucket.kind === 'undecided') {
      shares.undecided -= 1;
    } else if (bucket.kind === 'frontDoor') {
      shares.frontDoor -= 1;
    } else {
      const next = (shares.perHome.get(bucket.name) ?? 1) - 1;
      if (next <= 0) {
        shares.perHome.delete(bucket.name);
      } else {
        shares.perHome.set(bucket.name, next);
      }
    }
    bucket = { kind: 'none' };
  };
  const moveBucket = (share: TargetShare) => {
    if (share.kind === 'untargeted') return;
    releaseBucket();
    if (share.kind === 'frontDoor') {
      shares.frontDoor += 1;
      bucket = { kind: 'frontDoor' };
    } else {
      shares.perHome.set(share.name, (shares.perHome.get(share.name) ?? 0) + 1);
      bucket = { kind: 'home', name: share.name };
    }
  };
  client.once('close', releaseBucket);

  client.setNoDelay(true);
  client.setKeepAlive(true, CLIENT_KEEP_ALIVE_MS);

  let phase: 'head' | 'connecting' | 'proxying' | 'done' = 'head';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let matched = 0;
  let clientEnded = false;
  let clientFailed = false;
  let lingering = false;
  let lingerBytes = 0;
  let upstream: net.Socket | undefined;
  let upstreamEnded = false;
  let upstreamFailed = false;
  let onClientData: ((piece: Buffer) => void) | undefined;

  let headTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    headTimer = undefined;
    if (phase !== 'head') return;
    phase = 'done';
    chunks.length = 0;
    recordFailure(destroySocket(client));
  }, headTimeoutMs);

  let lingerTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHeadTimer = () => {
    if (headTimer !== undefined) {
      clearTimeout(headTimer);
      headTimer = undefined;
    }
  };

  const clearLingerTimer = () => {
    if (lingerTimer !== undefined) {
      clearTimeout(lingerTimer);
      lingerTimer = undefined;
    }
  };

  const clearTimers = () => {
    clearHeadTimer();
    clearLingerTimer();
  };

  let clientClosed = false;
  let clientFailureReported = false;
  let resolveClientClosed!: () => void;
  const clientClosedPromise = new Promise<void>((resolve) => {
    resolveClientClosed = resolve;
  });
  let upstreamClosed = true;
  let upstreamFailureReported = false;
  let upstreamClosedPromise: Promise<void> | undefined;

  const trackedEntry: TrackedConnection = {
    closeTracked: () => {
      clearTimers();
      const waits: Promise<void>[] = [];
      const errors: unknown[] = [];
      const destroyEndpoint = (
        socket: net.Socket | undefined,
        isClosed: boolean,
        closedPromise: Promise<void> | undefined,
        alreadyReported: boolean,
      ): boolean => {
        if (socket === undefined || isClosed) {
          return alreadyReported;
        }
        const priorCloseErr = socketCloseFailure(socket);
        if (priorCloseErr !== undefined && !alreadyReported) {
          errors.push(priorCloseErr);
          alreadyReported = true;
        }
        if (hasSocketDestroyFailed(socket)) {
          return true;
        }
        if (!socket.destroyed) {
          const err = destroySocket(socket);
          if (err !== undefined) {
            recordFailure(err);
            if (!alreadyReported) {
              errors.push(err);
            }
            return true;
          }
        }
        if (closedPromise !== undefined) {
          waits.push(closedPromise);
        }
        return alreadyReported;
      };
      upstreamFailureReported = destroyEndpoint(
        upstream,
        upstreamClosed,
        upstreamClosedPromise,
        upstreamFailureReported,
      );
      clientFailureReported = destroyEndpoint(
        client,
        clientClosed,
        clientClosedPromise,
        clientFailureReported,
      );
      return { waits, errors };
    },
  };
  trackedConnections.add(trackedEntry);
  const finishTrackedConnection = () => {
    if (clientClosed && upstreamClosed) {
      trackedConnections.delete(trackedEntry);
    }
  };

  const waitThenDrop = (ms: number) => {
    clearLingerTimer();
    lingerTimer = setTimeout(() => {
      lingerTimer = undefined;
      recordFailure(destroySocket(client));
    }, ms);
  };

  const onLingerData = (chunk: Buffer) => {
    lingerBytes += chunk.length;
    if (lingerBytes <= MAX_LINGER_BYTES || client.destroyed || hasSocketDestroyFailed(client)) return;
    if (client.writableFinished) {
      clearTimers();
      recordFailure(destroySocket(client));
      return;
    }
    client.off('data', onLingerData);
    client.pause();
  };

  const endClient = (payload?: Buffer) => {
    clearHeadTimer();
    chunks.length = 0;
    if (client.destroyed || hasSocketCloseFailed(client)) {
      clearLingerTimer();
      return;
    }
    if (!lingering) {
      lingering = true;
      client.off('data', onHeadData);
      if (onClientData) {
        client.off('data', onClientData);
        onClientData = undefined;
      }
      waitThenDrop(flushMs);
      client.once('finish', () => {
        if (client.destroyed || hasSocketDestroyFailed(client)) return;
        if (lingerBytes > MAX_LINGER_BYTES) {
          clearTimers();
          recordFailure(destroySocket(client));
          return;
        }
        waitThenDrop(lingerMs);
      });
      if (!clientEnded) {
        client.on('data', onLingerData);
        client.resume();
      }
    }
    if (!client.writableEnded) {
      const err = endSocket(client, payload, [upstream]);
      if (err !== undefined) {
        clearTimers();
        recordFailure(err);
      }
    }
  };

  client.on('error', () => {
    clientFailed = true;
    clearTimers();
    if (upstream) {
      recordFailure(destroySocket(upstream));
    }
    recordFailure(destroySocket(client));
  });

  client.on('end', () => {
    clientEnded = true;
    if (phase === 'head') {
      phase = 'done';
      clearTimers();
      chunks.length = 0;
      recordFailure(destroySocket(client));
      return;
    }
    if (
      phase === 'proxying' &&
      upstream &&
      !upstream.destroyed &&
      !hasSocketCloseFailed(upstream) &&
      !upstream.writableEnded
    ) {
      const err = endSocket(upstream, undefined, [client]);
      if (err !== undefined) {
        clearTimers();
        recordFailure(err);
      }
    }
  });

  client.on('close', (hadError) => {
    try {
      clearTimers();
      chunks.length = 0;
      if (!upstream || upstream.destroyed || hasSocketDestroyFailed(upstream)) return;
      if (phase !== 'proxying' || hadError || clientFailed || !clientEnded) {
        recordFailure(destroySocket(upstream));
        return;
      }
      if (upstream.writableFinished) {
        recordFailure(destroySocket(upstream));
      }
    } finally {
      clientClosed = true;
      finishTrackedConnection();
      resolveClientClosed();
    }
  });

  const onHeadData = (chunk: Buffer) => {
    if (phase !== 'head') return;
    const remaining = maxHeadBytes - totalBytes;
    const scanLength = Math.min(chunk.length, Math.max(0, remaining));
    let headEnd = -1;
    for (let i = 0; i < scanLength; i += 1) {
      const byte = chunk[i];
      if (byte === 0x0d) {
        matched = matched === 2 ? 3 : 1;
      } else if (byte === 0x0a && (matched === 1 || matched === 3)) {
        matched += 1;
        if (matched === 4) {
          headEnd = totalBytes + i + 1;
          break;
        }
      } else {
        matched = 0;
      }
    }

    if (headEnd === -1) {
      totalBytes += chunk.length;
      if (totalBytes >= maxHeadBytes) {
        phase = 'done';
        clearTimers();
        chunks.length = 0;
        recordFailure(destroySocket(client));
        return;
      }
      chunks.push(chunk);
      return;
    }

    clearHeadTimer();
    chunks.push(chunk);
    client.off('data', onHeadData);
    client.pause();

    const headBodyLength = headEnd - 4;
    const headBytes =
      headBodyLength === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? chunk.subarray(0, headBodyLength)
          : Buffer.concat(chunks, headBodyLength);

    const parsed = parseHead(headBytes);
    if (!parsed.ok) {
      phase = 'done';
      endClient(REPLY_400);
      return;
    }

    const resolution = resolveTarget(
      parsed.host,
      parsed.path,
      domainSuffix,
      frontDoorName,
      frontDoorPort,
      lookup,
      shares,
    );
    if (resolution.kind === 'refuse') {
      phase = 'done';
      clearTimers();
      chunks.length = 0;
      releaseBucket();
      recordFailure(destroySocket(client));
      return;
    }
    moveBucket(resolution.share);
    if (resolution.kind === 'reply') {
      phase = 'done';
      endClient(resolution.payload);
      return;
    }

    phase = 'connecting';
    const target = net.connect({
      host: upstreamHost,
      port: resolution.port,
      allowHalfOpen: true,
    });
    upstream = target;
    upstreamClosed = false;
    upstreamClosedPromise = new Promise<void>((resolveUpstream) => {
      target.once('close', () => {
        upstreamClosed = true;
        finishTrackedConnection();
        resolveUpstream();
      });
    });

    target.on('error', () => {
      upstreamFailed = true;
      if (phase === 'connecting') {
        phase = 'done';
        recordFailure(destroySocket(target));
        endClient(REPLY_503);
        return;
      }
      recordFailure(destroySocket(target));
      clearTimers();
      recordFailure(destroySocket(client));
    });

    target.on('connect', () => {
      if (phase !== 'connecting' || client.destroyed || hasSocketCloseFailed(client)) {
        chunks.length = 0;
        recordFailure(destroySocket(target));
        return;
      }
      phase = 'proxying';
      target.setNoDelay(true);

      let canWrite = true;
      for (const saved of chunks) {
        canWrite = target.write(saved);
      }
      chunks.length = 0;

      target.on('data', (piece: Buffer) => {
        if (!client.destroyed && !hasSocketCloseFailed(client) && !client.writableEnded) {
          if (!client.write(piece)) {
            target.pause();
          }
        }
      });

      client.on('drain', () => {
        if (!target.destroyed && !hasSocketCloseFailed(target)) {
          target.resume();
        }
      });

      target.on('end', () => {
        upstreamEnded = true;
        if (!target.destroyed && !hasSocketCloseFailed(target) && !target.writableEnded) {
          const err = endSocket(target, undefined, [client]);
          if (err !== undefined) {
            clearTimers();
            recordFailure(err);
            return;
          }
        }
        endClient();
      });

      if (clientEnded) {
        if (!hasSocketCloseFailed(target)) {
          const err = endSocket(target, undefined, [client]);
          if (err !== undefined) {
            clearTimers();
            recordFailure(err);
          }
        }
        return;
      }

      onClientData = (piece: Buffer) => {
        if (!lingering && !target.destroyed && !hasSocketCloseFailed(target) && !target.writableEnded) {
          if (!target.write(piece)) {
            client.pause();
          }
        }
      };

      client.on('data', onClientData);

      target.on('drain', () => {
        if (!lingering && !client.destroyed && !hasSocketCloseFailed(client)) {
          client.resume();
        }
      });

      if (canWrite) {
        client.resume();
      }
    });

    target.on('close', (hadError) => {
      if (phase === 'connecting') {
        phase = 'done';
        endClient(REPLY_503);
        return;
      }
      if (phase !== 'proxying' || client.destroyed || hasSocketDestroyFailed(client)) {
        return;
      }
      if (hadError || upstreamFailed || !upstreamEnded) {
        clearTimers();
        recordFailure(destroySocket(client));
      }
    });
  };

  client.on('data', onHeadData);
}

function isValidShareLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

export function createRouter(options: RouterOptions): net.Server {
  const normalizedDomain = normalizeConfiguredName(options.domain);
  const domainSuffix = normalizedDomain.length > 0 ? `.${normalizedDomain}` : '';
  const frontDoorName = normalizeConfiguredName(options.frontDoor.name);
  const frontDoorPort = options.frontDoor.port;
  const headTimeoutMs = options.headTimeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS;
  const maxHeadBytes = options.maxHeadBytes ?? DEFAULT_MAX_HEAD_BYTES;
  const flushMs = options.flushMs ?? DEFAULT_FLUSH_MS;
  if (!Number.isFinite(flushMs) || flushMs <= 0 || flushMs > LONGEST_TIMER_MS) {
    throw new Error('Invalid router flush timeout.');
  }
  const lingerMs = options.lingerMs ?? DEFAULT_LINGER_MS;
  if (!Number.isFinite(lingerMs) || lingerMs <= 0 || lingerMs > LONGEST_TIMER_MS) {
    throw new Error('Invalid router linger timeout.');
  }
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxUndecided = options.maxUndecided ?? maxConnections;
  const maxFrontDoor = options.maxFrontDoor ?? DEFAULT_MAX_FRONT_DOOR;
  const maxPerHome = options.maxPerHome ?? DEFAULT_MAX_PER_HOME;
  if (
    !isValidShareLimit(maxConnections) ||
    !isValidShareLimit(maxUndecided) ||
    !isValidShareLimit(maxFrontDoor) ||
    !isValidShareLimit(maxPerHome) ||
    (options.maxUndecided === undefined
      ? maxFrontDoor >= maxConnections - maxPerHome
      : maxUndecided > maxConnections - maxFrontDoor - maxPerHome)
  ) {
    throw new Error('Invalid router connection limit.');
  }
  const upstreamHost = options.upstreamHost ?? DEFAULT_UPSTREAM_HOST;
  const shares: ShareState = {
    undecided: 0,
    frontDoor: 0,
    perHome: new Map<string, number>(),
    maxUndecided,
    maxFrontDoor,
    maxPerHome,
  };

  const trackedConnections = new Set<TrackedConnection>();
  const recordedFailures = new Set<Error>();
  const recordFailure = (err: Error | undefined): void => {
    if (err !== undefined) {
      recordedFailures.add(err);
    }
  };
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    if (client.destroyed) {
      recordFailure(socketCloseFailure(client));
      if (!client.closed && !hasSocketDestroyFailed(client)) {
        let resolveDestroyed!: () => void;
        const closed = new Promise<void>((resolve) => {
          resolveDestroyed = resolve;
        });
        const entry: TrackedConnection = {
          closeTracked: () => ({ waits: [closed], errors: [] }),
        };
        trackedConnections.add(entry);
        client.once('close', () => {
          trackedConnections.delete(entry);
          resolveDestroyed();
        });
      }
      return;
    }
    if (shares.undecided >= shares.maxUndecided) {
      let refusedClosed = false;
      let refusedReported = false;
      let resolveRefused!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveRefused = resolve;
      });
      const entry: TrackedConnection = {
        closeTracked: () => {
          if (refusedClosed) {
            return { waits: [], errors: [] };
          }
          if (hasSocketDestroyFailed(client)) {
            if (!refusedReported) {
              refusedReported = true;
              const prev = socketCloseFailure(client);
              return { waits: [], errors: prev !== undefined ? [prev] : [] };
            }
            return { waits: [], errors: [] };
          }
          const err = destroySocket(client);
          if (err !== undefined) {
            recordFailure(err);
            refusedReported = true;
            return { waits: [], errors: [err] };
          }
          return { waits: [closed], errors: [] };
        },
      };
      trackedConnections.add(entry);
      client.once('close', () => {
        refusedClosed = true;
        trackedConnections.delete(entry);
        resolveRefused();
      });
      client.on('error', () => {});
      recordFailure(destroySocket(client));
      return;
    }
    handleConnection(
      client,
      domainSuffix,
      frontDoorName,
      frontDoorPort,
      options.lookup,
      headTimeoutMs,
      maxHeadBytes,
      flushMs,
      lingerMs,
      upstreamHost,
      shares,
      trackedConnections,
      recordFailure,
    );
  });
  activeConnectionsByRouter.set(server, trackedConnections);
  recordedFailuresByRouter.set(server, recordedFailures);
  server.maxConnections = maxConnections;
  return server;
}

export function isTrackedRouter(server: net.Server): boolean {
  return activeConnectionsByRouter.has(server);
}

export function routerOpenConnections(server: net.Server): number {
  return activeConnectionsByRouter.get(server)?.size ?? 0;
}

export interface CloseRouterOptions {
  readonly timeoutMs?: number;
}

export async function closeRouter(server: net.Server, options?: CloseRouterOptions): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? defaultRouterCloseTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > LONGEST_TIMER_MS) {
    throw new Error('Invalid router close timeout.');
  }

  const tracked = activeConnectionsByRouter.get(server);
  const priorFailures = recordedFailuresByRouter.get(server);
  const failures: Error[] = [];
  const seenFailures = new Set<Error>();
  const addFailure = (cause: unknown): void => {
    const flat: Error[] = [];
    flattenCloseErrors(cause, flat);
    for (const item of flat) {
      if (!seenFailures.has(item)) {
        seenFailures.add(item);
        failures.push(item);
      }
    }
  };
  if (priorFailures !== undefined) {
    for (const err of priorFailures) {
      addFailure(err);
    }
  }
  let timedOut = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<void>((resolveDeadline) => {
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      timedOut = true;
      resolveDeadline();
    }, timeoutMs);
  });

  try {
    let serverCloseDone = !server.listening;
    const serverClosed = server.listening
      ? new Promise<void>((resolveClose) => {
          try {
            server.close((err) => {
              serverCloseDone = true;
              if (err !== undefined && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                addFailure(err);
              }
              resolveClose();
            });
          } catch (cause) {
            serverCloseDone = true;
            addFailure(cause);
            resolveClose();
          }
        })
      : Promise.resolve();

    const drainTracked = async (): Promise<void> => {
      if (!tracked) return;
      while (!timedOut && tracked.size > 0) {
        const snapshot = [...tracked];
        const waits: Promise<void>[] = [];
        for (const entry of snapshot) {
          const attempt = entry.closeTracked();
          for (const err of attempt.errors) {
            addFailure(err);
          }
          for (const wait of attempt.waits) {
            waits.push(wait);
          }
        }
        if (waits.length === 0) {
          break;
        }
        await Promise.race([Promise.allSettled(waits), deadlinePromise]);
      }
    };

    await drainTracked();
    if (!timedOut && !serverCloseDone) {
      await Promise.race([serverClosed, deadlinePromise]);
    }
    if (!timedOut) {
      await drainTracked();
    }

    if (timedOut) {
      const unclosed = tracked?.size ?? 0;
      const listenerNote = serverCloseDone ? '' : '; listener close did not finish';
      addFailure(
        new Error(
          `Router close timed out after ${timeoutMs}ms with ${unclosed} unclosed connection${unclosed === 1 ? '' : 's'}${listenerNote}.`,
        ),
      );
    }
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
  }

  if (failures.length === 1) {
    throw failures[0]!;
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, 'Failed to close router cleanly.', { cause: failures[0] });
  }
}
