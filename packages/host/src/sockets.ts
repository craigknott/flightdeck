export interface DestroyableSocket {
  readonly destroyed: boolean;
  destroy(): unknown;
  readonly socket?: DestroyableSocket | null;
}

const failedDestroys = new WeakMap<object, Error>();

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
    disableAutoDestroy(target);
    const inner = target.socket;
    if (inner !== undefined && inner !== null) {
      failedDestroys.set(inner, error);
      disableAutoDestroy(inner);
    }
    return error;
  }
}
