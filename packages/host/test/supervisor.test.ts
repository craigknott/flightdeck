import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lockFolder } from '@flightdeck/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { createSupervisor, nodeLauncher } from '../src/index.ts';
import {
  assertPortFree,
  createFakeLauncher,
  FakeClock,
  flushMicrotasks,
  rawHttp10Get,
  reserveFreePortRange,
} from './support/harness.ts';

const serverCliPath = resolve(import.meta.dirname, '..', '..', 'server', 'src', 'cli.ts');

let rootDir = '';

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-supervisor-'));
});

afterEach(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describe('createSupervisor', () => {
  it('moves a home from unknown to starting to running only after its probe succeeds', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let ready = false;
    const probeCalls: Array<{ port: number; host: string }> = [];

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 24_000, count: 4 },
      probe: async (port, host) => {
        probeCalls.push({ port, host });
        return ready;
      },
      timers: clock.timers,
      now: clock.now,
    });

    expect(supervisor.route('alpha')).toEqual({ state: 'unknown' });

    supervisor.start('alpha');
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    expect(fake.processes).toHaveLength(1);
    const launched = fake.processes[0]!.launch;
    expect(launched).toEqual({
      name: 'alpha',
      dataDir: join(rootDir, 'homes', 'alpha'),
      origin: 'https://alpha.example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      ports: { wall: 24_000, dashboard: 24_001 },
    });
    expect(statSync(launched.dataDir).mode & 0o777).toBe(0o700);

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);

    await clock.advance(200);
    expect(probeCalls).toEqual([{ port: 24_000, host: 'alpha.example.com' }]);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    ready = true;
    await clock.advance(200);
    expect(probeCalls).toHaveLength(2);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: launched.ports,
    });

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);

    await clock.advance(10_000);
    expect(probeCalls).toHaveLength(2);
    expect(clock.pendingCount()).toBe(0);

    await supervisor.close();
  });

  it('assigns distinct ports, throws when the port range is exhausted, and frees ports when a home is removed', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher();

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 25_000, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    supervisor.start('beta');
    await clock.advance(200);

    const alphaRoute = supervisor.route('alpha');
    const betaRoute = supervisor.route('beta');
    expect(alphaRoute.state).toBe('running');
    expect(betaRoute.state).toBe('running');
    if (alphaRoute.state !== 'running' || betaRoute.state !== 'running') {
      throw new Error('Expected running routes.');
    }

    const activePorts = new Set([
      alphaRoute.ports.wall,
      alphaRoute.ports.dashboard,
      betaRoute.ports.wall,
      betaRoute.ports.dashboard,
    ]);
    expect(activePorts.size).toBe(4);
    for (const port of activePorts) {
      expect(port).toBeGreaterThanOrEqual(25_000);
      expect(port).toBeLessThan(25_004);
    }

    expect(() => supervisor.start('gamma')).toThrow();
    expect(supervisor.route('gamma')).toEqual({ state: 'unknown' });

    const removing = supervisor.remove('alpha');
    expect(() => supervisor.start('gamma')).toThrow();
    fake.processes[0]!.exit();
    await removing;

    expect(supervisor.route('alpha')).toEqual({ state: 'unknown' });
    expect(existsSync(join(rootDir, 'homes', 'alpha'))).toBe(true);

    supervisor.start('gamma');
    await clock.advance(200);
    const gammaRoute = supervisor.route('gamma');
    expect(gammaRoute.state).toBe('running');
    if (gammaRoute.state !== 'running') {
      throw new Error('Expected gamma to run.');
    }
    const afterRemovePorts = new Set([
      betaRoute.ports.wall,
      betaRoute.ports.dashboard,
      gammaRoute.ports.wall,
      gammaRoute.ports.dashboard,
    ]);
    expect(afterRemovePorts.size).toBe(4);

    fake.autoExitOnStop = true;
    await supervisor.close();
  });

  it('relaunches an exited home after 1, 2, 4, 8, 16, 30 seconds on rotating ports and resets to 1 second after 60 seconds running', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 26_000, count: 6 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 26_000, dashboard: 26_001 },
    });

    const expectedWaits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    for (let index = 0; index < expectedWaits.length; index += 1) {
      const waitMs = expectedWaits[index]!;
      const previous = fake.processes[index]!;
      await clock.advance(5_000);
      previous.exit();
      await flushMicrotasks();

      expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
      expect(fake.processes).toHaveLength(index + 1);

      await clock.advance(waitMs - 1);
      expect(fake.processes).toHaveLength(index + 1);
      expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

      await clock.advance(1);
      expect(fake.processes).toHaveLength(index + 2);
      const relaunched = fake.processes[index + 1]!;
      expect(relaunched.launch.ports).not.toEqual(previous.launch.ports);

      await clock.advance(200);
      expect(supervisor.route('alpha')).toEqual({
        state: 'running',
        ports: relaunched.launch.ports,
      });
    }

    const beforeLongRun = fake.processes.at(-1)!;
    await clock.advance(59_999);
    beforeLongRun.exit();
    await flushMicrotasks();
    await clock.advance(29_999);
    expect(fake.processes.at(-1)).toBe(beforeLongRun);
    await clock.advance(1);
    const longRun = fake.processes.at(-1)!;
    expect(longRun).not.toBe(beforeLongRun);

    await clock.advance(200);
    expect(supervisor.route('alpha').state).toBe('running');
    await clock.advance(60_000);

    const countBeforeResetExit = fake.processes.length;
    longRun.exit();
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(999);
    expect(fake.processes).toHaveLength(countBeforeResetExit);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(countBeforeResetExit + 1);
    expect(fake.processes.at(-1)!.launch.ports).not.toEqual(longRun.launch.ports);

    await supervisor.close();
  });

  it('never launches a second process for a home before the first process has exited', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: false });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 27_000, count: 2 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    const firstStop = supervisor.stop('alpha');
    supervisor.start('alpha');
    const secondStop = supervisor.stop('alpha');
    supervisor.start('alpha');

    expect(fake.processes).toHaveLength(1);
    expect(fake.processes[0]!.stopCalls).toBe(1);
    expect(fake.activeByHome('alpha')).toBe(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(15_000);
    expect(fake.processes).toHaveLength(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    fake.processes[0]!.exit();
    await Promise.all([firstStop, secondStop]);
    await flushMicrotasks();

    expect(fake.processes).toHaveLength(2);
    expect(fake.activeByHome('alpha')).toBe(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 27_000, dashboard: 27_001 },
    });

    fake.autoExitOnStop = true;
    await supervisor.close();
  });

  it('cancels a pending restart on stop, restarts cleanly on start after stop, and forgets the home on remove', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: false });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 28_000, count: 6 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    await clock.advance(200);
    fake.processes[0]!.exit();
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(500);
    await supervisor.stop('alpha');
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });

    await clock.advance(60_000);
    expect(fake.processes).toHaveLength(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[1]!.launch.ports,
    });

    let removeFinished = false;
    const removing = supervisor.remove('alpha').then(() => {
      removeFinished = true;
    });
    await flushMicrotasks();
    expect(removeFinished).toBe(false);
    expect(fake.processes[1]!.stopCalls).toBe(1);

    fake.processes[1]!.exit();
    await removing;
    expect(removeFinished).toBe(true);
    expect(supervisor.route('alpha')).toEqual({ state: 'unknown' });

    await supervisor.close();
  });

  it('stops all homes on close and never relaunches processes that exit during or after close', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: false });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 29_000, count: 8 },
      probe: async (_port, host) => host === 'alpha.example.com',
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    supervisor.start('beta');
    supervisor.start('gamma');
    await clock.advance(200);
    expect(supervisor.route('alpha').state).toBe('running');
    expect(supervisor.route('beta').state).toBe('starting');

    fake.processes[2]!.exit();
    await flushMicrotasks();
    expect(supervisor.route('gamma')).toEqual({ state: 'starting' });

    let closed = false;
    const closing = supervisor.close().then(() => {
      closed = true;
    });
    await flushMicrotasks();
    expect(closed).toBe(false);
    expect(fake.processes[0]!.stopCalls).toBe(1);
    expect(fake.processes[1]!.stopCalls).toBe(1);

    fake.processes[0]!.exit();
    await flushMicrotasks();
    expect(closed).toBe(false);

    fake.processes[1]!.exit();
    await closing;
    expect(closed).toBe(true);

    await clock.advance(60_000);
    expect(fake.processes).toHaveLength(3);

    supervisor.start('alpha');
    supervisor.start('delta');
    expect(fake.processes).toHaveLength(3);
    expect(supervisor.route('delta')).toEqual({ state: 'unknown' });
  });

  it('keeps a home starting when probes return false, throw, reject, or hang past the 2-second limit', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let callCount = 0;
    let resolveHung: ((value: boolean) => void) | undefined;

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 30_000, count: 4 },
      probe: (_port, _host) => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve(false);
        if (callCount === 2) throw new Error('synchronous probe failure');
        if (callCount === 3) return Promise.reject(new Error('asynchronous probe failure'));
        if (callCount === 4) {
          return new Promise<boolean>((resolve) => {
            resolveHung = resolve;
          });
        }
        return Promise.resolve(true);
      },
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');

    await clock.advance(200);
    expect(callCount).toBe(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    expect(callCount).toBe(2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    expect(callCount).toBe(3);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    expect(callCount).toBe(4);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(1_999);
    expect(callCount).toBe(4);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    resolveHung?.(true);
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(199);
    expect(callCount).toBe(4);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(1);
    expect(callCount).toBe(5);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 30_000, dashboard: 30_001 },
    });

    await supervisor.close();
  });

  it('validates HTTP/1.0 /healthz status and exact ok body in the default probe', async () => {
    const range = await reserveFreePortRange(2);
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let reply = 'HTTP/1.0 503 Busy\r\nContent-Length: 2\r\n\r\nok';
    const seenRequests: string[] = [];

    const mockWall = createServer((socket) => {
      let reqText = '';
      socket.on('data', (chunk) => {
        reqText += chunk.toString('latin1');
        if (reqText.includes('\r\n\r\n')) {
          seenRequests.push(reqText);
          socket.end(reply);
        }
      });
    });
    await new Promise<void>((resolveListen) => mockWall.listen(range.first, '127.0.0.1', resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          mockWall.close(() => resolveClose());
        }),
    );

    const clock = new FakeClock();
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: range,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');

    await clock.advance(200);
    await viWaitUntil(() => seenRequests.length >= 1);
    expect(seenRequests[0]).toBe('GET /healthz HTTP/1.0\r\nHost: alpha.example.com\r\n\r\n');
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    reply = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nokay';
    await clock.advance(200);
    await viWaitUntil(() => seenRequests.length >= 2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    reply = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok';
    await clock.advance(200);
    await viWaitUntil(() => supervisor.route('alpha').state === 'running');
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: range.first, dashboard: range.first + 1 },
    });

    await supervisor.close();
  });

  it('restarts an exited home and emits no unhandled rejection when log throws on every call', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let failNextLaunch = false;
    let logCalls = 0;

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: (launch) => {
        if (failNextLaunch) {
          failNextLaunch = false;
          throw new Error('transient launch error');
        }
        return fake.launcher(launch);
      },
      ports: { first: 31_000, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
      log: () => {
        logCalls += 1;
        throw new Error(`logger failure ${logCalls}`);
      },
    });
    onTestFinished(() => supervisor.close());

    expect(supervisor.route('alpha')).toEqual({ state: 'unknown' });

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[0]!.launch.ports,
    });

    fake.processes[0]!.exit();
    await flushMicrotasks();
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(999);
    expect(fake.processes).toHaveLength(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(1);
    expect(fake.processes).toHaveLength(2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[1]!.launch.ports,
    });

    failNextLaunch = true;
    fake.processes[1]!.exit();
    await flushMicrotasks();
    await clock.advance(2_000);
    expect(fake.processes).toHaveLength(2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(4_000);
    expect(fake.processes).toHaveLength(3);
    await clock.advance(200);
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[2]!.launch.ports,
    });
    expect(logCalls).toBe(7);
    expect(unhandled).toEqual([]);

    await supervisor.close();
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });
    expect(unhandled).toEqual([]);
  });

  it('stays starting when an independent healthy HTTP service holds the wall port and the child never reports ready', async () => {
    const range = await reserveFreePortRange(4);
    let strangerRequests = 0;

    const strangerWall = createServer((socket) => {
      let reqText = '';
      socket.on('data', (chunk) => {
        reqText += chunk.toString('latin1');
        if (reqText.includes('\r\n\r\n')) {
          strangerRequests += 1;
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });
    await new Promise<void>((resolveListen) => strangerWall.listen(range.first, '127.0.0.1', resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          strangerWall.close(() => resolveClose());
        }),
    );

    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: true });
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: range,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);
    expect(fake.processes[0]!.launch.ports).toEqual({
      wall: range.first,
      dashboard: range.first + 1,
    });

    await clock.advance(200);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 40));
    await clock.advance(2_000);
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 40));

    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    expect(strangerRequests).toBe(0);

    fake.processes[0]!.exit();
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(999);
    expect(fake.processes).toHaveLength(1);

    await clock.advance(1);
    expect(fake.processes).toHaveLength(2);
    expect(fake.processes[1]!.launch.ports).toEqual({
      wall: range.first + 2,
      dashboard: range.first + 3,
    });
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await supervisor.close();
  });

  it('reports running only after ready resolves and a subsequent health check passes', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: true });
    let healthy = true;
    let probeCalls = 0;

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 32_000, count: 4 },
      probe: async () => {
        probeCalls += 1;
        return healthy;
      },
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    await clock.advance(1_000);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    expect(probeCalls).toBe(0);

    healthy = false;
    fake.processes[0]!.markReady();
    await flushMicrotasks();
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    expect(probeCalls).toBe(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(200);
    expect(probeCalls).toBe(2);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    healthy = true;
    await clock.advance(200);
    expect(probeCalls).toBe(3);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 32_000, dashboard: 32_001 },
    });

    await supervisor.close();
  });

  it('leaves ready unresolved, leaks no timers, and emits no unhandled rejection when a child exits before ready', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: true });
    const readySettled: boolean[] = [];

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: (launch) => {
        const index = readySettled.length;
        readySettled.push(false);
        const launched = fake.launcher(launch);
        launched.ready.then(
          () => {
            readySettled[index] = true;
          },
          () => {
            readySettled[index] = true;
          },
        );
        return launched;
      },
      ports: { first: 33_000, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    await clock.advance(400);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    fake.processes[0]!.exit();
    await flushMicrotasks();
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(readySettled[0]).toBe(false);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    expect(clock.pendingCount()).toBe(1);

    await supervisor.stop('alpha');
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });
    expect(clock.pendingCount()).toBe(0);

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(2);
    await supervisor.close();
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(readySettled[1]).toBe(false);
    expect(clock.pendingCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('starts the real Flightdeck server, probes /healthz with the home Host header, and frees ports on close', async () => {
    const range = await reserveFreePortRange(2);
    const launcher = nodeLauncher({
      cli: serverCliPath,
      command: (launch, cli) => ({
        file: process.execPath,
        args: [
          cli,
          'start',
          '--data',
          launch.dataDir,
          '--port',
          String(launch.ports.dashboard),
          '--host',
          '127.0.0.1',
          '--wall-port',
          String(launch.ports.wall),
          '--wall-host',
          '127.0.0.1',
          '--no-mdns',
          '--allow-host',
          new URL(launch.origin).hostname,
        ],
      }),
    });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher,
      ports: range,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    await viWaitUntil(() => supervisor.route('alpha').state === 'running', 15_000);

    const active = supervisor.route('alpha');
    expect(active.state).toBe('running');
    if (active.state !== 'running') {
      throw new Error('Expected home alpha to be running.');
    }

    const allowedReply = await rawHttp10Get(active.ports.wall, '/healthz', 'alpha.example.com');
    expect(allowedReply.statusLine).toContain('200');
    expect(allowedReply.body).toBe('ok');

    const refusedReply = await rawHttp10Get(active.ports.wall, '/healthz', 'other.example.com');
    expect(refusedReply.statusLine).toContain('403');

    await supervisor.close();
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });

    const dataDir = join(rootDir, 'homes', 'alpha');
    const unlock = lockFolder(dataDir, join(dataDir, 'lock.db'));
    unlock();

    await assertPortFree(active.ports.wall);
    await assertPortFree(active.ports.dashboard);
  });
});

async function viWaitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition.');
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
  }
}
