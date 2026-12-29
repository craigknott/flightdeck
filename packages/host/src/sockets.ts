import type { AddressInfo, Server as NetServer } from 'node:net';

export interface DestroyableSocket {
  readonly destroyed: boolean;
  destroy(): unknown;
  readonly socket?: DestroyableSocket | null;
}

export interface EndableSocket extends DestroyableSocket {
  readonly writableEnded?: boolean;
  end(chunk?: Uint8Array | string): unknown;
}

const failedDestroys = new WeakMap<object, Error>();
const failedCloses = new WeakMap<object, Error>();

export function toCloseError(cause: unknown): Error {
  if (cause instanceof Error) {
    return cause;
  }
  const label =
    typeof cause === 'string' && cause.length > 0
      ? cause
      : typeof cause === 'number' || typeof cause === 'boolean' || typeof cause === 'bigint'
        ? String(cause)
        : `Socket close threw ${cause === null ? 'null' : typeof cause}.`;
  return new Error(label, { cause });
}

export function flattenCloseErrors(cause: unknown, out: Error[]): void {
  if (cause instanceof AggregateError) {
    const inner = cause.errors as unknown[];
    if (inner.length === 0) {
      out.push(cause);
      return;
    }
    for (const item of inner) {
      flattenCloseErrors(item, out);
    }
    return;
  }
  out.push(toCloseError(cause));
}

export function hasSocketDestroyFailed(target: DestroyableSocket): boolean {
  if (failedDestroys.has(target)) {
    return true;
  }
  const inner = target.socket;
  return inner !== undefined && inner !== null && failedDestroys.has(inner);
}

export function socketDestroyFailure(target: DestroyableSocket): Error | undefined {
  if (failedDestroys.has(target)) {
    return failedDestroys.get(target);
  }
  const inner = target.socket;
  if (inner !== undefined && inner !== null && failedDestroys.has(inner)) {
    return failedDestroys.get(inner);
  }
  return undefined;
}

export function hasSocketCloseFailed(target: DestroyableSocket): boolean {
  if (failedCloses.has(target)) {
    return true;
  }
  const inner = target.socket;
  return inner !== undefined && inner !== null && failedCloses.has(inner);
}

export function socketCloseFailure(target: DestroyableSocket): Error | undefined {
  if (failedCloses.has(target)) {
    return failedCloses.get(target);
  }
  const inner = target.socket;
  if (inner !== undefined && inner !== null && failedCloses.has(inner)) {
    return failedCloses.get(inner);
  }
  return socketDestroyFailure(target);
}

function recordCloseFailure(target: DestroyableSocket, error: Error): void {
  if (!failedCloses.has(target)) {
    failedCloses.set(target, error);
  }
  const inner = target.socket;
  if (inner !== undefined && inner !== null && !failedCloses.has(inner)) {
    failedCloses.set(inner, error);
  }
}

function disableAutoDestroy(target: object): void {
  const writableState = Reflect.get(target, '_writableState') as { autoDestroy?: boolean } | undefined;
  if (writableState && typeof writableState === 'object') {
    writableState.autoDestroy = false;
  }
  const readableState = Reflect.get(target, '_readableState') as { autoDestroy?: boolean } | undefined;
  if (readableState && typeof readableState === 'object') {
    readableState.autoDestroy = false;
  }
}

export function destroySocket(target: DestroyableSocket): Error | undefined {
  const existing = socketDestroyFailure(target);
  if (existing !== undefined) {
    return existing;
  }
  if (target.destroyed) {
    return undefined;
  }
  try {
    target.destroy();
    return undefined;
  } catch (cause) {
    const error = toCloseError(cause);
    failedDestroys.set(target, error);
    recordCloseFailure(target, error);
    disableAutoDestroy(target);
    const inner = target.socket;
    if (inner !== undefined && inner !== null) {
      failedDestroys.set(inner, error);
      disableAutoDestroy(inner);
    }
    return error;
  }
}

