import { generateKeyPairSync, randomBytes, randomInt } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { isIP, type Server as NetServer, type Socket } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AlreadyRunningError,
  LockFileError,
  lockFolder,
  parseHttpsOrigin,
  removeStaleUnixSocket,
  sealLeave,
  sealTicket,
  ticketKeyText,
} from '@flightdeck/server';
import { openDirectory } from './directory.ts';
import {
  createFrontDoor,
  type FrontDoorRateLimitOptions,
  type FrontDoorServer,
  type RunningFrontDoor,
  serveFrontDoor,
} from './front-door.ts';
import { type HealthServer, serveHealthCheck } from './health.ts';
import {
  createHomeCtlClient,
  type HomeCtlClient,
  type HomeCtlConfig,
  type HostIsolationOptions,
  isolatedLauncher,
  loadHomeCtlConfig,
  validateHomeUidInRange,
} from './isolation.ts';
import { defaultGraceMs, defaultPostKillTimeoutMs, nodeLauncher } from './launcher.ts';
import { isName } from './names.ts';
import { closeRouter, createRouter, defaultRouterCloseTimeoutMs, isTrackedRouter } from './router.ts';
import {
  bindAbortableServer,
  destroySocket,
  endSocket,
  flattenCloseErrors,
  hasSocketDestroyFailed,
  socketDestroyFailure,
} from './sockets.ts';
import { createSupervisor, type HomeSupervisor, NoFreePortsError, pathsOverlap } from './supervisor.ts';
import type { Account, Directory, Sealer } from './types.ts';

export interface HostOidcOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface LeaveRequestInput {
  readonly port?: number;
  readonly socketPath?: string;
  readonly host: string;
  readonly word: string;
  readonly timeoutMs: number;
}

const signalCleanupListeners = new WeakMap<AbortSignal, () => void>();
const pendingDeferredHostLocks = new Set<Promise<void>>();

export function hasPendingDeferredHostLocks(): boolean {
  return pendingDeferredHostLocks.size > 0;
}

export async function waitForPendingDeferredHostLocks(): Promise<void> {
  while (pendingDeferredHostLocks.size > 0) {
    await Promise.all([...pendingDeferredHostLocks]);
  }
}

export function registerSignalCleanupStart(signal: AbortSignal, onCleanupStart: () => void): void {
  signalCleanupListeners.set(signal, onCleanupStart);
}

export class ListenerPortRangeError extends Error {
  override readonly name = 'ListenerPortRangeError';
  readonly listener: 'router' | 'frontDoor' | 'health';

  constructor(listener: 'router' | 'frontDoor' | 'health', message: string) {
    super(message);
    this.listener = listener;
  }
}

export interface HostOptions {
  readonly dataDir: string;
  readonly domain: string;
  readonly ports?: { readonly first: number; readonly count: number };
  readonly sockets?: { readonly dir: string; readonly maxHomes: number };
  readonly isolation?: HostIsolationOptions;
  readonly oidc: HostOidcOptions;
  readonly listen?: number;
  readonly listenHost?: string;
  readonly frontDoorPort?: number;
  readonly proxyProtocol?: boolean;
  readonly healthListen?: number;
  readonly healthListenHost?: string;
  readonly drainMs?: number;
  readonly maxPerIp?: number;
  readonly maxFrontDoorPerIp?: number;
  readonly maxPerHomePerIp?: number;
  readonly maxUndecidedPerIp?: number;
  readonly maxNewConnectionsPerIpPerMinute?: number;
  readonly maxExchangesPerIp?: number;
  readonly frontDoorRateLimit?: FrontDoorRateLimitOptions;
  readonly closeTimeoutMs?: number;
  readonly childStopGraceMs?: number;
  readonly childPostKillTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly allowLoopbackHttp?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: (home: string, line: string) => void;
  readonly now?: () => number;
  readonly sendLeave?: (input: LeaveRequestInput) => Promise<void>;
}

export interface Host {
  readonly port: number;
  readonly frontDoorPort?: number;
  readonly healthPort?: number;
  stopHome(name: string): Promise<void>;
  removeHome(name: string): Promise<boolean>;
  close(): Promise<void>;
}

const defaultListenHost = '127.0.0.1';
const defaultReadyTimeoutMs = 20_000;
export const leaveTimeoutMs = 10_000;
const longestTimerMs = 2_147_483_647;
const maxDrainMs = 60_000;
const defaultProxyMaxPerIp = 64;
const defaultProxyMaxUndecidedPerIp = 8;
const defaultProxyMaxFrontDoorPerIp = 16;
const defaultProxyMaxPerHomePerIp = 16;
const defaultProxyMaxNewConnectionsPerIpPerMinute = 120;
const defaultProxyMaxExchangesPerIp = 2;
const defaultProxyFrontDoorRateLimit: FrontDoorRateLimitOptions = {
  signInPerMinute: 20,
  callbackPerMinute: 20,
  deletePerMinute: 10,
  maxTrackedIps: 10_000,
};
const maxPortAttempts = 8;
const maxDomainLength = 242;
const maxUnixSocketPathBytes = 103;
const sampleSocketHomeName = 'a'.repeat(10);
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const lockFileName = 'host.lock';
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(4));

function lockWithBusyRetry(folder: string, lockPath: string): () => void {
  let lastBusy: AlreadyRunningError | undefined;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) {
      Atomics.wait(lockWaitBuffer, 0, 0, randomInt(1, 8));
    }
    try {
      return lockFolder(folder, lockPath);
    } catch (cause) {
      if (cause instanceof AlreadyRunningError) {
        lastBusy = cause;
        continue;
      }
      throw cause;
    }
  }
  throw lastBusy ?? new AlreadyRunningError(folder);
}

function writeHostLog(
  log: ((home: string, line: string) => void) | undefined,
  home: string,
  line: string,
): void {
  if (!log) return;
  try {
    const out: unknown = log(home, line);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && 'then' in out) {
      const then = (out as { then?: unknown }).then;
      if (typeof then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    }
  } catch {
    void 0;
  }
}

