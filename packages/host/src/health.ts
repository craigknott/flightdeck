import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import {
  bindAbortableServer,
  closeServerWithDeadline,
  destroySocket,
  endSocket,
  hasSocketDestroyFailed,
  socketCloseFailure,
} from './sockets.ts';

export const defaultHealthCloseTimeoutMs = 2_000;
const longestTimerMs = 2_147_483_647;

export interface HealthServerOptions {
  readonly initialState?: 'starting' | 'ready';
  readonly signal?: AbortSignal;
  readonly closeTimeoutMs?: number;
  readonly onAbortCleanupFailure?: (cause: unknown) => void;
  readonly onLateBindCleanupFailure?: (cause: unknown) => void;
}

export interface HealthServer {
  readonly server: Server;
  readonly port: number;
  setReady(): void;
  setDraining(): void;
  isDraining(): boolean;
  close(options?: { readonly timeoutMs?: number }): Promise<void>;
}

const okBody = Buffer.from('ok', 'utf8');
const startingBody = Buffer.from('starting', 'utf8');
const drainingBody = Buffer.from('draining', 'utf8');
const notFoundBody = Buffer.from('not found', 'utf8');
const methodNotAllowedBody = Buffer.from('method not allowed', 'utf8');

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function makeAbortError(): Error {
  const error = new Error('Health listener startup was aborted.');
  error.name = 'AbortError';
  return error;
}

export async function serveHealthCheck(
  port: number,
  host: string,
  options?: HealthServerOptions,
): Promise<HealthServer> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid health listen port "${String(port)}". Use a port between 0 and 65535.`);
  }
  if (typeof host !== 'string' || host.trim().length === 0 || host.trim() !== host || hasControlChars(host)) {
    throw new Error('Invalid health listen host address.');
  }
  const defaultCloseMs = options?.closeTimeoutMs ?? defaultHealthCloseTimeoutMs;
  if (!Number.isFinite(defaultCloseMs) || defaultCloseMs < 0 || defaultCloseMs > longestTimerMs) {
    throw new Error('Invalid health close timeout.');
  }

  let state: 'starting' | 'ready' | 'draining' = options?.initialState ?? 'ready';
  const acceptedSockets = new Set<Socket>();
  const recordedFailures = new Set<Error>();

  const server = createServer((req, res) => {
    res.useChunkedEncodingByDefault = false;
    const rawUrl = req.url ?? '/';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    const method = req.method ?? 'GET';

    let status: number;
    let body: Buffer;
    let allow: string | undefined;

    if (pathname !== '/healthz') {
      status = 404;
      body = notFoundBody;
    } else if (method !== 'GET' && method !== 'HEAD') {
      status = 405;
      body = methodNotAllowedBody;
      allow = 'GET, HEAD';
    } else if (state === 'starting') {
      status = 503;
      body = startingBody;
    } else if (state === 'draining') {
      status = 503;
      body = drainingBody;
    } else {
      status = 200;
      body = okBody;
    }

    res.statusCode = status;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', String(body.byteLength));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    if (allow !== undefined) {
      res.setHeader('Allow', allow);
    }
    const err = endSocket(res, method === 'HEAD' ? undefined : body, [req.socket ?? undefined]);
    if (err !== undefined) {
      recordedFailures.add(err);
    }
  });

  server.on('connection', (socket: Socket) => {
    acceptedSockets.add(socket);
    socket.once('close', () => {
      const err = socketCloseFailure(socket);
      if (err !== undefined) {
        recordedFailures.add(err);
      }
      acceptedSockets.delete(socket);
    });
  });

  const close = async (closeOptions?: { readonly timeoutMs?: number }): Promise<void> => {
    const timeoutMs = closeOptions?.timeoutMs ?? defaultCloseMs;
    await closeServerWithDeadline({
      server,
      timeoutMs,
      maxTimeoutMs: longestTimerMs,
      invalidTimeoutMessage: 'Invalid health close timeout.',
      aggregateMessage: 'Failed to close health listener cleanly.',
      priorFailures: recordedFailures,
      drainBeforeServerClose: async (_isTimedOut, deadlinePromise, addFailure) => {
        const socketWaits: Promise<void>[] = [];
        for (const socket of [...acceptedSockets]) {
          const priorErr = socketCloseFailure(socket);
          if (priorErr !== undefined) {
            addFailure(priorErr);
          }
          if (socket.closed || hasSocketDestroyFailed(socket)) {
            continue;
          }
          const closed = new Promise<void>((resolveSocket) => {
            socket.once('close', () => resolveSocket());
          });
          if (!socket.destroyed) {
            const err = destroySocket(socket);
            if (err !== undefined) {
              addFailure(err);
              continue;
            }
          }
          socketWaits.push(closed);
        }
        if (socketWaits.length > 0) {
          await Promise.race([Promise.allSettled(socketWaits), deadlinePromise]);
        }
      },
      formatTimeoutError: (serverCloseDone) =>
        acceptedSockets.size > 0 || !serverCloseDone
          ? new Error(`Health listener close timed out after ${timeoutMs}ms.`)
          : undefined,
    });
  };

  const boundPort = await bindAbortableServer({
    listenerName: 'health',
    server,
    port,
    host,
    signal: options?.signal,
    closeTimeoutMs: defaultCloseMs,
    makeAbortError,
    closeBoundServer: (budgetMs) => close({ timeoutMs: budgetMs }),
    onAbortCleanupFailure: options?.onAbortCleanupFailure,
    onLateBindCleanupFailure: options?.onLateBindCleanupFailure,
  });

  return {
    server,
    port: boundPort,
    setReady: () => {
      if (state === 'starting') {
        state = 'ready';
      }
    },
    setDraining: () => {
      state = 'draining';
    },
    isDraining: () => state === 'draining',
    close,
  };
}