export function endSocket(
  target: EndableSocket,
  payload?: Uint8Array | string,
  related?: readonly (DestroyableSocket | undefined)[],
): Error | undefined {
  const existing = socketCloseFailure(target);
  if (existing !== undefined) {
    return existing;
  }
  if (target.destroyed) {
    return undefined;
  }
  try {
    if (payload !== undefined) {
      target.end(payload);
    } else {
      target.end();
    }
    return undefined;
  } catch (cause) {
    const error = toCloseError(cause);
    recordCloseFailure(target, error);
    disableAutoDestroy(target);
    const inner = target.socket;
    if (inner !== undefined && inner !== null) {
      disableAutoDestroy(inner);
    }
    destroySocket(target);
    if (related !== undefined) {
      for (const peer of related) {
        if (peer !== undefined && peer !== target) {
          destroySocket(peer);
        }
      }
    }
    return error;
  }
}

interface ServerCloseState {
  done: boolean;
  error: Error | undefined;
  promise: Promise<void>;
}

const serverCloseStates = new WeakMap<NetServer, ServerCloseState>();

function startOrReuseServerClose(server: NetServer): ServerCloseState {
  const existing = serverCloseStates.get(server);
  if (existing !== undefined) {
    return existing;
  }
  if (!server.listening) {
    return {
      done: true,
      error: undefined,
      promise: Promise.resolve(),
    };
  }
  let resolveClose!: () => void;
  const state: ServerCloseState = {
    done: false,
    error: undefined,
    promise: Promise.resolve(),
  };
  state.promise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  serverCloseStates.set(server, state);
  try {
    server.close((err) => {
      state.done = true;
      const isBenignNotRunning =
        err !== undefined &&
        (err as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING' &&
        !server.listening;
      if (err !== undefined && !isBenignNotRunning) {
        state.error = toCloseError(err);
      } else if (server.listening) {
        state.error = new Error('Server close callback completed while listener was still active.');
      } else if (state.error === undefined) {
        serverCloseStates.delete(server);
      }
      resolveClose();
    });
  } catch (cause) {
    state.done = true;
    state.error = toCloseError(cause);
    resolveClose();
  }
  return state;
}

export interface BoundedServerCloseConfig {
  readonly server: NetServer;
  readonly timeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly invalidTimeoutMessage: string;
  readonly aggregateMessage: string;
  readonly priorFailures?: Iterable<Error>;
  readonly drainBeforeServerClose: (
    isTimedOut: () => boolean,
    deadlinePromise: Promise<void>,
    addFailure: (cause: unknown) => void,
  ) => Promise<void>;
  readonly drainAfterServerClose?: (
    isTimedOut: () => boolean,
    deadlinePromise: Promise<void>,
    addFailure: (cause: unknown) => void,
  ) => Promise<void>;
  readonly formatTimeoutError: (serverCloseDone: boolean) => Error | undefined;
}

export async function closeServerWithDeadline(config: BoundedServerCloseConfig): Promise<void> {
  const { timeoutMs, maxTimeoutMs } = config;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > maxTimeoutMs) {
    throw new Error(config.invalidTimeoutMessage);
  }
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
  if (config.priorFailures !== undefined) {
    for (const err of config.priorFailures) {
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
    const closeState = startOrReuseServerClose(config.server);
    if (closeState.error !== undefined) {
      addFailure(closeState.error);
    }

    await config.drainBeforeServerClose(() => timedOut, deadlinePromise, addFailure);
    if (!timedOut && !closeState.done) {
      await Promise.race([closeState.promise, deadlinePromise]);
    }
    if (closeState.error !== undefined) {
      addFailure(closeState.error);
    }
    if (!timedOut && config.drainAfterServerClose !== undefined) {
      await config.drainAfterServerClose(() => timedOut, deadlinePromise, addFailure);
    }
    if (timedOut) {
      const timeoutErr = config.formatTimeoutError(closeState.done);
      if (timeoutErr !== undefined) {
        addFailure(timeoutErr);
      }
    }
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
  }

  if (config.server.listening && failures.length === 0) {
    addFailure(new Error('Server remained listening after close completed.'));
  }

  if (failures.length === 1) {
    throw failures[0]!;
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, config.aggregateMessage, { cause: failures[0] });
  }
}

