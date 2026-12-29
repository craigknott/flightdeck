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
