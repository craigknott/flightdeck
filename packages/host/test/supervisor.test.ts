import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lockFolder, ticketKeyText } from '@flightdeck/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { createSupervisor, nodeLauncher, type Supervisor } from '../src/index.ts';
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
      alphaRoute.ports!.wall,
      alphaRoute.ports!.dashboard,
      betaRoute.ports!.wall,
      betaRoute.ports!.dashboard,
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
      betaRoute.ports!.wall,
      betaRoute.ports!.dashboard,
      gammaRoute.ports!.wall,
      gammaRoute.ports!.dashboard,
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
    await viWaitUntil(() => seenRequests.length >= 1 && clock.hasTimerWithin(200));
    expect(seenRequests[0]).toBe('GET /healthz HTTP/1.0\r\nHost: alpha.example.com\r\n\r\n');
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    reply = 'HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nokay';
    await clock.advance(200);
    await viWaitUntil(() => seenRequests.length >= 2 && clock.hasTimerWithin(200));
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

  it('restarts an exited home and emits no unhandled rejection when an async log callback rejects on every call', async () => {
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

    const rejectingLog: (home: string, line: string) => unknown = async () => {
      logCalls += 1;
      if (logCalls % 2 === 0) {
        await Promise.resolve();
      }
      throw new Error(`async logger failure ${logCalls}`);
    };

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
      ports: { first: 31_100, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
      log: rejectingLog,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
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

    await clock.advance(1_000);
    expect(fake.processes).toHaveLength(2);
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

    await clock.advance(4_000);
    expect(fake.processes).toHaveLength(3);
    await clock.advance(200);
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[2]!.launch.ports,
    });

    await supervisor.close();
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });
    expect(logCalls).toBe(7);
    expect(unhandled).toEqual([]);
  });

  it('does not probe an independent HTTP service on split oversized lines and succeeds after a real ready line', async () => {
    const range = await reserveFreePortRange(4);
    let strangerRequests = 0;
    let strangerOpen = true;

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
    onTestFinished(() =>
      strangerOpen
        ? new Promise<void>((resolveClose) => {
            strangerOpen = false;
            strangerWall.close(() => resolveClose());
          })
        : Promise.resolve(),
    );

    const gateOne = join(rootDir, 'sup-split-1');
    const gateTwo = join(rootDir, 'sup-split-2');
    const gateThree = join(rootDir, 'sup-split-3');
    const gateFour = join(rootDir, 'sup-split-4');
    const childScript = join(rootDir, 'oversized-child.mjs');
    writeFileSync(
      childScript,
      [
        "import { existsSync } from 'node:fs';",
        "import { createServer } from 'node:net';",
        'const wallPort = Number(process.argv[2]);',
        'let server;',
        "process.on('SIGTERM', () => {",
        '  if (server) server.close(() => process.exit(0));',
        '  else process.exit(0);',
        '});',
        "process.stdout.write('x'.repeat(16_384) + 'Flightdeck is ');",
        'let step = 1;',
        'const poll = setInterval(() => {',
        `  if (step === 1 && existsSync(${JSON.stringify(gateOne)})) {`,
        '    step = 2;',
        "    process.stdout.write('running.\\nafter-split-1\\n');",
        `  } else if (step === 2 && existsSync(${JSON.stringify(gateTwo)})) {`,
        '    step = 3;',
        "    process.stdout.write('x'.repeat(16_384) + 'Flightdeck is running.');",
        `  } else if (step === 3 && existsSync(${JSON.stringify(gateThree)})) {`,
        '    step = 4;',
        "    process.stdout.write('\\nafter-split-2\\n');",
        `  } else if (step === 4 && existsSync(${JSON.stringify(gateFour)})) {`,
        '    clearInterval(poll);',
        '    server = createServer((socket) => {',
        "      let req = '';",
        '      socket.on("data", (chunk) => {',
        "        req += chunk.toString('latin1');",
        "        if (req.includes('\\r\\n\\r\\n')) {",
        "          socket.end('HTTP/1.0 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nok');",
        '        }',
        '      });',
        '    });',
        "    server.listen(wallPort, '127.0.0.1', () => {",
        "      process.stdout.write('Flightdeck is running.\\n');",
        '    });',
        '  }',
        '}, 5);',
      ].join('\n'),
    );

    const lines: string[] = [];
    const waiters: Array<() => void> = [];
    const waitForLine = (predicate: () => boolean): Promise<void> => {
      if (predicate()) return Promise.resolve();
      return new Promise<void>((resolveWait) => {
        const check = () => {
          if (predicate()) resolveWait();
          else waiters.push(check);
        };
        waiters.push(check);
      });
    };

    const baseLauncher = nodeLauncher({
      cli: childScript,
      command: (launch, cli) => ({
        file: process.execPath,
        args: [cli, String(launch.ports!.wall)],
      }),
      log: (_home, line) => {
        lines.push(line);
        const pending = waiters.splice(0, waiters.length);
        for (const wake of pending) wake();
      },
    });

    let readyResolved = false;
    let readyPromise!: Promise<void>;
    const clock = new FakeClock();
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: (launch) => {
        const launched = baseLauncher(launch);
        readyPromise = launched.ready;
        void launched.ready.then(() => {
          readyResolved = true;
        });
        return launched;
      },
      ports: range,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');

    await waitForLine(() => lines.filter((line) => line.length === 16_384).length === 1);
    writeFileSync(gateOne, 'go');
    await waitForLine(() => lines.includes('after-split-1'));
    await flushMicrotasks();
    await clock.advance(1_000);
    expect(readyResolved).toBe(false);
    expect(strangerRequests).toBe(0);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    writeFileSync(gateTwo, 'go');
    await waitForLine(() => lines.filter((line) => line.length === 16_384).length === 2);
    writeFileSync(gateThree, 'go');
    await waitForLine(() => lines.includes('after-split-2'));
    await flushMicrotasks();
    await clock.advance(1_000);
    expect(readyResolved).toBe(false);
    expect(strangerRequests).toBe(0);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    strangerOpen = false;
    await new Promise<void>((resolveClose) => strangerWall.close(() => resolveClose()));
    expect(strangerRequests).toBe(0);

    writeFileSync(gateFour, 'go');
    await readyPromise;
    expect(readyResolved).toBe(true);
    await clock.advance(200);
    await viWaitUntil(() => supervisor.route('alpha').state === 'running');
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: range.first, dashboard: range.first + 1 },
    });

    await supervisor.close();
  });

  it('stops silent children after the startup deadline, backs off, recovers, and leaves no timers', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: false });

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 34_000, count: 6 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => {
      fake.autoExitOnStop = true;
      return supervisor.close();
    });

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(59_999);
    expect(fake.processes[0]!.stopCalls).toBe(0);
    expect(fake.processes).toHaveLength(1);

    await clock.advance(1);
    expect(fake.processes[0]!.stopCalls).toBe(1);
    expect(fake.processes).toHaveLength(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(5_000);
    expect(fake.processes).toHaveLength(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    fake.processes[0]!.exit();
    await flushMicrotasks();
    expect(fake.activeByHome('alpha')).toBe(0);
    expect(fake.processes).toHaveLength(1);

    await clock.advance(999);
    expect(fake.processes).toHaveLength(1);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(2);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(59_999);
    expect(fake.processes[1]!.stopCalls).toBe(0);
    await clock.advance(1);
    expect(fake.processes[1]!.stopCalls).toBe(1);

    fake.processes[1]!.exit();
    await flushMicrotasks();

    await clock.advance(1_999);
    expect(fake.processes).toHaveLength(2);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(3);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(10_000);
    fake.processes[2]!.markReady();
    await flushMicrotasks();
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[2]!.launch.ports,
    });

    await clock.advance(120_000);
    expect(fake.processes[2]!.stopCalls).toBe(0);
    expect(clock.pendingCount()).toBe(0);

    supervisor.start('beta');
    supervisor.start('gamma');
    expect(clock.pendingCount()).toBe(2);

    const stoppingBeta = supervisor.stop('beta');
    fake.processes[3]!.exit();
    await stoppingBeta;

    const removingGamma = supervisor.remove('gamma');
    fake.processes[4]!.exit();
    await removingGamma;
    expect(clock.pendingCount()).toBe(0);

    supervisor.start('beta');
    expect(clock.pendingCount()).toBe(1);
    fake.autoExitOnStop = true;
    await supervisor.close();
    expect(clock.pendingCount()).toBe(0);
  });

  it('stops a child that reported ready but did not answer the health check by the start-up deadline, and starts it again', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: false });
    let healthy = false;
    let probes = 0;

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 36_000, count: 6 },
      probe: () => {
        probes += 1;
        return Promise.resolve(healthy);
      },
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => {
      fake.autoExitOnStop = true;
      return supervisor.close();
    });

    supervisor.start('alpha');
    await clock.advance(59_999);
    expect(probes).toBeGreaterThan(100);
    expect(fake.processes[0]!.stopCalls).toBe(0);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });

    await clock.advance(1);
    expect(fake.processes[0]!.stopCalls).toBe(1);
    const asked = probes;

    await clock.advance(5_000);
    expect(probes).toBe(asked);
    expect(fake.processes).toHaveLength(1);

    fake.processes[0]!.exit();
    await flushMicrotasks();
    await clock.advance(999);
    expect(fake.processes).toHaveLength(1);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(2);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(30_000);
    expect(supervisor.route('alpha')).toEqual({ state: 'starting' });
    healthy = true;
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[1]!.launch.ports,
    });

    await clock.advance(120_000);
    expect(fake.processes[1]!.stopCalls).toBe(0);
    expect(fake.processes).toHaveLength(2);
    expect(clock.pendingCount()).toBe(0);
  });

  it.each([0, -1, 199, 200, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses a start-up deadline of %s',
    (startupTimeoutMs) => {
      const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: true });
      expect(() =>
        createSupervisor({
          root: rootDir,
          domain: 'example.com',
          frontDoor: 'https://app.example.com',
          ticketKey: 'ed25519-public-key',
          launcher: fake.launcher,
          ports: { first: 35_000, count: 6 },
          startupTimeoutMs,
        }),
      ).toThrow('Invalid supervisor startup timeout.');
    },
  );

  it('accepts a start-up deadline of 201 ms and completes the first probe before the deadline', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 35_100, count: 4 },
      startupTimeoutMs: 201,
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 35_100, dashboard: 35_101 },
    });
    await clock.advance(10);
    expect(fake.processes[0]!.stopCalls).toBe(0);
    expect(supervisor.route('alpha').state).toBe('running');
  });

  it('treats a rejected ready promise and custom startupTimeoutMs as startup failures with backoff and recovery', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoReady: false, autoExitOnStop: false });
    let rejectImmediately = true;

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: (launch) => {
        const launched = fake.launcher(launch);
        if (rejectImmediately) {
          rejectImmediately = false;
          return {
            ...launched,
            ready: Promise.reject(new Error('immediate ready rejection')),
          };
        }
        return launched;
      },
      ports: { first: 35_000, count: 6 },
      probe: async () => true,
      startupTimeoutMs: 5_000,
      timers: clock.timers,
      now: clock.now,
    });
    onTestFinished(() => {
      fake.autoExitOnStop = true;
      return supervisor.close();
    });

    supervisor.start('alpha');
    await flushMicrotasks();
    expect(fake.processes).toHaveLength(1);
    expect(fake.processes[0]!.stopCalls).toBe(1);
    expect(clock.pendingCount()).toBe(0);

    await clock.advance(3_000);
    expect(fake.processes).toHaveLength(1);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    fake.processes[0]!.exit();
    await flushMicrotasks();

    await clock.advance(999);
    expect(fake.processes).toHaveLength(1);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(2);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    await clock.advance(1_500);
    fake.processes[1]!.rejectReady(new Error('delayed ready rejection'));
    await flushMicrotasks();
    expect(fake.processes[1]!.stopCalls).toBe(1);
    expect(clock.pendingCount()).toBe(0);

    fake.processes[1]!.exit();
    await flushMicrotasks();

    await clock.advance(1_999);
    expect(fake.processes).toHaveLength(2);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(3);

    await clock.advance(4_999);
    expect(fake.processes[2]!.stopCalls).toBe(0);
    await clock.advance(1);
    expect(fake.processes[2]!.stopCalls).toBe(1);

    fake.processes[2]!.exit();
    await flushMicrotasks();

    await clock.advance(3_999);
    expect(fake.processes).toHaveLength(3);
    await clock.advance(1);
    expect(fake.processes).toHaveLength(4);
    expect(fake.maxConcurrentByHome('alpha')).toBe(1);

    fake.processes[3]!.markReady();
    await flushMicrotasks();
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: fake.processes[3]!.launch.ports,
    });

    fake.autoExitOnStop = true;
    await supervisor.close();
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(clock.pendingCount()).toBe(0);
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
    const launcher = nodeLauncher({ cli: serverCliPath });

    const { publicKey } = generateKeyPairSync('ed25519');
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: ticketKeyText(publicKey),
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

    const allowedReply = await rawHttp10Get(active.ports!.wall, '/healthz', 'alpha.example.com');
    expect(allowedReply.statusLine).toContain('200');
    expect(allowedReply.body).toBe('ok');

    const refusedReply = await rawHttp10Get(active.ports!.wall, '/healthz', 'other.example.com');
    expect(refusedReply.statusLine).toContain('403');

    await supervisor.close();
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });

    const dataDir = join(rootDir, 'homes', 'alpha');
    const unlock = lockFolder(dataDir, join(dataDir, 'lock.db'));
    unlock();

    await assertPortFree(active.ports!.wall);
    await assertPortFree(active.ports!.dashboard);
  });

  it('keeps Supervisor assignable from an object with only the five original members', async () => {
    const legacySupervisor: Supervisor = {
      start: () => undefined,
      stop: () => Promise.resolve(),
      remove: () => Promise.resolve(),
      route: () => ({ state: 'unknown' }),
      close: () => Promise.resolve(),
    };
    expect(legacySupervisor.route('alpha')).toEqual({ state: 'unknown' });
    await expect(legacySupervisor.stop('alpha')).resolves.toBeUndefined();
    await expect(legacySupervisor.remove('alpha')).resolves.toBeUndefined();
    await expect(legacySupervisor.close()).resolves.toBeUndefined();
  });

  it('tracks pending custom launcher stop settlements across concurrent and follow-up close calls after exited resolves', async () => {
    const makeControlledSupervisor = (label: string, firstPort: number) => {
      let resolveExited!: () => void;
      let resolveStop!: () => void;
      let rejectStop!: (cause: Error) => void;
      let stopSettled = false;
      const stopPromise = new Promise<void>((resolve, reject) => {
        resolveStop = () => {
          if (stopSettled) return;
          stopSettled = true;
          resolve();
        };
        rejectStop = (cause: Error) => {
          if (stopSettled) return;
          stopSettled = true;
          reject(cause);
        };
      });
      onTestFinished(() => {
        resolveStop();
      });
      const sup = createSupervisor({
        root: join(rootDir, label),
        domain: 'example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { first: firstPort, count: 2 },
        probe: async () => true,
        launcher: () => ({
          ready: Promise.resolve(),
          exited: new Promise<void>((resolve) => {
            resolveExited = resolve;
          }),
          stop: () => {
            resolveExited();
            return stopPromise;
          },
        }),
      });
      sup.start('alpha');
      return { sup, resolveStop, rejectStop };
    };

    const caseA = makeControlledSupervisor('concurrent-close-timeout', 37_000);
    const firstA = caseA.sup.close({ timeoutMs: 120 });
    await flushMicrotasks();
    const secondA = caseA.sup.close({ timeoutMs: 25 });
    await Promise.all([
      expect(secondA).rejects.toThrow(/Child stop for home "alpha" timed out after 25ms\./),
      expect(firstA).rejects.toThrow(/Child stop for home "alpha" timed out after 120ms\./),
    ]);
    await expect(caseA.sup.close({ timeoutMs: 25 })).rejects.toThrow(
      /Child stop for home "alpha" timed out after 25ms\./,
    );
    caseA.resolveStop();
    await expect(caseA.sup.close({ timeoutMs: 25 })).resolves.toBeUndefined();

    const caseB = makeControlledSupervisor('concurrent-close-no-poison', 37_010);
    const firstB = caseB.sup.close({ timeoutMs: 20 });
    await flushMicrotasks();
    const secondB = caseB.sup.close({ timeoutMs: 2_000 });
    let secondBSettled = false;
    void secondB.then(
      () => {
        secondBSettled = true;
      },
      () => {
        secondBSettled = true;
      },
    );
    await expect(firstB).rejects.toThrow(/Child stop for home "alpha" timed out after 20ms\./);
    expect(secondBSettled).toBe(false);
    caseB.resolveStop();
    await expect(secondB).resolves.toBeUndefined();

    const caseC = makeControlledSupervisor('concurrent-close-reject', 37_020);
    const firstC = caseC.sup.close({ timeoutMs: 2_000 });
    await flushMicrotasks();
    const secondC = caseC.sup.close({ timeoutMs: 2_000 });
    let firstCSettled = false;
    let secondCSettled = false;
    void firstC.then(
      () => {
        firstCSettled = true;
      },
      () => {
        firstCSettled = true;
      },
    );
    void secondC.then(
      () => {
        secondCSettled = true;
      },
      () => {
        secondCSettled = true;
      },
    );
    await flushMicrotasks();
    expect(firstCSettled).toBe(false);
    expect(secondCSettled).toBe(false);
    caseC.rejectStop(new Error('custom-stop-boom'));
    await Promise.all([
      expect(firstC).rejects.toThrow('custom-stop-boom'),
      expect(secondC).rejects.toThrow('custom-stop-boom'),
    ]);
    await expect(caseC.sup.close({ timeoutMs: 2_000 })).resolves.toBeUndefined();
  });

  it('keeps awaiting a pending stop settlement across concurrent remove, stop, and close calls after a removed home exits', async () => {
    let resolveExited!: () => void;
    let resolveStop!: () => void;
    let stopSettled = false;
    const stopPromise = new Promise<void>((resolve) => {
      resolveStop = () => {
        if (stopSettled) return;
        stopSettled = true;
        resolve();
      };
    });
    onTestFinished(() => {
      resolveStop();
    });

    const sup = createSupervisor({
      root: join(rootDir, 'removed-home-pending-stop'),
      domain: 'example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { first: 37_030, count: 2 },
      probe: async () => true,
      launcher: () => ({
        ready: Promise.resolve(),
        exited: new Promise<void>((resolve) => {
          resolveExited = resolve;
        }),
        stop: () => {
          resolveExited();
          return stopPromise;
        },
      }),
    });

    sup.start('alpha');
    const removing = sup.remove('alpha');
    await flushMicrotasks();
    expect(sup.route('alpha')).toEqual({ state: 'unknown' });

    const secondRemove = sup.remove('alpha');
    const stopping = sup.stop('alpha');
    const closing = sup.close({ timeoutMs: 2_000 });

    const flags = { removing: false, secondRemove: false, stopping: false, closing: false };
    const track = (promise: Promise<void>, key: keyof typeof flags) => {
      void promise.then(
        () => {
          flags[key] = true;
        },
        () => {
          flags[key] = true;
        },
      );
    };
    track(removing, 'removing');
    track(secondRemove, 'secondRemove');
    track(stopping, 'stopping');
    track(closing, 'closing');

    await flushMicrotasks();
    expect(flags).toEqual({ removing: false, secondRemove: false, stopping: false, closing: false });

    resolveStop();
    await Promise.all([
      expect(removing).resolves.toBeUndefined(),
      expect(secondRemove).resolves.toBeUndefined(),
      expect(stopping).resolves.toBeUndefined(),
      expect(closing).resolves.toBeUndefined(),
    ]);
  });

  it('awaits pending stop settlement for reentrant close, stop, and remove calls invoked synchronously inside launcher stop', async () => {
    const runSubcase = async (label: string, firstPort: number, shouldReject: boolean) => {
      let resolveExited!: () => void;
      let resolveStop!: () => void;
      let rejectStop!: (cause: Error) => void;
      let stopSettled = false;
      const stopPromise = new Promise<void>((resolve, reject) => {
        resolveStop = () => {
          if (stopSettled) return;
          stopSettled = true;
          resolve();
        };
        rejectStop = (cause: Error) => {
          if (stopSettled) return;
          stopSettled = true;
          reject(cause);
        };
      });
      onTestFinished(() => {
        resolveStop();
      });

      let reentrantClose: Promise<void> | undefined;
      let reentrantStop: Promise<void> | undefined;
      let reentrantRemove: Promise<void> | undefined;
      let stopCalls = 0;

      const sup = createSupervisor({
        root: join(rootDir, label),
        domain: 'example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { first: firstPort, count: 2 },
        probe: async () => true,
        launcher: () => ({
          ready: Promise.resolve(),
          exited: new Promise<void>((resolve) => {
            resolveExited = resolve;
          }),
          stop: () => {
            stopCalls += 1;
            resolveExited();
            if (stopCalls === 1) {
              reentrantClose = sup.close({ timeoutMs: 2_000 });
              if (shouldReject) {
                reentrantStop = sup.stop('alpha');
                reentrantRemove = sup.remove('alpha');
              }
            }
            return stopPromise;
          },
        }),
      });

      sup.start('alpha');
      const outerClose = sup.close({ timeoutMs: 2_000 });
      expect(reentrantClose).toBeDefined();

      const flags = {
        outerClose: false,
        reentrantClose: false,
        reentrantStop: false,
        reentrantRemove: false,
      };
      const track = (promise: Promise<void>, key: keyof typeof flags) => {
        void promise.then(
          () => {
            flags[key] = true;
          },
          () => {
            flags[key] = true;
          },
        );
      };
      track(outerClose, 'outerClose');
      track(reentrantClose!, 'reentrantClose');
      if (shouldReject) {
        expect(reentrantStop).toBeDefined();
        expect(reentrantRemove).toBeDefined();
        track(reentrantStop!, 'reentrantStop');
        track(reentrantRemove!, 'reentrantRemove');
      }

      await flushMicrotasks();
      expect(flags).toEqual({
        outerClose: false,
        reentrantClose: false,
        reentrantStop: false,
        reentrantRemove: false,
      });

      if (shouldReject) {
        rejectStop(new Error('reentrant-stop-boom'));
        await Promise.all([
          expect(outerClose).rejects.toThrow('reentrant-stop-boom'),
          expect(reentrantClose!).rejects.toThrow('reentrant-stop-boom'),
          expect(reentrantStop!).rejects.toThrow('reentrant-stop-boom'),
          expect(reentrantRemove!).rejects.toThrow('reentrant-stop-boom'),
        ]);
        await expect(sup.close({ timeoutMs: 2_000 })).resolves.toBeUndefined();
      } else {
        resolveStop();
        await Promise.all([
          expect(outerClose).resolves.toBeUndefined(),
          expect(reentrantClose!).resolves.toBeUndefined(),
        ]);
      }
      expect(stopCalls).toBe(1);
    };

    await runSubcase('reentrant-stop-reject', 37_040, true);
    await runSubcase('reentrant-stop-resolve', 37_050, false);
  });

  it('stops remaining homes and clears settlingRuns for malformed thenables, fulfilled native Promises with throwing then, and throwing constructor getters', async () => {
    const scenarios = [
      { label: 'thenable-throwing-then', expectedError: 'then-getter-boom' },
      { label: 'fulfilled-promise-throwing-then', expectedError: undefined },
      { label: 'fulfilled-promise-throwing-ctor', expectedError: 'ctor-getter-boom' },
    ] as const;

    for (let index = 0; index < scenarios.length; index += 1) {
      const scenario = scenarios[index]!;
      let betaStopCalls = 0;
      const sup = createSupervisor({
        root: join(rootDir, `malformed-${scenario.label}`),
        domain: 'example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { first: 37_060 + index * 4, count: 4 },
        probe: async () => true,
        launcher: (launch) => {
          let resolveExited!: () => void;
          return {
            ready: Promise.resolve(),
            exited: new Promise<void>((resolve) => {
              resolveExited = resolve;
            }),
            stop: () => {
              resolveExited();
              if (launch.name === 'alpha') {
                if (scenario.label === 'thenable-throwing-then') {
                  return {
                    get then() {
                      throw new Error('then-getter-boom');
                    },
                  } as unknown as Promise<void>;
                }
                if (scenario.label === 'fulfilled-promise-throwing-then') {
                  const fulfilled = Promise.resolve();
                  return Object.defineProperty(fulfilled, 'then', {
                    get() {
                      throw new Error('then-getter-boom');
                    },
                  });
                }
                const fulfilled = Promise.resolve();
                return Object.defineProperty(fulfilled, 'constructor', {
                  get() {
                    throw new Error('ctor-getter-boom');
                  },
                });
              }
              betaStopCalls += 1;
              return Promise.resolve();
            },
          };
        },
      });

      sup.start('alpha');
      sup.start('beta');

      if (scenario.expectedError !== undefined) {
        await expect(sup.close({ timeoutMs: 2_000 }), scenario.label).rejects.toThrow(scenario.expectedError);
      } else {
        await expect(sup.close({ timeoutMs: 2_000 }), scenario.label).resolves.toBeUndefined();
      }
      expect(betaStopCalls, scenario.label).toBe(1);
      await flushMicrotasks();
      await expect(sup.close({ timeoutMs: 2_000 }), scenario.label).resolves.toBeUndefined();
    }
  });

  it('releases timed-out close waiters without retaining handlers across repeated retries on a pending stop', async () => {
    const supervisorUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'supervisor.ts')).href;
    const childRoot = join(rootDir, 'gc-retention');
    const script = [
      'const [supervisorUrl, root] = process.argv.slice(1);',
      'const { createSupervisor } = await import(supervisorUrl);',
      'let resolveStop;',
      'const sup = createSupervisor({',
      '  root,',
      "  domain: 'example.test',",
      "  frontDoor: 'https://app.example.test',",
      "  ticketKey: 'ed25519-public-key',",
      '  ports: { first: 37_070, count: 2 },',
      '  probe: async () => true,',
      '  launcher: () => {',
      '    let resolveExited;',
      '    return {',
      '      ready: Promise.resolve(),',
      '      exited: new Promise((r) => { resolveExited = r; }),',
      '      stop: () => {',
      '        resolveExited();',
      '        return new Promise((r) => { resolveStop = r; });',
      '      },',
      '    };',
      '  },',
      '});',
      "sup.start('alpha');",
      'await sup.close({ timeoutMs: 1 }).catch(() => undefined);',
      'const origThen = Promise.prototype.then;',
      'const refs = [];',
      'let tracking = false;',
      'Promise.prototype.then = function (onFulfilled, onRejected) {',
      '  if (tracking) {',
      "    if (typeof onFulfilled === 'function') refs.push(new WeakRef(onFulfilled));",
      "    if (typeof onRejected === 'function') refs.push(new WeakRef(onRejected));",
      '  }',
      '  return origThen.call(this, onFulfilled, onRejected);',
      '};',
      'tracking = true;',
      'for (let i = 0; i < 50; i += 1) {',
      '  await sup.close({ timeoutMs: 1 }).catch(() => undefined);',
      '}',
      'tracking = false;',
      'Promise.prototype.then = origThen;',
      'for (let i = 0; i < 5; i += 1) {',
      '  globalThis.gc();',
      '  await new Promise((r) => setImmediate(r));',
      '}',
      'const aliveBeforeSettle = refs.filter((r) => r.deref() !== undefined).length;',
      'resolveStop();',
      'await sup.close({ timeoutMs: 50 });',
      'for (let i = 0; i < 5; i += 1) {',
      '  globalThis.gc();',
      '  await new Promise((r) => setImmediate(r));',
      '}',
      'const aliveAfterSettle = refs.filter((r) => r.deref() !== undefined).length;',
      'process.stdout.write(JSON.stringify({ totalTracked: refs.length, aliveBeforeSettle, aliveAfterSettle }));',
    ].join('\n');

    const child = spawn(
      process.execPath,
      ['--expose-gc', '--input-type=module', '-e', script, supervisorUrl, childRoot],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveOutcome, rejectOutcome) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectOutcome(new Error(`GC retention child timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        }, 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', (cause) => {
          clearTimeout(timer);
          rejectOutcome(cause);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          resolveOutcome({ code, stdout, stderr });
        });
      },
    );

    expect(outcome.stderr).toBe('');
    expect(outcome.code).toBe(0);
    const parsed = JSON.parse(outcome.stdout) as {
      totalTracked: number;
      aliveBeforeSettle: number;
      aliveAfterSettle: number;
    };
    expect(parsed.totalTracked).toBeGreaterThan(0);
    expect(parsed.aliveBeforeSettle).toBe(0);
    expect(parsed.aliveAfterSettle).toBe(0);
  });

  it('observes underlying rejections when launcher stop returns a rejected Promise with a throwing or non-callable then', async () => {
    const supervisorUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'supervisor.ts')).href;
    const childRoot = join(rootDir, 'rejected-throwing-then');
    const script = [
      "import assert from 'node:assert/strict';",
      "import { join } from 'node:path';",
      "import vm from 'node:vm';",
      'const [supervisorUrl, root] = process.argv.slice(1);',
      'const { createSupervisor } = await import(supervisorUrl);',
      "const cases = ['same-realm-rejected-getter', 'late-rejected-getter', 'non-function-then', 'cross-realm-rejected-getter', 'cross-realm-non-function-then', 'subclass-non-function-then'];",
      'class SubPromise extends Promise {}',
      'for (let index = 0; index < cases.length; index += 1) {',
      '  const label = cases[index];',
      '  let betaStopCalls = 0;',
      '  let rejectLate;',
      '  const sup = createSupervisor({',
      '    root: join(root, label),',
      "    domain: 'example.test',",
      "    frontDoor: 'https://app.example.test',",
      "    ticketKey: 'ed25519-public-key',",
      '    ports: { first: 37_080 + index * 4, count: 4 },',
      '    probe: async () => true,',
      '    launcher: (launch) => {',
      '      let resolveExited;',
      '      return {',
      '        ready: Promise.resolve(),',
      '        exited: new Promise((r) => { resolveExited = r; }),',
      '        stop: () => {',
      '          resolveExited();',
      "          if (launch.name === 'alpha') {",
      "            if (label === 'same-realm-rejected-getter') {",
      "              const p = Promise.reject(new Error('inner-same-realm'));",
      "              return Object.defineProperty(p, 'then', { get() { throw new Error('then-getter-boom'); } });",
      '            }',
      "            if (label === 'late-rejected-getter') {",
      '              const p = new Promise((_r, rej) => { rejectLate = rej; });',
      "              return Object.defineProperty(p, 'then', { get() { throw new Error('late-then-getter-boom'); } });",
      '            }',
      "            if (label === 'non-function-then') {",
      "              const p = Promise.reject(new Error('inner-non-fn'));",
      "              return Object.defineProperty(p, 'then', { value: 123 });",
      '            }',
      "            if (label === 'cross-realm-rejected-getter') {",
      "              return vm.runInNewContext(\"const p = Promise.reject(new Error('inner-xrealm-getter')); Object.defineProperty(p, 'then', { get() { throw new Error('xrealm-then-getter-boom'); } }); p;\");",
      '            }',
      "            if (label === 'cross-realm-non-function-then') {",
      "              return vm.runInNewContext(\"const p = Promise.reject(new Error('inner-xrealm-non-fn')); Object.defineProperty(p, 'then', { value: 123 }); p;\");",
      '            }',
      "            const p = SubPromise.reject(new Error('inner-subclass-non-fn'));",
      "            return Object.defineProperty(p, 'then', { value: 123 });",
      '          }',
      '          betaStopCalls += 1;',
      '          return Promise.resolve();',
      '        },',
      '      };',
      '    },',
      '  });',
      "  sup.start('alpha');",
      "  sup.start('beta');",
      "  const expected = { 'same-realm-rejected-getter': /inner-same-realm/, 'late-rejected-getter': /inner-late/, 'non-function-then': /inner-non-fn/, 'cross-realm-rejected-getter': /inner-xrealm-getter/, 'cross-realm-non-function-then': /inner-xrealm-non-fn/, 'subclass-non-function-then': /inner-subclass-non-fn/ }[label];",
      '  const closing = sup.close({ timeoutMs: 2_000 });',
      "  if (label === 'late-rejected-getter') {",
      "    setTimeout(() => rejectLate(new Error('inner-late')), 10);",
      '  }',
      "  await assert.rejects(() => closing, (err) => err instanceof Error && (expected.test(err.message) || expected.test(String(err.cause?.message ?? ''))));",
      '  assert.equal(betaStopCalls, 1, label);',
      '  await sup.close({ timeoutMs: 2_000 });',
      '}',
      'await new Promise((r) => setTimeout(r, 30));',
    ].join('\n');

    const child = spawn(process.execPath, ['--input-type=module', '-e', script, supervisorUrl, childRoot], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolveOutcome, rejectOutcome) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectOutcome(
            new Error(`Rejected throwing-then child timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`),
          );
        }, 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', (cause) => {
          clearTimeout(timer);
          rejectOutcome(cause);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          resolveOutcome({ code, stdout, stderr });
        });
      },
    );

    expect(outcome.stderr).toBe('');
    expect(outcome.code).toBe(0);
  });

  it('avoids immediately reassigning a recently released port to a different home while falling back to the oldest released port when all free ports are cooling', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });

    for (const badCooldown of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() =>
        createSupervisor({
          root: rootDir,
          domain: 'example.com',
          frontDoor: 'https://app.example.com',
          ticketKey: 'ed25519-public-key',
          launcher: fake.launcher,
          ports: { first: 38_000, count: 6 },
          portReuseCooldownMs: badCooldown,
        }),
      ).toThrow('Invalid supervisor port reuse cooldown.');
    }

    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 38_000, count: 6 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    supervisor.start('beta');
    supervisor.start('gamma');
    await clock.advance(200);
    expect(supervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 38_000, dashboard: 38_001 },
    });
    expect(supervisor.route('gamma')).toEqual({
      state: 'running',
      ports: { wall: 38_004, dashboard: 38_005 },
    });

    await clock.advance(800);
    await supervisor.stop('gamma');

    await clock.advance(1_000);
    await supervisor.stop('alpha');

    supervisor.start('delta');
    await clock.advance(200);
    expect(supervisor.route('delta')).toEqual({
      state: 'running',
      ports: { wall: 38_004, dashboard: 38_005 },
    });

    await clock.advance(800);
    await supervisor.stop('delta');

    await clock.advance(9_000);
    supervisor.start('epsilon');
    await clock.advance(200);
    expect(supervisor.route('epsilon')).toEqual({
      state: 'running',
      ports: { wall: 38_000, dashboard: 38_001 },
    });

    await supervisor.close();

    const sameHomeClock = new FakeClock();
    const sameHomeFake = createFakeLauncher({ autoExitOnStop: true });
    const sameHomeSupervisor = createSupervisor({
      root: join(rootDir, 'same-home-cooldown'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: sameHomeFake.launcher,
      ports: { first: 38_100, count: 4 },
      probe: async () => true,
      timers: sameHomeClock.timers,
      now: sameHomeClock.now,
    });

    sameHomeSupervisor.start('alpha');
    sameHomeSupervisor.start('beta');
    await sameHomeClock.advance(200);
    await sameHomeSupervisor.stop('beta');
    await sameHomeClock.advance(500);
    await sameHomeSupervisor.stop('alpha');
    sameHomeSupervisor.start('alpha');
    await sameHomeClock.advance(200);
    expect(sameHomeSupervisor.route('alpha')).toEqual({
      state: 'running',
      ports: { wall: 38_100, dashboard: 38_101 },
    });
    await sameHomeSupervisor.close();

    const zeroCooldownClock = new FakeClock();
    const zeroCooldownFake = createFakeLauncher({ autoExitOnStop: true });
    const zeroCooldownSupervisor = createSupervisor({
      root: join(rootDir, 'zero-cooldown'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: zeroCooldownFake.launcher,
      ports: { first: 38_200, count: 6 },
      portReuseCooldownMs: 0,
      probe: async () => true,
      timers: zeroCooldownClock.timers,
      now: zeroCooldownClock.now,
    });

    zeroCooldownSupervisor.start('alpha');
    zeroCooldownSupervisor.start('beta');
    zeroCooldownSupervisor.start('gamma');
    await zeroCooldownClock.advance(200);
    await zeroCooldownClock.advance(800);
    await zeroCooldownSupervisor.stop('gamma');
    await zeroCooldownClock.advance(1_000);
    await zeroCooldownSupervisor.stop('alpha');
    zeroCooldownSupervisor.start('delta');
    await zeroCooldownClock.advance(200);
    expect(zeroCooldownSupervisor.route('delta')).toEqual({
      state: 'running',
      ports: { wall: 38_200, dashboard: 38_201 },
    });
    await zeroCooldownSupervisor.close();
  });

  it('preserves port cooldown history when launcher throws or second port allocation fails', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let failLaunchOnce = false;
    const supervisor = createSupervisor({
      root: join(rootDir, 'cooldown-launch-rollback'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: (launch) => {
        if (failLaunchOnce) {
          failLaunchOnce = false;
          throw new Error('launch-boom');
        }
        return fake.launcher(launch);
      },
      ports: { first: 38_300, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: clock.now,
    });

    supervisor.start('alpha');
    supervisor.start('beta');
    await clock.advance(200);
    await clock.advance(800);
    await supervisor.stop('beta');
    await clock.advance(1_000);
    await supervisor.stop('alpha');

    failLaunchOnce = true;
    expect(() => supervisor.start('alpha')).toThrow('launch-boom');

    supervisor.start('gamma');
    await clock.advance(200);
    expect(supervisor.route('gamma')).toEqual({
      state: 'running',
      ports: { wall: 38_302, dashboard: 38_303 },
    });
    await supervisor.close();

    const clockB = new FakeClock();
    const fakeB = createFakeLauncher({ autoExitOnStop: true });
    let throwOnSecondNow = false;
    let nowCalls = 0;
    const supervisorB = createSupervisor({
      root: join(rootDir, 'cooldown-second-port-rollback'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fakeB.launcher,
      ports: { first: 38_310, count: 4 },
      probe: async () => true,
      timers: clockB.timers,
      now: () => {
        if (throwOnSecondNow) {
          nowCalls += 1;
          if (nowCalls === 2) {
            throwOnSecondNow = false;
            throw new Error('clock-boom');
          }
        }
        return clockB.now();
      },
    });

    supervisorB.start('alpha');
    supervisorB.start('beta');
    await clockB.advance(200);
    await clockB.advance(800);
    await supervisorB.stop('beta');
    await clockB.advance(1_000);
    await supervisorB.stop('alpha');

    nowCalls = 0;
    throwOnSecondNow = true;
    expect(() => supervisorB.start('alpha')).toThrow('clock-boom');

    supervisorB.start('gamma');
    await clockB.advance(200);
    expect(supervisorB.route('gamma')).toEqual({
      state: 'running',
      ports: { wall: 38_312, dashboard: 38_313 },
    });
    await supervisorB.close();
  });

  it('keeps oldest-released port preference and cooldown monotonicity across backward clock jumps', async () => {
    const runSubcase = async (label: string, firstPort: number, jumpTarget: number) => {
      const clock = new FakeClock();
      let currentTime = 1_000;
      const fake = createFakeLauncher({ autoExitOnStop: true });
      const supervisor = createSupervisor({
        root: join(rootDir, label),
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ed25519-public-key',
        launcher: fake.launcher,
        ports: { first: firstPort, count: 4 },
        probe: async () => true,
        timers: clock.timers,
        now: () => currentTime,
      });

      supervisor.start('alpha');
      supervisor.start('beta');
      await clock.advance(200);

      currentTime = 1_000;
      await supervisor.stop('beta');
      currentTime = 500;
      await supervisor.stop('alpha');

      currentTime = jumpTarget;
      supervisor.start('gamma');
      await clock.advance(200);
      expect(supervisor.route('gamma'), label).toEqual({
        state: 'running',
        ports: { wall: firstPort + 2, dashboard: firstPort + 3 },
      });
      await supervisor.close();
    };

    await runSubcase('cooldown-rollback-immediate', 38_320, 500);
    await runSubcase('cooldown-rollback-forward', 38_330, 10_600);
  });

  it('completes exit cleanup and restarts cleanly when an injected clock throws during exit', async () => {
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
    let throwOnExit = false;
    const supervisor = createSupervisor({
      root: join(rootDir, 'exit-clock-throw'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 38_340, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: () => {
        if (throwOnExit) {
          throwOnExit = false;
          throw new Error('exit-clock-boom');
        }
        return clock.now();
      },
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    expect(fake.processes).toHaveLength(1);

    throwOnExit = true;
    fake.processes[0]!.exit();
    await flushMicrotasks();

    expect(unhandled).toEqual([]);
    await clock.advance(1_000);
    expect(fake.processes).toHaveLength(2);
    fake.processes[1]!.markReady();
    await flushMicrotasks();
    await clock.advance(200);
    expect(supervisor.route('alpha').state).toBe('running');
  });

  it('preserves cooldown order and avoids premature expiry when initial clock samples are non-finite before recovering to zero', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let sample = Number.NaN;
    const supervisor = createSupervisor({
      root: join(rootDir, 'nan-clock-recovery'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 38_350, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: () => sample,
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    supervisor.start('beta');
    await clock.advance(200);

    await supervisor.stop('beta');
    await supervisor.stop('alpha');

    sample = 0;
    supervisor.start('gamma');
    await clock.advance(200);
    expect(supervisor.route('gamma')).toEqual({
      state: 'running',
      ports: { wall: 38_352, dashboard: 38_353 },
    });

    await supervisor.stop('gamma');
    sample = 10_000;
    supervisor.start('delta');
    await clock.advance(200);
    expect(supervisor.route('delta').state).toBe('running');
  });

  it('restarts cleanly when an injected clock throws twice consecutively as a running home exits', async () => {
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
    let remainingThrows = 0;
    const supervisor = createSupervisor({
      root: join(rootDir, 'exit-double-clock-throw'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 38_360, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: () => {
        if (remainingThrows > 0) {
          remainingThrows -= 1;
          throw new Error('exit-double-clock-boom');
        }
        return clock.now();
      },
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    await clock.advance(200);
    expect(supervisor.route('alpha').state).toBe('running');

    remainingThrows = 2;
    fake.processes[0]!.exit();
    await flushMicrotasks();

    expect(unhandled).toEqual([]);
    expect(remainingThrows).toBe(0);
    await clock.advance(1_000);
    expect(fake.processes).toHaveLength(2);
    await clock.advance(200);
    expect(supervisor.route('alpha').state).toBe('running');
  });

  it('anchors an unknown release timestamp after a failed release-time read instead of reusing a stale timestamp', async () => {
    const clock = new FakeClock();
    const fake = createFakeLauncher({ autoExitOnStop: true });
    let sample = 0;
    let throwOnNextNow = false;
    const supervisor = createSupervisor({
      root: join(rootDir, 'stale-release-timestamp'),
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-key',
      launcher: fake.launcher,
      ports: { first: 38_370, count: 4 },
      probe: async () => true,
      timers: clock.timers,
      now: () => {
        if (throwOnNextNow) {
          throwOnNextNow = false;
          throw new Error('release-clock-boom');
        }
        return sample;
      },
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    supervisor.start('beta');
    await clock.advance(200);

    await supervisor.stop('beta');

    sample = 20_000;
    throwOnNextNow = true;
    await supervisor.stop('alpha');

    sample = 20_001;
    supervisor.start('beta');
    await clock.advance(200);
    expect(supervisor.route('beta')).toEqual({
      state: 'running',
      ports: { wall: 38_372, dashboard: 38_373 },
    });

    await supervisor.stop('beta');
    sample = 30_001;
    supervisor.start('gamma');
    await clock.advance(200);
    expect(supervisor.route('gamma')).toEqual({
      state: 'running',
      ports: { wall: 38_370, dashboard: 38_371 },
    });
  });

  it('supervises homes over Unix sockets, enforces maxHomes, probes socket /healthz, restarts cleanly, and refuses symlink or long socket dirs', async () => {
    const sockDir = mkdtempSync('/tmp/fds-sup-');
    onTestFinished(() => rmSync(sockDir, { recursive: true, force: true }));
    const linkTarget = join(rootDir, 'real-sock-target');
    const linkDir = join(rootDir, 'link-sock');
    symlinkSync(linkTarget, linkDir);

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: linkDir, maxHomes: 2 },
      }),
    ).toThrow(/plain folder/i);

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: `/${'s'.repeat(90)}`, maxHomes: 2 },
      }),
    ).toThrow(/too long/i);

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        ports: { first: 19000 } as never,
      }),
    ).toThrow('Invalid supervisor port range.');

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        ports: { first: 19000, count: null } as never,
      }),
    ).toThrow('Invalid supervisor port range.');

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: sockDir, maxHomes: 0 },
      }),
    ).toThrow('Invalid supervisor maxHomes limit.');

    expect(() =>
      createSupervisor({
        root: rootDir,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: sockDir, maxHomes: 65_536 },
      }),
    ).toThrow('Invalid supervisor maxHomes limit.');

    const overlapRoot = mkdtempSync('/tmp/fds-ov-');
    const overlapAlias = mkdtempSync('/tmp/fds-ova-');
    onTestFinished(() => {
      rmSync(overlapAlias, { recursive: true, force: true });
      rmSync(overlapRoot, { recursive: true, force: true });
    });
    symlinkSync(overlapRoot, join(overlapAlias, 'link'));
    expect(() =>
      createSupervisor({
        root: overlapRoot,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: join(overlapRoot, 'homes'), maxHomes: 2 },
      }),
    ).toThrow(/must not overlap/i);
    expect(() =>
      createSupervisor({
        root: overlapRoot,
        domain: 'example.com',
        frontDoor: 'https://app.example.com',
        ticketKey: 'ticket-key',
        launcher: createFakeLauncher({ autoExitOnStop: true }).launcher,
        sockets: { dir: join(overlapAlias, 'link', 'homes'), maxHomes: 2 },
      }),
    ).toThrow(/must not overlap/i);

    const { publicKey } = generateKeyPairSync('ed25519');
    const supervisor = createSupervisor({
      root: rootDir,
      domain: 'example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: ticketKeyText(publicKey),
      launcher: nodeLauncher({ cli: serverCliPath }),
      sockets: { dir: sockDir, maxHomes: 1 },
    });
    onTestFinished(() => supervisor.close());

    supervisor.start('alpha');
    expect(() => supervisor.start('beta')).toThrow(/limit 1/i);
    await viWaitUntil(() => supervisor.route('alpha').state === 'running', 15_000);

    const active = supervisor.route('alpha');
    expect(active.state).toBe('running');
    if (active.state !== 'running' || active.sockets === undefined) {
      throw new Error('Expected Unix socket route.');
    }
    expect(active.sockets.wall).toBe(join(sockDir, 'alpha', 'wall.sock'));
    expect(active.sockets.dashboard).toBe(join(sockDir, 'alpha', 'dashboard.sock'));
    expect(statSync(active.sockets.wall).isSocket()).toBe(true);
    expect(statSync(active.sockets.dashboard).isSocket()).toBe(true);

    await supervisor.stop('alpha');
    expect(existsSync(active.sockets.wall)).toBe(false);
    expect(existsSync(active.sockets.dashboard)).toBe(false);

    const staleChild = spawn(
      process.execPath,
      [
        '-e',
        "const net=require('node:net');const s=net.createServer();s.listen(process.argv[1],()=>process.stdout.write('READY\\n'));setInterval(()=>undefined,60000);",
        active.sockets.wall,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const staleExit = new Promise<void>((resolveDone) => {
      staleChild.once('close', () => resolveDone());
      staleChild.once('error', () => resolveDone());
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('stale socket child timed out')), 5_000);
        staleChild.stdout.on('data', () => {
          clearTimeout(timer);
          resolveReady();
        });
        staleChild.once('error', (cause) => {
          clearTimeout(timer);
          rejectReady(cause);
        });
      });
    } finally {
      if (staleChild.exitCode === null && staleChild.signalCode === null) {
        staleChild.kill('SIGKILL');
      }
      await staleExit;
    }
    expect(statSync(active.sockets.wall).isSocket()).toBe(true);

    supervisor.start('alpha');
    await viWaitUntil(() => supervisor.route('alpha').state === 'running', 15_000);
    await supervisor.close();
    expect(supervisor.route('alpha')).toEqual({ state: 'stopped' });
  });

  it('settles close-or-error fixture cleanup when spawning fails', async () => {
    const missing = spawn(join(rootDir, 'does-not-exist-binary'), [], { stdio: 'ignore' });
    const settled = new Promise<void>((resolveDone) => {
      missing.once('close', () => resolveDone());
      missing.once('error', () => resolveDone());
    });
    await expect(
      new Promise<void>((resolveReady, rejectReady) => {
        missing.once('spawn', () => resolveReady());
        missing.once('error', (cause) => rejectReady(cause));
      }),
    ).rejects.toThrow();
    await settled;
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
