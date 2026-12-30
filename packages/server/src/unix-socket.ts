import { randomBytes } from 'node:crypto';
import {
  type BigIntStats,
  chmodSync,
  linkSync,
  lstatSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import type { Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export const maxUnixSocketPathBytes = 103;
const privateSocketPrefix = '.s-';
const pinSocketPrefix = '.p-';
const internalSocketFilePattern = /^\.[sp]-[0-9a-f]{8}$/;
const samplePrivateSocketName = `${privateSocketPrefix}00000000`;

export interface UnixSocketFs {
  readonly lstatSync: typeof lstatSync;
  readonly linkSync: typeof linkSync;
  readonly unlinkSync: typeof unlinkSync;
}

const defaultUnixSocketFs: UnixSocketFs = {
  lstatSync,
  linkSync,
  unlinkSync,
};

export interface OwnedUnixSocket {
  readonly path: string;
  readonly pinPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}

function sameSocketIdentity(
  stat: { isSocket(): boolean; dev: bigint; ino: bigint; birthtimeNs: bigint },
  expected: { dev: bigint; ino: bigint; birthtimeNs: bigint },
): boolean {
  return (
    stat.isSocket() &&
    stat.dev === expected.dev &&
    stat.ino === expected.ino &&
    stat.birthtimeNs === expected.birthtimeNs
  );
}

function unlinkIfMatches(
  socketPath: string,
  expected: { dev: bigint; ino: bigint; birthtimeNs: bigint },
  fsOps: UnixSocketFs,
): void {
  try {
    const stat = fsOps.lstatSync(socketPath, { bigint: true });
    if (!sameSocketIdentity(stat, expected)) {
      return;
    }
    fsOps.unlinkSync(socketPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
}

function hasSocketControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateUnixSocketPath(raw: string, label: string): string {
  if (raw.trim().length === 0 || hasSocketControlChars(raw) || !isAbsolute(raw)) {
    throw new Error(`Invalid ${label} Unix socket path.`);
  }
  const normalized = resolve(raw);
  if (Buffer.byteLength(normalized, 'utf8') > maxUnixSocketPathBytes) {
    throw new Error(`The ${label} Unix socket path exceeds ${maxUnixSocketPathBytes} bytes.`);
  }
  const samplePrivatePath = join(dirname(normalized), samplePrivateSocketName);
  if (Buffer.byteLength(samplePrivatePath, 'utf8') > maxUnixSocketPathBytes) {
    throw new Error(`The ${label} Unix socket directory path exceeds ${maxUnixSocketPathBytes} bytes.`);
  }
  return normalized;
}

export function canonicalUnixSocketPath(socketPath: string): string {
  const parent = dirname(socketPath);
  try {
    return join(realpathSync(parent), basename(socketPath));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return socketPath;
    }
    throw cause;
  }
}

export function isUnixSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolveAlive, rejectAlive) => {
    let settled = false;
    const probe = netConnect({ path: socketPath });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => rejectAlive(new Error(`Timed out probing existing socket ${socketPath}.`)));
    }, 1_000);
    probe.once('connect', () => {
      finish(() => resolveAlive(true));
    });
    probe.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ECONNREFUSED' || cause.code === 'ENOENT') {
        finish(() => resolveAlive(false));
      } else {
        finish(() =>
          rejectAlive(
            new Error(`Cannot verify whether socket ${socketPath} is active: ${cause.message}`, { cause }),
          ),
        );
      }
    });
  });
}

