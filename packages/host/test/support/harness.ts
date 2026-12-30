import { createServer, connect as tcpConnect, type Server } from 'node:net';
import type { Launch, Launched, Launcher } from '../../src/types.ts';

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
  const span = 10_000;
  const startSeed = minPort + Math.floor(Math.random() * span);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const first = minPort + ((startSeed - minPort + attempt * count) % span);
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
      return { first, count };
    }
  }
  throw new Error('Could not find a free local port range for test.');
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
