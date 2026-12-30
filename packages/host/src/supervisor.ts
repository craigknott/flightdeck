import { chmodSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { types } from 'node:util';
import { destroySocket, flattenCloseErrors, hasSocketDestroyFailed, toCloseError } from './sockets.ts';
import type { HomePorts, HomeSockets, Launched, Launcher, Lookup, Route } from './types.ts';

const maxUnixSocketPathBytes = 103;
const sampleSocketHomeName = 'a'.repeat(10);

export function canonicalizePath(targetPath: string): string {
  const missing: string[] = [];
  let current = resolve(targetPath);
  for (;;) {
    try {
      return join(realpathSync(current), ...missing);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw cause;
      }
      const parent = dirname(current);
      if (parent === current) {
        return resolve(targetPath);
      }
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function isWithinOrEqual(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function pathsOverlap(firstPath: string, secondPath: string): boolean {
  const first = canonicalizePath(firstPath);
  const second = canonicalizePath(secondPath);
  return isWithinOrEqual(first, second) || isWithinOrEqual(second, first);
}

function hasSocketControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertPlainDir(dir: string, label: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      return;
    }
    throw cause;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} ${dir} must be a plain folder.`);
  }
}

const probeIntervalMs = 200;
const probeTimeoutMs = 2_000;
const defaultStartupTimeoutMs = 60_000;
const defaultPortReuseCooldownMs = 10_000;
const longestTimerMs = 2_147_483_647;
const initialBackoffMs = 1_000;
const maxBackoffMs = 30_000;
const resetRunningMs = 60_000;
const maxProbeBytes = 8_192;
const homeNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const okStatusPattern = /^HTTP\/1\.[01] 200(?:\s|$)/;

export class NoFreePortsError extends Error {
  override readonly name = 'NoFreePortsError';
}

export interface SupervisorOptions {
  readonly root: string;
  readonly domain: string;
  readonly frontDoor: string;
  readonly ticketKey: string;
  readonly launcher: Launcher;
  readonly ports?: { readonly first: number; readonly count: number };
  readonly sockets?: { readonly dir: string; readonly maxHomes: number };
  readonly startupTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly portReuseCooldownMs?: number;
  readonly probe?: (port: number, host: string) => Promise<boolean>;
  readonly probeSocket?: (socketPath: string, host: string) => Promise<boolean>;
  readonly uidOf?: (name: string) => number | undefined;
  readonly skipDirSetup?: boolean;
  readonly timers?: { set: (run: () => void, ms: number) => unknown; clear: (timer: unknown) => void };
  readonly now?: () => number;
  readonly log?: (home: string, line: string) => void;
}

export interface CloseSupervisorOptions {
  readonly timeoutMs?: number;
  readonly childStopTimeoutMs?: number;
}

export interface Supervisor {
  start(name: string): void;
  stop(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  readonly route: Lookup;
  close(): Promise<void>;
}

export interface HomeSupervisor extends Supervisor {
  waitReady(name: string, timeoutMs?: number): Promise<boolean>;
  park(name: string): void;
  hasUnsettledRuns(): boolean;
  whenRunsSettled(): Promise<void>;
  close(options?: CloseSupervisorOptions): Promise<void>;
}

interface RunningProbe {
  readonly result: Promise<boolean>;
  readonly closed: Promise<void>;
  readonly isClosed: () => boolean;
  readonly cancel: () => void;
}

interface ReadyWaiter {
  readonly name: string;
  readonly timer: TimerSlot;
  readonly finish: (ok: boolean) => void;
}

interface TimerSlot {
  active: boolean;
  id: unknown;
}

interface StopWaiter {
  readonly resolve: () => void;
  readonly reject: (cause: Error) => void;
}

interface ActiveRun {
  readonly name: string;
  readonly ports?: HomePorts;
  readonly sockets?: HomeSockets;
  readonly launched: Launched;
  readonly startupDeadlineTimer: TimerSlot;
  readonly probeTimer: TimerSlot;
  readonly probeDeadlineTimer: TimerSlot;
  childReady: boolean;
  probeCancelled: boolean;
  stopRequested: boolean;
  ownerStopped: boolean;
  ended: boolean;
  runningAt: number | undefined;
  stopError: Error | undefined;
  stopSettled: boolean;
  readonly stopWaiters: Set<StopWaiter>;
  readonly activeProbes: Set<RunningProbe>;
  readonly probeFailures: Set<Error>;
}

interface HomeRecord {
  readonly name: string;
  desired: 'running' | 'stopped' | 'removed';
  ready: boolean;
  nextWaitMs: number;
  readonly restartTimer: TimerSlot;
  active: ActiveRun | undefined;
}

const defaultTimers = {
  set: (run: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeout(run, ms),
  clear: (timer: unknown): void => {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  },
};

function isHealthzOk(raw: Buffer): boolean {
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0) return false;
  const head = raw.subarray(0, split).toString('latin1');
  const lines = head.split('\r\n');
  const statusLine = lines[0] ?? '';
  if (!okStatusPattern.test(statusLine)) return false;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-length' && value !== '2') return false;
    if (name === 'transfer-encoding') return false;
  }
  const body = raw.subarray(split + 4);
  return body.length === 2 && body[0] === 0x6f && body[1] === 0x6b;
}

type ProbeTarget =
  { readonly kind: 'tcp'; readonly port: number } | { readonly kind: 'unix'; readonly path: string };

function createDefaultProbe(
  target: ProbeTarget,
  host: string,
  onFailure: (err: Error) => void,
): RunningProbe {
  const invalidTarget =
    target.kind === 'tcp'
      ? !Number.isInteger(target.port) || target.port < 1 || target.port > 65535
      : target.path.length === 0 || /[\r\n\0]/.test(target.path);
  if (invalidTarget || host.length === 0 || /[\r\n\0]/.test(host)) {
    return {
      result: Promise.resolve(false),
      closed: Promise.resolve(),
      isClosed: () => true,
      cancel: () => undefined,
    };
  }

  let settled = false;
  let ended = false;
  let socketClosed = false;
  let bytes = 0;
  const chunks: Buffer[] = [];
  const socket =
    target.kind === 'unix'
      ? tcpConnect({ path: target.path })
      : tcpConnect({ port: target.port, host: '127.0.0.1' });

  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const markSocketClosed = () => {
    if (socketClosed) return;
    socketClosed = true;
    resolveClosed();
  };
  socket.once('close', markSocketClosed);

  let resolveResult!: (ok: boolean) => void;
  const result = new Promise<boolean>((resolve) => {
    resolveResult = resolve;
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearProbeTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const closeProbeSocket = () => {
    const err = destroySocket(socket);
    if (err !== undefined) {
      onFailure(err);
      markSocketClosed();
    } else if (socket.closed || hasSocketDestroyFailed(socket)) {
      markSocketClosed();
    }
  };

  const finish = (ok: boolean) => {
    clearProbeTimer();
    closeProbeSocket();
    if (settled) return;
    settled = true;
    resolveResult(ok);
  };

  timer = setTimeout(() => finish(false), probeTimeoutMs);

  socket.on('connect', () => {
    if (settled || socket.destroyed) return;
    socket.write(`GET /healthz HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
  });
  socket.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > maxProbeBytes) {
      finish(false);
      return;
    }
    chunks.push(Buffer.from(chunk));
  });
  socket.on('end', () => {
    ended = true;
    finish(isHealthzOk(Buffer.concat(chunks)));
  });
  socket.on('error', () => finish(false));
  socket.on('close', () => {
    markSocketClosed();
    if (!ended) finish(false);
  });

  return {
    result,
    closed: closedPromise,
    isClosed: () => socketClosed,
    cancel: () => finish(false),
  };
}