export function acquireHostLock(resolvedDataDir: string): () => void {
  const lockPath = join(resolvedDataDir, lockFileName);
  const user = process.getuid?.();
  let existing: Stats | undefined;
  try {
    existing = lstatSync(lockPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw cause;
    }
  }
  if (existing === undefined) {
    const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;
    try {
      const fd = openSync(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow,
        0o600,
      );
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        existing = lstatSync(lockPath);
      } else if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        const lockErr = new LockFileError(lockPath, cause);
        throw new Error(`Cannot take the host lock ${lockPath}: ${lockErr.message}`, { cause });
      } else {
        throw cause;
      }
    }
  }
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Host lock ${lockPath} must be a plain file.`);
    }
    if (user !== undefined && existing.uid !== user) {
      throw new Error(`Host lock ${lockPath} must belong to this user.`);
    }
    const targetMode = existing.mode & 0o600;
    if ((existing.mode & 0o7777) !== targetMode) {
      chmodSync(lockPath, targetMode);
    }
  }

  let unlock: () => void;
  try {
    unlock = lockWithBusyRetry(resolvedDataDir, lockPath);
  } catch (cause) {
    if (cause instanceof AlreadyRunningError) {
      throw new Error(`Flightdeck host is already running on ${resolvedDataDir}. Stop the host first.`, {
        cause,
      });
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    if (/not a database/i.test(detail)) {
      throw new Error(
        `Cannot take the host lock ${lockPath} (${detail}). Stop the host if it is running, then delete ${lockPath}.`,
        { cause },
      );
    }
    throw new Error(`Cannot take the host lock ${lockPath}: ${detail}`, { cause });
  }

  const journalPath = `${lockPath}-journal`;
  try {
    const journalStat = lstatSync(journalPath);
    if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
      throw new Error(`Host lock journal ${journalPath} must be a plain file.`);
    }
    if (user !== undefined && journalStat.uid !== user) {
      throw new Error(`Host lock journal ${journalPath} must belong to this user.`);
    }
    if ((journalStat.mode & 0o7777) !== 0o600) {
      chmodSync(journalPath, 0o600);
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      unlock();
      throw cause;
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlock();
  };
}

export function assertPlainHomesFolder(resolvedDataDir: string): boolean {
  const homesDir = join(resolvedDataDir, 'homes');
  let homesStat: Stats;
  try {
    homesStat = lstatSync(homesDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw cause;
  }
  if (homesStat.isSymbolicLink() || !homesStat.isDirectory()) {
    throw new Error(`Homes folder ${homesDir} must be a plain folder.`);
  }
  return true;
}

function assertPlainSocketFolder(resolvedSocketDir: string): boolean {
  let socketStat: Stats;
  try {
    socketStat = lstatSync(resolvedSocketDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(resolvedSocketDir, { recursive: true, mode: 0o700 });
      chmodSync(resolvedSocketDir, 0o700);
      return false;
    }
    throw cause;
  }
  if (socketStat.isSymbolicLink() || !socketStat.isDirectory()) {
    throw new Error(`Socket folder ${resolvedSocketDir} must be a plain folder.`);
  }
  return true;
}

const privateSocketFilePattern = /^\.[sp]-[0-9a-f]{8}$/;

async function deleteHomeSocketFolder(
  resolvedSocketDir: string,
  name: string,
  log?: (home: string, line: string) => void,
): Promise<boolean> {
  let rootStat: Stats;
  try {
    rootStat = lstatSync(resolvedSocketDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    writeHostLog(
      log,
      name,
      `failed to inspect socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    writeHostLog(log, name, 'refused to delete socket folder: root path is not a plain folder');
    return false;
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(resolvedSocketDir);
  } catch (cause) {
    writeHostLog(
      log,
      name,
      `failed to resolve socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  const candidate = join(resolvedSocketDir, name);
  let candidateStat: Stats;
  try {
    candidateStat = lstatSync(candidate);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    writeHostLog(
      log,
      name,
      `failed to inspect home socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
    writeHostLog(log, name, 'refused to delete home socket folder: target is a link or not a folder');
    return false;
  }
  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch (cause) {
    writeHostLog(
      log,
      name,
      `failed to resolve home socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  if (candidateReal === rootReal || dirname(candidateReal) !== rootReal || basename(candidateReal) !== name) {
    writeHostLog(log, name, 'refused to delete home socket folder: resolved path is outside socket folder');
    return false;
  }
  let entries: string[];
  try {
    entries = readdirSync(candidateReal).sort();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    writeHostLog(
      log,
      name,
      `failed to list home socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  for (const entry of entries) {
    if (entry !== 'wall.sock' && entry !== 'dashboard.sock' && !privateSocketFilePattern.test(entry)) {
      writeHostLog(log, name, 'refused to delete home socket folder: unexpected non-socket entry');
      return false;
    }
  }
  for (const entry of entries) {
    try {
      await removeStaleUnixSocket(join(candidateReal, entry));
    } catch (cause) {
      writeHostLog(
        log,
        name,
        `failed to clean home socket ${entry}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return false;
    }
  }
  try {
    rmdirSync(candidateReal);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    writeHostLog(
      log,
      name,
      `failed to delete home socket folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
}

type VerifiedHomeFolder =
  | { readonly status: 'absent' }
  | { readonly status: 'refused'; readonly reason: string; readonly cliError: string }
  | { readonly status: 'ok'; readonly path: string };

function inspectHomeFolder(resolvedDataDir: string, name: string): VerifiedHomeFolder {
  const homesDir = join(resolvedDataDir, 'homes');
  let homesStat: Stats;
  try {
    homesStat = lstatSync(homesDir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'absent' };
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 'refused',
      reason: `failed to inspect homes folder: ${detail}`,
      cliError: `Cannot inspect homes folder ${homesDir}: ${detail}`,
    };
  }
  if (homesStat.isSymbolicLink() || !homesStat.isDirectory()) {
    return {
      status: 'refused',
      reason: 'refused to delete home folder: homes path is not a plain folder',
      cliError: `Homes folder ${homesDir} must be a plain folder.`,
    };
  }

  let homesReal: string;
  try {
    homesReal = realpathSync(homesDir);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 'refused',
      reason: `failed to resolve homes folder: ${detail}`,
      cliError: `Cannot resolve homes folder ${homesDir}: ${detail}`,
    };
  }

  const candidate = join(homesDir, name);
  let candidateStat: Stats;
  try {
    candidateStat = lstatSync(candidate);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'absent' };
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 'refused',
      reason: `failed to inspect home folder: ${detail}`,
      cliError: `Cannot inspect home folder ${candidate}: ${detail}`,
    };
  }
  if (candidateStat.isSymbolicLink()) {
    return {
      status: 'refused',
      reason: 'refused to delete home folder: target is a link or not a folder',
      cliError: `Home folder ${candidate} is a symbolic link. Remove the link by hand and run remove-home again.`,
    };
  }
  if (!candidateStat.isDirectory()) {
    return {
      status: 'refused',
      reason: 'refused to delete home folder: target is a link or not a folder',
      cliError: `Home folder ${candidate} is not a folder. Remove it by hand and run remove-home again.`,
    };
  }

  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 'refused',
      reason: `failed to resolve home folder: ${detail}`,
      cliError: `Cannot resolve home folder ${candidate}: ${detail}`,
    };
  }

  if (
    candidateReal === homesReal ||
    dirname(candidateReal) !== homesReal ||
    basename(candidateReal) !== name
  ) {
    return {
      status: 'refused',
      reason: 'refused to delete home folder: resolved path is outside homes',
      cliError: `Home folder ${candidate} resolves outside ${homesReal}. Remove the link by hand and run remove-home again.`,
    };
  }

  try {
    const realStat = lstatSync(candidateReal);
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
      return {
        status: 'refused',
        reason: 'refused to delete home folder: resolved target is not a folder',
        cliError: `Home folder ${candidateReal} must be a plain folder. Remove the link by hand and run remove-home again.`,
      };
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'absent' };
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    return {
      status: 'refused',
      reason: `failed to inspect home folder: ${detail}`,
      cliError: `Cannot inspect home folder ${candidateReal}: ${detail}`,
    };
  }

  return { status: 'ok', path: candidateReal };
}

