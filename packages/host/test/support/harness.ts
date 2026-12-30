import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect as tcpConnect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Launch, Launched, Launcher } from '../../src/types.ts';

const portLeaseDir = join(tmpdir(), 'flightdeck-test-ports.lock');
const portLeaseFile = join(tmpdir(), 'flightdeck-test-ports.json');
const portLeaseTtlMs = 120_000;
const portLockStaleMs = 10_000;
const portWaitBuffer = new Int32Array(new SharedArrayBuffer(4));
let atomicWriteCounter = 0;

interface PortLease {
  readonly first: number;
  readonly count: number;
  readonly pid: number;
  readonly at: number;
}

export function writeFileAtomic(
  filePath: string,
  content: string,
  options?: { readonly mode?: number },
): void {
  atomicWriteCounter += 1;
  const tempPath = `${filePath}.tmp.${process.pid}.${atomicWriteCounter}`;
  if (options?.mode !== undefined) {
    writeFileSync(tempPath, content, { mode: options.mode });
  } else {
    writeFileSync(tempPath, content);
  }
  renameSync(tempPath, filePath);
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function findHomePids(homeDataDir: string): number[] {
  try {
    const raw = execFileSync('pgrep', ['-f', '--', `--data=${homeDataDir}`], { encoding: 'utf8' });
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^\d+$/.test(line))
      .map((line) => Number(line))
      .filter((pid) => pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

export function isConfirmedFixturePid(pid: number, expectedMarker: string): boolean {
  if (!isPidAlive(pid)) return false;
  if (existsSync(`/proc/${pid}/cmdline`)) {
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmdline.length > 0) {
        return cmdline.includes(expectedMarker);
      }
    } catch {
      return false;
    }
  }
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8' }).trim();
    return out.length > 0 && out.includes(expectedMarker);
  } catch {
    return false;
  }
}

export function killConfirmedHomePids(
  trackedHomePids: Iterable<number>,
  homeDataDir: string,
  options?: { readonly resumeFirst?: boolean },
): void {
  const marker = `--data=${homeDataDir}`;
  const seen = new Set<number>();
  for (const pid of [...trackedHomePids, ...findHomePids(homeDataDir)]) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (!isConfirmedFixturePid(pid, marker)) continue;
    if (options?.resumeFirst) {
      try {
        process.kill(pid, 'SIGCONT');
      } catch {
        void 0;
      }
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      void 0;
    }
  }
}

function acquirePortLeaseLock(): () => void {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      mkdirSync(portLeaseDir);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          rmdirSync(portLeaseDir);
        } catch {
          void 0;
        }
      };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw cause;
      }
      try {
        const info = statSync(portLeaseDir);
        if (Date.now() - info.mtimeMs > portLockStaleMs) {
          rmdirSync(portLeaseDir);
          continue;
        }
      } catch {
        continue;
      }
      Atomics.wait(portWaitBuffer, 0, 0, 5 + Math.floor(Math.random() * 15));
    }
  }
  throw new Error('Timed out acquiring port lease lock.');
}