export function createSupervisor(options: SupervisorOptions): HomeSupervisor {
  const { root, domain, frontDoor, ticketKey, launcher } = options;
  const rawLog = options.log;
  if ((options.ports === undefined) === (options.sockets === undefined)) {
    throw new Error('Supervisor requires either ports or sockets.');
  }
  const portConfig = options.ports;
  let first = 0;
  let count = 0;
  if (portConfig !== undefined) {
    if (
      !Number.isInteger(portConfig.first) ||
      portConfig.first < 1 ||
      portConfig.first > 65535 ||
      !Number.isInteger(portConfig.count) ||
      portConfig.count < 0 ||
      (portConfig.count > 0 && portConfig.first + portConfig.count - 1 > 65535)
    ) {
      throw new Error('Invalid supervisor port range.');
    }
    first = portConfig.first;
    count = portConfig.count;
  }

  let socketConfig: { readonly dir: string; readonly maxHomes: number } | undefined;
  if (options.sockets !== undefined) {
    if (
      typeof options.sockets.dir !== 'string' ||
      options.sockets.dir.trim().length === 0 ||
      hasSocketControlChars(options.sockets.dir)
    ) {
      throw new Error('Invalid supervisor socket directory.');
    }
    if (
      !Number.isInteger(options.sockets.maxHomes) ||
      options.sockets.maxHomes < 1 ||
      options.sockets.maxHomes > 65535
    ) {
      throw new Error('Invalid supervisor maxHomes limit.');
    }
    const resolvedSocketDir = resolve(options.sockets.dir);
    try {
      const existing = lstatSync(resolvedSocketDir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(`Socket folder ${resolvedSocketDir} must be a plain folder.`);
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw cause;
      }
    }
    if (pathsOverlap(root, resolvedSocketDir)) {
      throw new Error('Socket directory must not overlap the host data directory.');
    }
    const worstCasePath = join(resolvedSocketDir, sampleSocketHomeName, 'dashboard.sock');
    if (Buffer.byteLength(worstCasePath, 'utf8') > maxUnixSocketPathBytes) {
      throw new Error(`Socket directory path is too long (exceeds ${maxUnixSocketPathBytes} bytes).`);
    }
    socketConfig = { dir: resolvedSocketDir, maxHomes: options.sockets.maxHomes };
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? defaultStartupTimeoutMs;
  if (
    !Number.isFinite(startupTimeoutMs) ||
    startupTimeoutMs <= probeIntervalMs ||
    startupTimeoutMs > longestTimerMs
  ) {
    throw new Error('Invalid supervisor startup timeout.');
  }

  const defaultCloseTimeoutMs = options.closeTimeoutMs ?? probeTimeoutMs;
  if (
    !Number.isFinite(defaultCloseTimeoutMs) ||
    defaultCloseTimeoutMs < 0 ||
    defaultCloseTimeoutMs > longestTimerMs
  ) {
    throw new Error('Invalid supervisor close timeout.');
  }

  const portReuseCooldownMs = options.portReuseCooldownMs ?? defaultPortReuseCooldownMs;
  if (
    !Number.isFinite(portReuseCooldownMs) ||
    portReuseCooldownMs < 0 ||
    portReuseCooldownMs > longestTimerMs
  ) {
    throw new Error('Invalid supervisor port reuse cooldown.');
  }

  const customProbe = options.probe;
  const customProbeSocket = options.probeSocket;
  const uidOf = options.uidOf;
  const skipDirSetup = options.skipDirSetup === true;
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? (() => Date.now());
  const rawCooldownNow = options.now ?? (() => performance.now());
  let lastCooldownTime: number | undefined;
  function readReleaseCooldownTime(): number | undefined {
    let sample: number;
    try {
      sample = rawCooldownNow();
    } catch {
      return undefined;
    }
    if (!Number.isFinite(sample)) {
      return undefined;
    }
    if (lastCooldownTime === undefined || sample > lastCooldownTime) {
      lastCooldownTime = sample;
    }
    return lastCooldownTime;
  }
  function readTakeCooldownTime(): number | undefined {
    const sample = rawCooldownNow();
    if (!Number.isFinite(sample)) {
      return undefined;
    }
    if (lastCooldownTime === undefined || sample > lastCooldownTime) {
      lastCooldownTime = sample;
    }
    return lastCooldownTime;
  }
  const maxPairs = socketConfig !== undefined ? socketConfig.maxHomes : Math.floor(count / 2);
  const usedPorts = new Set<number>();
  const activeSocketHomes = new Set<string>();
  const releasedPorts = new Map<
    number,
    { readonly home: string; readonly at: number | undefined; readonly seq: number }
  >();
  let releaseSeq = 0;
  const homes = new Map<string, HomeRecord>();
  const settlingRuns = new Set<ActiveRun>();
  const unsettledRuns = new Set<ActiveRun>();
  const unsettledWaiters = new Set<() => void>();
  const readyWaiters = new Set<ReadyWaiter>();
  const allActiveProbes = new Set<RunningProbe>();
  const supervisorProbeFailures = new Set<Error>();
  let cursor = 0;
  let closed = false;

  function settleWaiters(name: string | undefined, ok: boolean): void {
    for (const waiter of [...readyWaiters]) {
      if (name === undefined || waiter.name === name) {
        readyWaiters.delete(waiter);
        clearTimer(waiter.timer);
        waiter.finish(ok);
      }
    }
  }

  function writeLog(home: string, line: string): void {
    if (!rawLog) return;
    try {
      const out: unknown = rawLog(home, line);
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

  function clearTimer(slot: TimerSlot): void {
    if (!slot.active) return;
    const id = slot.id;
    slot.active = false;
    slot.id = undefined;
    timers.clear(id);
  }

  function scheduleTimer(slot: TimerSlot, ms: number, run: () => void): void {
    clearTimer(slot);
    let fired = false;
    slot.active = true;
    const id = timers.set(() => {
      fired = true;
      slot.active = false;
      slot.id = undefined;
      run();
    }, ms);
    if (!fired && slot.active) {
      slot.id = id;
    }
  }

  function takePort(homeName: string): number {
    const currentTime = readTakeCooldownTime();
    let oldestCooling:
      { readonly offset: number; readonly candidate: number; readonly seq: number } | undefined;
    for (let checked = 0; checked < count; checked += 1) {
      const offset = (cursor + checked) % count;
      const candidate = first + offset;
      if (usedPorts.has(candidate)) continue;
      const prev = releasedPorts.get(candidate);
      let releasedAt = prev?.at;
      if (prev !== undefined && releasedAt === undefined && currentTime !== undefined) {
        releasedAt = currentTime;
        releasedPorts.set(candidate, { home: prev.home, at: releasedAt, seq: prev.seq });
      }
      if (
        prev === undefined ||
        prev.home === homeName ||
        portReuseCooldownMs === 0 ||
        (currentTime !== undefined &&
          releasedAt !== undefined &&
          currentTime - releasedAt >= portReuseCooldownMs)
      ) {
        usedPorts.add(candidate);
        cursor = (offset + 1) % count;
        return candidate;
      }
      if (oldestCooling === undefined || prev.seq < oldestCooling.seq) {
        oldestCooling = { offset, candidate, seq: prev.seq };
      }
    }
    if (oldestCooling !== undefined) {
      usedPorts.add(oldestCooling.candidate);
      cursor = (oldestCooling.offset + 1) % count;
      return oldestCooling.candidate;
    }
    throw new NoFreePortsError('No free ports in supervisor range.');
  }

  function allocatePorts(homeName: string): HomePorts {
    const savedCursor = cursor;
    const wall = takePort(homeName);
    try {
      const dashboard = takePort(homeName);
      return { wall, dashboard };
    } catch (cause) {
      usedPorts.delete(wall);
      cursor = savedCursor;
      throw cause;
    }
  }

  function releasePorts(ports: HomePorts, homeName?: string): void {
    usedPorts.delete(ports.wall);
    usedPorts.delete(ports.dashboard);
    if (homeName !== undefined) {
      const at = readReleaseCooldownTime();
      releaseSeq += 1;
      const entry = { home: homeName, at, seq: releaseSeq };
      releasedPorts.set(ports.wall, entry);
      releasedPorts.set(ports.dashboard, entry);
    }
  }

  function occupiedPairs(): number {
    let pairs = 0;
    for (const entry of homes.values()) {
      if (entry.desired === 'running' || entry.active !== undefined) {
        pairs += 1;
      }
    }
    return pairs;
  }

  function cancelProbes(run: ActiveRun): void {
    run.probeCancelled = true;
    clearTimer(run.startupDeadlineTimer);
    clearTimer(run.probeTimer);
    clearTimer(run.probeDeadlineTimer);
    for (const activeProbe of [...run.activeProbes]) {
      activeProbe.cancel();
    }
  }

  async function drainProbes(
    probes: Set<RunningProbe>,
    budgetMs: number,
    failuresOut: Error[],
  ): Promise<void> {
    for (const activeProbe of [...probes]) {
      activeProbe.cancel();
    }
    const pendingCloses: Promise<void>[] = [];
    for (const activeProbe of [...probes]) {
      if (!activeProbe.isClosed()) {
        pendingCloses.push(activeProbe.closed);
      }
    }
    if (pendingCloses.length === 0) {
      return;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolveDeadline) => {
      timer = setTimeout(() => {
        timer = undefined;
        timedOut = true;
        resolveDeadline();
      }, budgetMs);
    });
    try {
      await Promise.race([Promise.allSettled(pendingCloses), deadline]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
    if (timedOut && [...probes].some((item) => !item.isClosed())) {
      failuresOut.push(new Error(`Health probe close timed out after ${budgetMs}ms.`));
    }
  }

  function notifyStopWaiters(run: ActiveRun): void {
    if (run.stopWaiters.size === 0) return;
    if (run.stopError !== undefined) {
      const err = run.stopError;
      const waiters = [...run.stopWaiters];
      run.stopWaiters.clear();
      for (const waiter of waiters) {
        waiter.reject(err);
      }
      return;
    }
    if (run.ended && run.stopSettled) {
      const waiters = [...run.stopWaiters];
      run.stopWaiters.clear();
      for (const waiter of waiters) {
        waiter.resolve();
      }
    }
  }

  function stopRun(run: ActiveRun, byOwner: boolean): void {
    cancelProbes(run);
    if (byOwner) {
      run.ownerStopped = true;
    }
    if (run.stopRequested || run.ended) return;
    run.stopRequested = true;
    run.stopSettled = false;
    settlingRuns.add(run);
    let settled = false;
    const finishSettlement = (cause?: unknown, failed = false) => {
      if (settled) return;
      settled = true;
      run.stopSettled = true;
      settlingRuns.delete(run);
      if (failed) {
        run.stopError = toCloseError(cause);
      }
      notifyStopWaiters(run);
    };
    let stopResult: unknown;
    try {
      stopResult = run.launched.stop();
    } catch (cause) {
      finishSettlement(cause, true);
      return;
    }
    if (types.isPromise(stopResult)) {
      try {
        void Promise.prototype.then.call(
          stopResult,
          () => finishSettlement(),
          (cause: unknown) => finishSettlement(cause, true),
        );
      } catch (cause) {
        finishSettlement(cause, true);
      }
      return;
    }
    try {
      Promise.resolve(stopResult).then(
        () => finishSettlement(),
        (cause: unknown) => finishSettlement(cause, true),
      );
    } catch (cause) {
      finishSettlement(cause, true);
    }
  }

  async function waitRunStopped(
    run: ActiveRun,
    probeBudgetMs = defaultCloseTimeoutMs,
    childStopBudgetMs?: number,
    homeName = 'unknown',
  ): Promise<void> {
    const probeDrainErrors: Error[] = [];
    const childWait = (() => {
      if (run.stopError !== undefined) {
        return Promise.reject(run.stopError);
      }
      if (run.ended && run.stopSettled) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveWait, rejectWait) => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          run.stopWaiters.delete(waiter);
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (err !== undefined) {
            rejectWait(err);
          } else {
            resolveWait();
          }
        };
        const waiter: StopWaiter = {
          resolve: () => finish(),
          reject: (err: Error) => finish(err),
        };
        run.stopWaiters.add(waiter);
        if (childStopBudgetMs !== undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            finish(new Error(`Child stop for home "${homeName}" timed out after ${childStopBudgetMs}ms.`));
          }, childStopBudgetMs);
        }
      });
    })();

    const [childOutcome] = await Promise.allSettled([
      childWait,
      drainProbes(run.activeProbes, probeBudgetMs, probeDrainErrors),
    ]);

    const errors: Error[] = [];
    const seen = new Set<Error>();
    const add = (err: Error) => {
      if (!seen.has(err)) {
        seen.add(err);
        errors.push(err);
      }
    };
    if (childOutcome.status === 'rejected') {
      const flat: Error[] = [];
      flattenCloseErrors(childOutcome.reason, flat);
      for (const item of flat) add(item);
    }
    for (const err of run.probeFailures) add(err);
    for (const err of probeDrainErrors) add(err);

    if (errors.length === 1) {
      throw errors[0]!;
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Failed to stop supervised home cleanly.', { cause: errors[0] });
    }
  }

  function scheduleRestart(home: HomeRecord, runningAt: number | undefined): void {
    if (runningAt !== undefined) {
      try {
        if (now() - runningAt >= resetRunningMs) {
          home.nextWaitMs = initialBackoffMs;
        }
      } catch {
        void 0;
      }
    }
    const waitMs = home.nextWaitMs;
    home.nextWaitMs = Math.min(home.nextWaitMs * 2, maxBackoffMs);
    writeLog(home.name, `exited; restarting in ${waitMs}ms`);
    scheduleTimer(home.restartTimer, waitMs, () => {
      if (
        closed ||
        home.desired !== 'running' ||
        home.active !== undefined ||
        homes.get(home.name) !== home
      ) {
        return;
      }
      try {
        launchNow(home);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        writeLog(home.name, `failed to launch: ${message}`);
        scheduleRestart(home, undefined);
      }
    });
  }

  function scheduleNextProbe(home: HomeRecord, run: ActiveRun): void {
    if (
      closed ||
      run.ended ||
      !run.childReady ||
      run.probeCancelled ||
      home.active !== run ||
      home.desired !== 'running' ||
      home.ready
    ) {
      return;
    }
    scheduleTimer(run.probeTimer, probeIntervalMs, () => {
      if (
        closed ||
        run.ended ||
        !run.childReady ||
        run.probeCancelled ||
        home.active !== run ||
        home.desired !== 'running' ||
        home.ready
      ) {
        return;
      }
      let attemptDone = false;
      const finishAttempt = (ok: boolean) => {
        if (attemptDone) return;
        attemptDone = true;
        clearTimer(run.probeDeadlineTimer);
        if (
          closed ||
          run.ended ||
          !run.childReady ||
          run.probeCancelled ||
          home.active !== run ||
          home.desired !== 'running' ||
          home.ready
        ) {
          return;
        }
        if (ok) {
          clearTimer(run.startupDeadlineTimer);
          home.ready = true;
          try {
            run.runningAt = now();
          } catch {
            run.runningAt = undefined;
          }
          if (run.sockets !== undefined) {
            writeLog(home.name, `running on wall ${run.sockets.wall}, dashboard ${run.sockets.dashboard}`);
          } else if (run.ports !== undefined) {
            writeLog(home.name, `running on wall ${run.ports.wall}, dashboard ${run.ports.dashboard}`);
          }
          settleWaiters(home.name, true);
          return;
        }
        scheduleNextProbe(home, run);
      };

      scheduleTimer(run.probeDeadlineTimer, probeTimeoutMs, () => {
        finishAttempt(false);
      });

      const host = `${home.name}.${domain}`;
      let pending: Promise<boolean>;
      if (run.sockets !== undefined) {
        if (customProbeSocket !== undefined) {
          try {
            pending = customProbeSocket(run.sockets.wall, host);
          } catch {
            finishAttempt(false);
            return;
          }
        } else {
          const runningProbe = createDefaultProbe({ kind: 'unix', path: run.sockets.wall }, host, (err) => {
            run.probeFailures.add(err);
            supervisorProbeFailures.add(err);
          });
          if (!runningProbe.isClosed()) {
            run.activeProbes.add(runningProbe);
            allActiveProbes.add(runningProbe);
            void runningProbe.closed.then(() => {
              run.activeProbes.delete(runningProbe);
              allActiveProbes.delete(runningProbe);
            });
          }
          pending = runningProbe.result;
        }
      } else if (customProbe !== undefined) {
        try {
          pending = customProbe(run.ports!.wall, host);
        } catch {
          finishAttempt(false);
          return;
        }
      } else {
        const runningProbe = createDefaultProbe({ kind: 'tcp', port: run.ports!.wall }, host, (err) => {
          run.probeFailures.add(err);
          supervisorProbeFailures.add(err);
        });
        if (!runningProbe.isClosed()) {
          run.activeProbes.add(runningProbe);
          allActiveProbes.add(runningProbe);
          void runningProbe.closed.then(() => {
            run.activeProbes.delete(runningProbe);
            allActiveProbes.delete(runningProbe);
          });
        }
        pending = runningProbe.result;
      }
      pending.then(
        (result) => finishAttempt(result === true),
        () => finishAttempt(false),
      );
    });
  }

  function launchNow(home: HomeRecord): void {
    const uid = uidOf === undefined ? undefined : uidOf(home.name);
    if (uidOf !== undefined && uid === undefined) {
      throw new Error(`No assigned UID for home "${home.name}".`);
    }
    const dataDir = join(root, 'homes', home.name);
    let ports: HomePorts | undefined;
    let sockets: HomeSockets | undefined;
    let launched: Launched;
    if (socketConfig !== undefined) {
      if (activeSocketHomes.size >= socketConfig.maxHomes) {
        throw new NoFreePortsError('No free home slots in supervisor limit.');
      }
      if (!skipDirSetup) {
        assertPlainDir(socketConfig.dir, 'Socket folder');
      }
      const homeSockDir = join(socketConfig.dir, home.name);
      if (!skipDirSetup) {
        assertPlainDir(homeSockDir, 'Home socket folder');
        chmodSync(homeSockDir, 0o700);
      }
      const wallSocket = join(homeSockDir, 'wall.sock');
      const dashboardSocket = join(homeSockDir, 'dashboard.sock');
      if (
        Buffer.byteLength(wallSocket, 'utf8') > maxUnixSocketPathBytes ||
        Buffer.byteLength(dashboardSocket, 'utf8') > maxUnixSocketPathBytes
      ) {
        throw new Error(`Socket path for home "${home.name}" exceeds ${maxUnixSocketPathBytes} bytes.`);
      }
      sockets = { wall: wallSocket, dashboard: dashboardSocket };
      activeSocketHomes.add(home.name);
      try {
        if (!skipDirSetup) {
          mkdirSync(dataDir, { recursive: true, mode: 0o700 });
          chmodSync(dataDir, 0o700);
        }
        launched = launcher({
          name: home.name,
          dataDir,
          origin: `https://${home.name}.${domain}`,
          frontDoor,
          ticketKey,
          ...(uid !== undefined ? { uid } : {}),
          sockets,
        });
      } catch (cause) {
        activeSocketHomes.delete(home.name);
        throw cause;
      }
    } else {
      ports = allocatePorts(home.name);
      try {
        if (!skipDirSetup) {
          mkdirSync(dataDir, { recursive: true, mode: 0o700 });
          chmodSync(dataDir, 0o700);
        }
        launched = launcher({
          name: home.name,
          dataDir,
          origin: `https://${home.name}.${domain}`,
          frontDoor,
          ticketKey,
          ...(uid !== undefined ? { uid } : {}),
          ports,
        });
      } catch (cause) {
        releasePorts(ports);
        throw cause;
      }
      releasedPorts.delete(ports.wall);
      releasedPorts.delete(ports.dashboard);
    }

    const run: ActiveRun = {
      name: home.name,
      ...(ports !== undefined ? { ports } : {}),
      ...(sockets !== undefined ? { sockets } : {}),
      launched,
      startupDeadlineTimer: { active: false, id: undefined },
      probeTimer: { active: false, id: undefined },
      probeDeadlineTimer: { active: false, id: undefined },
      childReady: false,
      probeCancelled: false,
      stopRequested: false,
      ownerStopped: false,
      ended: false,
      runningAt: undefined,
      stopError: undefined,
      stopSettled: true,
      stopWaiters: new Set(),
      activeProbes: new Set(),
      probeFailures: new Set(),
    };

    home.active = run;
    home.ready = false;
    unsettledRuns.add(run);

    const onExit = () => {
      if (run.ended) return;
      run.ended = true;
      unsettledRuns.delete(run);
      if (unsettledRuns.size === 0 && unsettledWaiters.size > 0) {
        const waiters = [...unsettledWaiters];
        unsettledWaiters.clear();
        for (const notify of waiters) {
          notify();
        }
      }
      cancelProbes(run);
      if (ports !== undefined) {
        releasePorts(ports, home.name);
      }
      if (sockets !== undefined) {
        activeSocketHomes.delete(home.name);
      }
      if (home.active === run) {
        home.active = undefined;
      }
      home.ready = false;

      if (closed) {
        if (home.desired === 'removed') {
          homes.delete(home.name);
        } else {
          home.desired = 'stopped';
        }
        notifyStopWaiters(run);
        return;
      }

      if (home.desired === 'removed') {
        homes.delete(home.name);
        notifyStopWaiters(run);
        return;
      }

      if (home.desired === 'stopped') {
        notifyStopWaiters(run);
        return;
      }

      if (run.ownerStopped) {
        notifyStopWaiters(run);
        try {
          launchNow(home);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          writeLog(home.name, `failed to launch: ${message}`);
          scheduleRestart(home, undefined);
        }
        return;
      }

      scheduleRestart(home, run.runningAt);
      notifyStopWaiters(run);
    };

    const failStartup = () => {
      if (closed || run.ended || home.ready || home.active !== run || home.desired !== 'running') {
        return;
      }
      stopRun(run, false);
    };

    launched.exited.then(onExit, onExit);
    scheduleTimer(run.startupDeadlineTimer, startupTimeoutMs, failStartup);
    launched.ready.then(
      () => {
        if (
          closed ||
          run.ended ||
          run.stopRequested ||
          run.probeCancelled ||
          home.active !== run ||
          home.desired !== 'running' ||
          home.ready
        ) {
          return;
        }
        run.childReady = true;
        scheduleNextProbe(home, run);
      },
      () => {
        clearTimer(run.startupDeadlineTimer);
        failStartup();
      },
    );
  }

  function start(name: string): void {
    if (closed) return;
    if (!homeNamePattern.test(name)) {
      throw new Error(`Invalid home name "${name}".`);
    }
    const existing = homes.get(name);
    if (existing && existing.desired === 'running') {
      return;
    }
    const alreadyOccupiesPair = existing !== undefined && existing.active !== undefined;
    if (!alreadyOccupiesPair && occupiedPairs() >= maxPairs) {
      throw new NoFreePortsError(
        socketConfig !== undefined
          ? `No free home slots (limit ${socketConfig.maxHomes}) for home "${name}".`
          : `No free port pair in range ${first}..${first + count - 1} for home "${name}".`,
      );
    }
    const home: HomeRecord = existing ?? {
      name,
      desired: 'running',
      ready: false,
      nextWaitMs: initialBackoffMs,
      restartTimer: { active: false, id: undefined },
      active: undefined,
    };
    home.desired = 'running';
    home.ready = false;
    homes.set(name, home);
    if (home.active !== undefined) {
      return;
    }
    try {
      launchNow(home);
    } catch (cause) {
      if (!existing) {
        homes.delete(name);
      } else {
        home.desired = 'stopped';
      }
      throw cause;
    }
  }

  function park(name: string): void {
    if (closed) return;
    if (!homeNamePattern.test(name)) {
      throw new Error(`Invalid home name "${name}".`);
    }
    if (homes.has(name)) return;
    homes.set(name, {
      name,
      desired: 'stopped',
      ready: false,
      nextWaitMs: initialBackoffMs,
      restartTimer: { active: false, id: undefined },
      active: undefined,
    });
  }

  function collectRunsForHome(name: string, home: HomeRecord | undefined): ActiveRun[] {
    const runs = new Set<ActiveRun>();
    if (home?.active !== undefined) {
      runs.add(home.active);
    }
    for (const run of settlingRuns) {
      if (run.name === name) {
        runs.add(run);
      }
    }
    return [...runs];
  }

  async function waitRunsStopped(runs: readonly ActiveRun[]): Promise<void> {
    if (runs.length === 0) return;
    if (runs.length === 1) {
      const only = runs[0]!;
      await waitRunStopped(only, defaultCloseTimeoutMs, undefined, only.name);
      return;
    }
    const results = await Promise.allSettled(
      runs.map((run) => waitRunStopped(run, defaultCloseTimeoutMs, undefined, run.name)),
    );
    const failures: Error[] = [];
    const seen = new Set<Error>();
    for (const result of results) {
      if (result.status !== 'rejected') continue;
      const flat: Error[] = [];
      flattenCloseErrors(result.reason, flat);
      for (const item of flat) {
        if (!seen.has(item)) {
          seen.add(item);
          failures.push(item);
        }
      }
    }
    if (failures.length === 1) {
      throw failures[0]!;
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Failed to stop supervised home cleanly.', {
        cause: failures[0],
      });
    }
  }

  function stop(name: string): Promise<void> {
    settleWaiters(name, false);
    const home = homes.get(name);
    if (home) {
      if (home.desired !== 'removed') {
        home.desired = 'stopped';
      }
      home.ready = false;
      home.nextWaitMs = initialBackoffMs;
      clearTimer(home.restartTimer);
    }
    const runs = collectRunsForHome(name, home);
    if (runs.length === 0) return Promise.resolve();
    for (const run of runs) {
      stopRun(run, true);
    }
    return waitRunsStopped(runs);
  }

  function remove(name: string): Promise<void> {
    settleWaiters(name, false);
    const home = homes.get(name);
    if (home) {
      home.desired = 'removed';
      home.ready = false;
      home.nextWaitMs = initialBackoffMs;
      clearTimer(home.restartTimer);
      if (!home.active) {
        homes.delete(name);
      }
    }
    const runs = collectRunsForHome(name, home);
    if (runs.length === 0) return Promise.resolve();
    for (const run of runs) {
      stopRun(run, true);
    }
    return waitRunsStopped(runs);
  }

  function waitReady(name: string, timeoutMs = startupTimeoutMs): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > longestTimerMs) {
      return Promise.resolve(false);
    }
    try {
      start(name);
    } catch {
      return Promise.resolve(false);
    }
    if (route(name).state === 'running') {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolveWait) => {
      const waiter: ReadyWaiter = {
        name,
        timer: { active: false, id: undefined },
        finish: resolveWait,
      };
      readyWaiters.add(waiter);
      scheduleTimer(waiter.timer, timeoutMs, () => {
        if (!readyWaiters.delete(waiter)) return;
        resolveWait(false);
      });
    });
  }

  const route: Lookup = (name: string): Route => {
    const home = homes.get(name);
    if (!home) return { state: 'unknown' };
    if (home.desired !== 'running') return { state: 'stopped' };
    if (
      home.ready &&
      home.active &&
      !home.active.ended &&
      !home.active.stopRequested &&
      home.active.childReady
    ) {
      return home.active.sockets !== undefined
        ? { state: 'running', sockets: home.active.sockets }
        : { state: 'running', ports: home.active.ports! };
    }
    return { state: 'starting' };
  };

  async function close(closeOptions?: CloseSupervisorOptions): Promise<void> {
    const budgetMs = closeOptions?.timeoutMs ?? defaultCloseTimeoutMs;
    if (!Number.isFinite(budgetMs) || budgetMs < 0 || budgetMs > longestTimerMs) {
      throw new Error('Invalid supervisor close timeout.');
    }
    const childStopBudgetMs = closeOptions?.childStopTimeoutMs ?? closeOptions?.timeoutMs;
    if (
      childStopBudgetMs !== undefined &&
      (!Number.isFinite(childStopBudgetMs) || childStopBudgetMs < 0 || childStopBudgetMs > longestTimerMs)
    ) {
      throw new Error('Invalid supervisor close timeout.');
    }
    closed = true;
    settleWaiters(undefined, false);
    for (const activeProbe of [...allActiveProbes]) {
      activeProbe.cancel();
    }
    const waits: Promise<void>[] = [];
    const runsToWait = new Set<ActiveRun>();
    for (const home of homes.values()) {
      if (home.desired !== 'removed') {
        home.desired = 'stopped';
      }
      home.ready = false;
      clearTimer(home.restartTimer);
      const active = home.active;
      if (active) {
        stopRun(active, true);
        runsToWait.add(active);
      }
    }
    for (const run of settlingRuns) {
      runsToWait.add(run);
    }
    for (const run of runsToWait) {
      waits.push(waitRunStopped(run, budgetMs, childStopBudgetMs, run.name));
    }
    const probeDrainErrors: Error[] = [];
    waits.push(drainProbes(allActiveProbes, budgetMs, probeDrainErrors));
    const results = await Promise.allSettled(waits);
    const failures: Error[] = [];
    const seen = new Set<Error>();
    const addFailure = (cause: unknown) => {
      const flat: Error[] = [];
      flattenCloseErrors(cause, flat);
      for (const item of flat) {
        if (!seen.has(item)) {
          seen.add(item);
          failures.push(item);
        }
      }
    };
    for (const err of supervisorProbeFailures) {
      addFailure(err);
    }
    for (const err of probeDrainErrors) {
      addFailure(err);
    }
    for (const result of results) {
      if (result.status === 'rejected') {
        addFailure(result.reason);
      }
    }
    if (failures.length === 1) {
      throw failures[0]!;
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Failed to stop supervised homes cleanly.', {
        cause: failures[0],
      });
    }
  }

  function hasUnsettledRuns(): boolean {
    return unsettledRuns.size > 0;
  }

  function whenRunsSettled(): Promise<void> {
    if (unsettledRuns.size === 0) return Promise.resolve();
    return new Promise<void>((resolveSettled) => {
      unsettledWaiters.add(resolveSettled);
    });
  }

  return { start, park, stop, remove, waitReady, route, hasUnsettledRuns, whenRunsSettled, close };
}