export interface BindAbortableServerConfig {
  readonly listenerName?: string;
  readonly server: NetServer;
  readonly port: number;
  readonly host: string;
  readonly signal?: AbortSignal;
  readonly closeTimeoutMs: number;
  readonly makeAbortError: () => Error;
  readonly closeBoundServer: (timeoutMs: number) => Promise<void>;
  readonly onAbortCleanupFailure?: (cause: unknown) => void;
  readonly onLateBindCleanupFailure?: (cause: unknown) => void;
}

export function bindAbortableServer(config: BindAbortableServerConfig): Promise<number> {
  const { server, port, host, signal, closeTimeoutMs, makeAbortError, closeBoundServer } = config;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise<number>((resolveBind, rejectBind) => {
    let settled = false;
    let closingOnAbort = false;
    let bindOutcome: 'pending' | 'listening' | 'errored' = 'pending';
    let abortDeadlineAt: number | undefined;
    let abortWaitTimer: ReturnType<typeof setTimeout> | undefined;

    const clearAbortWaitTimer = () => {
      if (abortWaitTimer !== undefined) {
        clearTimeout(abortWaitTimer);
        abortWaitTimer = undefined;
      }
    };

    const finishAbortClose = (budgetMs: number) => {
      if (closingOnAbort) return;
      closingOnAbort = true;
      clearAbortWaitTimer();
      signal?.removeEventListener('abort', onAbort);
      void closeBoundServer(budgetMs).then(
        () => {
          if (!settled) {
            settled = true;
            rejectBind(makeAbortError());
          }
        },
        (closeCause: unknown) => {
          config.onAbortCleanupFailure?.(closeCause);
          if (!settled) {
            settled = true;
            rejectBind(
              config.onAbortCleanupFailure !== undefined ? makeAbortError() : toCloseError(closeCause),
            );
          }
        },
      );
    };

    const onAbort = () => {
      if (settled || closingOnAbort || abortDeadlineAt !== undefined) return;
      abortDeadlineAt = Date.now() + closeTimeoutMs;
      if (bindOutcome === 'listening' || server.listening) {
        server.off('error', onError);
        server.off('listening', onListening);
        finishAbortClose(closeTimeoutMs);
        return;
      }
      abortWaitTimer = setTimeout(() => {
        abortWaitTimer = undefined;
        if (settled || closingOnAbort) return;
        settled = true;
        const label = config.listenerName ?? 'server';
        const pendingError = new Error(
          `The ${label} listener bind was still pending after ${closeTimeoutMs}ms.`,
        );
        config.onAbortCleanupFailure?.(pendingError);
        rejectBind(config.onAbortCleanupFailure !== undefined ? makeAbortError() : pendingError);
      }, closeTimeoutMs);
    };

    const onError = (cause: Error) => {
      bindOutcome = 'errored';
      clearAbortWaitTimer();
      server.off('listening', onListening);
      signal?.removeEventListener('abort', onAbort);
      if (settled || closingOnAbort) return;
      settled = true;
      rejectBind(abortDeadlineAt !== undefined || signal?.aborted ? makeAbortError() : cause);
    };

    const onListening = () => {
      bindOutcome = 'listening';
      clearAbortWaitTimer();
      server.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (closingOnAbort) {
        return;
      }
      if (settled) {
        void closeBoundServer(closeTimeoutMs).catch((lateCloseCause: unknown) => {
          try {
            config.onLateBindCleanupFailure?.(lateCloseCause);
          } catch {
            void 0;
          }
        });
        return;
      }
      if (abortDeadlineAt !== undefined || signal?.aborted) {
        const remaining =
          abortDeadlineAt !== undefined ? Math.max(0, abortDeadlineAt - Date.now()) : closeTimeoutMs;
        finishAbortClose(remaining);
        return;
      }
      settled = true;
      const address = server.address() as AddressInfo | null;
      resolveBind(address?.port ?? port);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (cause) {
      clearAbortWaitTimer();
      signal?.removeEventListener('abort', onAbort);
      server.off('error', onError);
      server.off('listening', onListening);
      if (!settled) {
        settled = true;
        rejectBind(toCloseError(cause));
      }
    }
  });
}