function readActivePortLeases(nowMs: number): PortLease[] {
  if (!existsSync(portLeaseFile)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(portLeaseFile, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const active: PortLease[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const entry = item as Partial<PortLease>;
      if (
        typeof entry.first !== 'number' ||
        typeof entry.count !== 'number' ||
        typeof entry.pid !== 'number' ||
        typeof entry.at !== 'number'
      ) {
        continue;
      }
      if (nowMs - entry.at <= portLeaseTtlMs && isPidAlive(entry.pid)) {
        active.push({ first: entry.first, count: entry.count, pid: entry.pid, at: entry.at });
      }
    }
    return active;
  } catch {
    return [];
  }
}

function overlapsLease(first: number, count: number, leases: readonly PortLease[]): boolean {
  const end = first + count;
  return leases.some((lease) => first < lease.first + lease.count && lease.first < end);
}

export interface ScheduledTimer {
  readonly id: number;
  readonly at: number;
  readonly run: () => void;
  cancelled: boolean;
}

export class FakeClock {
  current = 1_000_000;
  private nextId = 0;
  private readonly queue: ScheduledTimer[] = [];

  readonly now = (): number => this.current;

  readonly timers = {
    set: (run: () => void, ms: number): number => {
      const entry: ScheduledTimer = {
        id: this.nextId,
        at: this.current + Math.max(0, ms),
        run,
        cancelled: false,
      };
      this.nextId += 1;
      this.queue.push(entry);
      return entry.id;
    },
    clear: (timer: unknown): void => {
      for (const entry of this.queue) {
        if (entry.id === timer) {
          entry.cancelled = true;
        }
      }
    },
  };

  pendingCount(): number {
    return this.queue.filter((entry) => !entry.cancelled).length;
  }

  hasTimerWithin(ms: number): boolean {
    const limit = this.current + ms;
    return this.queue.some((entry) => !entry.cancelled && entry.at <= limit);
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    while (true) {
      await flushMicrotasks();
      let earliest: ScheduledTimer | undefined;
      for (const entry of this.queue) {
        if (entry.cancelled || entry.at > target) continue;
        if (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      earliest.cancelled = true;
      this.current = earliest.at;
      earliest.run();
    }
    this.current = target;
    await flushMicrotasks();
  }
}

export async function flushMicrotasks(turns = 6): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

export interface FakeProcess {
  readonly launch: Launch;
  stopCalls: number;
  alive: boolean;
  ready: boolean;
  markReady(): void;
  rejectReady(reason?: unknown): void;
  exit(): void;
}

export interface FakeLauncherHandle {
  readonly launcher: Launcher;
  readonly processes: FakeProcess[];
  readonly activeByHome: (name: string) => number;
  readonly maxConcurrentByHome: (name: string) => number;
  autoExitOnStop: boolean;
  autoReady: boolean;
}

export function createFakeLauncher(
  options: { autoExitOnStop?: boolean; autoReady?: boolean } = {},
): FakeLauncherHandle {
  const processes: FakeProcess[] = [];
  const liveCounts = new Map<string, number>();
  const peakCounts = new Map<string, number>();
  const handle: FakeLauncherHandle = {
    processes,
    autoExitOnStop: options.autoExitOnStop ?? false,
    autoReady: options.autoReady ?? true,
    activeByHome: (name) => liveCounts.get(name) ?? 0,
    maxConcurrentByHome: (name) => peakCounts.get(name) ?? 0,
    launcher: (launch: Launch): Launched => {
      const currentLive = (liveCounts.get(launch.name) ?? 0) + 1;
      liveCounts.set(launch.name, currentLive);
      peakCounts.set(launch.name, Math.max(peakCounts.get(launch.name) ?? 0, currentLive));

      let resolveReady: (() => void) | undefined;
      let failReady: ((reason?: unknown) => void) | undefined;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        failReady = reject;
      });
      let resolveExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });

      const proc: FakeProcess = {
        launch,
        stopCalls: 0,
        alive: true,
        ready: false,
        markReady() {
          if (!proc.alive || proc.ready) return;
          proc.ready = true;
          const settle = resolveReady;
          resolveReady = undefined;
          failReady = undefined;
          settle?.();
        },
        rejectReady(reason: unknown = new Error('ready failed')) {
          if (!proc.alive || proc.ready) return;
          const fail = failReady;
          resolveReady = undefined;
          failReady = undefined;
          fail?.(reason);
        },
        exit() {
          if (!proc.alive) return;
          proc.alive = false;
          resolveReady = undefined;
          failReady = undefined;
          const remaining = Math.max(0, (liveCounts.get(launch.name) ?? 1) - 1);
          liveCounts.set(launch.name, remaining);
          resolveExited();
        },
      };
      if (handle.autoReady) {
        proc.markReady();
      }
      processes.push(proc);

      return {
        ready,
        exited,
        stop(): Promise<void> {
          proc.stopCalls += 1;
          if (handle.autoExitOnStop) {
            proc.exit();
          }
          return exited;
        },
      };
    },
  };
  return handle;
}

function tryBindPort(port: number): Promise<Server | undefined> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(undefined));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeNetServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

export async function reserveFreePortRange(count: number): Promise<{ first: number; count: number }> {
  const minPort = 20_000;
  const span = 12_000;
  const releaseLock = acquirePortLeaseLock();
  try {
    const nowMs = Date.now();
    const leases = readActivePortLeases(nowMs);
    const startSeed = minPort + Math.floor(Math.random() * span);
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const offsetSeed = (startSeed - minPort + attempt * count) % span;
      if (offsetSeed + count > span) continue;
      const first = minPort + offsetSeed;
      if (overlapsLease(first, count, leases)) continue;
      const bound: Server[] = [];
      let allFree = true;
      for (let offset = 0; offset < count; offset += 1) {
        const server = await tryBindPort(first + offset);
        if (!server) {
          allFree = false;
          break;
        }
        bound.push(server);
      }
      await Promise.all(bound.map(closeNetServer));
      if (allFree) {
        leases.push({ first, count, pid: process.pid, at: nowMs });
        writeFileAtomic(portLeaseFile, JSON.stringify(leases));
        return { first, count };
      }
    }
    throw new Error('Could not find a free local port range for test.');
  } finally {
    releaseLock();
  }
}

export async function assertPortFree(port: number): Promise<void> {
  const server = await tryBindPort(port);
  if (!server) {
    throw new Error(`Expected port ${port} on 127.0.0.1 to be free.`);
  }
  await closeNetServer(server);
}

export function rawHttp10Get(
  port: number,
  path: string,
  hostHeader: string,
): Promise<{ statusLine: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ port, host: '127.0.0.1' });
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.write(`GET ${path} HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf('\r\n\r\n');
      if (split < 0) {
        reject(new Error('Incomplete HTTP response.'));
        return;
      }
      const head = raw.subarray(0, split).toString('latin1');
      const statusLine = head.split('\r\n')[0] ?? '';
      const body = raw.subarray(split + 4).toString('utf8');
      resolve({ statusLine, body });
    });
    socket.on('error', reject);
  });
}