export async function removeStaleUnixSocket(
  socketPath: string,
  probe: (path: string) => Promise<boolean> = isUnixSocketAlive,
  fsOps: UnixSocketFs = defaultUnixSocketFs,
): Promise<'absent' | 'removed'> {
  let initial;
  try {
    initial = fsOps.lstatSync(socketPath, { bigint: true });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'absent';
    }
    throw cause;
  }
  if (!initial.isSocket()) {
    throw new Error(`Socket path ${socketPath} already exists and is not a Unix socket.`);
  }
  const pinPath = join(dirname(socketPath), `${pinSocketPrefix}${randomBytes(4).toString('hex')}`);
  try {
    fsOps.linkSync(socketPath, pinPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'absent';
    }
    throw cause;
  }
  let pinnedStat: BigIntStats | undefined;
  try {
    pinnedStat = fsOps.lstatSync(pinPath, { bigint: true });
    if (!sameSocketIdentity(pinnedStat, initial)) {
      throw new Error(`Socket path ${socketPath} changed while probing.`);
    }
    if (await probe(socketPath)) {
      throw new Error(`Socket path ${socketPath} is already in use by a live listener.`);
    }
    let afterProbe;
    try {
      afterProbe = fsOps.lstatSync(socketPath, { bigint: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        return 'absent';
      }
      throw cause;
    }
    if (!sameSocketIdentity(afterProbe, pinnedStat)) {
      throw new Error(`Socket path ${socketPath} changed while probing.`);
    }
    try {
      fsOps.unlinkSync(socketPath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
        return 'absent';
      }
      throw cause;
    }
    return 'removed';
  } finally {
    if (pinnedStat !== undefined) {
      try {
        if (pinnedStat.isSocket()) {
          unlinkIfMatches(pinPath, pinnedStat, fsOps);
        } else {
          const current = fsOps.lstatSync(pinPath, { bigint: true });
          if (
            !current.isSocket() &&
            current.dev === pinnedStat.dev &&
            current.ino === pinnedStat.ino &&
            current.birthtimeNs === pinnedStat.birthtimeNs
          ) {
            fsOps.unlinkSync(pinPath);
          }
        }
      } catch {
        void 0;
      }
    }
  }
}

async function sweepStaleInternalSockets(
  dir: string,
  excludeNames: ReadonlySet<string> = new Set(),
  probe: (path: string) => Promise<boolean> = isUnixSocketAlive,
  fsOps: UnixSocketFs = defaultUnixSocketFs,
): Promise<void> {
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const entry of entries) {
    if (excludeNames.has(entry) || !internalSocketFilePattern.test(entry)) {
      continue;
    }
    try {
      await removeStaleUnixSocket(join(dir, entry), probe, fsOps);
    } catch {
      void 0;
    }
  }
}

export function unlinkOwnedUnixSocket(
  owned: OwnedUnixSocket | undefined,
  fsOps: UnixSocketFs = defaultUnixSocketFs,
): void {
  if (owned === undefined) return;
  try {
    unlinkIfMatches(owned.path, owned, fsOps);
  } finally {
    unlinkIfMatches(owned.pinPath, owned, fsOps);
  }
}

export async function listenOwnedUnixSocket(
  server: Server,
  socketPath: string,
  closeServer: (srv: Server) => Promise<void>,
): Promise<OwnedUnixSocket> {
  await removeStaleUnixSocket(socketPath);
  const privatePath = join(dirname(socketPath), `${privateSocketPrefix}${randomBytes(4).toString('hex')}`);
  const pinPath = join(dirname(socketPath), `${pinSocketPrefix}${randomBytes(4).toString('hex')}`);
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (cause: Error) => {
      server.off('listening', onListening);
      rejectListen(cause);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(privatePath);
  });
  const privateStat = lstatSync(privatePath, { bigint: true });
  const privateIdentity = {
    dev: privateStat.dev,
    ino: privateStat.ino,
    birthtimeNs: privateStat.birthtimeNs,
  };
  let pinLinked = false;
  let publishedOwned: OwnedUnixSocket | undefined;
  try {
    chmodSync(privatePath, 0o660);
    linkSync(privatePath, pinPath);
    pinLinked = true;
    try {
      linkSync(privatePath, socketPath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Socket path ${socketPath} already exists.`, { cause });
      }
      throw cause;
    }
    publishedOwned = {
      path: socketPath,
      pinPath,
      dev: privateStat.dev,
      ino: privateStat.ino,
      birthtimeNs: privateStat.birthtimeNs,
    };
    unlinkSync(privatePath);
    await sweepStaleInternalSockets(dirname(socketPath), new Set([basename(pinPath)]));
    return publishedOwned;
  } catch (cause) {
    await closeServer(server);
    try {
      unlinkIfMatches(privatePath, privateIdentity, defaultUnixSocketFs);
    } catch {
      void 0;
    }
    if (publishedOwned !== undefined) {
      try {
        unlinkOwnedUnixSocket(publishedOwned);
      } catch {
        void 0;
      }
    } else if (pinLinked) {
      try {
        unlinkIfMatches(pinPath, privateIdentity, defaultUnixSocketFs);
      } catch {
        void 0;
      }
    }
    throw cause;
  }
}
