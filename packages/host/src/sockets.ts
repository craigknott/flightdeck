export interface DestroyableSocket {
  readonly destroyed: boolean;
  destroy(): unknown;
  readonly socket?: DestroyableSocket | null;
}

const failedDestroys = new WeakMap<object, unknown>();

export function hasSocketDestroyFailed(target: DestroyableSocket): boolean {
  if (failedDestroys.has(target)) {
    return true;
  }
  const inner = target.socket;
  return inner !== undefined && inner !== null && failedDestroys.has(inner);
}

export function socketDestroyFailure(target: DestroyableSocket): unknown {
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

export function destroySocket(target: DestroyableSocket): unknown {
  if (hasSocketDestroyFailed(target) || target.destroyed) {
    return undefined;
  }
  try {
    target.destroy();
    return undefined;
  } catch (cause) {
    failedDestroys.set(target, cause);
    disableAutoDestroy(target);
    const inner = target.socket;
    if (inner !== undefined && inner !== null) {
      failedDestroys.set(inner, cause);
      disableAutoDestroy(inner);
    }
    return cause;
  }
}
