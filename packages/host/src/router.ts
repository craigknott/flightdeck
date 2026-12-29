import * as net from 'node:net';
import type { Lookup } from './types.ts';

export interface RouterOptions {
  readonly domain: string;
  readonly frontDoor: { readonly name: string; readonly port: number };
  readonly lookup: Lookup;
  readonly headTimeoutMs?: number;
  readonly maxHeadBytes?: number;
  readonly upstreamHost?: string;
}

const DEFAULT_HEAD_TIMEOUT_MS = 5000;
const DEFAULT_MAX_HEAD_BYTES = 4096;
const DEFAULT_UPSTREAM_HOST = '127.0.0.1';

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
  { readonly kind: 'forward'; readonly port: number } | { readonly kind: 'reply'; readonly payload: Buffer };

function resolveTarget(
  host: string,
  path: string,
  domainSuffix: string,
  frontDoorName: string,
  frontDoorPort: number,
  lookup: Lookup,
): Resolution {
  if (frontDoorName.length > 0 && host === frontDoorName) {
    return { kind: 'forward', port: frontDoorPort };
  }
  if (domainSuffix.length <= 1 || !host.endsWith(domainSuffix)) {
    return { kind: 'reply', payload: REPLY_404 };
  }
  const label = host.slice(0, host.length - domainSuffix.length);
  if (!LABEL_PATTERN.test(label)) {
    return { kind: 'reply', payload: REPLY_404 };
  }
  let route;
  try {
    route = lookup(label);
  } catch {
    return { kind: 'reply', payload: REPLY_503 };
  }
  switch (route.state) {
    case 'unknown':
      return { kind: 'reply', payload: REPLY_404 };
    case 'starting':
    case 'stopped':
      return { kind: 'reply', payload: REPLY_503 };
    case 'running':
      return {
        kind: 'forward',
        port: WALL_PATHS.has(path) ? route.ports.wall : route.ports.dashboard,
      };
  }
}

function replyAndClose(client: net.Socket, payload: Buffer): void {
  if (client.destroyed) return;
  client.on('data', () => {});
  client.resume();
  if (!client.writableEnded) {
    client.end(payload);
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
  upstreamHost: string,
): void {
  client.setNoDelay(true);

  let phase: 'head' | 'connecting' | 'proxying' | 'done' = 'head';
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let matched = 0;
  let clientEnded = false;
  let clientFailed = false;
  let upstream: net.Socket | undefined;
  let upstreamEnded = false;
  let upstreamFailed = false;

  const headTimer = setTimeout(() => {
    if (phase !== 'head') return;
    phase = 'done';
    chunks.length = 0;
    client.destroy();
  }, headTimeoutMs);

  const clearHeadTimer = () => {
    clearTimeout(headTimer);
  };

  client.on('error', () => {
    clientFailed = true;
    clearHeadTimer();
    if (upstream && !upstream.destroyed) {
      upstream.destroy();
    }
    if (!client.destroyed) {
      client.destroy();
    }
  });

  client.on('end', () => {
    clientEnded = true;
    if (phase === 'head') {
      phase = 'done';
      clearHeadTimer();
      chunks.length = 0;
      client.destroy();
      return;
    }
    if (phase === 'proxying' && upstream && !upstream.destroyed && !upstream.writableEnded) {
      upstream.end();
    }
  });

  client.on('close', (hadError) => {
    clearHeadTimer();
    chunks.length = 0;
    if (!upstream || upstream.destroyed) return;
    if (phase !== 'proxying' || hadError || clientFailed || !clientEnded) {
      upstream.destroy();
      return;
    }
    if (upstream.writableFinished) {
      upstream.destroy();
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
        clearHeadTimer();
        chunks.length = 0;
        client.destroy();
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
      chunks.length = 0;
      replyAndClose(client, REPLY_400);
      return;
    }

    const resolution = resolveTarget(
      parsed.host,
      parsed.path,
      domainSuffix,
      frontDoorName,
      frontDoorPort,
      lookup,
    );
    if (resolution.kind === 'reply') {
      phase = 'done';
      chunks.length = 0;
      replyAndClose(client, resolution.payload);
      return;
    }

    phase = 'connecting';
    const target = net.connect({
      host: upstreamHost,
      port: resolution.port,
      allowHalfOpen: true,
    });
    upstream = target;

    target.on('error', () => {
      upstreamFailed = true;
      if (phase === 'connecting') {
        phase = 'done';
        chunks.length = 0;
        target.destroy();
        replyAndClose(client, REPLY_503);
        return;
      }
      if (!target.destroyed) {
        target.destroy();
      }
      if (!client.destroyed) {
        client.destroy();
      }
    });

    target.on('connect', () => {
      if (phase !== 'connecting' || client.destroyed) {
        chunks.length = 0;
        target.destroy();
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
        if (!client.destroyed && !client.writableEnded) {
          if (!client.write(piece)) {
            target.pause();
          }
        }
      });

      client.on('drain', () => {
        if (!target.destroyed) {
          target.resume();
        }
      });

      target.on('end', () => {
        upstreamEnded = true;
        if (!client.destroyed && !client.writableEnded) {
          client.end();
        }
      });

      if (clientEnded) {
        target.end();
        return;
      }

      client.on('data', (piece: Buffer) => {
        if (!target.destroyed && !target.writableEnded) {
          if (!target.write(piece)) {
            client.pause();
          }
        }
      });

      target.on('drain', () => {
        if (!client.destroyed) {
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
        chunks.length = 0;
        replyAndClose(client, REPLY_503);
        return;
      }
      if (phase !== 'proxying' || client.destroyed) {
        return;
      }
      if (hadError || upstreamFailed || !upstreamEnded) {
        client.destroy();
        return;
      }
      if (client.writableFinished) {
        client.destroy();
      }
    });
  };

  client.on('data', onHeadData);
}

export function createRouter(options: RouterOptions): net.Server {
  const normalizedDomain = normalizeConfiguredName(options.domain);
  const domainSuffix = normalizedDomain.length > 0 ? `.${normalizedDomain}` : '';
  const frontDoorName = normalizeConfiguredName(options.frontDoor.name);
  const frontDoorPort = options.frontDoor.port;
  const headTimeoutMs = options.headTimeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS;
  const maxHeadBytes = options.maxHeadBytes ?? DEFAULT_MAX_HEAD_BYTES;
  const upstreamHost = options.upstreamHost ?? DEFAULT_UPSTREAM_HOST;

  return net.createServer({ allowHalfOpen: true }, (client) => {
    handleConnection(
      client,
      domainSuffix,
      frontDoorName,
      frontDoorPort,
      options.lookup,
      headTimeoutMs,
      maxHeadBytes,
      upstreamHost,
    );
  });
}