export function acquireHomeFolderLock(resolvedDataDir: string, name: string): () => void {
  const inspected = inspectHomeFolder(resolvedDataDir, name);
  if (inspected.status === 'absent') {
    return () => undefined;
  }
  if (inspected.status === 'refused') {
    throw new Error(inspected.cliError);
  }
  const lockPath = join(inspected.path, 'lock.db');
  let lockStat: Stats | undefined;
  try {
    lockStat = lstatSync(lockPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return () => undefined;
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Cannot inspect home lock ${lockPath}: ${detail}`, { cause });
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
    throw new Error(`Home lock ${lockPath} must be a plain file.`);
  }
  let unlock: () => void;
  try {
    unlock = lockWithBusyRetry(inspected.path, lockPath);
  } catch (cause) {
    if (cause instanceof AlreadyRunningError) {
      throw new Error(`Home "${name}" still runs. Try again when it has stopped.`, { cause });
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    const where = detail.includes(lockPath) ? '' : ` (${lockPath})`;
    throw new Error(`Cannot take the lock of home "${name}"${where}: ${detail}`, { cause });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlock();
  };
}

export function deleteHomeFolder(
  resolvedDataDir: string,
  name: string,
  log?: (home: string, line: string) => void,
): boolean {
  const inspected = inspectHomeFolder(resolvedDataDir, name);
  if (inspected.status === 'absent') {
    return true;
  }
  if (inspected.status === 'refused') {
    writeHostLog(log, name, inspected.reason);
    return false;
  }

  const lockPath = join(inspected.path, 'lock.db');
  let lockStat: Stats | undefined;
  try {
    lockStat = lstatSync(lockPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeHostLog(
        log,
        name,
        `failed to inspect home lock: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return false;
    }
  }
  if (lockStat !== undefined) {
    if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
      writeHostLog(log, name, 'refused to delete home folder: home lock is not a plain file');
      return false;
    }
    let unlockHome: () => void;
    try {
      unlockHome = lockWithBusyRetry(inspected.path, lockPath);
    } catch (cause) {
      if (cause instanceof AlreadyRunningError) {
        writeHostLog(log, name, 'home still runs');
        return false;
      }
      writeHostLog(
        log,
        name,
        `failed to lock home folder: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return false;
    }
    unlockHome();
  }

  try {
    const realStat = lstatSync(inspected.path);
    if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
      writeHostLog(log, name, 'refused to delete home folder: resolved target is not a folder');
      return false;
    }
    rmSync(inspected.path, { recursive: true, force: false });
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return true;
    }
    writeHostLog(
      log,
      name,
      `failed to delete home folder: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
}

class LeaveHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Home answered ${status} to leave request.`);
    this.status = status;
  }
}

const leaveErrorCodePattern = /^[A-Z][A-Z0-9_]{1,31}$/;

function formatLeaveFailureLog(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null) {
    const record = cause as {
      readonly status?: unknown;
      readonly statusCode?: unknown;
      readonly code?: unknown;
    };
    const rawStatus = record.status ?? record.statusCode;
    if (
      typeof rawStatus === 'number' &&
      Number.isInteger(rawStatus) &&
      rawStatus >= 100 &&
      rawStatus <= 599
    ) {
      return `leave request failed (status ${rawStatus})`;
    }
    if (typeof record.code === 'string' && leaveErrorCodePattern.test(record.code)) {
      return `leave request failed (${record.code})`;
    }
  }
  return 'leave request failed';
}

function defaultSendLeave({ port, socketPath, host, word, timeoutMs }: LeaveRequestInput): Promise<void> {
  if (socketPath === undefined && port === undefined) {
    return Promise.reject(new Error('Leave request requires a port or socketPath.'));
  }
  const body = Buffer.from(word, 'utf8');
  return new Promise<void>((resolveLeave, rejectLeave) => {
    let settled = false;
    const req = httpRequest(
      {
        ...(socketPath !== undefined ? { socketPath } : { hostname: '127.0.0.1', port }),
        method: 'POST',
        path: '/auth/leave',
        headers: {
          Host: host,
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(body.byteLength),
          Connection: 'close',
        },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          if (res.statusCode === 200) {
            finish();
          } else {
            finish(new LeaveHttpError(res.statusCode ?? 0));
          }
        });
        res.on('error', (cause) => finish(cause));
      },
    );
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        destroySocket(req);
        rejectLeave(error);
      } else {
        resolveLeave();
      }
    };
    const timer = setTimeout(() => {
      const timeoutError: NodeJS.ErrnoException = new Error('Timed out waiting for home to leave.');
      timeoutError.code = 'ETIMEDOUT';
      finish(timeoutError);
    }, timeoutMs);
    req.on('error', (cause) => finish(cause));
    const endFailure = endSocket(req, body);
    if (endFailure !== undefined) {
      finish(endFailure);
    }
  });
}
const errorsWithCleanupFailure = new WeakSet<object>();
const abortedStartupCleanupFailures = new WeakSet<object>();

export function hasHostCleanupFailed(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && errorsWithCleanupFailure.has(cause);
}

export function hasAbortedHostCleanupFailed(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && abortedStartupCleanupFailures.has(cause);
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function safeLog(log: ((home: string, line: string) => void) | undefined, home: string, line: string): void {
  if (!log) return;
  try {
    const out: unknown = log(home, line);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && 'then' in out) {
      const then = (out as { then?: unknown }).then;
      if (typeof then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    }
  } catch {
    void 0;
  }
}

export function validateHostDomain(domain: string): void {
  if (
    typeof domain !== 'string' ||
    domain.length === 0 ||
    domain.length > maxDomainLength ||
    isIP(domain) !== 0 ||
    !domainPattern.test(domain)
  ) {
    const safeDomain =
      typeof domain === 'string' ? domain.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ') : 'invalid';
    throw new Error(`Invalid host domain "${safeDomain}".`);
  }
  parseHttpsOrigin(`https://app.${domain}`, 'domain');
}

function resolveServerCliPath(): string {
  const serverIndexPath = fileURLToPath(import.meta.resolve('@flightdeck/server'));
  return resolve(dirname(serverIndexPath), 'cli.ts');
}

function makeAbortError(): Error {
  const error = new Error('Host startup was aborted.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(cause: unknown): boolean {
  try {
    return cause instanceof Error && cause.name === 'AbortError';
  } catch {
    return false;
  }
}

function listenNetServer(
  server: NetServer,
  port: number,
  host: string,
  closeTimeoutMs: number,
  signal?: AbortSignal,
  onAbortCleanupFailure?: (cause: unknown) => void,
  onLateBindCleanupFailure?: (cause: unknown) => void,
): Promise<number> {
  return bindAbortableServer({
    listenerName: 'router',
    server,
    port,
    host,
    signal,
    closeTimeoutMs,
    makeAbortError,
    closeBoundServer: (budgetMs) => closeRouter(server, { timeoutMs: budgetMs }),
    onAbortCleanupFailure,
    onLateBindCleanupFailure,
  });
}

export async function startHost(options: HostOptions): Promise<Host> {
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) {
      throw makeAbortError();
    }
  };
  throwIfAborted();

  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new Error('Data folder cannot be empty.');
  }
  validateHostDomain(options.domain);

  const listenPort = options.listen ?? 0;
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error(`Invalid listen port "${String(options.listen)}". Use a port between 0 and 65535.`);
  }

  const requestedFrontDoorPort = options.frontDoorPort ?? 0;
  if (
    !Number.isInteger(requestedFrontDoorPort) ||
    requestedFrontDoorPort < 0 ||
    requestedFrontDoorPort > 65535
  ) {
    throw new Error(
      `Invalid front door port "${String(options.frontDoorPort)}". Use a port between 0 and 65535.`,
    );
  }

  const listenHost = options.listenHost ?? defaultListenHost;
  if (
    typeof listenHost !== 'string' ||
    listenHost.trim().length === 0 ||
    listenHost.trim() !== listenHost ||
    hasControlChars(listenHost)
  ) {
    throw new Error('Invalid listen host address.');
  }

  const requestedHealthPort = options.healthListen;
  if (
    requestedHealthPort !== undefined &&
    (!Number.isInteger(requestedHealthPort) || requestedHealthPort < 0 || requestedHealthPort > 65535)
  ) {
    throw new Error(
      `Invalid health listen port "${String(options.healthListen)}". Use a port between 0 and 65535.`,
    );
  }

  const healthListenHost = options.healthListenHost ?? defaultListenHost;
  if (
    typeof healthListenHost !== 'string' ||
    healthListenHost.trim().length === 0 ||
    healthListenHost.trim() !== healthListenHost ||
    hasControlChars(healthListenHost)
  ) {
    throw new Error('Invalid health listen host address.');
  }

  const drainMs = options.drainMs ?? 0;
  if (!Number.isSafeInteger(drainMs) || drainMs < 0 || drainMs > maxDrainMs) {
    throw new Error(`Invalid drainMs: expected an integer between 0 and ${maxDrainMs}.`);
  }
  if (drainMs > 0 && requestedHealthPort === undefined) {
    throw new Error('drainMs greater than 0 requires healthListen.');
  }

  const proxyProtocol = options.proxyProtocol === true;
  const maxPerIp = options.maxPerIp ?? (proxyProtocol ? defaultProxyMaxPerIp : undefined);
  const maxUndecidedPerIp =
    options.maxUndecidedPerIp ?? (proxyProtocol ? defaultProxyMaxUndecidedPerIp : undefined);
  const maxFrontDoorPerIp =
    options.maxFrontDoorPerIp ?? (proxyProtocol ? defaultProxyMaxFrontDoorPerIp : undefined);
  const maxPerHomePerIp =
    options.maxPerHomePerIp ?? (proxyProtocol ? defaultProxyMaxPerHomePerIp : undefined);
  const maxNewConnectionsPerIpPerMinute =
    options.maxNewConnectionsPerIpPerMinute ??
    (proxyProtocol ? defaultProxyMaxNewConnectionsPerIpPerMinute : undefined);
  const maxExchangesPerIp =
    options.maxExchangesPerIp ?? (proxyProtocol ? defaultProxyMaxExchangesPerIp : undefined);
  const frontDoorRateLimit =
    options.frontDoorRateLimit ?? (proxyProtocol ? defaultProxyFrontDoorRateLimit : undefined);
  const trackFrontDoorClientIp =
    proxyProtocol || maxExchangesPerIp !== undefined || frontDoorRateLimit !== undefined;

  if ((options.ports === undefined) === (options.sockets === undefined)) {
    throw new Error('Host requires either ports or sockets, not both.');
  }

  let portRange: { readonly first: number; readonly count: number } | undefined;
  let socketsConfig: { readonly dir: string; readonly maxHomes: number } | undefined;
  if (options.ports !== undefined) {
    const { first, count } = options.ports;
    if (
      !Number.isInteger(first) ||
      first < 1 ||
      first > 65535 ||
      !Number.isInteger(count) ||
      count < 2 ||
      first + count - 1 > 65535
    ) {
      throw new Error('Invalid home port range: need at least 2 ports within 1..65535.');
    }
    portRange = { first, count };
  } else if (options.sockets !== undefined) {
    const { dir, maxHomes } = options.sockets;
    if (typeof dir !== 'string' || dir.trim().length === 0 || hasControlChars(dir)) {
      throw new Error('Invalid socket directory.');
    }
    if (!Number.isInteger(maxHomes) || maxHomes < 1 || maxHomes > 65535) {
      throw new Error('Invalid maxHomes: expected an integer between 1 and 65535.');
    }
    const resolvedDir = resolve(dir);
    if (
      Buffer.byteLength(join(resolvedDir, sampleSocketHomeName, 'dashboard.sock'), 'utf8') >
      maxUnixSocketPathBytes
    ) {
      throw new Error(`Socket directory path is too long (exceeds ${maxUnixSocketPathBytes} bytes).`);
    }
    socketsConfig = { dir: resolvedDir, maxHomes };
  }

  const maxHomes = socketsConfig !== undefined ? socketsConfig.maxHomes : Math.floor(portRange!.count / 2);
  const isHomePort = (port: number): boolean =>
    portRange !== undefined && port >= portRange.first && port < portRange.first + portRange.count;
  if (listenPort > 0 && isHomePort(listenPort)) {
    throw new Error('The router listen port must not fall inside the home port range.');
  }
  if (requestedFrontDoorPort > 0 && isHomePort(requestedFrontDoorPort)) {
    throw new Error('The front door listen port must not fall inside the home port range.');
  }
  if (requestedHealthPort !== undefined && requestedHealthPort > 0 && isHomePort(requestedHealthPort)) {
    throw new Error('The health listen port must not fall inside the home port range.');
  }
  if (listenPort > 0 && requestedFrontDoorPort > 0 && listenPort === requestedFrontDoorPort) {
    throw new Error('The router listen port and the front door listen port must not be the same.');
  }
  if (requestedHealthPort !== undefined && requestedHealthPort > 0) {
    if (listenPort > 0 && requestedHealthPort === listenPort) {
      throw new Error('The health listen port and the router listen port must not be the same.');
    }
    if (requestedFrontDoorPort > 0 && requestedHealthPort === requestedFrontDoorPort) {
      throw new Error('The health listen port and the front door listen port must not be the same.');
    }
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0 || readyTimeoutMs > longestTimerMs) {
    throw new Error('Invalid host readyTimeoutMs.');
  }

  const closeTimeoutMs = options.closeTimeoutMs ?? defaultRouterCloseTimeoutMs;
  if (!Number.isFinite(closeTimeoutMs) || closeTimeoutMs <= 0 || closeTimeoutMs > longestTimerMs) {
    throw new Error('Invalid host closeTimeoutMs.');
  }

  const childStopGraceMs = options.childStopGraceMs ?? defaultGraceMs;
  if (!Number.isFinite(childStopGraceMs) || childStopGraceMs < 0 || childStopGraceMs > longestTimerMs) {
    throw new Error('Invalid host childStopGraceMs.');
  }

  const childPostKillTimeoutMs = options.childPostKillTimeoutMs ?? defaultPostKillTimeoutMs;
  if (
    !Number.isFinite(childPostKillTimeoutMs) ||
    childPostKillTimeoutMs < 0 ||
    childPostKillTimeoutMs > longestTimerMs
  ) {
    throw new Error('Invalid host childPostKillTimeoutMs.');
  }

  const { domain } = options;
  const now = options.now ?? Date.now;
  const sendLeave = options.sendLeave ?? defaultSendLeave;
  const frontDoorHost = `app.${domain}`;
  const frontDoorOrigin = `https://${frontDoorHost}`;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicTicketKey = ticketKeyText(publicKey);
  const seal: Sealer = (claims) => sealTicket(claims, privateKey);

  const serverCliPath = resolveServerCliPath();

  throwIfAborted();
  const resolvedDataDir = resolve(options.dataDir);
  if (socketsConfig !== undefined && pathsOverlap(resolvedDataDir, socketsConfig.dir)) {
    throw new Error('Socket directory must not overlap the host data directory.');
  }

  let homeCtlConfig: HomeCtlConfig | undefined;
  let homeCtlClient: HomeCtlClient | undefined;
  if (options.isolation !== undefined) {
    if (socketsConfig === undefined) {
      throw new Error('Isolation requires --socket-dir and --max-homes.');
    }
    homeCtlConfig = loadHomeCtlConfig(options.isolation.configPath, {
      requireRootOwner:
        options.isolation.verifyRootOwned ??
        (options.isolation.useSudo === true || process.geteuid?.() === 0),
    });
    if (homeCtlConfig.dataDir !== resolvedDataDir) {
      throw new Error('home-ctl config dataDir does not match --data.');
    }
    if (homeCtlConfig.socketDir !== socketsConfig.dir) {
      throw new Error('home-ctl config socketDir does not match --socket-dir.');
    }
    if (homeCtlConfig.domain !== domain.toLowerCase()) {
      throw new Error('home-ctl config domain does not match --domain.');
    }
    if (homeCtlConfig.frontDoor !== frontDoorOrigin) {
      throw new Error('home-ctl config frontDoor does not match https://app.<domain>.');
    }
    if (socketsConfig.maxHomes > homeCtlConfig.uidCount) {
      throw new Error('maxHomes exceeds the configured home-ctl UID range.');
    }
    if (options.isolation.enforceHostIdentity !== false) {
      if (process.getuid?.() !== homeCtlConfig.hostUid || process.getgid?.() !== homeCtlConfig.hostGid) {
        throw new Error('Host process UID/GID does not match home-ctl config hostUid/hostGid.');
      }
    }
    homeCtlClient = createHomeCtlClient({
      config: homeCtlConfig,
      configPath: options.isolation.configPath,
      homeCtlPath: options.isolation.homeCtlPath,
      useSudo: options.isolation.useSudo,
    });
    await homeCtlClient.prepareRoots();
    throwIfAborted();
  }

  if (homeCtlClient === undefined && !existsSync(resolvedDataDir)) {
    mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  }
  const releaseLock = acquireHostLock(resolvedDataDir);

  let directory: Directory | undefined;
  let directoryClosed = false;
  let lockReleased = false;
  let deferredLockReleaseScheduled = false;
  let supervisor: HomeSupervisor | undefined;
  const releaseHostLockNow = (): void => {
    if (lockReleased) return;
    lockReleased = true;
    releaseLock();
  };
  let frontDoor: RunningFrontDoor | undefined;
  let frontDoorServer: FrontDoorServer | undefined;
  let healthServer: HealthServer | undefined;
  let router: NetServer | undefined;
  let routerClosedCleanly = false;
  let healthServerClosedCleanly = false;
  let frontDoorStoppedCleanly = false;
  let frontDoorServerClosedCleanly = false;
  let started = false;
  let draining = false;
  interface FrontDoorIpEntry {
    readonly ip: string;
    bound: boolean;
  }
  const frontDoorPortIps = new Map<number, FrontDoorIpEntry[]>();
  const socketClientIps = new WeakMap<Socket, string>();
  const socketBoundEntries = new WeakMap<Socket, FrontDoorIpEntry>();
  const routerSockets = new Set<Socket>();
  const deletingHomes = new Set<string>();
  const activeRemovals = new Set<Promise<boolean>>();
  const startupCleanupFailures: unknown[] = [];
  let canReportStartupCleanupFailures = true;
  const recordLateBindCleanupFailure = (lateCause: unknown): void => {
    if (canReportStartupCleanupFailures) {
      startupCleanupFailures.push(lateCause);
    }
  };
  const stickyCloseFailures: Error[] = [];
  let closing = false;
  let completedCleanClose: Promise<void> | undefined;
  let inFlightClose: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (completedCleanClose !== undefined) return completedCleanClose;
    if (inFlightClose !== undefined) return inFlightClose;
    draining = true;
    healthServer?.setDraining();
    if (options.signal !== undefined) {
      signalCleanupListeners.get(options.signal)?.();
    }
    const removalsAtClose = [...activeRemovals];
    let removalsEnded = removalsAtClose.length === 0;
    const removalOutcomes = Promise.allSettled(removalsAtClose).then((outcomes) => {
      removalsEnded = true;
      return outcomes;
    });
    const currentClose = (async () => {
      const failures: Error[] = [];
      const seenFailures = new Set<Error>();
      const pushFailure = (cause: unknown): void => {
        const flat: Error[] = [];
        flattenCloseErrors(cause, flat);
        for (const item of flat) {
          if (!seenFailures.has(item)) {
            seenFailures.add(item);
            failures.push(item);
          }
        }
      };
      const pushStickyFailure = (cause: unknown): void => {
        const flat: Error[] = [];
        flattenCloseErrors(cause, flat);
        for (const item of flat) {
          stickyCloseFailures.push(item);
          pushFailure(item);
        }
      };
      for (const item of startupCleanupFailures) {
        pushFailure(item);
      }
      for (const item of stickyCloseFailures) {
        pushFailure(item);
      }
      if (started && drainMs > 0) {
        await new Promise<void>((resolveDrain) => {
          setTimeout(resolveDrain, drainMs);
        });
      }
      closing = true;

      try {
        let closeDeadlineAt = Date.now() + closeTimeoutMs;
        const remainingCloseMs = (): number => Math.max(0, closeDeadlineAt - Date.now());

        if (router !== undefined && !routerClosedCleanly) {
          try {
            await closeRouter(router, { timeoutMs: remainingCloseMs() });
            routerClosedCleanly = true;
          } catch (cause) {
            pushFailure(cause);
          }
        }

        if (healthServer !== undefined && !healthServerClosedCleanly) {
          try {
            await healthServer.close({ timeoutMs: remainingCloseMs() });
            healthServerClosedCleanly = true;
          } catch (cause) {
            pushFailure(cause);
          }
        }

        if (routerSockets.size > 0) {
          const socketWaits: Promise<void>[] = [];
          for (const socket of [...routerSockets]) {
            if (socket.closed) continue;
            if (hasSocketDestroyFailed(socket)) {
              const prev = socketDestroyFailure(socket);
              if (prev !== undefined) {
                pushFailure(prev);
              }
              continue;
            }
            const closed = new Promise<void>((resolveSocket) => {
              socket.once('close', () => resolveSocket());
            });
            if (!socket.destroyed) {
              const err = destroySocket(socket);
              if (err !== undefined) {
                pushFailure(err);
                continue;
              }
            }
            socketWaits.push(closed);
          }
          if (socketWaits.length > 0) {
            let fallbackTimedOut = false;
            let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
            const fallbackDeadline = new Promise<void>((resolveFallback) => {
              fallbackTimer = setTimeout(() => {
                fallbackTimer = undefined;
                fallbackTimedOut = true;
                resolveFallback();
              }, remainingCloseMs());
            });
            try {
              await Promise.race([Promise.allSettled(socketWaits), fallbackDeadline]);
            } finally {
              if (fallbackTimer !== undefined) {
                clearTimeout(fallbackTimer);
              }
            }
            if (fallbackTimedOut && routerSockets.size > 0) {
              const unclosed = routerSockets.size;
              pushFailure(
                new Error(
                  `Host router socket close timed out with ${unclosed} unclosed connection${unclosed === 1 ? '' : 's'}.`,
                ),
              );
            }
          }
        }

        const runStep = async (step: () => Promise<void> | undefined): Promise<void> => {
          await step();
        };

        const waitedForRemovals = !removalsEnded;
        const removalsDone = removalOutcomes.then((outcomes) => {
          for (const outcome of outcomes) {
            if (outcome.status === 'rejected') {
              pushFailure(outcome.reason);
            }
          }
          if (waitedForRemovals) {
            closeDeadlineAt = Date.now() + closeTimeoutMs;
          }
        });

        const runFrontDoorStop = async (): Promise<void> => {
          if (frontDoor === undefined || frontDoorStoppedCleanly) return;
          const door = frontDoor;
          const stopAttempt = new AbortController();
          const pending = Promise.resolve().then(() => door.stop({ signal: stopAttempt.signal }));
          let settled = false;
          let timedOut = false;
          let budget = 0;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = removalsDone.then(
            () =>
              new Promise<void>((resolveDeadline) => {
                if (settled) {
                  resolveDeadline();
                  return;
                }
                budget = remainingCloseMs();
                timer = setTimeout(() => {
                  timer = undefined;
                  timedOut = true;
                  resolveDeadline();
                }, budget);
              }),
          );
          try {
            await Promise.race([pending, deadline]);
          } finally {
            settled = true;
            if (timer !== undefined) {
              clearTimeout(timer);
            }
            if (timedOut) {
              pending.catch(() => undefined);
            }
            stopAttempt.abort();
          }
          if (timedOut) {
            throw new Error(`Front door stop timed out after ${budget}ms.`);
          }
          frontDoorStoppedCleanly = true;
        };

        const runFrontDoorServerClose = async (): Promise<void> => {
          if (frontDoorServer === undefined || frontDoorServerClosedCleanly) return;
          await frontDoorServer.close({ timeoutMs: remainingCloseMs() });
          frontDoorServerClosedCleanly = true;
        };

        const doorStopPromise = runFrontDoorStop();
        const doorServerClosePromise = runFrontDoorServerClose();
        void doorStopPromise.catch(() => undefined);
        void doorServerClosePromise.catch(() => undefined);
        await removalsDone;
        const results = await Promise.allSettled([
          runStep(() => {
            const probeBudget = remainingCloseMs();
            return supervisor?.close({
              timeoutMs: probeBudget,
              childStopTimeoutMs: Math.min(
                longestTimerMs,
                childStopGraceMs + childPostKillTimeoutMs + probeBudget,
              ),
            });
          }),
          doorStopPromise,
          doorServerClosePromise,
        ]);
        for (const result of results) {
          if (result.status === 'rejected') {
            pushFailure(result.reason);
          }
        }

        if (!directoryClosed && directory !== undefined) {
          directoryClosed = true;
          try {
            directory.close();
          } catch (cause) {
            pushStickyFailure(cause);
          }
        }
      } finally {
        frontDoorPortIps.clear();
        if (!lockReleased) {
          if (homeCtlClient !== undefined && supervisor !== undefined && supervisor.hasUnsettledRuns()) {
            if (!deferredLockReleaseScheduled) {
              deferredLockReleaseScheduled = true;
              const deferred: Promise<void> = supervisor.whenRunsSettled().then(() => {
                try {
                  releaseHostLockNow();
                } catch (cause) {
                  const flat: Error[] = [];
                  flattenCloseErrors(cause, flat);
                  for (const item of flat) {
                    stickyCloseFailures.push(item);
                  }
                } finally {
                  pendingDeferredHostLocks.delete(deferred);
                }
              });
              pendingDeferredHostLocks.add(deferred);
              void deferred;
            }
          } else {
            try {
              releaseHostLockNow();
            } catch (cause) {
              pushStickyFailure(cause);
            }
          }
        }
      }

      for (const item of stickyCloseFailures) {
        pushFailure(item);
      }
      for (const item of startupCleanupFailures) {
        pushFailure(item);
      }

      if (failures.length > 0) {
        throw new AggregateError(failures, 'Failed to close Flightdeck host cleanly.', {
          cause: failures[0],
        });
      }
    })();

    inFlightClose = currentClose;
    void currentClose.then(
      () => {
        completedCleanClose = currentClose;
        inFlightClose = undefined;
      },
      () => {
        inFlightClose = undefined;
      },
    );
    return currentClose;
  };

  try {
    throwIfAborted();
    directory = openDirectory(join(resolvedDataDir, 'directory.sqlite'));
    const activeDirectory = directory;

    throwIfAborted();
    for (const existingHome of activeDirectory.homes()) {
      if (homeCtlConfig !== undefined) {
        if (existingHome.uid === undefined) {
          throw new Error(`Directory home "${existingHome.name}" has no assigned UID for isolated mode.`);
        }
        validateHomeUidInRange(existingHome.uid, homeCtlConfig);
      } else if (existingHome.uid !== undefined) {
        throw new Error(
          'Directory contains isolated homes with assigned UIDs; start with --home-ctl-config.',
        );
      }
    }

    const homesDir = join(resolvedDataDir, 'homes');
    if (homeCtlClient !== undefined) {
      const candidateEntries = new Set<string>();
      for (const item of activeDirectory.unreleasedRetiredHomes()) {
        candidateEntries.add(item.name);
      }
      if (assertPlainHomesFolder(resolvedDataDir)) {
        for (const entry of readdirSync(homesDir)) {
          candidateEntries.add(entry);
        }
      }
      if (socketsConfig !== undefined && assertPlainSocketFolder(socketsConfig.dir)) {
        for (const entry of readdirSync(socketsConfig.dir)) {
          candidateEntries.add(entry);
        }
      }
      for (const entry of [...candidateEntries].sort()) {
        throwIfAborted();
        const retired = activeDirectory.retiredHome(entry);
        if (retired === undefined) continue;
        if (retired.uid !== undefined) {
          try {
            const removed = await homeCtlClient.remove(entry, retired.uid);
            if (removed.folderRemoved && removed.socketRemoved) {
              activeDirectory.releaseRetiredUid(entry);
            } else if (removed.note !== undefined) {
              writeHostLog(options.log, entry, removed.note);
            }
          } catch (cause) {
            writeHostLog(
              options.log,
              entry,
              `failed to clean retired isolated home: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          }
        } else {
          const folderRemoved = deleteHomeFolder(resolvedDataDir, entry, options.log);
          if (folderRemoved && socketsConfig !== undefined) {
            await deleteHomeSocketFolder(socketsConfig.dir, entry, options.log);
          }
        }
      }
    } else {
      const keptRetiredHomes = new Set<string>();
      const startupEntries = assertPlainHomesFolder(resolvedDataDir) ? readdirSync(homesDir).sort() : [];
      for (const entry of startupEntries) {
        throwIfAborted();
        if (activeDirectory.retired(entry)) {
          if (!deleteHomeFolder(resolvedDataDir, entry, options.log)) {
            keptRetiredHomes.add(entry);
          }
        }
      }
      if (socketsConfig !== undefined) {
        const socketEntries = assertPlainSocketFolder(socketsConfig.dir)
          ? readdirSync(socketsConfig.dir).sort()
          : [];
        for (const entry of socketEntries) {
          throwIfAborted();
          if (activeDirectory.retired(entry) && !keptRetiredHomes.has(entry)) {
            await deleteHomeSocketFolder(socketsConfig.dir, entry, options.log);
          }
        }
      }
    }
    throwIfAborted();

    const launcher =
      homeCtlClient !== undefined && homeCtlConfig !== undefined && options.isolation !== undefined
        ? isolatedLauncher({
            client: homeCtlClient,
            config: homeCtlConfig,
            configPath: options.isolation.configPath,
            homeCtlPath: options.isolation.homeCtlPath,
            useSudo: options.isolation.useSudo,
            graceMs: childStopGraceMs,
            postKillTimeoutMs: childPostKillTimeoutMs,
            log: options.log,
          })
        : nodeLauncher({
            cli: serverCliPath,
            graceMs: childStopGraceMs,
            postKillTimeoutMs: childPostKillTimeoutMs,
            log: options.log,
          });

    supervisor = createSupervisor({
      root: resolvedDataDir,
      domain,
      frontDoor: frontDoorOrigin,
      ticketKey: publicTicketKey,
      launcher,
      ...(socketsConfig !== undefined ? { sockets: socketsConfig } : { ports: portRange! }),
      ...(homeCtlConfig !== undefined
        ? {
            skipDirSetup: true,
            uidOf: (name: string) => activeDirectory.home(name)?.uid,
          }
        : {}),
      startupTimeoutMs: options.startupTimeoutMs,
      closeTimeoutMs,
      log: options.log,
    });
    const activeSupervisor = supervisor;

    const executeRemove = async (name: string, account?: Account): Promise<boolean> => {
      if (!isName(name) || draining || closing || deletingHomes.has(name)) {
        return false;
      }
      const homeRecord = activeDirectory.home(name);
      if (homeRecord === undefined) {
        return false;
      }
      if (account !== undefined) {
        const isMember = activeDirectory
          .membersOf(name)
          .some(
            (member) =>
              member.id === account.id &&
              member.issuer === account.issuer &&
              member.subject === account.subject,
          );
        if (!isMember) {
          return false;
        }
      }

      deletingHomes.add(name);
      const task = (async (): Promise<boolean> => {
        try {
          const currentRoute = activeSupervisor.route(name);
          if (currentRoute.state === 'running') {
            const homeHost = `${name}.${domain}`;
            const leaveWord = sealLeave(
              {
                v: 1,
                kind: 'leave',
                home: homeHost,
                id: randomBytes(16).toString('base64url'),
                at: now(),
              },
              privateKey,
            );
            let raceTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              const leavePromise = Promise.resolve().then(() =>
                sendLeave({
                  ...(currentRoute.sockets !== undefined
                    ? { socketPath: currentRoute.sockets.dashboard }
                    : { port: currentRoute.ports.dashboard }),
                  host: homeHost,
                  word: leaveWord,
                  timeoutMs: leaveTimeoutMs,
                }),
              );
              void leavePromise.catch(() => undefined);
              const deadlinePromise = new Promise<never>((_resolveDeadline, rejectDeadline) => {
                raceTimer = setTimeout(() => {
                  const timeoutError: NodeJS.ErrnoException = new Error(
                    'Timed out waiting for home to leave.',
                  );
                  timeoutError.code = 'ETIMEDOUT';
                  rejectDeadline(timeoutError);
                }, leaveTimeoutMs);
              });
              await Promise.race([leavePromise, deadlinePromise]);
            } catch (cause) {
              writeHostLog(options.log, name, formatLeaveFailureLog(cause));
            } finally {
              if (raceTimer !== undefined) {
                clearTimeout(raceTimer);
              }
            }
          } else {
            writeHostLog(options.log, name, `skipping leave request: home is ${currentRoute.state}`);
          }

          await activeSupervisor.remove(name);

          let removedFromDirectory = false;
          try {
            removedFromDirectory = activeDirectory.removeHome(name, now());
          } catch (cause) {
            const reason = cause instanceof Error ? cause.message : 'directory failure';
            writeHostLog(options.log, name, `failed to remove home from directory: ${reason}`);
            return false;
          }
          if (!removedFromDirectory) {
            return false;
          }

          if (homeCtlClient !== undefined && homeRecord.uid !== undefined) {
            let folderRemoved = false;
            let socketRemoved = false;
            let note: string | undefined;
            try {
              const removed = await homeCtlClient.remove(name, homeRecord.uid);
              folderRemoved = removed.folderRemoved;
              socketRemoved = removed.socketRemoved;
              note = removed.note;
            } catch (cause) {
              note = cause instanceof Error ? cause.message : String(cause);
            }
            if (folderRemoved && socketRemoved) {
              activeDirectory.releaseRetiredUid(name);
            } else if (note !== undefined) {
              writeHostLog(options.log, name, note);
            }
            writeHostLog(
              options.log,
              name,
              `deleted home ${name} (folder ${folderRemoved ? 'removed' : 'not removed'})`,
            );
            return true;
          }

          const folderRemoved = deleteHomeFolder(resolvedDataDir, name, options.log);
          if (folderRemoved && socketsConfig !== undefined) {
            await deleteHomeSocketFolder(socketsConfig.dir, name, options.log);
          }
          writeHostLog(
            options.log,
            name,
            `deleted home ${name} (folder ${folderRemoved ? 'removed' : 'not removed'})`,
          );
          return true;
        } finally {
          deletingHomes.delete(name);
        }
      })();
      activeRemovals.add(task);
      try {
        return await task;
      } finally {
        activeRemovals.delete(task);
      }
    };

    frontDoor = createFrontDoor({
      origin: frontDoorOrigin,
      domain,
      issuer: options.oidc.issuer,
      clientId: options.oidc.clientId,
      clientSecret: options.oidc.clientSecret,
      directory: activeDirectory,
      seal,
      maxHomes,
      ...(homeCtlConfig !== undefined
        ? { uidRange: { first: homeCtlConfig.uidFirst, count: homeCtlConfig.uidCount } }
        : {}),
      maxExchangesPerIp,
      rateLimit: frontDoorRateLimit,
      readyTimeoutMs,
      allowLoopbackHttp: options.allowLoopbackHttp,
      now,
      remove: (homeName, account) => executeRemove(homeName, account),
      ready: async (homeName) => {
        if (closing || deletingHomes.has(homeName) || activeDirectory.home(homeName) === undefined) {
          return false;
        }
        const ok = await activeSupervisor.waitReady(homeName, readyTimeoutMs);
        if (closing || deletingHomes.has(homeName) || activeDirectory.home(homeName) === undefined) {
          return false;
        }
        return ok;
      },
    });

    const resolveFrontDoorClientIp = trackFrontDoorClientIp
      ? (socket: Socket): string | undefined => {
          const cached = socketClientIps.get(socket);
          if (cached !== undefined) return cached;
          const remotePort = socket.remotePort;
          if (remotePort === undefined) return undefined;
          const queue = frontDoorPortIps.get(remotePort);
          if (queue === undefined) return undefined;
          const entry = queue.find((item) => !item.bound);
          if (entry === undefined) return undefined;
          entry.bound = true;
          socketBoundEntries.set(socket, entry);
          socketClientIps.set(socket, entry.ip);
          return entry.ip;
        }
      : undefined;

    const handleFrontDoorSocketClose = trackFrontDoorClientIp
      ? (remotePort: number | undefined, socket: Socket): void => {
          if (remotePort === undefined) return;
          const queue = frontDoorPortIps.get(remotePort);
          if (queue === undefined) return;
          const boundEntry = socketBoundEntries.get(socket);
          if (boundEntry !== undefined) {
            const index = queue.indexOf(boundEntry);
            if (index >= 0) {
              queue.splice(index, 1);
            }
          } else {
            const index = queue.findIndex((item) => !item.bound);
            if (index >= 0) {
              queue.splice(index, 1);
            }
          }
          if (queue.length === 0) {
            frontDoorPortIps.delete(remotePort);
          }
        }
      : undefined;

    if (requestedFrontDoorPort > 0) {
      throwIfAborted();
      frontDoorServer = await serveFrontDoor(frontDoor, requestedFrontDoorPort, {
        signal: options.signal,
        closeTimeoutMs,
        resolveClientIp: resolveFrontDoorClientIp,
        onSocketClose: handleFrontDoorSocketClose,
        onAbortCleanupFailure: (closeCause) => {
          startupCleanupFailures.push(closeCause);
        },
        onLateBindCleanupFailure: recordLateBindCleanupFailure,
      });
      throwIfAborted();
    } else {
      for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
        throwIfAborted();
        const candidate = await serveFrontDoor(frontDoor, 0, {
          signal: options.signal,
          closeTimeoutMs,
          resolveClientIp: resolveFrontDoorClientIp,
          onSocketClose: handleFrontDoorSocketClose,
          onAbortCleanupFailure: (closeCause) => {
            startupCleanupFailures.push(closeCause);
          },
          onLateBindCleanupFailure: recordLateBindCleanupFailure,
        });
        if (options.signal?.aborted) {
          try {
            await candidate.close({ timeoutMs: closeTimeoutMs });
          } catch (closeCause) {
            startupCleanupFailures.push(closeCause);
          }
          throw makeAbortError();
        }
        if (
          !isHomePort(candidate.port) &&
          (listenPort === 0 || candidate.port !== listenPort) &&
          (requestedHealthPort === undefined ||
            requestedHealthPort === 0 ||
            candidate.port !== requestedHealthPort)
        ) {
          frontDoorServer = candidate;
          break;
        }
        try {
          await candidate.close({ timeoutMs: closeTimeoutMs });
        } catch (closeCause) {
          startupCleanupFailures.push(closeCause);
          throw closeCause;
        }
        throwIfAborted();
      }
      if (frontDoorServer === undefined) {
        throw new ListenerPortRangeError(
          'frontDoor',
          'The front door listener found no port outside the home port range.',
        );
      }
    }

    if (requestedHealthPort !== undefined) {
      if (requestedHealthPort > 0) {
        throwIfAborted();
        healthServer = await serveHealthCheck(requestedHealthPort, healthListenHost, {
          initialState: 'starting',
          signal: options.signal,
          closeTimeoutMs,
          onAbortCleanupFailure: (closeCause) => {
            startupCleanupFailures.push(closeCause);
          },
          onLateBindCleanupFailure: recordLateBindCleanupFailure,
        });
        throwIfAborted();
      } else {
        for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
          throwIfAborted();
          const candidate = await serveHealthCheck(0, healthListenHost, {
            initialState: 'starting',
            signal: options.signal,
            closeTimeoutMs,
            onAbortCleanupFailure: (closeCause) => {
              startupCleanupFailures.push(closeCause);
            },
            onLateBindCleanupFailure: recordLateBindCleanupFailure,
          });
          if (options.signal?.aborted) {
            try {
              await candidate.close({ timeoutMs: closeTimeoutMs });
            } catch (closeCause) {
              startupCleanupFailures.push(closeCause);
            }
            throw makeAbortError();
          }
          if (
            !isHomePort(candidate.port) &&
            candidate.port !== frontDoorServer.port &&
            (listenPort === 0 || candidate.port !== listenPort)
          ) {
            healthServer = candidate;
            break;
          }
          try {
            await candidate.close({ timeoutMs: closeTimeoutMs });
          } catch (closeCause) {
            startupCleanupFailures.push(closeCause);
            throw closeCause;
          }
          throwIfAborted();
        }
        if (healthServer === undefined) {
          throw new ListenerPortRangeError(
            'health',
            'The health listener found no port outside the home port range.',
          );
        }
      }
    }

    router = createRouter({
      domain,
      frontDoor: { name: frontDoorHost, port: frontDoorServer.port },
      lookup: activeSupervisor.route,
      proxyProtocol,
      maxPerIp,
      maxUndecidedPerIp,
      maxFrontDoorPerIp,
      maxPerHomePerIp,
      maxNewConnectionsPerIpPerMinute,
      now,
      onFrontDoorConnect: trackFrontDoorClientIp
        ? (localPort, clientIp) => {
            let queue = frontDoorPortIps.get(localPort);
            if (queue === undefined) {
              queue = [];
              frontDoorPortIps.set(localPort, queue);
            }
            queue.push({ ip: clientIp, bound: false });
          }
        : undefined,
    });
    router.on('connection', (socket) => {
      if (closing) {
        destroySocket(socket);
        return;
      }
      if (router !== undefined && !isTrackedRouter(router)) {
        routerSockets.add(socket);
        socket.on('close', () => {
          routerSockets.delete(socket);
        });
      }
    });

    for (const home of activeDirectory.homes()) {
      throwIfAborted();
      try {
        activeSupervisor.start(home.name);
      } catch (cause) {
        if (cause instanceof NoFreePortsError) {
          activeSupervisor.park(home.name);
          safeLog(
            options.log,
            home.name,
            socketsConfig !== undefined ? 'no free home slots' : 'no free ports',
          );
          continue;
        }
        throw cause;
      }
    }

    const recordRouterAbortFailure = (closeCause: unknown) => {
      startupCleanupFailures.push(closeCause);
      router = undefined;
    };
    let boundPort: number | undefined;
    if (listenPort > 0) {
      throwIfAborted();
      boundPort = await listenNetServer(
        router,
        listenPort,
        listenHost,
        closeTimeoutMs,
        options.signal,
        recordRouterAbortFailure,
        recordLateBindCleanupFailure,
      );
      throwIfAborted();
    } else {
      for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
        throwIfAborted();
        const candidatePort = await listenNetServer(
          router,
          0,
          listenHost,
          closeTimeoutMs,
          options.signal,
          recordRouterAbortFailure,
          recordLateBindCleanupFailure,
        );
        if (options.signal?.aborted) {
          try {
            await closeRouter(router, { timeoutMs: closeTimeoutMs });
          } catch (closeCause) {
            startupCleanupFailures.push(closeCause);
            router = undefined;
          }
          throw makeAbortError();
        }
        if (
          !isHomePort(candidatePort) &&
          candidatePort !== frontDoorServer.port &&
          candidatePort !== healthServer?.port
        ) {
          boundPort = candidatePort;
          break;
        }
        try {
          await closeRouter(router, { timeoutMs: closeTimeoutMs });
        } catch (closeCause) {
          startupCleanupFailures.push(closeCause);
          router = undefined;
          throw closeCause;
        }
        throwIfAborted();
      }
      if (boundPort === undefined) {
        throw new ListenerPortRangeError(
          'router',
          'The router listener found no port outside the home port range.',
        );
      }
    }

    canReportStartupCleanupFailures = false;
    healthServer?.setReady();
    started = true;
    return {
      port: boundPort,
      frontDoorPort: frontDoorServer.port,
      ...(healthServer !== undefined ? { healthPort: healthServer.port } : {}),
      stopHome: (name) => activeSupervisor.stop(name),
      removeHome: (name) => executeRemove(name),
      close,
    };
  } catch (cause) {
    const abortedStartup = isAbortError(cause);
    try {
      await close();
    } catch (closeCause) {
      canReportStartupCleanupFailures = false;
      if (abortedStartup) {
        if (closeCause !== null && typeof closeCause === 'object') {
          errorsWithCleanupFailure.add(closeCause);
          abortedStartupCleanupFailures.add(closeCause);
        }
        throw closeCause;
      }
      let startMessage = 'Host startup failed.';
      try {
        if (cause instanceof Error && typeof cause.message === 'string' && cause.message.length > 0) {
          startMessage = cause.message;
        } else if (typeof cause === 'string' && cause.length > 0) {
          startMessage = cause;
        }
      } catch {
        startMessage = 'Host startup failed.';
      }
      const rawCleanupErrors: Error[] = [];
      flattenCloseErrors(closeCause, rawCleanupErrors);
      const cleanupErrors = rawCleanupErrors.filter((item) => item !== cause);
      if (cleanupErrors.length === 0) {
        if (cause !== null && typeof cause === 'object') {
          errorsWithCleanupFailure.add(cause);
        }
        throw cause;
      }
      const combined = new AggregateError([cause, ...cleanupErrors], startMessage, { cause });
      errorsWithCleanupFailure.add(combined);
      throw combined;
    } finally {
      canReportStartupCleanupFailures = false;
    }
    throw cause;
  }
}
