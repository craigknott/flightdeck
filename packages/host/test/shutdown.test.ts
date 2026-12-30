import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { type AddressInfo, connect as tcpConnect, createServer, Server as NetServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as DirectoryModule from '../src/directory.ts';
import type * as FrontDoorModule from '../src/front-door.ts';
import type * as OidcModule from '../src/oidc.ts';
import type * as SupervisorModule from '../src/supervisor.ts';
import { hasHostCleanupFailed } from '../src/host.ts';
import { hasUnconfirmedChildren, killUnreapedChildren } from '../src/launcher.ts';
import {
  closeServerWithDeadline,
  destroySocket,
  endSocket,
  flattenCloseErrors,
  socketCloseFailure,
  socketDestroyFailure,
  toCloseError,
} from '../src/sockets.ts';
import {
  closeRouter,
  createFrontDoor,
  createRouter,
  createSupervisor,
  nodeLauncher,
  NoFreePortsError,
  openDirectory,
  routerOpenConnections,
  startHost,
  stopWatchdogMs,
} from '../src/index.ts';
import {
  findHomePids,
  isConfirmedFixturePid,
  isPidAlive,
  killConfirmedHomePids,
  rawHttp10Get,
  reserveFreePortRange,
} from './support/harness.ts';

interface ShutdownSeamHooks {
  onDirectory?: (
    dir: ReturnType<typeof DirectoryModule.openDirectory>,
  ) => ReturnType<typeof DirectoryModule.openDirectory>;
  onFrontDoor?: (
    door: ReturnType<typeof FrontDoorModule.createFrontDoor>,
  ) => ReturnType<typeof FrontDoorModule.createFrontDoor>;
  onFrontDoorServer?: (
    srv: Awaited<ReturnType<typeof FrontDoorModule.serveFrontDoor>>,
  ) => Awaited<ReturnType<typeof FrontDoorModule.serveFrontDoor>>;
  onSupervisor?: (
    sup: ReturnType<typeof SupervisorModule.createSupervisor>,
  ) => ReturnType<typeof SupervisorModule.createSupervisor>;
  onOidcClient?: (
    client: ReturnType<typeof OidcModule.createOidcClient>,
  ) => ReturnType<typeof OidcModule.createOidcClient>;
}

const seamHooks: ShutdownSeamHooks = {};

vi.mock('../src/directory.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof DirectoryModule>();
  return {
    ...actual,
    openDirectory: (...args: Parameters<typeof actual.openDirectory>) => {
      const dir = actual.openDirectory(...args);
      return seamHooks.onDirectory ? seamHooks.onDirectory(dir) : dir;
    },
  };
});

vi.mock('../src/front-door.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof FrontDoorModule>();
  return {
    ...actual,
    createFrontDoor: (...args: Parameters<typeof actual.createFrontDoor>) => {
      const door = actual.createFrontDoor(...args);
      return seamHooks.onFrontDoor ? seamHooks.onFrontDoor(door) : door;
    },
    serveFrontDoor: async (...args: Parameters<typeof actual.serveFrontDoor>) => {
      const srv = await actual.serveFrontDoor(...args);
      return seamHooks.onFrontDoorServer ? seamHooks.onFrontDoorServer(srv) : srv;
    },
  };
});

vi.mock('../src/supervisor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof SupervisorModule>();
  return {
    ...actual,
    createSupervisor: (...args: Parameters<typeof actual.createSupervisor>) => {
      const sup = actual.createSupervisor(...args);
      return seamHooks.onSupervisor ? seamHooks.onSupervisor(sup) : sup;
    },
  };
});

const hostIndexUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'index.ts')).href;
const hostCliPath = resolve(import.meta.dirname, '..', 'src', 'cli.ts');

vi.mock('../src/oidc.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof OidcModule>();
  return {
    ...actual,
    createOidcClient: (...args: Parameters<typeof actual.createOidcClient>) => {
      const client = actual.createOidcClient(...args);
      return seamHooks.onOidcClient ? seamHooks.onOidcClient(client) : client;
    },
  };
});

afterEach(() => {
  delete seamHooks.onDirectory;
  delete seamHooks.onFrontDoor;
  delete seamHooks.onFrontDoorServer;
  delete seamHooks.onSupervisor;
  delete seamHooks.onOidcClient;
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flightdeck-host-shutdown-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectPortRefused(port: number): Promise<void> {
  return new Promise((resolveCheck, rejectCheck) => {
    const socket = tcpConnect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      rejectCheck(new Error(`Expected port ${port} to refuse connections.`));
    });
    socket.once('error', () => {
      resolveCheck();
    });
  });
}

function runNodeScript(
  scriptPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  timeoutMs = 20_000,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', (cause) => {
      clearTimeout(timer);
      rejectRun(cause);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectRun(
          new Error(`Child script timed out after ${timeoutMs}ms:\nstdout:\n${stdout}\nstderr:\n${stderr}`),
        );
        return;
      }
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

describe('host abortable listen and shutdown guarantees', { timeout: 60_000 }, () => {
  it('survives late ENOTFOUND, late EADDRINUSE, and late listening events after aborting startHost or serveFrontDoor', async () => {
    const root = makeTempDir();
    const range = await reserveFreePortRange(6);
    const scriptPath = join(root, 'abort-listen-child.mjs');

    writeFileSync(
      scriptPath,
      [
        "import { createServer, Server as NetServer } from 'node:net';",
        "import { join } from 'node:path';",
        `import { createFrontDoor, openDirectory, serveFrontDoor, startHost } from ${JSON.stringify(hostIndexUrl)};`,
        '',
        'const mode = process.argv[2];',
        'const rootDir = process.argv[3];',
        'const portFirst = Number(process.argv[4]);',
        'const origListen = NetServer.prototype.listen;',
        '',
        'function watchLateEvent(server) {',
        '  let settle;',
        '  const occurred = new Promise((resolve) => {',
        '    settle = resolve;',
        '  });',
        '  const origEmit = server.emit;',
        '  server.emit = function (event, ...rest) {',
        '    try {',
        '      return origEmit.apply(this, [event, ...rest]);',
        '    } finally {',
        "      if (event === 'error' || event === 'listening') {",
        '        settle(String(event));',
        '      }',
        '    }',
        '  };',
        '  return occurred;',
        '}',
        '',
        "if (mode === 'router-enotfound') {",
        '  let lateEvent;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        "    if (args[1] === 'bad host') {",
        '      lateEvent = watchLateEvent(this);',
        '      const result = origListen.apply(this, args);',
        '      controller.abort();',
        '      return result;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'enotfound-data'),",
        "      domain: 'example.test',",
        '      listen: 0,',
        "      listenHost: 'bad host',",
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'router-eaddrinuse') {",
        '  const blocker = createServer();',
        "  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));",
        '  const occupiedPort = blocker.address().port;',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === occupiedPort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'eaddrinuse-data'),",
        "      domain: 'example.test',",
        '      listen: occupiedPort,',
        '      closeTimeoutMs: 50,',
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => blocker.close(resolve));',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'front-door-eaddrinuse') {",
        '  const blocker = createServer();',
        "  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));",
        '  const occupiedPort = blocker.address().port;',
        '  const dir = openDirectory(":memory:");',
        '  const door = createFrontDoor({',
        "    origin: 'https://app.example.test',",
        "    domain: 'example.test',",
        "    issuer: 'https://accounts.example.test',",
        "    clientId: 'client-1',",
        "    clientSecret: 'secret-1',",
        '    directory: dir,',
        "    seal: () => 'ticket',",
        '  });',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === occupiedPort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await serveFrontDoor(door, occupiedPort, { signal: controller.signal, closeTimeoutMs: 50 });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await door.stop();',
        '  dir.close();',
        '  await new Promise((resolve) => blocker.close(resolve));',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'router-late-listening') {",
        '  const latePort = portFirst + 3;',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === latePort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'late-listening-data'),",
        "      domain: 'example.test',",
        '      listen: latePort,',
        '      closeTimeoutMs: 50,',
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => setImmediate(resolve));',
        '}',
      ].join('\n'),
    );

    const enotfound = await runNodeScript(scriptPath, ['router-enotfound', root, String(range.first)]);
    expect(enotfound.code).toBe(0);
    expect(enotfound.stderr).toBe('');
    expect(enotfound.stdout).toBe('AbortError\nlate:error\n');

    const eaddrinuse = await runNodeScript(scriptPath, ['router-eaddrinuse', root, String(range.first)]);
    expect(eaddrinuse.code).toBe(0);
    expect(eaddrinuse.stderr).toBe('');
    expect(eaddrinuse.stdout).toBe('AggregateError\nlate:error\n');

    const frontDoorLateError = await runNodeScript(scriptPath, [
      'front-door-eaddrinuse',
      root,
      String(range.first),
    ]);
    expect(frontDoorLateError.code).toBe(0);
    expect(frontDoorLateError.stderr).toBe('');
    expect(frontDoorLateError.stdout).toBe('Error\nlate:error\n');

    const lateListening = await runNodeScript(scriptPath, [
      'router-late-listening',
      root,
      String(range.first),
    ]);
    expect(lateListening.code).toBe(0);
    expect(lateListening.stderr).toBe('');
    expect(lateListening.stdout).toBe('AggregateError\nlate:listening\n');
    await expectPortRefused(range.first + 3);
  });

  it('clears the idle connection head timer and closes every router socket handle before host.close() resolves', async () => {
    const root = makeTempDir();
    const range = await reserveFreePortRange(4);
    const scriptPath = join(root, 'idle-close-child.mjs');

    writeFileSync(
      scriptPath,
      [
        "import { Server as NetServer } from 'node:net';",
        "import { join } from 'node:path';",
        `import { routerOpenConnections, startHost } from ${JSON.stringify(hostIndexUrl)};`,
        '',
        'const rootDir = process.argv[2];',
        'const portFirst = Number(process.argv[3]);',
        'const count = (items, kind) => items.filter((item) => item === kind).length;',
        'let routerRef;',
        'const snapshot = () => {',
        '  const info = process.getActiveResourcesInfo();',
        '  return {',
        "    timeouts: count(info, 'Timeout'),",
        "    sockets: count(info, 'TCPSocketWrap'),",
        "    servers: count(info, 'TCPServerWrap'),",
        '    routerConnections: routerRef ? routerOpenConnections(routerRef) : 0,',
        '  };',
        '};',
        '',
        'let resolveAccepted;',
        'const accepted = new Promise((resolve) => {',
        '  resolveAccepted = resolve;',
        '});',
        'const origListen = NetServer.prototype.listen;',
        'let serverCount = 0;',
        'NetServer.prototype.listen = function (...args) {',
        '  serverCount += 1;',
        '  if (serverCount === 2) {',
        '    routerRef = this;',
        "    this.once('connection', () => resolveAccepted());",
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        '',
        'const before = snapshot();',
        'const host = await startHost({',
        "  dataDir: join(rootDir, 'idle-close-data'),",
        "  domain: 'example.test',",
        '  ports: { first: portFirst, count: 2 },',
        '  oidc: {',
        "    issuer: 'https://accounts.example.test',",
        "    clientId: 'client-1',",
        "    clientSecret: 'secret-1',",
        '  },',
        '});',
        'process.stdout.write(`PORT:${host.port}\\n`);',
        'await accepted;',
        'const during = snapshot();',
        'await host.close();',
        'const after = snapshot();',
        'process.stdout.write(`RESULT:${JSON.stringify({ before, during, after })}\\n`);',
      ].join('\n'),
    );

    const child: ChildProcess = spawn(process.execPath, [scriptPath, root, String(range.first)], {
      env: { PATH: process.env['PATH'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let idleClient: ReturnType<typeof tcpConnect> | undefined;
    onTestFinished(async () => {
      idleClient?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    let stdout = '';
    let stderr = '';
    let connected = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!connected) {
        const match = /^PORT:(\d+)$/m.exec(stdout);
        if (match?.[1]) {
          connected = true;
          idleClient = tcpConnect({ port: Number(match[1]), host: '127.0.0.1' });
          idleClient.on('error', () => undefined);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error(`Idle close child timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        15_000,
      );
      child.once('close', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const resultLine = /^RESULT:(.+)$/m.exec(stdout)?.[1];
    expect(resultLine).toBeDefined();
    const parsed = JSON.parse(resultLine ?? '{}') as {
      before: { timeouts: number; sockets: number; servers: number; routerConnections: number };
      during: { timeouts: number; sockets: number; servers: number; routerConnections: number };
      after: { timeouts: number; sockets: number; servers: number; routerConnections: number };
    };
    expect(parsed.during).toEqual({
      timeouts: parsed.before.timeouts + 1,
      sockets: parsed.before.sockets + 1,
      servers: parsed.before.servers + 2,
      routerConnections: 1,
    });
    expect(parsed.after.timeouts).toBe(parsed.before.timeouts);
    expect(parsed.after.sockets).toBe(parsed.before.sockets);
    expect(parsed.after.routerConnections).toBe(0);
  });

  it('runs every cleanup step in host.close() and rejects with the collected failures when any step fails', async () => {
    const steps = [
      'router',
      'frontDoorStop',
      'frontDoorServerClose',
      'supervisorClose',
      'directoryClose',
      'multiple',
    ] as const;

    const origServerClose: (this: NetServer, cb?: (err?: Error) => void) => NetServer = Reflect.get(
      NetServer.prototype,
      'close',
    );

    for (const failingStep of steps) {
      const root = makeTempDir();
      const range = await reserveFreePortRange(4);
      const events: string[] = [];
      let realDirectoryRef: ReturnType<typeof openDirectory> | undefined;
      let realFrontDoorServerClose: (() => Promise<void>) | undefined;
      let realRouterRef: NetServer | undefined;

      const listenSpy = vi.spyOn(NetServer.prototype, 'listen');
      const closeSpy = vi.spyOn(NetServer.prototype, 'close').mockImplementation(function (
        this: NetServer,
        cb?: (err?: Error) => void,
      ) {
        if (this === realRouterRef) {
          events.push('router');
          if (failingStep === 'router' || failingStep === 'multiple') {
            origServerClose.call(this, cb);
            throw new Error('router-close-failed');
          }
        }
        return origServerClose.call(this, cb);
      });

      seamHooks.onDirectory = (dir) => {
        realDirectoryRef = dir;
        const origDirClose = dir.close.bind(dir);
        return {
          ...dir,
          close: () => {
            events.push('directoryClose');
            origDirClose();
            if (failingStep === 'directoryClose' || failingStep === 'multiple') {
              throw new Error('directory-close-failed');
            }
          },
        };
      };

      seamHooks.onFrontDoor = (door) => ({
        ...door,
        stop: async () => {
          events.push('frontDoorStop');
          await door.stop();
          if (failingStep === 'frontDoorStop') {
            throw new Error('front-door-stop-failed');
          }
        },
      });

      seamHooks.onFrontDoorServer = (srv) => {
        realFrontDoorServerClose = srv.close;
        return {
          ...srv,
          close: async () => {
            events.push('frontDoorServerClose');
            await srv.close();
            if (failingStep === 'frontDoorServerClose') {
              throw new Error('front-door-server-close-failed');
            }
          },
        };
      };

      seamHooks.onSupervisor = (sup) => ({
        ...sup,
        close: async () => {
          events.push('supervisorClose');
          await sup.close();
          if (failingStep === 'supervisorClose') {
            throw new Error('supervisor-close-failed');
          }
        },
      });

      try {
        const host = await startHost({
          dataDir: join(root, `data-${failingStep}`),
          domain: 'example.test',
          ports: range,
          oidc: {
            issuer: 'https://accounts.example.test',
            clientId: 'client-1',
            clientSecret: 'secret-1',
          },
        });
        realRouterRef = listenSpy.mock.contexts.at(-1) as NetServer | undefined;

        let caught: unknown;
        try {
          await host.close();
        } catch (cause) {
          caught = cause;
        }

        expect(events).toContain('router');
        expect(events).toContain('frontDoorStop');
        expect(events).toContain('frontDoorServerClose');
        expect(events).toContain('supervisorClose');
        expect(events).toContain('directoryClose');
        expect(events.at(-1)).toBe('directoryClose');
        expect(() => realDirectoryRef?.homes()).toThrow();
        await expectPortRefused(host.port);
        await expectPortRefused(host.frontDoorPort!);

        expect(caught).toBeInstanceOf(AggregateError);
        const aggregate = caught as AggregateError;
        if (failingStep === 'multiple') {
          expect(aggregate.errors.map((err: Error) => err.message)).toEqual([
            'router-close-failed',
            'directory-close-failed',
          ]);
        } else {
          expect(aggregate.errors).toHaveLength(1);
          expect(aggregate.cause).toBe(aggregate.errors[0]);
        }
      } finally {
        closeSpy.mockRestore();
        listenSpy.mockRestore();
        await realFrontDoorServerClose?.().catch(() => undefined);
        delete seamHooks.onDirectory;
        delete seamHooks.onFrontDoor;
        delete seamHooks.onFrontDoorServer;
        delete seamHooks.onSupervisor;
      }
    }
  });

  it('stops a running home, closes the front door, prints one stderr line, and exits 1 when router close fails in flightdeck-host start', async () => {
    const root = makeTempDir();
    const dataDir = join(root, 'cli-close-fail-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'cli-close-fail-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const seededHome = 'k7m2q9xw4d';
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      directory.invite('owner@example.test', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-close-fail', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      directory.close();
    }

    const range = await reserveFreePortRange(3);
    const listenPort = range.first;
    const portFirst = range.first + 1;
    const frontDoorPortFile = join(root, 'front-door-port.txt');
    const preloadPath = join(root, 'inject-router-close-fail.mjs');

    writeFileSync(
      preloadPath,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { Server as NetServer } from 'node:net';",
        'const portFile = process.env.FRONT_DOOR_PORT_FILE;',
        'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
        'const origListen = NetServer.prototype.listen;',
        'const origClose = NetServer.prototype.close;',
        'let routerServer;',
        'let failedOnce = false;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === 0) {',
        "    this.once('listening', () => {",
        '      const addr = this.address();',
        "      if (addr && typeof addr === 'object' && portFile) {",
        '        writeFileSync(portFile, String(addr.port));',
        '      }',
        '    });',
        '  } else if (args[0] === routerPort) {',
        '    routerServer = this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        'NetServer.prototype.close = function (...args) {',
        '  if (this === routerServer && !failedOnce) {',
        '    failedOnce = true;',
        "    throw new Error('injected router close exception');",
        '  }',
        '  return origClose.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const homeDataDir = join(dataDir, 'homes', seededHome);
    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(portFirst),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: root,
          FRONT_DOOR_PORT_FILE: frontDoorPortFile,
          ROUTER_LISTEN_PORT: String(listenPort),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const trackedHomePids = new Set<number>();
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
      killConfirmedHomePids(trackedHomePids, homeDataDir);
    });

    let stdout = '';
    let stderr = '';
    const waiters: Array<() => void> = [];
    const wake = () => {
      for (const fn of waiters.splice(0)) fn();
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      wake();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      wake();
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () =>
          rejectReady(new Error(`Timed out waiting for CLI ready:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        25_000,
      );
      const check = () => {
        if (
          stdout.includes('Flightdeck host is running.\n') &&
          stdout.includes(`[${seededHome}] running on wall `)
        ) {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        waiters.push(check);
      };
      check();
    });

    const frontDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
    expect(frontDoorPort).toBeGreaterThan(0);

    const runningPids = findHomePids(homeDataDir);
    expect(runningPids).toHaveLength(1);
    const homePid = runningPids[0]!;
    trackedHomePids.add(homePid);

    const health = await rawHttp10Get(listenPort, '/healthz', `${seededHome}.example.test`);
    expect(health.statusLine).toContain('200');
    expect(health.body).toBe('ok');

    const exitResult = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error(`CLI did not exit on SIGTERM:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        15_000,
      );
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
      child.kill('SIGTERM');
    });

    expect(exitResult).toEqual({ code: 1, signal: null });
    expect(stderr).toBe('Failed to stop Flightdeck host cleanly.\n');
    expect(isPidAlive(homePid)).toBe(false);
    expect(findHomePids(homeDataDir)).toEqual([]);
    await expectPortRefused(frontDoorPort);
    await expectPortRefused(listenPort);
  });

  it('keeps host.close() pending and keeps the directory open while frontDoor.stop() is held, and closes the original directory on close and on aborted start', async () => {
    const root = makeTempDir();
    const rangeOne = await reserveFreePortRange(4);

    let closeOriginalDirectory: ReturnType<typeof openDirectory> | undefined;
    let closeDirCalls = 0;
    let markStopEntered!: () => void;
    const stopEntered = new Promise<void>((resolve) => {
      markStopEntered = resolve;
    });
    let releaseFrontDoorStop!: () => void;
    const frontDoorStopGate = new Promise<void>((resolve) => {
      releaseFrontDoorStop = resolve;
    });

    seamHooks.onDirectory = (dir) => {
      closeOriginalDirectory = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          closeDirCalls += 1;
          origClose();
        },
      };
    };

    seamHooks.onFrontDoor = (door) => ({
      ...door,
      stop: async () => {
        await door.stop();
        markStopEntered();
        await frontDoorStopGate;
      },
    });

    const host = await startHost({
      dataDir: join(root, 'held-stop-data'),
      domain: 'example.test',
      ports: rangeOne,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    onTestFinished(async () => {
      releaseFrontDoorStop();
      await host.close().catch(() => undefined);
    });

    expect(closeOriginalDirectory).toBeDefined();
    expect(closeOriginalDirectory!.homes()).toEqual([]);

    let closeSettled = false;
    const closing = host.close().then(() => {
      closeSettled = true;
    });

    await stopEntered;
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }

    expect(closeSettled).toBe(false);
    expect(closeDirCalls).toBe(0);
    expect(closeOriginalDirectory!.homes()).toEqual([]);

    releaseFrontDoorStop();
    await closing;

    expect(closeSettled).toBe(true);
    expect(closeDirCalls).toBe(1);
    expect(() => closeOriginalDirectory!.homes()).toThrow();

    delete seamHooks.onDirectory;
    delete seamHooks.onFrontDoor;

    const rangeTwo = await reserveFreePortRange(3);
    const abortDataDir = join(root, 'abort-dir-data');
    mkdirSync(abortDataDir, { recursive: true, mode: 0o700 });
    const seededHome = 'k7m2q9xw4d';
    const seedDir = openDirectory(join(abortDataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seedDir.invite('alice@example.test', 1_000);
      seedDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-abort-dir', email: 'alice@example.test' },
        1_000,
      );
    } finally {
      seedDir.close();
    }

    let abortedOriginalDirectory: ReturnType<typeof openDirectory> | undefined;
    let abortedDirCalls = 0;
    seamHooks.onDirectory = (dir) => {
      abortedOriginalDirectory = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          abortedDirCalls += 1;
          origClose();
        },
      };
    };

    const origListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    let releaseAbortedListen: (() => void) | undefined;
    let markRouterListenEntered!: () => void;
    const routerListenEntered = new Promise<void>((resolve) => {
      markRouterListenEntered = resolve;
    });
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      if (args[0] === rangeTwo.first) {
        releaseAbortedListen = () => {
          releaseAbortedListen = undefined;
          origListen.apply(this, args);
        };
        markRouterListenEntered();
        return this;
      }
      return origListen.apply(this, args);
    });
    onTestFinished(() => {
      listenSpy.mockRestore();
    });

    const controller = new AbortController();
    const startPromise = startHost({
      dataDir: abortDataDir,
      domain: 'example.test',
      listen: rangeTwo.first,
      ports: { first: rangeTwo.first + 1, count: 2 },
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
      signal: controller.signal,
    });

    await routerListenEntered;
    expect(abortedOriginalDirectory).toBeDefined();
    expect(abortedOriginalDirectory!.homes().map((home) => home.name)).toEqual([seededHome]);

    controller.abort();
    setImmediate(() => {
      releaseAbortedListen?.();
    });
    await expect(startPromise).rejects.toMatchObject({ name: 'AbortError' });
    listenSpy.mockRestore();

    expect(abortedDirCalls).toBe(1);
    expect(() => abortedOriginalDirectory!.homes()).toThrow();
    expect(findHomePids(join(abortDataDir, 'homes', seededHome))).toEqual([]);
  });

  it('completes cleanup and bounds close() when an accepted socket destroy() throws every time, in unit and CLI runs', async () => {
    const unitRoot = makeTempDir();
    const unitRange = await reserveFreePortRange(4);
    const events: string[] = [];
    let realDirectoryRef: ReturnType<typeof openDirectory> | undefined;
    let routerSeen = false;
    let realSocketDestroy: (() => Socket) | undefined;
    let markAccepted!: () => void;
    const accepted = new Promise<void>((resolve) => {
      markAccepted = resolve;
    });

    const origListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    let serverIdx = 0;
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      serverIdx += 1;
      if (serverIdx === 2) {
        routerSeen = true;
        this.on('connection', (socket: Socket) => {
          realSocketDestroy = socket.destroy.bind(socket);
          socket.destroy = () => {
            throw new Error('socket-destroy-boom');
          };
          markAccepted();
        });
      }
      return origListen.apply(this, args);
    });

    seamHooks.onDirectory = (dir) => {
      realDirectoryRef = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          events.push('directoryClose');
          origClose();
        },
      };
    };
    seamHooks.onFrontDoor = (door) => ({
      ...door,
      stop: async () => {
        events.push('frontDoorStop');
        await door.stop();
      },
    });
    seamHooks.onFrontDoorServer = (srv) => ({
      ...srv,
      close: async () => {
        events.push('frontDoorServerClose');
        await srv.close();
      },
    });
    seamHooks.onSupervisor = (sup) => ({
      ...sup,
      close: async () => {
        events.push('supervisorClose');
        await sup.close();
      },
    });

    let idleUnitClient: Socket | undefined;
    try {
      const host = await startHost({
        dataDir: join(unitRoot, 'unit-destroy-throws'),
        domain: 'example.test',
        ports: unitRange,
        closeTimeoutMs: 50,
        oidc: {
          issuer: 'https://accounts.example.test',
          clientId: 'client-1',
          clientSecret: 'secret-1',
        },
      });
      listenSpy.mockRestore();
      expect(routerSeen).toBe(true);

      idleUnitClient = tcpConnect({ port: host.port, host: '127.0.0.1' });
      idleUnitClient.on('error', () => undefined);
      await accepted;

      let caught: unknown;
      const closeOutcome = await Promise.race([
        host.close().then(
          () => 'resolved' as const,
          (cause: unknown) => {
            caught = cause;
            return 'rejected' as const;
          },
        ),
        new Promise<'hung'>((resolveHung) => {
          const timer = setTimeout(() => resolveHung('hung'), 8_000);
          timer.unref?.();
        }),
      ]);

      expect(closeOutcome).toBe('rejected');
      expect(events).toContain('frontDoorStop');
      expect(events).toContain('frontDoorServerClose');
      expect(events).toContain('supervisorClose');
      expect(events).toContain('directoryClose');
      expect(events.at(-1)).toBe('directoryClose');
      expect(() => realDirectoryRef?.homes()).toThrow();
      await expectPortRefused(host.frontDoorPort!);

      expect(caught).toBeInstanceOf(AggregateError);
      const messages = (caught as AggregateError).errors.map((err: unknown) =>
        err instanceof Error ? err.message : String(err),
      );
      expect(messages).toContain('socket-destroy-boom');
      expect(messages.some((msg) => /1.*connection/i.test(msg))).toBe(true);
    } finally {
      listenSpy.mockRestore();
      idleUnitClient?.destroy();
      realSocketDestroy?.();
      delete seamHooks.onDirectory;
      delete seamHooks.onFrontDoor;
      delete seamHooks.onFrontDoorServer;
      delete seamHooks.onSupervisor;
    }

    const cliRoot = makeTempDir();
    const dataDir = join(cliRoot, 'cli-destroy-fail-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const secretFile = join(cliRoot, 'secret.txt');
    writeFileSync(secretFile, 'cli-destroy-fail-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const seededHome = 'k7m2q9xw4d';
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      directory.invite('owner@example.test', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-destroy-fail', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      directory.close();
    }

    const cliRange = await reserveFreePortRange(3);
    const listenPort = cliRange.first;
    const portFirst = cliRange.first + 1;
    const frontDoorPortFile = join(cliRoot, 'front-door-port.txt');
    const poisonFlagFile = join(cliRoot, 'poison-next.flag');
    const poisonAckFile = join(cliRoot, 'poisoned.ack');
    const preloadPath = join(cliRoot, 'inject-socket-destroy-fail.mjs');

    writeFileSync(
      preloadPath,
      [
        "import { existsSync, writeFileSync } from 'node:fs';",
        "import { Server as NetServer } from 'node:net';",
        'const portFile = process.env.FRONT_DOOR_PORT_FILE;',
        'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
        'const poisonFlag = process.env.POISON_FLAG_FILE;',
        'const poisonAck = process.env.POISON_ACK_FILE;',
        'const origListen = NetServer.prototype.listen;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === 0) {',
        "    this.once('listening', () => {",
        '      const addr = this.address();',
        "      if (addr && typeof addr === 'object' && portFile) {",
        '        writeFileSync(portFile, String(addr.port));',
        '      }',
        '    });',
        '  } else if (args[0] === routerPort) {',
        "    this.on('connection', (socket) => {",
        '      if (poisonFlag && existsSync(poisonFlag)) {',
        '        socket.destroy = () => {',
        "          throw new Error('injected socket destroy exception');",
        '        };',
        '        if (poisonAck) {',
        "          writeFileSync(poisonAck, '1');",
        '        }',
        '      }',
        '    });',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const homeDataDir = join(dataDir, 'homes', seededHome);
    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(portFirst),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: cliRoot,
          FRONT_DOOR_PORT_FILE: frontDoorPortFile,
          ROUTER_LISTEN_PORT: String(listenPort),
          POISON_FLAG_FILE: poisonFlagFile,
          POISON_ACK_FILE: poisonAckFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const trackedHomePids = new Set<number>();
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
      killConfirmedHomePids(trackedHomePids, homeDataDir);
    });

    let stdout = '';
    let stderr = '';
    const waiters: Array<() => void> = [];
    const wake = () => {
      for (const fn of waiters.splice(0)) fn();
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      wake();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      wake();
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () =>
          rejectReady(new Error(`Timed out waiting for CLI ready:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        25_000,
      );
      const check = () => {
        if (
          stdout.includes('Flightdeck host is running.\n') &&
          stdout.includes(`[${seededHome}] running on wall `)
        ) {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        waiters.push(check);
      };
      check();
    });

    const portMatch = /running on wall (\d+), dashboard (\d+)/.exec(stdout);
    expect(portMatch?.[1]).toBeDefined();
    expect(portMatch?.[2]).toBeDefined();
    const homeWallPort = Number(portMatch![1]);
    const homeDashboardPort = Number(portMatch![2]);

    const frontDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
    expect(frontDoorPort).toBeGreaterThan(0);

    const runningPids = findHomePids(homeDataDir);
    expect(runningPids).toHaveLength(1);
    const homePid = runningPids[0]!;
    trackedHomePids.add(homePid);

    const health = await rawHttp10Get(listenPort, '/healthz', `${seededHome}.example.test`);
    expect(health.statusLine).toContain('200');
    expect(health.body).toBe('ok');

    writeFileSync(poisonFlagFile, '1');
    const cliIdleSocket = tcpConnect({ port: listenPort, host: '127.0.0.1' });
    cliIdleSocket.on('error', () => undefined);
    onTestFinished(() => {
      cliIdleSocket.destroy();
    });
    await vi.waitFor(() => expect(existsSync(poisonAckFile)).toBe(true), { timeout: 10_000 });

    const exitResult = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error(`CLI did not exit on SIGTERM:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        15_000,
      );
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
      child.kill('SIGTERM');
    });

    expect(exitResult).toEqual({ code: 1, signal: null });
    expect(stderr).toBe('Failed to stop Flightdeck host cleanly.\n');
    expect(isPidAlive(homePid)).toBe(false);
    expect(findHomePids(homeDataDir)).toEqual([]);
    await expectPortRefused(frontDoorPort);
    await expectPortRefused(listenPort);
    await expectPortRefused(homeWallPort);
    await expectPortRefused(homeDashboardPort);
  });

  it('delivers full stderr through a slow backpressured pipe for a long wrong-domain error and for a failed stop', async () => {
    const root = makeTempDir();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'slow-stderr-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const openGate = async (): Promise<{
      readonly port: number;
      readonly wait: Promise<void>;
      readonly close: () => Promise<void>;
    }> => {
      let markGate!: () => void;
      const wait = new Promise<void>((resolve) => {
        markGate = resolve;
      });
      const gate = createServer((sock) => {
        sock.on('error', () => undefined);
        sock.once('data', () => {
          markGate();
        });
      });
      await new Promise<void>((resolveListen) => gate.listen(0, '127.0.0.1', resolveListen));
      const close = () =>
        new Promise<void>((resolveClose) => {
          gate.close(() => resolveClose());
        });
      onTestFinished(close);
      return {
        port: (gate.address() as AddressInfo).port,
        wait,
        close,
      };
    };

    const domainPlaceholder = '__LONG_DOMAIN_PLACEHOLDER__';
    const longDomainLength = 180_000;
    const longDomain = 'a'.repeat(longDomainLength);
    const expectedLongDomainError = `Invalid host domain "${longDomain}".\n`;
    const domainGate = await openGate();
    const domainPreloadPath = join(root, 'domain-stderr-gate.mjs');
    writeFileSync(
      domainPreloadPath,
      [
        "import { connect } from 'node:net';",
        `const placeholder = ${JSON.stringify(domainPlaceholder)};`,
        `const replacement = 'a'.repeat(${longDomainLength});`,
        'for (let i = 0; i < process.argv.length; i += 1) {',
        '  if (process.argv[i] === placeholder) {',
        '    process.argv[i] = replacement;',
        '  }',
        '}',
        'const gatePort = Number(process.env.STDERR_GATE_PORT);',
        'const origWrite = process.stderr.write.bind(process.stderr);',
        'let notified = false;',
        'process.stderr.write = function (chunk, ...rest) {',
        '  const ok = origWrite(chunk, ...rest);',
        '  if (!notified) {',
        '    notified = true;',
        "    const s = connect(gatePort, '127.0.0.1', () => s.end('1'));",
        "    s.on('error', () => undefined);",
        '  }',
        '  return ok;',
        '};',
      ].join('\n'),
    );

    const rangeOne = await reserveFreePortRange(3);
    const domainSpawnArgs = [
      '--import',
      pathToFileURL(domainPreloadPath).href,
      hostCliPath,
      'start',
      '--data',
      join(root, 'long-domain-data'),
      '--domain',
      domainPlaceholder,
      '--listen',
      String(rangeOne.first),
      '--port-first',
      String(rangeOne.first + 1),
      '--port-count',
      '2',
      '--oidc-issuer',
      'https://accounts.example.test',
      '--oidc-client-id',
      'client-1',
      '--oidc-client-secret-file',
      secretFile,
    ];
    const domainSpawnEnv: Record<string, string> = {
      PATH: process.env['PATH'] ?? '',
      HOME: root,
      STDERR_GATE_PORT: String(domainGate.port),
    };
    for (const arg of domainSpawnArgs) {
      expect(Buffer.byteLength(arg, 'utf8')).toBeLessThan(1_024);
    }
    for (const [key, val] of Object.entries(domainSpawnEnv)) {
      expect(Buffer.byteLength(`${key}=${val}`, 'utf8')).toBeLessThan(65_536);
    }

    const domainChild = spawn(process.execPath, domainSpawnArgs, {
      env: domainSpawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onTestFinished(async () => {
      if (domainChild.exitCode === null && domainChild.signalCode === null) {
        domainChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => domainChild.once('exit', () => resolveExit()));
      }
    });

    await Promise.race([
      domainGate.wait,
      new Promise<void>((resolveExited) => {
        if (domainChild.exitCode !== null || domainChild.signalCode !== null) {
          resolveExited();
          return;
        }
        domainChild.once('exit', () => resolveExited());
      }),
    ]);

    const domainErrChunks: Buffer[] = [];
    domainChild.stderr.on('data', (chunk: Buffer) => {
      domainErrChunks.push(Buffer.from(chunk));
    });
    domainChild.stdout.resume();

    const domainExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('Long domain CLI timed out')), 15_000);
      domainChild.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
    });

    const receivedLongError = Buffer.concat(domainErrChunks).toString('utf8');
    expect(domainExit).toEqual({ code: 1, signal: null });
    expect(receivedLongError.length).toBe(expectedLongDomainError.length);
    expect(receivedLongError).toBe(expectedLongDomainError);

    const stopGate = await openGate();
    const rangeTwo = await reserveFreePortRange(3);
    const minFillerLength = 262_144;
    const maxFillerLength = 2_097_152;
    const fillerStep = 65_536;
    const stopPreloadPath = join(root, 'stop-stderr-backpressure.mjs');
    writeFileSync(
      stopPreloadPath,
      [
        "import { connect, Server as NetServer } from 'node:net';",
        'const gatePort = Number(process.env.STDERR_GATE_PORT);',
        'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
        `const block = 'x'.repeat(${fillerStep});`,
        'const origListen = NetServer.prototype.listen;',
        'const origClose = NetServer.prototype.close;',
        'const origWrite = process.stderr.write.bind(process.stderr);',
        'let routerServer;',
        'let failedOnce = false;',
        'let notified = false;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === routerPort) {',
        '    routerServer = this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        'NetServer.prototype.close = function (...args) {',
        '  if (this === routerServer && !failedOnce) {',
        '    failedOnce = true;',
        '    let written = 0;',
        '    let keepGoing = true;',
        `    while (written < ${minFillerLength} || (keepGoing && written < ${maxFillerLength})) {`,
        '      keepGoing = origWrite(block);',
        '      written += block.length;',
        '    }',
        "    throw new Error('injected backpressured router close exception');",
        '  }',
        '  return origClose.apply(this, args);',
        '};',
        'process.stderr.write = function (chunk, ...rest) {',
        '  const ok = origWrite(chunk, ...rest);',
        "  if (!notified && String(chunk).includes('Failed to stop Flightdeck host cleanly.')) {",
        '    notified = true;',
        "    const s = connect(gatePort, '127.0.0.1', () => s.end('1'));",
        "    s.on('error', () => undefined);",
        '  }',
        '  return ok;',
        '};',
      ].join('\n'),
    );

    const stopChild = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(stopPreloadPath).href,
        hostCliPath,
        'start',
        '--data',
        join(root, 'stop-backpressure-data'),
        '--domain',
        'example.test',
        '--listen',
        String(rangeTwo.first),
        '--port-first',
        String(rangeTwo.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: root,
          STDERR_GATE_PORT: String(stopGate.port),
          ROUTER_LISTEN_PORT: String(rangeTwo.first),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (stopChild.exitCode === null && stopChild.signalCode === null) {
        stopChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => stopChild.once('exit', () => resolveExit()));
      }
    });

    let stopStdout = '';
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('Stop child did not start')), 15_000);
      stopChild.stdout.on('data', (chunk: Buffer) => {
        stopStdout += chunk.toString('utf8');
        if (stopStdout.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });

    stopChild.kill('SIGTERM');
    await Promise.race([
      stopGate.wait,
      new Promise<void>((resolveExited) => {
        if (stopChild.exitCode !== null || stopChild.signalCode !== null) {
          resolveExited();
          return;
        }
        stopChild.once('exit', () => resolveExited());
      }),
    ]);

    const stopErrChunks: Buffer[] = [];
    stopChild.stderr.on('data', (chunk: Buffer) => {
      stopErrChunks.push(Buffer.from(chunk));
    });

    const stopExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('Stop child did not exit after drain')), 15_000);
      stopChild.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
    });

    const stopFailureLine = 'Failed to stop Flightdeck host cleanly.\n';
    const receivedStopErr = Buffer.concat(stopErrChunks).toString('utf8');
    expect(stopExit).toEqual({ code: 1, signal: null });
    expect(receivedStopErr.endsWith(stopFailureLine)).toBe(true);
    const fillerPart = receivedStopErr.slice(0, receivedStopErr.length - stopFailureLine.length);
    expect(fillerPart.length).toBeGreaterThanOrEqual(minFillerLength);
    expect(fillerPart.length % fillerStep).toBe(0);
    expect(/^x+$/.test(fillerPart)).toBe(true);
    await expectPortRefused(rangeTwo.first);
  });

  it('keeps closeRouter() pending while either client or upstream end is open while a second router keeps its connection and count', async () => {
    const holdSocketClose = (
      socket: Socket,
    ): {
      readonly entered: Promise<void>;
      readonly release: () => void;
      readonly closed: Promise<void>;
    } => {
      const origDestroy = socket._destroy.bind(socket);
      let markEntered!: () => void;
      const entered = new Promise<void>((resolveEntered) => {
        markEntered = resolveEntered;
      });
      let closedDone = socket.closed;
      const closed = socket.closed
        ? Promise.resolve()
        : new Promise<void>((resolveClosed) => {
            socket.once('close', () => {
              closedDone = true;
              resolveClosed();
            });
          });
      let released = false;
      let pending: (() => void) | undefined;

      socket._destroy = (error, callback) => {
        markEntered();
        const finish = () => {
          origDestroy(error, callback);
        };
        if (released) {
          finish();
        } else {
          pending = finish;
        }
      };

      const release = () => {
        if (released) return;
        released = true;
        const run = pending;
        pending = undefined;
        if (run !== undefined) {
          run();
        }
      };

      onTestFinished(() => {
        release();
        if (!closedDone && !socket.destroyed) {
          socket.destroy();
        }
      });

      return { entered, release, closed };
    };

    const extractConnectPort = (args: readonly unknown[]): number | undefined => {
      const first = args[0];
      if (typeof first === 'number') return first;
      if (Array.isArray(first)) {
        const inner = first[0] as { readonly port?: unknown } | number | undefined;
        if (typeof inner === 'number') return inner;
        if (inner && typeof inner === 'object' && typeof inner.port === 'number') return inner.port;
      }
      if (first && typeof first === 'object') {
        const port = (first as { readonly port?: unknown }).port;
        if (typeof port === 'number') return port;
      }
      return undefined;
    };

    const startEchoUpstream = async (
      tag: string,
    ): Promise<{
      readonly port: number;
      readonly close: () => Promise<void>;
    }> => {
      const sockets = new Set<Socket>();
      const server = createServer({ allowHalfOpen: true }, (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => undefined);
        let headSeen = false;
        let headBuf = '';
        sock.on('data', (chunk: Buffer) => {
          if (!headSeen) {
            headBuf += chunk.toString('latin1');
            const endIdx = headBuf.indexOf('\r\n\r\n');
            if (endIdx === -1) return;
            headSeen = true;
            sock.write(`HTTP/1.1 200 OK\r\n\r\nready-${tag}\n`);
            const rest = headBuf.slice(endIdx + 4);
            if (rest.length > 0) {
              sock.write(`echo-${tag}:${rest}`);
            }
            return;
          }
          sock.write(`echo-${tag}:${chunk.toString('utf8')}`);
        });
      });
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const close = async () => {
        for (const sock of sockets) {
          sock.destroy();
        }
        if (server.listening) {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        }
      };
      onTestFinished(close);
      return {
        port: (server.address() as AddressInfo).port,
        close,
      };
    };

    const waitForSocketText = (
      socket: Socket,
      state: { text: string },
      expectedSubstring: string,
    ): Promise<void> =>
      new Promise<void>((resolveWait, rejectWait) => {
        if (state.text.includes(expectedSubstring)) {
          resolveWait();
          return;
        }
        const timer = setTimeout(
          () => rejectWait(new Error(`Timed out waiting for "${expectedSubstring}" in "${state.text}"`)),
          10_000,
        );
        const onData = () => {
          if (state.text.includes(expectedSubstring)) {
            clearTimeout(timer);
            socket.off('data', onData);
            resolveWait();
          }
        };
        socket.on('data', onData);
      });

    const upstreamA = await startEchoUpstream('a');
    const upstreamB = await startEchoUpstream('b');

    const routerA = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamA.port },
      lookup: () => ({ state: 'unknown' }),
    });
    const routerB = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamB.port },
      lookup: () => ({ state: 'unknown' }),
    });
    const routerC = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamA.port },
      lookup: () => ({ state: 'unknown' }),
    });

    await new Promise<void>((resolveListen) => routerA.listen(0, '127.0.0.1', resolveListen));
    await new Promise<void>((resolveListen) => routerB.listen(0, '127.0.0.1', resolveListen));
    await new Promise<void>((resolveListen) => routerC.listen(0, '127.0.0.1', resolveListen));

    onTestFinished(async () => {
      await Promise.allSettled([
        closeRouter(routerA, { timeoutMs: 200 }),
        closeRouter(routerB, { timeoutMs: 200 }),
        closeRouter(routerC, { timeoutMs: 200 }),
      ]);
    });

    const routerAPort = (routerA.address() as AddressInfo).port;
    const routerBPort = (routerB.address() as AddressInfo).port;
    const routerCPort = (routerC.address() as AddressInfo).port;

    const acceptedOnA: Socket[] = [];
    routerA.on('connection', (sock) => acceptedOnA.push(sock));
    const acceptedOnC: Socket[] = [];
    routerC.on('connection', (sock) => acceptedOnC.push(sock));

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const outboundToA: Socket[] = [];
    const seenOutbound = new WeakSet<Socket>();
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      if (extractConnectPort(args) === upstreamA.port && !seenOutbound.has(this)) {
        seenOutbound.add(this);
        outboundToA.push(this);
      }
      return origConnect.apply(this, args);
    });
    onTestFinished(() => connectSpy.mockRestore());

    const openForwardedClient = async (
      routerPort: number,
      tag: string,
    ): Promise<{
      readonly client: Socket;
      readonly buffer: { text: string };
    }> => {
      const client = tcpConnect({ port: routerPort, host: '127.0.0.1' });
      client.on('error', () => undefined);
      onTestFinished(() => {
        client.destroy();
      });
      const buffer = { text: '' };
      client.on('data', (chunk: Buffer) => {
        buffer.text += chunk.toString('utf8');
      });
      await new Promise<void>((resolveConn, rejectConn) => {
        client.once('connect', () => resolveConn());
        client.once('error', rejectConn);
      });
      client.write('GET /stream HTTP/1.1\r\nHost: app.example.test\r\n\r\n');
      await waitForSocketText(client, buffer, `ready-${tag}\n`);
      return { client, buffer };
    };

    const connB = await openForwardedClient(routerBPort, 'b');
    const roundTripB = async (token: string): Promise<void> => {
      connB.client.write(token);
      await waitForSocketText(connB.client, connB.buffer, `echo-b:${token}`);
    };

    expect(routerOpenConnections(routerB)).toBe(1);

    await openForwardedClient(routerAPort, 'a');
    expect(acceptedOnA).toHaveLength(1);
    expect(outboundToA).toHaveLength(1);
    expect(routerOpenConnections(routerA)).toBe(1);

    const heldClientA = holdSocketClose(acceptedOnA[0]!);
    const heldUpstreamA = holdSocketClose(outboundToA[0]!);

    let settledA = false;
    let errorA: unknown;
    const closingA = closeRouter(routerA, { timeoutMs: 10_000 }).then(
      () => {
        settledA = true;
      },
      (cause: unknown) => {
        settledA = true;
        errorA = cause;
      },
    );

    await Promise.all([heldClientA.entered, heldUpstreamA.entered]);
    await roundTripB('ping-both-open');

    expect(settledA).toBe(false);
    expect(routerOpenConnections(routerA)).toBe(1);
    expect(routerOpenConnections(routerB)).toBe(1);

    heldClientA.release();
    await heldClientA.closed;
    await roundTripB('ping-upstream-still-open');

    expect(settledA).toBe(false);
    expect(routerOpenConnections(routerA)).toBe(1);
    expect(routerOpenConnections(routerB)).toBe(1);

    heldUpstreamA.release();
    await heldUpstreamA.closed;
    await closingA;

    expect(errorA).toBeUndefined();
    expect(settledA).toBe(true);
    expect(routerOpenConnections(routerA)).toBe(0);
    expect(routerOpenConnections(routerB)).toBe(1);

    await openForwardedClient(routerCPort, 'a');
    expect(acceptedOnC).toHaveLength(1);
    expect(outboundToA).toHaveLength(2);
    expect(routerOpenConnections(routerC)).toBe(1);

    const heldClientC = holdSocketClose(acceptedOnC[0]!);
    const heldUpstreamC = holdSocketClose(outboundToA[1]!);

    let settledC = false;
    let errorC: unknown;
    const closingC = closeRouter(routerC, { timeoutMs: 10_000 }).then(
      () => {
        settledC = true;
      },
      (cause: unknown) => {
        settledC = true;
        errorC = cause;
      },
    );

    await Promise.all([heldClientC.entered, heldUpstreamC.entered]);
    heldUpstreamC.release();
    await heldUpstreamC.closed;
    await roundTripB('ping-client-still-open');

    expect(settledC).toBe(false);
    expect(routerOpenConnections(routerC)).toBe(1);
    expect(routerOpenConnections(routerB)).toBe(1);

    heldClientC.release();
    await heldClientC.closed;
    await closingC;

    expect(errorC).toBeUndefined();
    expect(settledC).toBe(true);
    expect(routerOpenConnections(routerC)).toBe(0);
    expect(routerOpenConnections(routerB)).toBe(1);

    connectSpy.mockRestore();
    await closeRouter(routerB, { timeoutMs: 10_000 });
    expect(routerOpenConnections(routerB)).toBe(0);
  });

  it('survives throwing destroy() on either end of a forwarded stream without uncaught exceptions, skips awaiting a throwing upstream, and stops the real CLI cleanly', async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    });

    const extractPort = (args: readonly unknown[]): number | undefined => {
      const first = args[0];
      if (typeof first === 'number') return first;
      if (Array.isArray(first)) {
        const inner = first[0] as { readonly port?: unknown } | number | undefined;
        if (typeof inner === 'number') return inner;
        if (inner && typeof inner === 'object' && typeof inner.port === 'number') return inner.port;
      }
      if (first && typeof first === 'object') {
        const port = (first as { readonly port?: unknown }).port;
        if (typeof port === 'number') return port;
      }
      return undefined;
    };

    const upstreamSockets = new Set<Socket>();
    const upstreamServer = createServer({ allowHalfOpen: true }, (sock) => {
      upstreamSockets.add(sock);
      sock.on('close', () => upstreamSockets.delete(sock));
      sock.on('error', () => undefined);
      let head = '';
      let answered = false;
      sock.on('data', (chunk: Buffer) => {
        if (answered) return;
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        answered = true;
        sock.write('HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\n\r\nready-forwarded\n');
      });
    });
    await new Promise<void>((resolveListen) => upstreamServer.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      if (upstreamServer.listening) {
        await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
      }
    });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const waitStreamReady = (client: Socket): Promise<void> =>
      new Promise<void>((resolveReady, rejectReady) => {
        let seen = '';
        const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for forwarded 200')), 10_000);
        const onData = (chunk: Buffer) => {
          seen += chunk.toString('latin1');
          if (seen.includes('ready-forwarded\n')) {
            clearTimeout(timer);
            client.off('data', onData);
            resolveReady();
          }
        };
        client.on('data', onData);
      });

    const routerClientThrow = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamPort },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => routerClientThrow.listen(0, '127.0.0.1', resolveListen));
    const acceptedClientsOne: Socket[] = [];
    routerClientThrow.on('connection', (sock) => {
      acceptedClientsOne.push(sock);
    });

    const clientOne = tcpConnect({
      port: (routerClientThrow.address() as AddressInfo).port,
      host: '127.0.0.1',
    });
    clientOne.on('error', () => undefined);
    onTestFinished(() => {
      clientOne.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      clientOne.once('connect', () => resolveConn());
      clientOne.once('error', rejectConn);
    });
    clientOne.write('GET /wall HTTP/1.0\r\nHost: app.example.test\r\n\r\n');
    await waitStreamReady(clientOne);
    expect(acceptedClientsOne).toHaveLength(1);
    const acceptedClientOne = acceptedClientsOne[0]!;
    const realAcceptedOneDestroy = acceptedClientOne.destroy.bind(acceptedClientOne);
    onTestFinished(() => {
      realAcceptedOneDestroy();
    });
    acceptedClientOne.destroy = () => {
      throw new Error('forwarded-client-destroy-boom');
    };

    let clientThrowErr: unknown;
    const clientThrowOutcome = await Promise.race([
      closeRouter(routerClientThrow, { timeoutMs: 50 }).then(
        () => 'resolved' as const,
        (cause: unknown) => {
          clientThrowErr = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 8_000);
        timer.unref?.();
      }),
    ]);
    for (let turn = 0; turn < 4; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }

    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(clientThrowOutcome).toBe('rejected');
    expect(clientThrowErr).toBeInstanceOf(AggregateError);
    const clientThrowMsgs = (clientThrowErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(clientThrowMsgs).toContain('forwarded-client-destroy-boom');

    clientOne.destroy();
    realAcceptedOneDestroy();

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const capturedUpstreamsTwo: Socket[] = [];
    const seenConnect = new WeakSet<Socket>();
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      if (extractPort(args) === upstreamPort && !seenConnect.has(this)) {
        seenConnect.add(this);
        capturedUpstreamsTwo.push(this);
      }
      return origConnect.apply(this, args);
    });
    onTestFinished(() => {
      connectSpy.mockRestore();
    });

    const routerUpstreamThrow = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamPort },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => routerUpstreamThrow.listen(0, '127.0.0.1', resolveListen));

    const clientTwo = tcpConnect({
      port: (routerUpstreamThrow.address() as AddressInfo).port,
      host: '127.0.0.1',
    });
    clientTwo.on('error', () => undefined);
    onTestFinished(() => {
      clientTwo.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      clientTwo.once('connect', () => resolveConn());
      clientTwo.once('error', rejectConn);
    });
    clientTwo.write('GET /wall HTTP/1.0\r\nHost: app.example.test\r\n\r\n');
    await waitStreamReady(clientTwo);
    connectSpy.mockRestore();

    expect(capturedUpstreamsTwo).toHaveLength(1);
    const capturedUpstreamTwo = capturedUpstreamsTwo[0]!;
    const realUpstreamTwoDestroy = capturedUpstreamTwo.destroy.bind(capturedUpstreamTwo);
    onTestFinished(() => {
      realUpstreamTwoDestroy();
    });
    capturedUpstreamTwo.destroy = () => {
      throw new Error('forwarded-upstream-destroy-boom');
    };

    let upstreamThrowErr: unknown;
    const upstreamThrowOutcome = await Promise.race([
      closeRouter(routerUpstreamThrow, { timeoutMs: 15_000 }).then(
        () => 'resolved' as const,
        (cause: unknown) => {
          upstreamThrowErr = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 4_000);
        timer.unref?.();
      }),
    ]);
    for (let turn = 0; turn < 4; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }

    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(upstreamThrowOutcome).toBe('rejected');
    expect(upstreamThrowErr).toBeInstanceOf(Error);
    expect((upstreamThrowErr as Error).message).toBe('forwarded-upstream-destroy-boom');

    realUpstreamTwoDestroy();

    const runCliForwardedCase = async (poisonSide: 'client' | 'upstream'): Promise<void> => {
      const cliRoot = makeTempDir();
      const dataDir = join(cliRoot, `cli-forwarded-${poisonSide}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const secretFile = join(cliRoot, 'secret.txt');
      writeFileSync(secretFile, 'cli-forwarded-destroy-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);

      const seededHome = 'k7m2q9xw4d';
      const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
      try {
        directory.invite('owner@example.test', 1_000);
        directory.admit(
          {
            issuer: 'https://accounts.example.test',
            subject: `sub-fwd-${poisonSide}`,
            email: 'owner@example.test',
          },
          1_000,
        );
      } finally {
        directory.close();
      }

      const cliRange = await reserveFreePortRange(3);
      const listenPort = cliRange.first;
      const portFirst = cliRange.first + 1;
      const frontDoorPortFile = join(cliRoot, 'front-door-port.txt');
      const poisonTargetFile = join(cliRoot, 'poison-target.txt');
      const preloadPath = join(cliRoot, `inject-forwarded-${poisonSide}.mjs`);

      writeFileSync(
        preloadPath,
        [
          "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
          "import { Server as NetServer, Socket } from 'node:net';",
          'const portFile = process.env.FRONT_DOOR_PORT_FILE;',
          'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
          'const targetFile = process.env.POISON_TARGET_FILE;',
          'const side = process.env.POISON_SIDE;',
          'const origListen = NetServer.prototype.listen;',
          'const origConnect = Socket.prototype.connect;',
          'function pickPort(args) {',
          '  const a = args[0];',
          "  if (typeof a === 'number') return a;",
          "  if (Array.isArray(a)) return typeof a[0] === 'number' ? a[0] : a[0]?.port;",
          '  return a?.port;',
          '}',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === 0) {',
          "    this.once('listening', () => {",
          '      const addr = this.address();',
          "      if (addr && typeof addr === 'object' && portFile) {",
          '        writeFileSync(portFile, String(addr.port));',
          '      }',
          '    });',
          '  } else if (args[0] === routerPort) {',
          "    this.on('connection', (socket) => {",
          "      if (side === 'client' && targetFile && existsSync(targetFile)) {",
          '        socket.destroy = () => {',
          "          throw new Error('injected forwarded client destroy exception');",
          '        };',
          '      }',
          '    });',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
          'Socket.prototype.connect = function (...args) {',
          "  if (side === 'upstream' && targetFile && existsSync(targetFile)) {",
          "    const wantPort = Number(readFileSync(targetFile, 'utf8').trim());",
          '    if (pickPort(args) === wantPort) {',
          '      this.destroy = () => {',
          "        throw new Error('injected forwarded upstream destroy exception');",
          '      };',
          '    }',
          '  }',
          '  return origConnect.apply(this, args);',
          '};',
        ].join('\n'),
      );

      const homeDataDir = join(dataDir, 'homes', seededHome);
      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(portFirst),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: cliRoot,
            FRONT_DOOR_PORT_FILE: frontDoorPortFile,
            ROUTER_LISTEN_PORT: String(listenPort),
            POISON_TARGET_FILE: poisonTargetFile,
            POISON_SIDE: poisonSide,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const trackedHomePids = new Set<number>();
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
        killConfirmedHomePids(trackedHomePids, homeDataDir);
      });

      let stdout = '';
      let stderr = '';
      const waiters: Array<() => void> = [];
      const wake = () => {
        for (const fn of waiters.splice(0)) fn();
      };
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        wake();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        wake();
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(
          () => rejectReady(new Error(`Timed out waiting for CLI ready:\n${stdout}\n${stderr}`)),
          25_000,
        );
        const check = () => {
          if (
            stdout.includes('Flightdeck host is running.\n') &&
            stdout.includes(`[${seededHome}] running on wall `)
          ) {
            clearTimeout(timer);
            resolveReady();
            return;
          }
          waiters.push(check);
        };
        check();
      });

      const portMatch = /running on wall (\d+), dashboard (\d+)/.exec(stdout);
      expect(portMatch?.[1]).toBeDefined();
      expect(portMatch?.[2]).toBeDefined();
      const homeWallPort = Number(portMatch![1]);
      const homeDashboardPort = Number(portMatch![2]);
      const frontDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());

      const runningPids = findHomePids(homeDataDir);
      expect(runningPids).toHaveLength(1);
      const homePid = runningPids[0]!;
      trackedHomePids.add(homePid);

      writeFileSync(poisonTargetFile, String(homeWallPort));

      const wallClient = tcpConnect({ port: listenPort, host: '127.0.0.1' });
      wallClient.on('error', () => undefined);
      onTestFinished(() => {
        wallClient.destroy();
      });
      await new Promise<void>((resolveConn, rejectConn) => {
        wallClient.once('connect', () => resolveConn());
        wallClient.once('error', rejectConn);
      });
      wallClient.write(`GET /wall?id=aabbcc&v=0.6.0 HTTP/1.0\r\nHost: ${seededHome}.example.test\r\n\r\n`);
      await new Promise<void>((resolveHttp200, rejectHttp200) => {
        let received = '';
        const timer = setTimeout(
          () => rejectHttp200(new Error(`Timed out waiting for forwarded /wall 200: ${received}`)),
          10_000,
        );
        const onData = (chunk: Buffer) => {
          received += chunk.toString('latin1');
          const split = received.indexOf('\r\n\r\n');
          if (split >= 0 && /^HTTP\/1\.[01] 200\b/.test(received) && received.length > split + 4) {
            clearTimeout(timer);
            wallClient.off('data', onData);
            resolveHttp200();
          }
        };
        wallClient.on('data', onData);
      });

      const exitResult = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`CLI did not exit on SIGTERM:\n${stdout}\n${stderr}`)),
          15_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        child.kill('SIGTERM');
      });

      expect(exitResult).toEqual({ code: 1, signal: null });
      expect(stderr).toBe('Failed to stop Flightdeck host cleanly.\n');
      expect(isPidAlive(homePid)).toBe(false);
      expect(findHomePids(homeDataDir)).toEqual([]);
      await expectPortRefused(frontDoorPort);
      await expectPortRefused(listenPort);
      await expectPortRefused(homeWallPort);
      await expectPortRefused(homeDashboardPort);
    };

    await runCliForwardedCase('client');
    await runCliForwardedCase('upstream');
  });

  it('reports the real unclosed tracked connection count and states separately when the router listener close did not finish', async () => {
    const routerZero = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => routerZero.listen(0, '127.0.0.1', resolveListen));

    const origRouterZeroClose = routerZero.close.bind(routerZero);
    routerZero.close = () => {
      origRouterZeroClose();
      return routerZero;
    };
    onTestFinished(async () => {
      if (routerZero.listening) {
        await new Promise<void>((resolveClose) => origRouterZeroClose(() => resolveClose()));
      }
    });

    expect(routerOpenConnections(routerZero)).toBe(0);
    await expect(closeRouter(routerZero, { timeoutMs: 40 })).rejects.toThrow(
      'Router close timed out after 40ms with 0 unclosed connections; listener close did not finish.',
    );
    expect(routerOpenConnections(routerZero)).toBe(0);

    const upstreamSockets = new Set<Socket>();
    const upstreamServer = createServer({ allowHalfOpen: true }, (sock) => {
      upstreamSockets.add(sock);
      sock.on('close', () => upstreamSockets.delete(sock));
      sock.on('error', () => undefined);
      let head = '';
      let answered = false;
      sock.on('data', (chunk: Buffer) => {
        if (answered) return;
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        answered = true;
        sock.write('HTTP/1.1 200 OK\r\n\r\nready-count\n');
      });
    });
    await new Promise<void>((resolveListen) => upstreamServer.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      if (upstreamServer.listening) {
        await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
      }
    });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const outboundSockets: Socket[] = [];
    const seen = new WeakSet<Socket>();
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const first = args[0] as { readonly port?: unknown } | number | readonly unknown[] | undefined;
      const port =
        typeof first === 'number'
          ? first
          : Array.isArray(first)
            ? typeof first[0] === 'number'
              ? first[0]
              : (first[0] as { readonly port?: number } | undefined)?.port
            : (first as { readonly port?: number } | undefined)?.port;
      if (port === upstreamPort && !seen.has(this)) {
        seen.add(this);
        outboundSockets.push(this);
      }
      return origConnect.apply(this, args);
    });
    onTestFinished(() => {
      connectSpy.mockRestore();
    });

    const routerOne = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamPort },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => routerOne.listen(0, '127.0.0.1', resolveListen));

    const client = tcpConnect({
      port: (routerOne.address() as AddressInfo).port,
      host: '127.0.0.1',
    });
    client.on('error', () => undefined);
    onTestFinished(() => {
      client.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      client.once('connect', () => resolveConn());
      client.once('error', rejectConn);
    });
    client.write('GET /stream HTTP/1.1\r\nHost: app.example.test\r\n\r\n');
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for ready-count')), 10_000);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('ready-count\n')) {
          clearTimeout(timer);
          client.off('data', onData);
          resolveReady();
        }
      };
      client.on('data', onData);
    });
    connectSpy.mockRestore();

    expect(outboundSockets).toHaveLength(1);
    const outboundSocket = outboundSockets[0]!;
    const origOutboundDestroy = outboundSocket._destroy.bind(outboundSocket);
    let releaseOutbound: (() => void) | undefined;
    outboundSocket._destroy = (err, cb) => {
      releaseOutbound = () => origOutboundDestroy(err, cb);
    };
    onTestFinished(() => {
      releaseOutbound?.();
    });

    await expect(closeRouter(routerOne, { timeoutMs: 40 })).rejects.toThrow(
      'Router close timed out after 40ms with 1 unclosed connection.',
    );
    expect(routerOpenConnections(routerOne)).toBe(1);
    releaseOutbound?.();
    await vi.waitFor(() => expect(routerOpenConnections(routerOne)).toBe(0), { timeout: 5_000 });
  });

  it('bounds host.close() and closes the directory when a front-door socket _destroy is held, frontDoor.stop() is held, or a child close event is withheld after SIGKILL, in unit and CLI runs', async () => {
    const root = makeTempDir();

    const rangeDoorSock = await reserveFreePortRange(4);
    const doorSockEvents: string[] = [];
    let doorSockDir: ReturnType<typeof openDirectory> | undefined;
    let releaseDoorSocket: (() => void) | undefined;
    let markDoorSockAccepted!: () => void;
    const doorSockAccepted = new Promise<void>((resolve) => {
      markDoorSockAccepted = resolve;
    });

    seamHooks.onDirectory = (dir) => {
      doorSockDir = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          doorSockEvents.push('directoryClose');
          origClose();
        },
      };
    };
    seamHooks.onSupervisor = (sup) => ({
      ...sup,
      close: async () => {
        doorSockEvents.push('supervisorClose');
        await sup.close();
      },
    });
    seamHooks.onFrontDoor = (door) => ({
      ...door,
      stop: async (...args) => {
        doorSockEvents.push('frontDoorStop');
        await door.stop(...args);
      },
    });
    seamHooks.onFrontDoorServer = (srv) => {
      srv.server.on('connection', (sock: Socket) => {
        const origDestroy = sock._destroy.bind(sock);
        sock._destroy = (err, cb) => {
          releaseDoorSocket = () => origDestroy(err, cb);
        };
        markDoorSockAccepted();
      });
      return {
        ...srv,
        close: async (...args) => {
          doorSockEvents.push('frontDoorServerClose');
          await srv.close(...args);
        },
      };
    };

    const hostDoorSock = await startHost({
      dataDir: join(root, 'held-door-sock'),
      domain: 'example.test',
      ports: rangeDoorSock,
      closeTimeoutMs: 50,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    const doorClient = tcpConnect({ port: hostDoorSock.frontDoorPort!, host: '127.0.0.1' });
    doorClient.on('error', () => undefined);
    onTestFinished(async () => {
      doorClient.destroy();
      releaseDoorSocket?.();
      await hostDoorSock.close().catch(() => undefined);
    });
    await doorSockAccepted;

    let doorSockErr: unknown;
    const doorSockOutcome = await Promise.race([
      hostDoorSock.close().then(
        () => 'resolved' as const,
        (cause: unknown) => {
          doorSockErr = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 8_000);
        timer.unref?.();
      }),
    ]);

    expect(doorSockOutcome).toBe('rejected');
    expect(doorSockEvents).toContain('supervisorClose');
    expect(doorSockEvents).toContain('frontDoorStop');
    expect(doorSockEvents).toContain('frontDoorServerClose');
    expect(doorSockEvents).toContain('directoryClose');
    expect(doorSockEvents.at(-1)).toBe('directoryClose');
    expect(() => doorSockDir?.homes()).toThrow();
    expect(doorSockErr).toBeInstanceOf(AggregateError);
    const doorSockMsgs = (doorSockErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(doorSockMsgs.some((msg) => /front door listener close.*timed out/i.test(msg))).toBe(true);
    doorClient.destroy();
    releaseDoorSocket?.();
    delete seamHooks.onDirectory;
    delete seamHooks.onSupervisor;
    delete seamHooks.onFrontDoor;
    delete seamHooks.onFrontDoorServer;

    const rangeDoorStop = await reserveFreePortRange(4);
    const doorStopEvents: string[] = [];
    let doorStopDir: ReturnType<typeof openDirectory> | undefined;
    let releaseDoorStop!: () => void;
    const doorStopGate = new Promise<void>((resolve) => {
      releaseDoorStop = resolve;
    });

    seamHooks.onDirectory = (dir) => {
      doorStopDir = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          doorStopEvents.push('directoryClose');
          origClose();
        },
      };
    };
    seamHooks.onSupervisor = (sup) => ({
      ...sup,
      close: async () => {
        doorStopEvents.push('supervisorClose');
        await sup.close();
      },
    });
    seamHooks.onFrontDoorServer = (srv) => ({
      ...srv,
      close: async (...args) => {
        doorStopEvents.push('frontDoorServerClose');
        await srv.close(...args);
      },
    });
    seamHooks.onFrontDoor = (door) => ({
      ...door,
      stop: async (...args) => {
        doorStopEvents.push('frontDoorStop');
        await door.stop(...args);
        await doorStopGate;
      },
    });

    const hostDoorStop = await startHost({
      dataDir: join(root, 'held-door-stop'),
      domain: 'example.test',
      ports: rangeDoorStop,
      closeTimeoutMs: 50,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    onTestFinished(async () => {
      releaseDoorStop();
      await hostDoorStop.close().catch(() => undefined);
    });

    let doorStopErr: unknown;
    const doorStopOutcome = await Promise.race([
      hostDoorStop.close().then(
        () => 'resolved' as const,
        (cause: unknown) => {
          doorStopErr = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 8_000);
        timer.unref?.();
      }),
    ]);

    expect(doorStopOutcome).toBe('rejected');
    expect(doorStopEvents).toContain('supervisorClose');
    expect(doorStopEvents).toContain('frontDoorStop');
    expect(doorStopEvents).toContain('frontDoorServerClose');
    expect(doorStopEvents).toContain('directoryClose');
    expect(doorStopEvents.at(-1)).toBe('directoryClose');
    expect(() => doorStopDir?.homes()).toThrow();
    await expectPortRefused(hostDoorStop.port);
    await expectPortRefused(hostDoorStop.frontDoorPort!);
    expect(doorStopErr).toBeInstanceOf(AggregateError);
    const doorStopMsgs = (doorStopErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(doorStopMsgs.some((msg) => /front door stop.*timed out/i.test(msg))).toBe(true);
    releaseDoorStop();
    delete seamHooks.onDirectory;
    delete seamHooks.onSupervisor;
    delete seamHooks.onFrontDoor;
    delete seamHooks.onFrontDoorServer;

    const childDataDir = join(root, 'withheld-child-close');
    mkdirSync(childDataDir, { recursive: true, mode: 0o700 });
    const homeOne = 'k7m2q9xw4d';
    const homeTwo = 'm3p8t4vz6n';
    const homeNames = [homeOne, homeTwo];
    let drawIdx = 0;
    const seedChildDir = openDirectory(join(childDataDir, 'directory.sqlite'), {
      draw: () => homeNames[drawIdx++]!,
    });
    try {
      seedChildDir.invite('one@example.test', 1_000);
      seedChildDir.invite('two@example.test', 1_100);
      seedChildDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-c1', email: 'one@example.test' },
        1_000,
      );
      seedChildDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-c2', email: 'two@example.test' },
        1_100,
      );
    } finally {
      seedChildDir.close();
    }

    const childEvents: string[] = [];
    let childDirRef: ReturnType<typeof openDirectory> | undefined;
    seamHooks.onDirectory = (dir) => {
      childDirRef = dir;
      const origClose = dir.close.bind(dir);
      return {
        ...dir,
        close: () => {
          childEvents.push('directoryClose');
          origClose();
        },
      };
    };
    seamHooks.onFrontDoor = (door) => ({
      ...door,
      stop: async (...args) => {
        childEvents.push('frontDoorStop');
        await door.stop(...args);
      },
    });
    seamHooks.onFrontDoorServer = (srv) => ({
      ...srv,
      close: async (...args) => {
        childEvents.push('frontDoorServerClose');
        await srv.close(...args);
      },
    });

    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    let releaseWithheldChildClose: (() => void) | undefined;
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
      signal?: NodeJS.Signals | number,
    ) {
      if (this.spawnargs.some((arg) => arg.includes(`homes/${homeOne}`))) {
        if (signal === 'SIGTERM') {
          return true;
        }
        if (signal === 'SIGKILL') {
          const origEmit = this.emit.bind(this);
          let withheldCloseArgs: [string | symbol, ...unknown[]] | undefined;
          releaseWithheldChildClose = () => {
            if (withheldCloseArgs !== undefined) {
              const argsToEmit = withheldCloseArgs;
              withheldCloseArgs = undefined;
              origEmit(...argsToEmit);
            }
          };
          this.emit = ((event: string | symbol, ...rest: unknown[]): boolean => {
            if (event === 'close') {
              withheldCloseArgs = [event, ...rest];
              return false;
            }
            return origEmit(event, ...rest);
          }) as typeof this.emit;
        }
      }
      return origChildKill.call(this, signal);
    });
    onTestFinished(() => {
      killSpy.mockRestore();
      releaseWithheldChildClose?.();
    });

    const rangeChildren = await reserveFreePortRange(4);
    const hostChildren = await startHost({
      dataDir: childDataDir,
      domain: 'example.test',
      ports: rangeChildren,
      childStopGraceMs: 250,
      childPostKillTimeoutMs: 250,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    const homeOneDataDir = join(childDataDir, 'homes', homeOne);
    const homeTwoDataDir = join(childDataDir, 'homes', homeTwo);
    onTestFinished(async () => {
      killSpy.mockRestore();
      releaseWithheldChildClose?.();
      await hostChildren.close().catch(() => undefined);
      killConfirmedHomePids([], homeOneDataDir);
      killConfirmedHomePids([], homeTwoDataDir);
    });

    await vi.waitFor(
      async () => {
        const r1 = await rawHttp10Get(hostChildren.port, '/healthz', `${homeOne}.example.test`);
        const r2 = await rawHttp10Get(hostChildren.port, '/healthz', `${homeTwo}.example.test`);
        expect(r1.statusLine).toContain('200');
        expect(r2.statusLine).toContain('200');
      },
      { timeout: 25_000 },
    );
    const homeTwoPidsBefore = findHomePids(homeTwoDataDir);
    expect(homeTwoPidsBefore).toHaveLength(1);

    let childCloseErr: unknown;
    const childCloseOutcome = await Promise.race([
      hostChildren.close().then(
        () => 'resolved' as const,
        (cause: unknown) => {
          childCloseErr = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 8_000);
        timer.unref?.();
      }),
    ]);
    killSpy.mockRestore();

    expect(childCloseOutcome).toBe('rejected');
    expect(childEvents).toContain('frontDoorStop');
    expect(childEvents).toContain('frontDoorServerClose');
    expect(childEvents).toContain('directoryClose');
    expect(childEvents.at(-1)).toBe('directoryClose');
    expect(() => childDirRef?.homes()).toThrow();
    expect(isPidAlive(homeTwoPidsBefore[0]!)).toBe(false);
    expect(findHomePids(homeOneDataDir)).toEqual([]);
    expect(findHomePids(homeTwoDataDir)).toEqual([]);
    expect(childCloseErr).toBeInstanceOf(AggregateError);
    const childCloseMsgs = (childCloseErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(childCloseMsgs.some((msg) => /child stop.*k7m2q9xw4d.*timed out/i.test(msg))).toBe(true);
    delete seamHooks.onDirectory;
    delete seamHooks.onFrontDoor;
    delete seamHooks.onFrontDoorServer;

    const cliRoot = makeTempDir();
    const secretFile = join(cliRoot, 'secret.txt');
    writeFileSync(secretFile, 'cli-held-door-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const cliRange = await reserveFreePortRange(3);
    const listenPort = cliRange.first;
    const frontDoorPortFile = join(cliRoot, 'front-door-port.txt');
    const heldAckFile = join(cliRoot, 'door-held.ack');
    const preloadPath = join(cliRoot, 'hold-front-door-socket.mjs');

    writeFileSync(
      preloadPath,
      [
        "import { writeFileSync } from 'node:fs';",
        "import { Server as NetServer } from 'node:net';",
        'const portFile = process.env.FRONT_DOOR_PORT_FILE;',
        'const ackFile = process.env.DOOR_HELD_ACK_FILE;',
        'const origListen = NetServer.prototype.listen;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === 0) {',
        "    this.once('listening', () => {",
        '      const addr = this.address();',
        "      if (addr && typeof addr === 'object' && portFile) {",
        '        writeFileSync(portFile, String(addr.port));',
        '      }',
        '    });',
        "    this.on('connection', (socket) => {",
        '      socket._destroy = () => {};',
        "      if (ackFile) writeFileSync(ackFile, '1');",
        '    });',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const cliChild = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        join(cliRoot, 'cli-door-data'),
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(cliRange.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: cliRoot,
          FRONT_DOOR_PORT_FILE: frontDoorPortFile,
          DOOR_HELD_ACK_FILE: heldAckFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (cliChild.exitCode === null && cliChild.signalCode === null) {
        cliChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => cliChild.once('exit', () => resolveExit()));
      }
    });

    let cliOut = '';
    let cliErr = '';
    cliChild.stderr.on('data', (chunk: Buffer) => {
      cliErr += chunk.toString('utf8');
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('CLI did not reach running')), 15_000);
      cliChild.stdout.on('data', (chunk: Buffer) => {
        cliOut += chunk.toString('utf8');
        if (cliOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });

    const cliDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
    const heldDoorConn = tcpConnect({ port: cliDoorPort, host: '127.0.0.1' });
    heldDoorConn.on('error', () => undefined);
    onTestFinished(() => {
      heldDoorConn.destroy();
    });
    await vi.waitFor(() => expect(existsSync(heldAckFile)).toBe(true), { timeout: 10_000 });

    const cliExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(
        () => rejectClose(new Error(`CLI with held front-door socket hung:\n${cliOut}\n${cliErr}`)),
        10_000,
      );
      cliChild.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
      cliChild.kill('SIGTERM');
    });

    expect(cliExit).toEqual({ code: 1, signal: null });
    expect(cliErr).toBe('Failed to stop Flightdeck host cleanly.\n');
    await expectPortRefused(listenPort);
  });

  it('keeps both failures with the start error message first when startHost cleanup fails, and exits 1 with the start error line in flightdeck-host start', async () => {
    const root = makeTempDir();
    const range = await reserveFreePortRange(4);
    const takenRouterPort = range.first;
    const homeRange = { first: range.first + 1, count: 2 };

    const blocker = createServer();
    await new Promise<void>((resolveListen) => blocker.listen(takenRouterPort, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      if (blocker.listening) {
        await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
      }
    });

    let realFrontDoorClose: (() => Promise<void>) | undefined;
    seamHooks.onFrontDoorServer = (srv) => {
      realFrontDoorClose = () => srv.close();
      return {
        ...srv,
        close: async () => {
          throw new Error('front-door-cleanup-boom');
        },
      };
    };
    onTestFinished(async () => {
      delete seamHooks.onFrontDoorServer;
      await realFrontDoorClose?.();
    });

    let unitCaught: unknown;
    try {
      const unexpected = await startHost({
        dataDir: join(root, 'unit-start-cleanup-fail'),
        domain: 'example.test',
        listen: takenRouterPort,
        ports: homeRange,
        oidc: {
          issuer: 'https://accounts.example.test',
          clientId: 'client-1',
          clientSecret: 'secret-1',
        },
      });
      await unexpected.close();
    } catch (cause) {
      unitCaught = cause;
    } finally {
      delete seamHooks.onFrontDoorServer;
      await realFrontDoorClose?.();
    }

    expect(unitCaught).toBeInstanceOf(AggregateError);
    expect((unitCaught as Error).message).toMatch(/EADDRINUSE/);
    const unitErrors = (unitCaught as AggregateError).errors as unknown[];
    expect(unitErrors.length).toBeGreaterThanOrEqual(2);
    expect(unitErrors[0]).toBeInstanceOf(Error);
    expect((unitErrors[0] as Error).message).toMatch(/EADDRINUSE/);
    expect(unitErrors.some((err) => err instanceof Error && err.message === 'front-door-cleanup-boom')).toBe(
      true,
    );

    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'failed-start-cleanup-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const preloadPath = join(root, 'fail-frontdoor-close.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { Server as NetServer } from 'node:net';",
        'const origListen = NetServer.prototype.listen;',
        'const origClose = NetServer.prototype.close;',
        'let frontDoorServer;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === 0) {',
        '    frontDoorServer = this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        'NetServer.prototype.close = function (...args) {',
        '  if (this === frontDoorServer) {',
        "    throw new Error('front-door-close-before-release');",
        '  }',
        '  return origClose.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        join(root, 'cli-start-cleanup-fail'),
        '--domain',
        'example.test',
        '--listen',
        String(takenRouterPort),
        '--port-first',
        String(homeRange.first),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const cliExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(
        () =>
          rejectClose(new Error(`Failed-start CLI stayed alive:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        15_000,
      );
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
    });

    expect(cliExit).toEqual({ code: 1, signal: null });
    expect(stdout).toBe('');
    expect(stderr).toMatch(/^[^\n]*EADDRINUSE[^\n]*\n$/);

    const runRejectedCandidateCase = async (target: 'front-door' | 'router'): Promise<void> => {
      let lastOutcome:
        | {
            readonly candExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
            readonly candOut: string;
            readonly candErr: string;
          }
        | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candRange = await reserveFreePortRange(3);
        const forcedHomePort = candRange.first;
        const faultStateFile = join(root, `candidate-state-${target}-${attempt}.txt`);
        const candPreloadPath = join(root, `fail-candidate-${target}-${attempt}.mjs`);
        writeFileSync(
          candPreloadPath,
          [
            "import { renameSync, writeFileSync } from 'node:fs';",
            "import { Server as NetServer } from 'node:net';",
            `const target = ${JSON.stringify(target)};`,
            `const forcedPort = ${forcedHomePort};`,
            `const faultStateFile = ${JSON.stringify(faultStateFile)};`,
            'let stateSeq = 0;',
            'const writeState = (value) => {',
            '  stateSeq += 1;',
            '  const temp = `${faultStateFile}.tmp.${process.pid}.${stateSeq}`;',
            '  writeFileSync(temp, value);',
            '  renameSync(temp, faultStateFile);',
            '};',
            'const origListen = NetServer.prototype.listen;',
            'const origClose = NetServer.prototype.close;',
            'let zeroListenCalls = 0;',
            'let poisonedServer;',
            'let faultInjected = false;',
            'NetServer.prototype.listen = function (...args) {',
            "  this.prependOnceListener('error', (err) => {",
            "    if (!faultInjected && err && err.code === 'EADDRINUSE') {",
            "      writeState('pre-fault-eaddrinuse');",
            '    }',
            '  });',
            '  if (args[0] === 0) {',
            '    zeroListenCalls += 1;',
            "    const match = (target === 'front-door' && zeroListenCalls === 1) || (target === 'router' && zeroListenCalls === 2);",
            '    if (match) {',
            '      poisonedServer = this;',
            '      const nextArgs = [...args];',
            '      nextArgs[0] = forcedPort;',
            '      return origListen.apply(this, nextArgs);',
            '    }',
            '  }',
            '  return origListen.apply(this, args);',
            '};',
            'NetServer.prototype.close = function (...args) {',
            '  if (this === poisonedServer) {',
            '    faultInjected = true;',
            "    writeState('fault-injected');",
            `    throw new Error(${JSON.stringify(`${target}-candidate-close-boom`)});`,
            '  }',
            '  return origClose.apply(this, args);',
            '};',
          ].join('\n'),
        );

        const candChild = spawn(
          process.execPath,
          [
            '--import',
            pathToFileURL(candPreloadPath).href,
            hostCliPath,
            'start',
            '--data',
            join(root, `cli-cand-${target}-${attempt}`),
            '--domain',
            'example.test',
            '--listen',
            '0',
            '--port-first',
            String(forcedHomePort),
            '--port-count',
            '2',
            '--oidc-issuer',
            'https://accounts.example.test',
            '--oidc-client-id',
            'client-1',
            '--oidc-client-secret-file',
            secretFile,
          ],
          {
            env: { PATH: process.env['PATH'] ?? '', HOME: root },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        onTestFinished(async () => {
          if (candChild.exitCode === null && candChild.signalCode === null) {
            candChild.kill('SIGKILL');
            await new Promise<void>((resolveExit) => candChild.once('exit', () => resolveExit()));
          }
        });

        let candOut = '';
        let candErr = '';
        candChild.stdout.on('data', (chunk: Buffer) => {
          candOut += chunk.toString('utf8');
        });
        candChild.stderr.on('data', (chunk: Buffer) => {
          candErr += chunk.toString('utf8');
        });

        const candExit = await new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>((resolveClose, rejectClose) => {
          const timer = setTimeout(
            () =>
              rejectClose(
                new Error(`Candidate-${target} CLI stayed alive:\nstdout:\n${candOut}\nstderr:\n${candErr}`),
              ),
            15_000,
          );
          candChild.once('close', (code, signal) => {
            clearTimeout(timer);
            resolveClose({ code, signal });
          });
        });

        lastOutcome = { candExit, candOut, candErr };
        const confirmedPreFaultCollision =
          existsSync(faultStateFile) && readFileSync(faultStateFile, 'utf8') === 'pre-fault-eaddrinuse';
        if (
          candExit.code === 1 &&
          candOut === '' &&
          confirmedPreFaultCollision &&
          !candErr.includes(`${target}-candidate-close-boom`) &&
          attempt < 4
        ) {
          continue;
        }
        break;
      }

      expect(lastOutcome?.candExit).toEqual({ code: 1, signal: null });
      expect(lastOutcome?.candOut).toBe('');
      expect(lastOutcome?.candErr).toBe(`${target}-candidate-close-boom\n`);
    };

    await runRejectedCandidateCase('front-door');
    await runRejectedCandidateCase('router');
  });

  it('exits with status 1 when router close fails after closing its handle and stderr is corked in the child', async () => {
    const root = makeTempDir();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'corked-stderr-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const runCorkedCase = async (
      tag: string,
      uncorkAfterMs: number | null,
    ): Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stderr: string;
    }> => {
      const range = await reserveFreePortRange(3);
      const preloadPath = join(root, `corked-${tag}.mjs`);
      writeFileSync(
        preloadPath,
        [
          "import { Server as NetServer } from 'node:net';",
          'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
          'const origListen = NetServer.prototype.listen;',
          'const origClose = NetServer.prototype.close;',
          'let routerServer;',
          'let failedOnce = false;',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === routerPort) {',
          '    routerServer = this;',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
          'NetServer.prototype.close = function (...args) {',
          '  if (this === routerServer && !failedOnce) {',
          '    failedOnce = true;',
          '    origClose.apply(this, args);',
          '    process.stderr.cork();',
          uncorkAfterMs !== null
            ? `    setTimeout(() => process.stderr.uncork(), ${uncorkAfterMs}).unref();`
            : '',
          "    throw new Error('router-closed-before-throw');",
          '  }',
          '  return origClose.apply(this, args);',
          '};',
        ].join('\n'),
      );

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          join(root, `data-${tag}`),
          '--domain',
          'example.test',
          '--listen',
          String(range.first),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: root,
            ROUTER_LISTEN_PORT: String(range.first),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('Corked CLI did not start')), 15_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('Flightdeck host is running.\n')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
      });

      return await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly stderr: string;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error('Corked CLI timed out on SIGTERM')), 10_000);
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal, stderr });
        });
        child.kill('SIGTERM');
      });
    };

    const permanentCork = await runCorkedCase('permanent', null);
    expect({ code: permanentCork.code, signal: permanentCork.signal }).toEqual({ code: 1, signal: null });

    const delayedUncork = await runCorkedCase('delayed-uncork', 80);
    expect(delayedUncork).toEqual({
      code: 1,
      signal: null,
      stderr: 'Failed to stop Flightdeck host cleanly.\n',
    });
  });

  it('normalizes a destroy() that throws undefined without waiting out the deadline and preserves an empty AggregateError in host.close() and the CLI', async () => {
    const upstreamSockets = new Set<Socket>();
    const upstreamServer = createServer({ allowHalfOpen: true }, (sock) => {
      upstreamSockets.add(sock);
      sock.on('close', () => upstreamSockets.delete(sock));
      sock.on('error', () => undefined);
      let head = '';
      let answered = false;
      sock.on('data', (chunk: Buffer) => {
        if (answered) return;
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        answered = true;
        sock.write('HTTP/1.0 200 OK\r\n\r\nready-undef\n');
      });
    });
    await new Promise<void>((resolveListen) => upstreamServer.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      if (upstreamServer.listening) {
        await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
      }
    });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const capturedOutbounds: Socket[] = [];
    const seen = new WeakSet<Socket>();
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const first = args[0] as { readonly port?: unknown } | number | readonly unknown[] | undefined;
      const port =
        typeof first === 'number'
          ? first
          : Array.isArray(first)
            ? typeof first[0] === 'number'
              ? first[0]
              : (first[0] as { readonly port?: number } | undefined)?.port
            : (first as { readonly port?: number } | undefined)?.port;
      if (port === upstreamPort && !seen.has(this)) {
        seen.add(this);
        capturedOutbounds.push(this);
      }
      return origConnect.apply(this, args);
    });
    onTestFinished(() => {
      connectSpy.mockRestore();
    });

    const router = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamPort },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => router.listen(0, '127.0.0.1', resolveListen));

    const client = tcpConnect({ port: (router.address() as AddressInfo).port, host: '127.0.0.1' });
    client.on('error', () => undefined);
    onTestFinished(() => {
      client.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      client.once('connect', () => resolveConn());
      client.once('error', rejectConn);
    });
    client.write('GET /wall HTTP/1.0\r\nHost: app.example.test\r\n\r\n');
    await new Promise<void>((resolveReady, rejectReady) => {
      let seenText = '';
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for ready-undef')), 10_000);
      const onData = (chunk: Buffer) => {
        seenText += chunk.toString('latin1');
        if (seenText.includes('ready-undef\n')) {
          clearTimeout(timer);
          client.off('data', onData);
          resolveReady();
        }
      };
      client.on('data', onData);
    });
    connectSpy.mockRestore();

    expect(capturedOutbounds).toHaveLength(1);
    const outbound = capturedOutbounds[0]!;
    const realOutboundDestroy = outbound.destroy.bind(outbound);
    onTestFinished(() => {
      realOutboundDestroy();
    });
    const throwRaw = (val: unknown): never => {
      throw val as Error;
    };
    outbound.destroy = () => throwRaw(undefined);

    const startedAt = Date.now();
    let undefCaught: unknown;
    try {
      await closeRouter(router, { timeoutMs: 10_000 });
    } catch (cause) {
      undefCaught = cause;
    }
    const elapsedMs = Date.now() - startedAt;
    realOutboundDestroy();

    expect(elapsedMs).toBeLessThan(5_000);
    expect(undefCaught).toBeInstanceOf(Error);
    expect((undefCaught as Error).message).not.toMatch(/timed out/i);
    expect('cause' in (undefCaught as Error)).toBe(true);
    expect((undefCaught as Error).cause).toBeUndefined();

    const root = makeTempDir();
    const unitRange = await reserveFreePortRange(4);
    let realFrontDoorClose: (() => Promise<void>) | undefined;
    seamHooks.onFrontDoorServer = (srv) => {
      realFrontDoorClose = () => srv.close();
      return {
        ...srv,
        close: async () => {
          throw new AggregateError([], 'empty-aggregate-front-door');
        },
      };
    };
    onTestFinished(async () => {
      delete seamHooks.onFrontDoorServer;
      await realFrontDoorClose?.();
    });

    const host = await startHost({
      dataDir: join(root, 'unit-empty-agg'),
      domain: 'example.test',
      ports: unitRange,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    let hostCloseCaught: unknown;
    try {
      await host.close();
    } catch (cause) {
      hostCloseCaught = cause;
    } finally {
      delete seamHooks.onFrontDoorServer;
      await realFrontDoorClose?.();
    }

    expect(hostCloseCaught).toBeInstanceOf(AggregateError);
    const innerErrors = (hostCloseCaught as AggregateError).errors as unknown[];
    expect(innerErrors).toHaveLength(1);
    expect(innerErrors[0]).toBeInstanceOf(AggregateError);
    expect((innerErrors[0] as Error).message).toBe('empty-aggregate-front-door');

    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'empty-agg-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const cliRange = await reserveFreePortRange(3);
    const preloadPath = join(root, 'empty-agg-router.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { Server as NetServer } from 'node:net';",
        'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
        'const origListen = NetServer.prototype.listen;',
        'const origClose = NetServer.prototype.close;',
        'let routerServer;',
        'let failedOnce = false;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === routerPort) {',
        '    routerServer = this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        'NetServer.prototype.close = function (...args) {',
        '  if (this === routerServer && !failedOnce) {',
        '    failedOnce = true;',
        "    throw new AggregateError([], 'router failure');",
        '  }',
        '  return origClose.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const cliChild = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        join(root, 'cli-empty-agg'),
        '--domain',
        'example.test',
        '--listen',
        String(cliRange.first),
        '--port-first',
        String(cliRange.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: root,
          ROUTER_LISTEN_PORT: String(cliRange.first),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (cliChild.exitCode === null && cliChild.signalCode === null) {
        cliChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => cliChild.once('exit', () => resolveExit()));
      }
    });

    let cliOut = '';
    let cliErr = '';
    cliChild.stderr.on('data', (chunk: Buffer) => {
      cliErr += chunk.toString('utf8');
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error('Empty-AggregateError CLI did not start')),
        15_000,
      );
      cliChild.stdout.on('data', (chunk: Buffer) => {
        cliOut += chunk.toString('utf8');
        if (cliOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });

    const cliExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('Empty-AggregateError CLI stayed alive')), 15_000);
      cliChild.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
      cliChild.kill('SIGTERM');
    });

    expect(cliExit).toEqual({ code: 1, signal: null });
    expect(cliErr).toBe('Failed to stop Flightdeck host cleanly.\n');
  });

  it('catches throwing end() on router error replies and both forwarding directions, destroys both endpoints, records the failure, and exits 1 cleanly in the CLI', async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    });

    const routerReply = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
      flushMs: 500,
    });
    await new Promise<void>((resolveListen) => routerReply.listen(0, '127.0.0.1', resolveListen));
    const replyAccepted: Socket[] = [];
    routerReply.on('connection', (sock) => {
      replyAccepted.push(sock);
      sock.end = () => {
        throw new Error('reply-end-boom');
      };
    });

    const replyClient = tcpConnect({
      port: (routerReply.address() as AddressInfo).port,
      host: '127.0.0.1',
    });
    replyClient.on('error', () => undefined);
    onTestFinished(() => {
      replyClient.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      replyClient.once('connect', () => resolveConn());
      replyClient.once('error', rejectConn);
    });
    const replyClientClosed = new Promise<void>((resolveClosed) => {
      replyClient.once('close', () => resolveClosed());
    });
    replyClient.write('GET /healthz HTTP/1.0\r\nHost: missing.example.test\r\n\r\n');
    await replyClientClosed;

    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(replyAccepted).toHaveLength(1);
    expect(replyAccepted[0]!.destroyed).toBe(true);
    await expect(closeRouter(routerReply, { timeoutMs: 2_000 })).rejects.toThrow('reply-end-boom');

    let upstreamBehavior: 'hold-until-client-eof' | 'reply-and-end' = 'hold-until-client-eof';
    const upstreamSockets = new Set<Socket>();
    const upstreamServer = createServer({ allowHalfOpen: true }, (sock) => {
      upstreamSockets.add(sock);
      sock.on('close', () => upstreamSockets.delete(sock));
      sock.on('error', () => undefined);
      let head = '';
      let answered = false;
      sock.on('data', (chunk: Buffer) => {
        if (answered) return;
        head += chunk.toString('latin1');
        if (!head.includes('\r\n\r\n')) return;
        answered = true;
        if (upstreamBehavior === 'reply-and-end') {
          sock.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok');
        } else {
          sock.write('HTTP/1.0 200 OK\r\n\r\nready-fwd-end\n');
        }
      });
    });
    await new Promise<void>((resolveListen) => upstreamServer.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      for (const sock of upstreamSockets) {
        sock.destroy();
      }
      if (upstreamServer.listening) {
        await new Promise<void>((resolveClose) => upstreamServer.close(() => resolveClose()));
      }
    });
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const captureNextOutbound = (
      onCreate?: (sock: Socket) => void,
    ): {
      readonly sockets: Socket[];
      readonly restore: () => void;
    } => {
      const sockets: Socket[] = [];
      const seen = new WeakSet<Socket>();
      const spy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
        this: Socket,
        ...args: unknown[]
      ) {
        const first = args[0] as { readonly port?: unknown } | number | readonly unknown[] | undefined;
        const port =
          typeof first === 'number'
            ? first
            : Array.isArray(first)
              ? typeof first[0] === 'number'
                ? first[0]
                : (first[0] as { readonly port?: number } | undefined)?.port
              : (first as { readonly port?: number } | undefined)?.port;
        if (port === upstreamPort && !seen.has(this)) {
          seen.add(this);
          onCreate?.(this);
          sockets.push(this);
        }
        return origConnect.apply(this, args);
      });
      onTestFinished(() => spy.mockRestore());
      return { sockets, restore: () => spy.mockRestore() };
    };

    upstreamBehavior = 'hold-until-client-eof';
    const capOne = captureNextOutbound();
    const routerDirOne = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: upstreamPort },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => routerDirOne.listen(0, '127.0.0.1', resolveListen));
    const dirOneAccepted: Socket[] = [];
    routerDirOne.on('connection', (sock) => dirOneAccepted.push(sock));

    const clientDirOne = tcpConnect({
      port: (routerDirOne.address() as AddressInfo).port,
      host: '127.0.0.1',
    });
    clientDirOne.on('error', () => undefined);
    onTestFinished(() => {
      clientDirOne.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      clientDirOne.once('connect', () => resolveConn());
      clientDirOne.once('error', rejectConn);
    });
    clientDirOne.write('GET /stream HTTP/1.0\r\nHost: app.example.test\r\n\r\n');
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for ready-fwd-end')), 10_000);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('latin1');
        if (buf.includes('ready-fwd-end\n')) {
          clearTimeout(timer);
          clientDirOne.off('data', onData);
          resolveReady();
        }
      };
      clientDirOne.on('data', onData);
    });
    capOne.restore();

    expect(dirOneAccepted).toHaveLength(1);
    expect(capOne.sockets).toHaveLength(1);
    const acceptedOne = dirOneAccepted[0]!;
    const outboundOne = capOne.sockets[0]!;
    outboundOne.end = () => {
      throw new Error('client-to-upstream-end-boom');
    };

    clientDirOne.end();
    await vi.waitFor(
      () => {
        expect(acceptedOne.destroyed).toBe(true);
        expect(outboundOne.destroyed).toBe(true);
      },
      { timeout: 5_000 },
    );
    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
    await expect(closeRouter(routerDirOne, { timeoutMs: 2_000 })).rejects.toThrow(
      'client-to-upstream-end-boom',
    );

    for (const poisonTarget of ['upstream-end', 'client-end'] as const) {
      upstreamBehavior = 'reply-and-end';
      const capTwo = captureNextOutbound((sock) => {
        if (poisonTarget === 'upstream-end') {
          sock.end = () => {
            throw new Error('upstream-halfclose-end-boom');
          };
        }
      });
      const routerDirTwo = createRouter({
        domain: 'example.test',
        frontDoor: { name: 'app.example.test', port: upstreamPort },
        lookup: () => ({ state: 'unknown' }),
      });
      await new Promise<void>((resolveListen) => routerDirTwo.listen(0, '127.0.0.1', resolveListen));
      const dirTwoAccepted: Socket[] = [];
      routerDirTwo.on('connection', (sock) => {
        dirTwoAccepted.push(sock);
        if (poisonTarget === 'client-end') {
          sock.end = () => {
            throw new Error('upstream-to-client-end-boom');
          };
        }
      });

      const clientDirTwo = tcpConnect({
        port: (routerDirTwo.address() as AddressInfo).port,
        host: '127.0.0.1',
      });
      clientDirTwo.on('error', () => undefined);
      onTestFinished(() => {
        clientDirTwo.destroy();
      });
      await new Promise<void>((resolveConn, rejectConn) => {
        clientDirTwo.once('connect', () => resolveConn());
        clientDirTwo.once('error', rejectConn);
      });
      clientDirTwo.write('GET /healthz HTTP/1.0\r\nHost: app.example.test\r\n\r\n');
      await vi.waitFor(() => expect(capTwo.sockets).toHaveLength(1), { timeout: 5_000 });
      const outboundTwo = capTwo.sockets[0]!;
      capTwo.restore();

      await vi.waitFor(
        () => {
          expect(dirTwoAccepted[0]?.destroyed).toBe(true);
          expect(outboundTwo.destroyed).toBe(true);
        },
        { timeout: 5_000 },
      );
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
      const expectedMsg =
        poisonTarget === 'upstream-end' ? 'upstream-halfclose-end-boom' : 'upstream-to-client-end-boom';
      await expect(closeRouter(routerDirTwo, { timeoutMs: 2_000 })).rejects.toThrow(expectedMsg);
    }

    const cliRoot = makeTempDir();
    const secretFile = join(cliRoot, 'secret.txt');
    writeFileSync(secretFile, 'cli-router-end-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const cliRange = await reserveFreePortRange(3);
    const listenPort = cliRange.first;
    const preloadPath = join(cliRoot, 'poison-router-end.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { Server as NetServer } from 'node:net';",
        'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
        'const origListen = NetServer.prototype.listen;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === routerPort) {',
        "    this.on('connection', (sock) => {",
        '      sock.end = () => {',
        "        throw new Error('cli-router-end-boom');",
        '      };',
        '    });',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const cliChild = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        join(cliRoot, 'cli-end-data'),
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(cliRange.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: cliRoot,
          ROUTER_LISTEN_PORT: String(listenPort),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (cliChild.exitCode === null && cliChild.signalCode === null) {
        cliChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => cliChild.once('exit', () => resolveExit()));
      }
    });

    let cliOut = '';
    let cliErr = '';
    cliChild.stderr.on('data', (chunk: Buffer) => {
      cliErr += chunk.toString('utf8');
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('Router-end CLI did not start')), 15_000);
      cliChild.stdout.on('data', (chunk: Buffer) => {
        cliOut += chunk.toString('utf8');
        if (cliOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });

    const missingClient = tcpConnect({ port: listenPort, host: '127.0.0.1' });
    missingClient.on('error', () => undefined);
    onTestFinished(() => {
      missingClient.destroy();
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      missingClient.once('connect', () => resolveConn());
      missingClient.once('error', rejectConn);
    });
    const missingClosed = new Promise<void>((resolveClosed) => {
      missingClient.once('close', () => resolveClosed());
    });
    missingClient.write('GET /healthz HTTP/1.0\r\nHost: missing.example.test\r\n\r\n');
    await missingClosed;

    const cliExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('Router-end CLI did not exit')), 10_000);
      cliChild.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
      cliChild.kill('SIGTERM');
    });

    expect(cliExit).toEqual({ code: 1, signal: null });
    expect(cliErr).toBe('Failed to stop Flightdeck host cleanly.\n');
    await expectPortRefused(listenPort);
  });

  it('bounds and captures listener close failures on abort from a first listening handler and on abort of a delayed bind, for both listeners in startHost and in the CLI', async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    });

    const root = makeTempDir();
    const origListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    const origClose: (this: NetServer, cb?: (err?: Error) => void) => NetServer = Reflect.get(
      NetServer.prototype,
      'close',
    );

    for (const listenerKind of ['frontDoor', 'router'] as const) {
      for (const trigger of ['first-listening', 'delayed-bind'] as const) {
        for (const closeFault of ['throw', 'hang'] as const) {
          const range = await reserveFreePortRange(4);
          const doorPort = range.first;
          const routerPort = range.first + 1;
          const homeRange = { first: range.first + 2, count: 2 };
          const targetPort = listenerKind === 'frontDoor' ? doorPort : routerPort;
          const controller = new AbortController();
          const touchedServers: NetServer[] = [];
          const bindEvents: string[] = [];
          let capturedDir: ReturnType<typeof openDirectory> | undefined;

          seamHooks.onDirectory = (dir) => {
            capturedDir = dir;
            return dir;
          };

          const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
            this: NetServer,
            ...args: unknown[]
          ) {
            touchedServers.push(this);
            if (args[0] === targetPort) {
              const targetServer = touchedServers.at(-1)!;
              targetServer.prependOnceListener('listening', () => {
                bindEvents.push('listening-fired');
              });
              targetServer.close = () => {
                bindEvents.push('close-called');
                if (closeFault === 'throw') {
                  throw new Error(`${listenerKind}-${trigger}-close-boom`);
                }
                return targetServer;
              };
              if (trigger === 'first-listening') {
                targetServer.prependOnceListener('listening', () => {
                  controller.abort();
                });
                return origListen.apply(targetServer, args);
              }
              bindEvents.push('listen-intercepted');
              controller.signal.addEventListener(
                'abort',
                () => {
                  bindEvents.push('abort-started');
                  setImmediate(() => {
                    bindEvents.push('bind-released');
                    origListen.apply(targetServer, args);
                  });
                },
                { once: true },
              );
              queueMicrotask(() => {
                controller.abort();
              });
              return targetServer;
            }
            return origListen.apply(this, args);
          });
          onTestFinished(async () => {
            listenSpy.mockRestore();
            delete seamHooks.onDirectory;
            for (const srv of touchedServers) {
              if (srv.listening) {
                await new Promise<void>((resolveClose) => origClose.call(srv, () => resolveClose()));
              }
            }
          });

          const closeBudget = trigger === 'first-listening' ? 30 : 250;
          let caught: unknown;
          const outcome = await Promise.race([
            startHost({
              dataDir: join(root, `lib-${listenerKind}-${trigger}-${closeFault}`),
              domain: 'example.test',
              frontDoorPort: doorPort,
              listen: routerPort,
              ports: homeRange,
              closeTimeoutMs: closeBudget,
              signal: controller.signal,
              oidc: {
                issuer: 'https://accounts.example.test',
                clientId: 'client-1',
                clientSecret: 'secret-1',
              },
            }).then(
              () => 'resolved' as const,
              (cause: unknown) => {
                caught = cause;
                return 'rejected' as const;
              },
            ),
            new Promise<'hung'>((resolveHung) => {
              const timer = setTimeout(() => resolveHung('hung'), 8_000);
              timer.unref?.();
            }),
          ]);

          listenSpy.mockRestore();
          delete seamHooks.onDirectory;

          expect(uncaught, `${listenerKind}/${trigger}/${closeFault}`).toEqual([]);
          expect(unhandled, `${listenerKind}/${trigger}/${closeFault}`).toEqual([]);
          expect(outcome, `${listenerKind}/${trigger}/${closeFault}`).toBe('rejected');
          expect(caught, `${listenerKind}/${trigger}/${closeFault}`).toBeInstanceOf(AggregateError);
          expect(hasHostCleanupFailed(caught), `${listenerKind}/${trigger}/${closeFault}`).toBe(true);
          if (trigger === 'delayed-bind') {
            expect(bindEvents, `${listenerKind}/${trigger}/${closeFault}`).toEqual([
              'listen-intercepted',
              'abort-started',
              'bind-released',
              'listening-fired',
              'close-called',
            ]);
          }
          expect(() => capturedDir?.homes(), `${listenerKind}/${trigger}/${closeFault}`).toThrow();

          const otherPort = listenerKind === 'frontDoor' ? routerPort : doorPort;
          await expectPortRefused(otherPort);

          for (const srv of touchedServers) {
            try {
              origClose.call(srv);
            } catch {
              void 0;
            }
          }
          await expectPortRefused(targetPort);
        }
      }
    }

    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'delayed-bind-abort-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    for (const listenerKind of ['frontDoor', 'router'] as const) {
      for (const closeFault of ['throw', 'hang'] as const) {
        const cliRange = await reserveFreePortRange(3);
        const listenPort = cliRange.first;
        let markPending!: () => void;
        const pendingPromise = new Promise<void>((resolvePending) => {
          markPending = resolvePending;
        });
        let releaseBindSocket: Socket | undefined;
        let markAbortSeen!: () => void;
        const abortSeenPromise = new Promise<void>((resolveAbortSeen) => {
          markAbortSeen = resolveAbortSeen;
        });
        const gate = createServer((sock) => {
          releaseBindSocket = sock;
          sock.on('error', () => undefined);
          let buf = '';
          sock.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('pending\n')) {
              markPending();
            }
            if (buf.includes('aborted\n')) {
              markAbortSeen();
            }
          });
        });
        await new Promise<void>((resolveGate) => gate.listen(0, '127.0.0.1', resolveGate));
        onTestFinished(() => {
          releaseBindSocket?.destroy();
          return new Promise<void>((resolveGateClose) => {
            gate.close(() => resolveGateClose());
          });
        });
        const gatePort = (gate.address() as AddressInfo).port;
        const frontDoorPortFile = join(root, `fd-port-${listenerKind}-${closeFault}.txt`);
        const eventsFile = join(root, `events-${listenerKind}-${closeFault}.txt`);
        const preloadPath = join(root, `delayed-bind-${listenerKind}-${closeFault}.mjs`);

        writeFileSync(
          preloadPath,
          [
            "import { appendFileSync, writeFileSync } from 'node:fs';",
            "import { connect, Server as NetServer } from 'node:net';",
            `const listenerKind = ${JSON.stringify(listenerKind)};`,
            `const closeFault = ${JSON.stringify(closeFault)};`,
            `const routerPort = ${listenPort};`,
            `const gatePort = ${gatePort};`,
            `const portFile = ${JSON.stringify(frontDoorPortFile)};`,
            `const eventsFile = ${JSON.stringify(eventsFile)};`,
            'const record = (ev) => appendFileSync(eventsFile, `${ev}\\n`);',
            'let gateConn;',
            'const origAbort = AbortController.prototype.abort;',
            'let abortNotified = false;',
            'AbortController.prototype.abort = function (...args) {',
            '  const res = origAbort.apply(this, args);',
            '  if (gateConn && !abortNotified) {',
            '    abortNotified = true;',
            "    record('abort-started');",
            "    gateConn.write('aborted\\n');",
            '  }',
            '  return res;',
            '};',
            'const origListen = NetServer.prototype.listen;',
            'let intercepted = false;',
            'NetServer.prototype.listen = function (...args) {',
            "  const isFrontDoor = args[0] === 0 && listenerKind === 'frontDoor';",
            "  const isRouter = args[0] === routerPort && listenerKind === 'router';",
            '  if (args[0] === 0) {',
            "    this.prependOnceListener('listening', () => {",
            '      const addr = this.address();',
            "      if (addr && typeof addr === 'object') {",
            '        writeFileSync(portFile, String(addr.port));',
            '      }',
            '    });',
            '  }',
            '  if (!intercepted && (isFrontDoor || isRouter)) {',
            '    intercepted = true;',
            '    const srv = this;',
            "    srv.prependOnceListener('listening', () => record('listening-fired'));",
            '    srv.close = () => {',
            "      record('close-called');",
            "      if (closeFault === 'throw') {",
            "        throw new Error('delayed-bind-close-boom');",
            '      }',
            '      return srv;',
            '    };',
            "    record('listen-intercepted');",
            "    gateConn = connect(gatePort, '127.0.0.1', () => gateConn.write('pending\\n'));",
            "    gateConn.on('error', () => undefined);",
            "    gateConn.once('data', () => {",
            "      record('bind-released');",
            '      origListen.apply(srv, args);',
            '    });',
            '    return srv;',
            '  }',
            '  return origListen.apply(this, args);',
            '};',
          ].join('\n'),
        );

        const dataDir = join(root, `cli-delayed-${listenerKind}-${closeFault}`);
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        const seededHome = 'k7m2q9xw4d';
        const seedDir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
        try {
          seedDir.invite('owner@example.test', 1_000);
          seedDir.admit(
            {
              issuer: 'https://accounts.example.test',
              subject: `sub-db-${listenerKind}-${closeFault}`,
              email: 'owner@example.test',
            },
            1_000,
          );
        } finally {
          seedDir.close();
        }
        const homeDataDir = join(dataDir, 'homes', seededHome);

        const child = spawn(
          process.execPath,
          [
            '--import',
            pathToFileURL(preloadPath).href,
            hostCliPath,
            'start',
            '--data',
            dataDir,
            '--domain',
            'example.test',
            '--listen',
            String(listenPort),
            '--port-first',
            String(cliRange.first + 1),
            '--port-count',
            '2',
            '--oidc-issuer',
            'https://accounts.example.test',
            '--oidc-client-id',
            'client-1',
            '--oidc-client-secret-file',
            secretFile,
          ],
          {
            env: { PATH: process.env['PATH'] ?? '', HOME: root },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        onTestFinished(async () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
          }
          killConfirmedHomePids([], homeDataDir);
        });

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });

        await pendingPromise;
        const exitPromise = new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>((resolveClose, rejectClose) => {
          const timer = setTimeout(
            () =>
              rejectClose(
                new Error(`Delayed-bind CLI (${listenerKind}/${closeFault}) hung:\n${stdout}\n${stderr}`),
              ),
            15_000,
          );
          child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolveClose({ code, signal });
          });
        });
        child.kill('SIGTERM');
        await abortSeenPromise;
        releaseBindSocket?.end('release\n');
        const exitResult = await exitPromise;

        expect(exitResult, `${listenerKind}/${closeFault}`).toEqual({ code: 1, signal: null });
        expect(stderr, `${listenerKind}/${closeFault}`).toBe('Failed to stop Flightdeck host cleanly.\n');
        expect(
          readFileSync(eventsFile, 'utf8').trim().split('\n'),
          `${listenerKind}/${closeFault} events`,
        ).toEqual([
          'listen-intercepted',
          'abort-started',
          'bind-released',
          'listening-fired',
          'close-called',
        ]);
        expect(findHomePids(homeDataDir), `${listenerKind}/${closeFault}`).toEqual([]);
        await expectPortRefused(listenPort);
        if (existsSync(frontDoorPortFile)) {
          const doorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
          if (doorPort > 0) {
            await expectPortRefused(doorPort);
          }
        }
      }
    }
  });

  it('keeps exited pending and retains ports and stop failure across stopHome, supervisor.close(), and repeated host.close() until an unconfirmed child actually exits', async () => {
    const root = makeTempDir();

    const exitTriggers = new Map<string, () => void>();
    const syncThrowSupervisor = createSupervisor({
      root: join(root, 'sync-throw-sup'),
      domain: 'example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { first: 28_000, count: 4 },
      probe: async () => true,
      launcher: (launch) => {
        let resolveExited!: () => void;
        const exited = new Promise<void>((resolve) => {
          resolveExited = resolve;
        });
        exitTriggers.set(launch.name, resolveExited);
        return {
          ready: Promise.resolve(),
          exited,
          stop(): Promise<void> {
            throw new Error(`sync-stop-boom-${launch.name}`);
          },
        };
      },
    });

    syncThrowSupervisor.start('alpha');
    syncThrowSupervisor.start('beta');

    await expect(syncThrowSupervisor.stop('alpha')).rejects.toThrow('sync-stop-boom-alpha');
    expect(() => syncThrowSupervisor.start('gamma')).toThrow(NoFreePortsError);

    let firstSupCloseErr: unknown;
    try {
      await syncThrowSupervisor.close();
    } catch (cause) {
      firstSupCloseErr = cause;
    }
    expect(firstSupCloseErr).toBeInstanceOf(AggregateError);
    const firstSupMsgs = (firstSupCloseErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(firstSupMsgs).toEqual(['sync-stop-boom-alpha', 'sync-stop-boom-beta']);

    let secondSupCloseErr: unknown;
    try {
      await syncThrowSupervisor.close();
    } catch (cause) {
      secondSupCloseErr = cause;
    }
    expect(secondSupCloseErr).toBeInstanceOf(AggregateError);
    const secondSupMsgs = (secondSupCloseErr as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(secondSupMsgs).toEqual(['sync-stop-boom-alpha', 'sync-stop-boom-beta']);

    exitTriggers.get('alpha')?.();
    exitTriggers.get('beta')?.();
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    await expect(syncThrowSupervisor.close()).resolves.toBeUndefined();

    const sigstopDataDir = join(root, 'sigstop-host');
    mkdirSync(sigstopDataDir, { recursive: true, mode: 0o700 });
    const seededHome = 'k7m2q9xw4d';
    const seedDir = openDirectory(join(sigstopDataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seedDir.invite('owner@example.test', 1_000);
      seedDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-sigstop', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      seedDir.close();
    }

    const range = await reserveFreePortRange(2);
    const homeDataDir = join(sigstopDataDir, 'homes', seededHome);
    const trackedPids = new Set<number>();
    const reapStoppedHome = async (): Promise<void> => {
      killConfirmedHomePids(trackedPids, homeDataDir, { resumeFirst: true });
      await vi.waitFor(
        () => {
          for (const pid of trackedPids) {
            expect(isPidAlive(pid)).toBe(false);
          }
          expect(findHomePids(homeDataDir)).toEqual([]);
        },
        { timeout: 10_000 },
      );
      trackedPids.clear();
    };

    const host = await startHost({
      dataDir: sigstopDataDir,
      domain: 'example.test',
      ports: range,
      childStopGraceMs: 250,
      childPostKillTimeoutMs: 250,
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    onTestFinished(async () => {
      await reapStoppedHome();
      await host.close().catch(() => undefined);
    });

    await vi.waitFor(
      async () => {
        const res = await rawHttp10Get(host.port, '/healthz', `${seededHome}.example.test`);
        expect(res.statusLine).toContain('200');
      },
      { timeout: 25_000 },
    );

    const pids = findHomePids(homeDataDir);
    expect(pids).toHaveLength(1);
    const homePid = pids[0]!;
    trackedPids.add(homePid);

    process.kill(homePid, 'SIGSTOP');

    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    const origProcessKill = process.kill.bind(process);
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
      signal?: NodeJS.Signals | number,
    ) {
      if (this.pid === homePid) {
        throw new Error(`blocked-kill-${String(signal)}`);
      }
      return origChildKill.call(this, signal);
    });
    const procKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === homePid && signal !== 0) {
        throw new Error(`blocked-proc-kill-${String(signal)}`);
      }
      return origProcessKill(pid, signal);
    });
    onTestFinished(() => {
      procKillSpy.mockRestore();
      killSpy.mockRestore();
    });

    await expect(host.stopHome(seededHome)).rejects.toThrow(/child stop.*k7m2q9xw4d.*timed out/i);
    expect(isPidAlive(homePid)).toBe(true);

    await expect(host.close()).rejects.toThrow(AggregateError);
    expect(isPidAlive(homePid)).toBe(true);

    await expect(host.close()).rejects.toThrow(AggregateError);
    expect(isPidAlive(homePid)).toBe(true);

    procKillSpy.mockRestore();
    killSpy.mockRestore();
    await reapStoppedHome();
    expect(isPidAlive(homePid)).toBe(false);
    await expect(host.close()).resolves.toBeUndefined();

    const launcherScript = join(root, 'sleep-child.mjs');
    writeFileSync(
      launcherScript,
      ["process.stdout.write('Flightdeck is running.\\n');", 'setInterval(() => {}, 1000);'].join('\n'),
    );
    const directLauncher = nodeLauncher({
      cli: launcherScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      graceMs: 50,
      postKillTimeoutMs: 50,
    });
    let spawnedChildPid: number | undefined;
    const directKillSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
    ) {
      spawnedChildPid = this.pid;
      throw new Error('direct-kill-blocked');
    });
    const directProcKillSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (spawnedChildPid !== undefined && pid === spawnedChildPid && signal !== 0) {
        throw new Error('direct-proc-kill-blocked');
      }
      return origProcessKill(pid, signal);
    });
    onTestFinished(async () => {
      directProcKillSpy.mockRestore();
      directKillSpy.mockRestore();
      if (spawnedChildPid !== undefined && isConfirmedFixturePid(spawnedChildPid, launcherScript)) {
        try {
          process.kill(spawnedChildPid, 'SIGCONT');
        } catch {
          void 0;
        }
        try {
          process.kill(spawnedChildPid, 'SIGKILL');
        } catch {
          void 0;
        }
      }
      spawnedChildPid = undefined;
    });

    const launched = directLauncher({
      name: 'alpha',
      dataDir: join(root, 'direct-home'),
      origin: 'https://alpha.example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { wall: 29_000, dashboard: 29_001 },
    });
    await launched.ready;
    let exitedSettled = false;
    void launched.exited.then(() => {
      exitedSettled = true;
    });

    await expect(launched.stop()).rejects.toThrow(/timed out/);
    expect(exitedSettled).toBe(false);

    directProcKillSpy.mockRestore();
    directKillSpy.mockRestore();
    if (spawnedChildPid !== undefined && isConfirmedFixturePid(spawnedChildPid, launcherScript)) {
      process.kill(spawnedChildPid, 'SIGKILL');
    }
    await launched.exited;
    spawnedChildPid = undefined;
    expect(exitedSettled).toBe(true);
  });

  it('cancels an in-flight default health probe socket and timer before host.close() resolves and reports a probe destroy() failure from startup', async () => {
    const root = makeTempDir();
    const heldRange = await reserveFreePortRange(4);
    const scriptPath = join(root, 'held-probe-child.mjs');

    writeFileSync(
      scriptPath,
      [
        "import { mkdirSync } from 'node:fs';",
        "import { createServer, Socket } from 'node:net';",
        "import { join } from 'node:path';",
        `import { openDirectory, startHost } from ${JSON.stringify(hostIndexUrl)};`,
        '',
        'const rootDir = process.argv[2];',
        'const portFirst = Number(process.argv[3]);',
        'const count = (items, kind) => items.filter((item) => item === kind).length;',
        'const snapshot = () => {',
        '  const info = process.getActiveResourcesInfo();',
        '  return {',
        "    timeouts: count(info, 'Timeout'),",
        "    sockets: count(info, 'TCPSocketWrap'),",
        '  };',
        '};',
        '',
        'const dataDir = join(rootDir, "held-probe-data");',
        'mkdirSync(dataDir, { recursive: true, mode: 0o700 });',
        'const seededHome = "k7m2q9xw4d";',
        'const seedDir = openDirectory(join(dataDir, "directory.sqlite"), { draw: () => seededHome });',
        'seedDir.invite("probe@example.test", 1000);',
        'seedDir.admit({ issuer: "https://accounts.example.test", subject: "sub-probe", email: "probe@example.test" }, 1000);',
        'seedDir.close();',
        '',
        'let resolveProbeHeld;',
        'const probeHeld = new Promise((resolve) => {',
        '  resolveProbeHeld = resolve;',
        '});',
        'const heldServerSockets = new Set();',
        'const holdServer = createServer((sock) => {',
        '  heldServerSockets.add(sock);',
        '  sock.on("close", () => heldServerSockets.delete(sock));',
        '  sock.on("error", () => undefined);',
        '  let buf = "";',
        '  sock.on("data", (chunk) => {',
        '    buf += chunk.toString("latin1");',
        '    if (buf.includes("\\r\\n\\r\\n")) {',
        '      resolveProbeHeld();',
        '    }',
        '  });',
        '});',
        'await new Promise((resolve) => holdServer.listen(0, "127.0.0.1", resolve));',
        'const holdPort = holdServer.address().port;',
        '',
        'const origConnect = Socket.prototype.connect;',
        'let probeClientSocket;',
        'Socket.prototype.connect = function (...args) {',
        '  const first = args[0];',
        '  const port = typeof first === "number" ? first : Array.isArray(first) ? first[0]?.port : first?.port;',
        '  if (port === portFirst || port === portFirst + 1) {',
        '    probeClientSocket = this;',
        '    return origConnect.call(this, { port: holdPort, host: "127.0.0.1" });',
        '  }',
        '  return origConnect.apply(this, args);',
        '};',
        '',
        'const before = snapshot();',
        'const host = await startHost({',
        '  dataDir,',
        '  domain: "example.test",',
        '  ports: { first: portFirst, count: 2 },',
        '  oidc: {',
        '    issuer: "https://accounts.example.test",',
        '    clientId: "client-1",',
        '    clientSecret: "secret-1",',
        '  },',
        '});',
        '',
        'await probeHeld;',
        'Socket.prototype.connect = origConnect;',
        'const closeStart = Date.now();',
        'await host.close();',
        'const closeElapsedMs = Date.now() - closeStart;',
        'const probeDestroyedAtResolve = Boolean(probeClientSocket?.destroyed);',
        'const probeClosedAtResolve = Boolean(probeClientSocket?.closed);',
        'const afterHostClose = snapshot();',
        'for (const s of heldServerSockets) s.destroy();',
        'await new Promise((resolve) => holdServer.close(resolve));',
        'await new Promise((resolve) => setImmediate(resolve));',
        'const afterAll = snapshot();',
        'process.stdout.write(`RESULT:${JSON.stringify({ before, afterHostClose, afterAll, closeElapsedMs, probeDestroyedAtResolve, probeClosedAtResolve })}\\n`);',
      ].join('\n'),
    );

    const scriptRes = await runNodeScript(scriptPath, [root, String(heldRange.first)]);
    expect(scriptRes.stderr).toBe('');
    expect(scriptRes.code).toBe(0);
    const resultJson = /^RESULT:(.+)$/m.exec(scriptRes.stdout)?.[1];
    expect(resultJson).toBeDefined();
    const parsed = JSON.parse(resultJson ?? '{}') as {
      before: { timeouts: number; sockets: number };
      afterHostClose: { timeouts: number; sockets: number };
      afterAll: { timeouts: number; sockets: number };
      closeElapsedMs: number;
      probeDestroyedAtResolve: boolean;
      probeClosedAtResolve: boolean;
    };
    expect(parsed.probeDestroyedAtResolve).toBe(true);
    expect(parsed.probeClosedAtResolve).toBe(true);
    expect(parsed.closeElapsedMs).toBeLessThan(1_800);
    expect(parsed.afterHostClose.timeouts).toBe(parsed.before.timeouts);
    expect(parsed.afterAll.sockets).toBe(parsed.before.sockets);

    const throwRange = await reserveFreePortRange(4);
    const throwDataDir = join(root, 'probe-throw-data');
    mkdirSync(throwDataDir, { recursive: true, mode: 0o700 });
    const seededHome = 'k7m2q9xw4d';
    const seedDir = openDirectory(join(throwDataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seedDir.invite('owner@example.test', 1_000);
      seedDir.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-probe-throw', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      seedDir.close();
    }

    const origConnect = Reflect.get(Socket.prototype, 'connect') as (
      this: Socket,
      ...args: unknown[]
    ) => Socket;
    const realProbeDestroys: Array<() => void> = [];
    let poisonedProbeOnce = false;
    const connectSpy = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const first = args[0] as { readonly port?: unknown } | number | readonly unknown[] | undefined;
      const port =
        typeof first === 'number'
          ? first
          : Array.isArray(first)
            ? typeof first[0] === 'number'
              ? first[0]
              : (first[0] as { readonly port?: number } | undefined)?.port
            : (first as { readonly port?: number } | undefined)?.port;
      if (!poisonedProbeOnce && (port === throwRange.first || port === throwRange.first + 1)) {
        poisonedProbeOnce = true;
        const realDestroy = this.destroy.bind(this);
        realProbeDestroys.push(() => {
          realDestroy();
        });
        this.destroy = () => {
          throw new Error('startup-probe-destroy-boom');
        };
      }
      return origConnect.apply(this, args);
    });
    onTestFinished(() => {
      connectSpy.mockRestore();
      for (const cleanup of realProbeDestroys) cleanup();
    });

    const host = await startHost({
      dataDir: throwDataDir,
      domain: 'example.test',
      ports: { first: throwRange.first, count: 2 },
      oidc: {
        issuer: 'https://accounts.example.test',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      },
    });
    const homeDataDir = join(throwDataDir, 'homes', seededHome);
    onTestFinished(async () => {
      connectSpy.mockRestore();
      for (const cleanup of realProbeDestroys) cleanup();
      await host.close().catch(() => undefined);
      killConfirmedHomePids([], homeDataDir);
    });

    await vi.waitFor(
      async () => {
        const res = await rawHttp10Get(host.port, '/healthz', `${seededHome}.example.test`);
        expect(res.statusLine).toContain('200');
      },
      { timeout: 25_000 },
    );
    connectSpy.mockRestore();

    let closeCaught: unknown;
    try {
      await host.close();
    } catch (cause) {
      closeCaught = cause;
    }
    for (const cleanup of realProbeDestroys) cleanup();

    expect(closeCaught).toBeInstanceOf(AggregateError);
    const msgs = (closeCaught as AggregateError).errors.map((err: unknown) =>
      err instanceof Error ? err.message : String(err),
    );
    expect(msgs).toContain('startup-probe-destroy-boom');
    expect(findHomePids(homeDataDir)).toEqual([]);
    await expectPortRefused(host.port);
    await expectPortRefused(host.frontDoorPort!);
  });

  it('exits within the flush deadline when stdout or stderr is an unread EAGAIN-full OS pipe, and delivers full output naturally when drained after 100 ms', async () => {
    const root = makeTempDir();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'full-pipe-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const openFullPipe = (
      name: string,
    ): {
      readonly readFd: number;
      readonly writeFd: number;
      readonly filledBytes: number;
      readonly drainAll: () => string;
      readonly closeRead: () => void;
      readonly closeWrite: () => void;
    } => {
      const fifoPath = join(root, `${name}.fifo`);
      execFileSync('mkfifo', [fifoPath]);
      const readFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
      const writeFd = openSync(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK);
      let readClosed = false;
      let writeClosed = false;
      const closeWrite = () => {
        if (!writeClosed) {
          writeClosed = true;
          try {
            closeSync(writeFd);
          } catch {
            void 0;
          }
        }
      };
      const closeRead = () => {
        if (!readClosed) {
          readClosed = true;
          try {
            closeSync(readFd);
          } catch {
            void 0;
          }
        }
      };
      onTestFinished(() => {
        closeWrite();
        closeRead();
      });

      let filledBytes = 0;
      for (const blockSize of [4096, 256, 1]) {
        const block = Buffer.alloc(blockSize, 0x78);
        while (true) {
          try {
            const wrote = writeSync(writeFd, block);
            if (wrote === 0) break;
            filledBytes += wrote;
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'EAGAIN') {
              break;
            }
            throw cause;
          }
        }
      }

      const drainChunks: Buffer[] = [];
      const drainOnce = (): number => {
        let total = 0;
        const scratch = Buffer.alloc(16_384);
        while (true) {
          try {
            const n = readSync(readFd, scratch, 0, scratch.length, null);
            if (n === 0) break;
            drainChunks.push(Buffer.from(scratch.subarray(0, n)));
            total += n;
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'EAGAIN') {
              break;
            }
            throw cause;
          }
        }
        return total;
      };

      return {
        readFd,
        writeFd,
        filledBytes,
        drainAll: () => {
          drainOnce();
          const all = Buffer.concat(drainChunks);
          return all.subarray(filledBytes).toString('utf8');
        },
        closeRead,
        closeWrite,
      };
    };

    const runFullStdoutCase = async (
      tag: string,
      drainAfterMs: number | null,
    ): Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly elapsedMs: number;
      readonly stderr: string;
      readonly drainedStdout: string;
    }> => {
      const range = await reserveFreePortRange(3);
      const listenPort = range.first;
      const pipe = openFullPipe(`stdout-${tag}`);
      const child = spawn(
        process.execPath,
        [
          hostCliPath,
          'start',
          '--data',
          join(root, `stdout-data-${tag}`),
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', pipe.writeFd, 'pipe'],
        },
      );
      pipe.closeWrite();
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      await vi.waitFor(
        async () => {
          const reply = await rawHttp10Get(listenPort, '/healthz', 'missing.example.test');
          expect(reply.statusLine).toContain('404');
        },
        { timeout: 15_000 },
      );

      let drainInterval: ReturnType<typeof setInterval> | undefined;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let secondSignalTimer: ReturnType<typeof setTimeout> | undefined;
      onTestFinished(() => {
        if (secondSignalTimer !== undefined) clearTimeout(secondSignalTimer);
        if (drainTimer !== undefined) clearTimeout(drainTimer);
        if (drainInterval !== undefined) clearInterval(drainInterval);
      });

      const stopStart = Date.now();
      const exitResult = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`Full-stdout CLI (${tag}) stayed alive`)),
          15_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        child.kill('SIGTERM');
        if (drainAfterMs === null) {
          secondSignalTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM');
            }
          }, 250);
        }
        if (drainAfterMs !== null) {
          drainTimer = setTimeout(() => {
            pipe.drainAll();
            drainInterval = setInterval(() => {
              pipe.drainAll();
            }, 15);
          }, drainAfterMs);
        }
      });
      const elapsedMs = Date.now() - stopStart;
      if (secondSignalTimer !== undefined) clearTimeout(secondSignalTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      if (drainInterval !== undefined) clearInterval(drainInterval);
      const drainedStdout = drainAfterMs !== null ? pipe.drainAll() : '';
      pipe.closeRead();
      await expectPortRefused(listenPort);

      return {
        code: exitResult.code,
        signal: exitResult.signal,
        elapsedMs,
        stderr,
        drainedStdout,
      };
    };

    const unreadStdout = await runFullStdoutCase('unread', null);
    expect({ code: unreadStdout.code, signal: unreadStdout.signal }).toEqual({ code: 0, signal: null });
    expect(unreadStdout.stderr).toBe('');
    expect(unreadStdout.elapsedMs).toBeGreaterThanOrEqual(1_500);
    expect(unreadStdout.elapsedMs).toBeLessThan(10_000);

    const drainedStdout = await runFullStdoutCase('drained', 100);
    expect({ code: drainedStdout.code, signal: drainedStdout.signal }).toEqual({ code: 0, signal: null });
    expect(drainedStdout.stderr).toBe('');
    expect(drainedStdout.drainedStdout).toBe('Flightdeck host is running.\n');
    expect(drainedStdout.elapsedMs).toBeLessThan(8_000);

    const runFullStderrCase = async (
      tag: string,
      drainAfterWriteAck: boolean,
    ): Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly elapsedMs: number;
      readonly stdout: string;
      readonly drainedStderr: string;
    }> => {
      const range = await reserveFreePortRange(3);
      const occupiedPort = range.first;
      const blocker = createServer();
      await new Promise<void>((resolveListen) => blocker.listen(occupiedPort, '127.0.0.1', resolveListen));
      onTestFinished(async () => {
        if (blocker.listening) {
          await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
        }
      });

      const writeAckFile = join(root, `stderr-ack-${tag}.txt`);
      const preloadArgs: string[] = [];
      if (drainAfterWriteAck) {
        const ackPreloadPath = join(root, `stderr-ack-${tag}.mjs`);
        writeFileSync(
          ackPreloadPath,
          [
            "import { writeFileSync } from 'node:fs';",
            `const ackFile = ${JSON.stringify(writeAckFile)};`,
            'const origWrite = process.stderr.write.bind(process.stderr);',
            'let acked = false;',
            'process.stderr.write = function (...args) {',
            '  const res = origWrite(...args);',
            '  if (!acked) {',
            '    acked = true;',
            '    writeFileSync(ackFile, String(process.stderr.writableLength));',
            '  }',
            '  return res;',
            '};',
          ].join('\n'),
        );
        preloadArgs.push('--import', pathToFileURL(ackPreloadPath).href);
      }

      const pipe = openFullPipe(`stderr-${tag}`);
      const startAt = Date.now();
      const child = spawn(
        process.execPath,
        [
          ...preloadArgs,
          hostCliPath,
          'start',
          '--data',
          join(root, `stderr-data-${tag}`),
          '--domain',
          'example.test',
          '--listen',
          String(occupiedPort),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', 'pipe', pipe.writeFd],
        },
      );
      pipe.closeWrite();
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });

      let drainInterval: ReturnType<typeof setInterval> | undefined;
      let drainStopped = false;
      onTestFinished(() => {
        drainStopped = true;
        if (drainInterval !== undefined) clearInterval(drainInterval);
      });

      if (drainAfterWriteAck) {
        void vi
          .waitFor(() => expect(existsSync(writeAckFile)).toBe(true), { timeout: 15_000 })
          .then(
            () => {
              if (drainStopped) return;
              pipe.drainAll();
              drainInterval = setInterval(() => {
                pipe.drainAll();
              }, 15);
            },
            () => undefined,
          );
      }

      const exitResult = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`Full-stderr CLI (${tag}) stayed alive`)),
          15_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
      });
      const elapsedMs = Date.now() - startAt;
      drainStopped = true;
      if (drainInterval !== undefined) clearInterval(drainInterval);
      if (drainAfterWriteAck) {
        expect(existsSync(writeAckFile)).toBe(true);
        expect(Number(readFileSync(writeAckFile, 'utf8'))).toBeGreaterThan(0);
      }
      const drainedStderr = drainAfterWriteAck ? pipe.drainAll() : '';
      pipe.closeRead();
      await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));

      return {
        code: exitResult.code,
        signal: exitResult.signal,
        elapsedMs,
        stdout,
        drainedStderr,
      };
    };

    const unreadStderr = await runFullStderrCase('unread', false);
    expect({ code: unreadStderr.code, signal: unreadStderr.signal }).toEqual({ code: 1, signal: null });
    expect(unreadStderr.stdout).toBe('');
    expect(unreadStderr.elapsedMs).toBeGreaterThanOrEqual(1_500);
    expect(unreadStderr.elapsedMs).toBeLessThan(10_000);

    const drainedStderr = await runFullStderrCase('drained', true);
    expect({ code: drainedStderr.code, signal: drainedStderr.signal }).toEqual({ code: 1, signal: null });
    expect(drainedStderr.stdout).toBe('');
    expect(drainedStderr.drainedStderr).toMatch(/^[^\n]*EADDRINUSE[^\n]*\n$/);
    expect(drainedStderr.elapsedMs).toBeLessThan(8_000);
  });

  it('catches Node internal child.stdin.destroy and child.stdout.destroy throws on home stop via C1 with one plain line, no stack, bounded exit, and no surviving home', async () => {
    const root = makeTempDir();
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'child-pipe-destroy-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const preloadPath = join(root, 'inject-child-pipe-destroy.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { ChildProcess } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "import { Server as NetServer } from 'node:net';",
        'const targetPipe = process.env.TARGET_CHILD_PIPE;',
        'const frontDoorPortFile = process.env.FRONT_DOOR_PORT_FILE;',
        'const origListen = NetServer.prototype.listen;',
        'NetServer.prototype.listen = function (...args) {',
        '  if (args[0] === 0) {',
        "    this.once('listening', () => {",
        '      const addr = this.address();',
        "      if (addr && typeof addr === 'object' && frontDoorPortFile) {",
        '        writeFileSync(frontDoorPortFile, String(addr.port));',
        '      }',
        '    });',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        'const origKill = ChildProcess.prototype.kill;',
        'ChildProcess.prototype.kill = function (signal) {',
        "  if ((signal === 'SIGTERM' || signal === undefined) && this.stdin && this.stdout) {",
        "    const stream = targetPipe === 'stdin' ? this.stdin : this.stdout;",
        '    stream.destroy = () => {',
        '      throw new Error(`injected ${targetPipe} destroy boom`);',
        '    };',
        '  }',
        '  return origKill.call(this, signal);',
        '};',
      ].join('\n'),
    );

    for (const targetPipe of ['stdin', 'stdout'] as const) {
      const dataDir = join(root, `data-${targetPipe}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const seededHome = 'k7m2q9xw4d';
      const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
      try {
        directory.invite('owner@example.test', 1_000);
        directory.admit(
          {
            issuer: 'https://accounts.example.test',
            subject: `sub-pipe-${targetPipe}`,
            email: 'owner@example.test',
          },
          1_000,
        );
      } finally {
        directory.close();
      }

      const range = await reserveFreePortRange(3);
      const listenPort = range.first;
      const portFirst = range.first + 1;
      const frontDoorPortFile = join(root, `front-door-${targetPipe}.port`);
      const homeDataDir = join(dataDir, 'homes', seededHome);

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(portFirst),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: root,
            TARGET_CHILD_PIPE: targetPipe,
            FRONT_DOOR_PORT_FILE: frontDoorPortFile,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const trackedHomePids = new Set<number>();
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
        killConfirmedHomePids(trackedHomePids, homeDataDir);
      });

      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      await new Promise<void>((resolveRunning, rejectRunning) => {
        const timer = setTimeout(
          () => rejectRunning(new Error(`CLI (${targetPipe}) did not announce running`)),
          15_000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('Flightdeck host is running.\n')) {
            clearTimeout(timer);
            resolveRunning();
          }
        });
      });

      let homePid = 0;
      await vi.waitFor(
        async () => {
          const pids = findHomePids(homeDataDir);
          expect(pids.length).toBe(1);
          homePid = pids[0]!;
          trackedHomePids.add(homePid);
          const reply = await rawHttp10Get(listenPort, '/healthz', `${seededHome}.example.test`);
          expect(reply.statusLine).toContain('200');
        },
        { timeout: 15_000 },
      );
      const frontDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
      expect(frontDoorPort).toBeGreaterThan(0);

      const stopStartedAt = Date.now();
      const exitOutcome = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`CLI (${targetPipe}) exceeded watchdog bound`)),
          stopWatchdogMs(),
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        child.kill('SIGTERM');
      });
      const elapsedMs = Date.now() - stopStartedAt;

      expect(exitOutcome).toEqual({ code: 1, signal: null });
      expect(stderr).toBe(
        `Flightdeck host stopped after an unexpected error: injected ${targetPipe} destroy boom\n`,
      );
      expect(stderr).not.toMatch(/^ {4}at /m);
      expect(elapsedMs).toBeLessThan(stopWatchdogMs());

      await vi.waitFor(
        () => {
          expect(isPidAlive(homePid)).toBe(false);
          expect(findHomePids(homeDataDir)).toEqual([]);
        },
        { timeout: 10_000 },
      );
      await expectPortRefused(listenPort);
      await expectPortRefused(frontDoorPort);
      await expectPortRefused(portFirst);
      await expectPortRefused(portFirst + 1);
    }
  });

  it('bounds frontDoor.stop({ timeoutMs }) directly when an active handler is held and sets process.exitCode before the C3 flush wait completes', async () => {
    const root = makeTempDir();
    const dir = openDirectory(join(root, 'direct-front-door.sqlite'));
    onTestFinished(() => {
      try {
        dir.close();
      } catch {
        void 0;
      }
    });

    let releaseHeldAuth!: () => void;
    const heldAuthPromise = new Promise<string>((resolveHeld) => {
      releaseHeldAuth = () => resolveHeld('https://accounts.example.test/authorize?state=1');
    });
    let enteredAuth = false;
    seamHooks.onOidcClient = (client) => ({
      ...client,
      authorizationUrl: async () => {
        enteredAuth = true;
        return await heldAuthPromise;
      },
    });
    onTestFinished(() => {
      releaseHeldAuth();
      delete seamHooks.onOidcClient;
    });

    const door = createFrontDoor({
      origin: 'https://app.example.test',
      domain: 'example.test',
      issuer: 'https://accounts.example.test',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      directory: dir,
      seal: () => 'sealed-ticket',
    });

    const inFlightResponse = door.handle(new Request('https://app.example.test/sign-in'));
    await vi.waitFor(() => expect(enteredAuth).toBe(true), { timeout: 5_000 });

    let stopCaught: unknown;
    const stopOutcome = await Promise.race([
      door.stop({ timeoutMs: 40 }).then(
        () => 'resolved' as const,
        (cause: unknown) => {
          stopCaught = cause;
          return 'rejected' as const;
        },
      ),
      new Promise<'hung'>((resolveHung) => {
        const timer = setTimeout(() => resolveHung('hung'), 4_000);
        timer.unref?.();
      }),
    ]);

    expect(stopOutcome).toBe('rejected');
    expect(stopCaught).toBeInstanceOf(Error);
    expect((stopCaught as Error).message).toBe('Front door stop timed out after 40ms.');

    releaseHeldAuth();
    const settledResponse = await inFlightResponse;
    expect(settledResponse.status).toBe(503);
    await expect(door.stop({ timeoutMs: 40 })).resolves.toBeUndefined();
    delete seamHooks.onOidcClient;
    dir.close();

    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'exit-code-check-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    for (const mode of ['failed-stop', 'fatal-error'] as const) {
      const range = await reserveFreePortRange(3);
      const listenPort = range.first;
      const queuedFile = join(root, `queued-${mode}.flag`);
      const observedCodeFile = join(root, `exit-code-${mode}.txt`);
      const preloadPath = join(root, `probe-exit-code-${mode}.mjs`);

      writeFileSync(
        preloadPath,
        [
          "import { writeFileSync } from 'node:fs';",
          "import { Server as NetServer } from 'node:net';",
          'const routerPort = Number(process.env.ROUTER_LISTEN_PORT);',
          'const mode = process.env.EXIT_PROBE_MODE;',
          'const queuedFile = process.env.QUEUED_FLAG_FILE;',
          'const observedCodeFile = process.env.OBSERVED_CODE_FILE;',
          'const origWrite = process.stderr.write.bind(process.stderr);',
          'let corked = false;',
          'process.stderr.write = function (chunk, ...rest) {',
          '  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");',
          '  if (!corked && (text.startsWith("Failed to stop Flightdeck host") || text.startsWith("Flightdeck host stopped after an unexpected error:"))) {',
          '    corked = true;',
          '    process.stderr.cork();',
          '    const ok = origWrite(chunk, ...rest);',
          '    setImmediate(() => {',
          "      writeFileSync(queuedFile, '1');",
          '    });',
          '    return ok;',
          '  }',
          '  return origWrite(chunk, ...rest);',
          '};',
          "process.on('SIGUSR1', () => {",
          '  writeFileSync(observedCodeFile, String(process.exitCode));',
          '  if (corked) {',
          '    process.stderr.uncork();',
          '  }',
          '});',
          'const origListen = NetServer.prototype.listen;',
          'const origClose = NetServer.prototype.close;',
          'let routerServer;',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === routerPort) {',
          '    routerServer = this;',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
          'NetServer.prototype.close = function (cb) {',
          '  if (this === routerServer) {',
          "    if (mode === 'failed-stop') {",
          '      return origClose.call(this, (err) => {',
          "        cb?.(err ?? new Error('router close failed after handle closed'));",
          '      });',
          '    }',
          '    setImmediate(() => {',
          "      throw new Error('fatal during close probe');",
          '    });',
          '  }',
          '  return origClose.call(this, cb);',
          '};',
        ].join('\n'),
      );

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          join(root, `cli-${mode}`),
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: root,
            ROUTER_LISTEN_PORT: String(listenPort),
            EXIT_PROBE_MODE: mode,
            QUEUED_FLAG_FILE: queuedFile,
            OBSERVED_CODE_FILE: observedCodeFile,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      await new Promise<void>((resolveRunning, rejectRunning) => {
        const timer = setTimeout(
          () => rejectRunning(new Error(`Exit-code probe CLI (${mode}) did not start`)),
          15_000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('Flightdeck host is running.\n')) {
            clearTimeout(timer);
            resolveRunning();
          }
        });
      });

      const exitPromise = new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`Exit-code probe CLI (${mode}) stayed alive`)),
          15_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
      });

      child.kill('SIGTERM');
      await vi.waitFor(() => expect(existsSync(queuedFile)).toBe(true), { timeout: 10_000 });
      child.kill('SIGUSR1');
      const exitOutcome = await exitPromise;

      expect(readFileSync(observedCodeFile, 'utf8')).toBe('1');
      expect(exitOutcome).toEqual({ code: 1, signal: null });
      expect(stderr).toBe(
        mode === 'failed-stop'
          ? 'Failed to stop Flightdeck host cleanly.\n'
          : 'Flightdeck host stopped after an unexpected error: fatal during close probe\n',
      );
    }
  });

  it('rejects concurrent and repeated closeRouter calls when close reports ERR_SERVER_NOT_RUNNING while the listener is still open', async () => {
    const router = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => router.listen(0, '127.0.0.1', resolveListen));
    const port = (router.address() as AddressInfo).port;
    const realClose = router.close.bind(router);
    onTestFinished(async () => {
      if (router.listening) {
        await new Promise<void>((resolveRealClose) => realClose(() => resolveRealClose()));
      }
    });

    let closeCalls = 0;
    router.close = (cb?: (err?: Error) => void) => {
      closeCalls += 1;
      const err: NodeJS.ErrnoException = new Error('Server is not running.');
      err.code = 'ERR_SERVER_NOT_RUNNING';
      queueMicrotask(() => cb?.(err));
      return router;
    };

    const [firstResult, secondResult] = await Promise.allSettled([
      closeRouter(router, { timeoutMs: 500 }),
      closeRouter(router, { timeoutMs: 500 }),
    ]);

    expect(closeCalls).toBe(1);
    expect(router.listening).toBe(true);
    const probe = tcpConnect({ port, host: '127.0.0.1' });
    probe.on('error', () => undefined);
    await new Promise<void>((resolveConn, rejectConn) => {
      probe.once('connect', () => resolveConn());
      probe.once('error', rejectConn);
    });
    probe.destroy();

    expect(firstResult.status).toBe('rejected');
    expect(secondResult.status).toBe('rejected');
    if (firstResult.status === 'rejected') {
      expect((firstResult.reason as NodeJS.ErrnoException).code).toBe('ERR_SERVER_NOT_RUNNING');
    }
    if (secondResult.status === 'rejected') {
      expect((secondResult.reason as NodeJS.ErrnoException).code).toBe('ERR_SERVER_NOT_RUNNING');
    }
    await expect(closeRouter(router, { timeoutMs: 500 })).rejects.toThrow('Server is not running.');

    await new Promise<void>((resolveRealClose) => realClose(() => resolveRealClose()));
    await expectPortRefused(port);
  });

  it('rejects concurrent and repeated closeRouter calls when close callback succeeds without error while the listener is still open', async () => {
    const router = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
    });
    await new Promise<void>((resolveListen) => router.listen(0, '127.0.0.1', resolveListen));
    const port = (router.address() as AddressInfo).port;
    const realClose = router.close.bind(router);
    onTestFinished(async () => {
      if (router.listening) {
        await new Promise<void>((resolveRealClose) => realClose(() => resolveRealClose()));
      }
    });

    let closeCalls = 0;
    router.close = (cb?: (err?: Error) => void) => {
      closeCalls += 1;
      queueMicrotask(() => cb?.());
      return router;
    };

    const [firstResult, secondResult] = await Promise.allSettled([
      closeRouter(router, { timeoutMs: 500 }),
      closeRouter(router, { timeoutMs: 500 }),
    ]);

    expect(closeCalls).toBe(1);
    expect(router.listening).toBe(true);
    const probe = tcpConnect({ port, host: '127.0.0.1' });
    probe.on('error', () => undefined);
    await new Promise<void>((resolveConn, rejectConn) => {
      probe.once('connect', () => resolveConn());
      probe.once('error', rejectConn);
    });
    probe.destroy();

    expect(firstResult.status).toBe('rejected');
    expect(secondResult.status).toBe('rejected');
    await expect(closeRouter(router, { timeoutMs: 500 })).rejects.toThrow(/listening|active/i);

    await new Promise<void>((resolveRealClose) => realClose(() => resolveRealClose()));
    await expectPortRefused(port);
  });

  it('falls back to process.kill when ChildProcess.kill throws or returns false on a SIGSTOPped child and reaps unreaped children as a last resort before non-zero CLI start exit', async () => {
    const root = makeTempDir();
    const launcherScript = join(root, 'sigstop-child.mjs');
    writeFileSync(
      launcherScript,
      ["process.stdout.write('Flightdeck is running.\\n');", 'setInterval(() => {}, 1000);'].join('\n'),
    );

    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );

    for (const mode of ['throws', 'returns-false'] as const) {
      const directLauncher = nodeLauncher({
        cli: launcherScript,
        command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
        graceMs: 60,
        postKillTimeoutMs: 250,
      });

      const launched = directLauncher({
        name: `home-${mode}`,
        dataDir: join(root, `dir-${mode}`),
        origin: `https://${mode}.example.test`,
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { wall: 29_100, dashboard: 29_101 },
      });
      await launched.ready;

      const pidRaw = execFileSync('pgrep', ['-f', '--', launcherScript], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((line) => Number(line.trim()))
        .find((pid) => pid > 0 && pid !== process.pid);
      expect(pidRaw).toBeDefined();
      const targetPid = pidRaw!;

      const killSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
        this: ChildProcess,
        signal?: NodeJS.Signals | number,
      ) {
        if (this.pid === targetPid) {
          if (mode === 'throws') {
            throw new Error(`child-kill-threw-${String(signal)}`);
          }
          return false;
        }
        return origChildKill.call(this, signal);
      });
      onTestFinished(() => {
        killSpy.mockRestore();
        if (isConfirmedFixturePid(targetPid, launcherScript)) {
          try {
            process.kill(targetPid, 'SIGKILL');
          } catch {
            void 0;
          }
        }
      });

      process.kill(targetPid, 'SIGSTOP');

      if (mode === 'throws') {
        await expect(launched.stop()).rejects.toThrow('child-kill-threw-SIGTERM');
      } else {
        await expect(launched.stop()).resolves.toBeUndefined();
      }
      await launched.exited;
      await vi.waitFor(() => expect(isPidAlive(targetPid)).toBe(false), { timeout: 5_000 });
      killSpy.mockRestore();
    }

    const cliRange = await reserveFreePortRange(3);
    const listenPort = cliRange.first;
    const wallPort = cliRange.first + 1;
    const dashPort = cliRange.first + 2;
    const dataDir = join(root, 'last-resort-cli-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const secretFile = join(root, 'last-resort-secret.txt');
    writeFileSync(secretFile, 'last-resort-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const seededHome = 'k7m2q9xw4d';
    const seedDir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      seedDir.invite('owner@example.test', 1_000);
      seedDir.admit(
        {
          issuer: 'https://accounts.example.test',
          subject: 'sub-last-resort',
          email: 'owner@example.test',
        },
        1_000,
      );
    } finally {
      seedDir.close();
    }
    const homeDataDir = join(dataDir, 'homes', seededHome);
    const blockLauncherKillFlag = join(root, 'block-launcher-kill.flag');
    const preloadPath = join(root, 'last-resort-preload.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { ChildProcess } from 'node:child_process';",
        "import { existsSync } from 'node:fs';",
        `const flagFile = ${JSON.stringify(blockLauncherKillFlag)};`,
        'const origProcessKill = process.kill.bind(process);',
        'let childPid;',
        'const origSpawn = ChildProcess.prototype.spawn;',
        'ChildProcess.prototype.spawn = function (...args) {',
        '  const res = origSpawn.apply(this, args);',
        '  childPid = this.pid;',
        '  return res;',
        '};',
        'ChildProcess.prototype.kill = function () {',
        '  if (existsSync(flagFile)) {',
        "    throw new Error('blocked-child-kill');",
        '  }',
        '  return true;',
        '};',
        'process.kill = function (pid, signal) {',
        '  if (existsSync(flagFile) && pid === childPid) {',
        '    const stack = new Error().stack ?? "";',
        "    if (!stack.includes('killUnreapedChildren')) {",
        "      throw new Error('blocked-launcher-fallback-kill');",
        '    }',
        '  }',
        '  return origProcessKill(pid, signal);',
        '};',
      ].join('\n'),
    );

    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        hostCliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(wallPort),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const trackedHomePids = new Set<number>();
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
      killConfirmedHomePids(trackedHomePids, homeDataDir);
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    await vi.waitFor(() => expect(stdout).toContain('Flightdeck host is running.\n'), { timeout: 15_000 });
    await vi.waitFor(
      async () => {
        const pids = findHomePids(homeDataDir);
        expect(pids.length).toBe(1);
        trackedHomePids.add(pids[0]!);
        const reply = await rawHttp10Get(listenPort, '/healthz', `${seededHome}.example.test`);
        expect(reply.statusLine).toContain('200');
      },
      { timeout: 20_000 },
    );
    const homePid = [...trackedHomePids][0]!;

    process.kill(homePid, 'SIGSTOP');
    writeFileSync(blockLauncherKillFlag, '1');

    const exitOutcome = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveClose, rejectClose) => {
      const timer = setTimeout(
        () => rejectClose(new Error('Last-resort CLI hung')),
        stopWatchdogMs() + 5_000,
      );
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolveClose({ code, signal });
      });
      child.kill('SIGTERM');
    });

    expect(exitOutcome).toEqual({ code: 1, signal: null });
    expect(stderr).toBe('Failed to stop Flightdeck host cleanly.\n');
    await vi.waitFor(
      () => {
        expect(isPidAlive(homePid)).toBe(false);
        expect(findHomePids(homeDataDir)).toEqual([]);
      },
      { timeout: 5_000 },
    );
    await expectPortRefused(listenPort);
    await expectPortRefused(wallPort);
    await expectPortRefused(dashPort);
  });

  it('reports pending-bind abort timeout and late-bind close failures across before-deadline and after-deadline completion for both listeners and bounds custom launcher stop in supervisor.close', async () => {
    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    });

    const root = makeTempDir();
    const origListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;
    const origClose: (this: NetServer, cb?: (err?: Error) => void) => NetServer = Reflect.get(
      NetServer.prototype,
      'close',
    );

    for (const listenerKind of ['frontDoor', 'router'] as const) {
      for (const side of ['before-deadline', 'after-deadline'] as const) {
        for (const closeMode of ['works', 'throws', 'callback-error', 'never-reports'] as const) {
          const label = `${listenerKind}/${side}/${closeMode}`;
          const range = await reserveFreePortRange(4);
          const doorPort = range.first;
          const routerPort = range.first + 1;
          const homeRange = { first: range.first + 2, count: 2 };
          const targetPort = listenerKind === 'frontDoor' ? doorPort : routerPort;
          const controller = new AbortController();
          const touchedServers: NetServer[] = [];
          let releaseHeldBind: (() => void) | undefined;
          let markCloseCalled!: () => void;
          const closeCalledPromise = new Promise<void>((resolveCloseCalled) => {
            markCloseCalled = resolveCloseCalled;
          });

          const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
            this: NetServer,
            ...args: unknown[]
          ) {
            touchedServers.push(this);
            if (args[0] === targetPort) {
              const targetServer = touchedServers.at(-1)!;
              targetServer.close = (cb?: (err?: Error) => void) => {
                markCloseCalled();
                if (closeMode === 'works') {
                  return origClose.call(targetServer, cb);
                }
                if (closeMode === 'throws') {
                  throw new Error(`${label}-close-throw`);
                }
                if (closeMode === 'callback-error') {
                  queueMicrotask(() => cb?.(new Error(`${label}-close-cb-err`)));
                  return targetServer;
                }
                return targetServer;
              };
              if (side === 'before-deadline') {
                controller.signal.addEventListener(
                  'abort',
                  () => {
                    setImmediate(() => {
                      origListen.apply(targetServer, args);
                    });
                  },
                  { once: true },
                );
                queueMicrotask(() => {
                  controller.abort();
                });
              } else {
                releaseHeldBind = () => {
                  origListen.apply(targetServer, args);
                };
                queueMicrotask(() => {
                  controller.abort();
                });
              }
              return targetServer;
            }
            return origListen.apply(this, args);
          });
          onTestFinished(async () => {
            listenSpy.mockRestore();
            for (const srv of touchedServers) {
              if (srv.listening) {
                await new Promise<void>((resolveClose) => origClose.call(srv, () => resolveClose()));
              }
            }
          });

          const closeTimeoutMs = side === 'before-deadline' ? 250 : 65;
          let caught: unknown;
          try {
            await startHost({
              dataDir: join(root, `f2-${listenerKind}-${side}-${closeMode}`),
              domain: 'example.test',
              frontDoorPort: doorPort,
              listen: routerPort,
              ports: homeRange,
              closeTimeoutMs,
              signal: controller.signal,
              oidc: {
                issuer: 'https://accounts.example.test',
                clientId: 'client-1',
                clientSecret: 'secret-1',
              },
            });
            expect.unreachable(`Expected startHost (${label}) to reject`);
          } catch (cause) {
            caught = cause;
          }

          listenSpy.mockRestore();

          if (side === 'before-deadline' && closeMode === 'works') {
            expect(caught, label).toBeInstanceOf(Error);
            expect((caught as Error).name, label).toBe('AbortError');
            expect(hasHostCleanupFailed(caught), label).toBe(false);
            await expectPortRefused(targetPort);
          } else if (side === 'before-deadline') {
            expect(hasHostCleanupFailed(caught), label).toBe(true);
            expect(caught, label).toBeInstanceOf(AggregateError);
          } else {
            expect(hasHostCleanupFailed(caught), label).toBe(true);
            expect(caught, label).toBeInstanceOf(AggregateError);
            const flatMessages = ((caught as AggregateError).errors as Error[]).map((err) => err.message);
            const expectedName = listenerKind === 'frontDoor' ? 'front door' : 'router';
            expect(
              flatMessages.some(
                (msg) => msg.toLowerCase().includes(expectedName) && msg.toLowerCase().includes('pending'),
              ),
              `${label}: ${flatMessages.join(' | ')}`,
            ).toBe(true);

            releaseHeldBind?.();
            await closeCalledPromise;
            if (closeMode === 'works') {
              await vi.waitFor(() => expectPortRefused(targetPort), { timeout: 5_000 });
            }
          }

          for (const srv of touchedServers) {
            if (srv.listening) {
              await new Promise<void>((resolveClose) => origClose.call(srv, () => resolveClose()));
            }
          }
          await expectPortRefused(doorPort);
          await expectPortRefused(routerPort);
        }
      }
    }

    const reportWhileCleaningRange = await reserveFreePortRange(4);
    const rwcDoorPort = reportWhileCleaningRange.first;
    const rwcRouterPort = reportWhileCleaningRange.first + 1;
    const rwcDataDir = join(root, 'f2-late-report-during-cleanup');
    mkdirSync(rwcDataDir, { recursive: true, mode: 0o700 });
    const rwcDir = openDirectory(join(rwcDataDir, 'directory.sqlite'), { draw: () => 'k7m2q9xw4d' });
    try {
      rwcDir.invite('owner@example.test', 1_000);
      rwcDir.admit(
        {
          issuer: 'https://accounts.example.test',
          subject: 'sub-rwc',
          email: 'owner@example.test',
        },
        1_000,
      );
    } finally {
      rwcDir.close();
    }

    let releaseRwcRouterBind: (() => void) | undefined;
    let releaseRwcSupervisorClose!: () => void;
    const rwcSupervisorGate = new Promise<void>((resolveGate) => {
      releaseRwcSupervisorClose = resolveGate;
    });
    const rwcTouched: NetServer[] = [];
    seamHooks.onSupervisor = (sup) => ({
      ...sup,
      async close(opts) {
        if (releaseRwcRouterBind !== undefined) {
          const release = releaseRwcRouterBind;
          releaseRwcRouterBind = undefined;
          release();
        }
        await rwcSupervisorGate;
        return sup.close(opts);
      },
    });
    const rwcController = new AbortController();
    const rwcListenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      rwcTouched.push(this);
      if (args[0] === rwcRouterPort) {
        const targetServer = rwcTouched.at(-1)!;
        targetServer.close = () => {
          queueMicrotask(() => releaseRwcSupervisorClose());
          throw new Error('late-router-close-boom-while-reporting');
        };
        releaseRwcRouterBind = () => {
          origListen.apply(targetServer, args);
        };
        queueMicrotask(() => {
          rwcController.abort();
        });
        return targetServer;
      }
      return origListen.apply(this, args);
    });
    onTestFinished(async () => {
      rwcListenSpy.mockRestore();
      delete seamHooks.onSupervisor;
      releaseRwcSupervisorClose();
      for (const srv of rwcTouched) {
        if (srv.listening) {
          await new Promise<void>((resolveClose) => origClose.call(srv, () => resolveClose()));
        }
      }
    });

    let rwcCaught: unknown;
    try {
      await startHost({
        dataDir: rwcDataDir,
        domain: 'example.test',
        frontDoorPort: rwcDoorPort,
        listen: rwcRouterPort,
        ports: { first: reportWhileCleaningRange.first + 2, count: 2 },
        closeTimeoutMs: 60,
        signal: rwcController.signal,
        oidc: {
          issuer: 'https://accounts.example.test',
          clientId: 'client-1',
          clientSecret: 'secret-1',
        },
      });
    } catch (cause) {
      rwcCaught = cause;
    }
    rwcListenSpy.mockRestore();
    delete seamHooks.onSupervisor;
    for (const srv of rwcTouched) {
      if (srv.listening) {
        await new Promise<void>((resolveClose) => origClose.call(srv, () => resolveClose()));
      }
    }

    expect(hasHostCleanupFailed(rwcCaught)).toBe(true);
    expect(rwcCaught).toBeInstanceOf(AggregateError);
    const rwcMessages = ((rwcCaught as AggregateError).errors as Error[]).map((err) => err.message);
    expect(rwcMessages.some((msg) => msg.toLowerCase().includes('router') && msg.includes('pending'))).toBe(
      true,
    );
    expect(rwcMessages).toContain('late-router-close-boom-while-reporting');

    let resolveCustomExited: (() => void) | undefined;
    let resolveCustomStop: (() => void) | undefined;
    const customSup = createSupervisor({
      root: join(root, 'custom-hung-sup'),
      domain: 'example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { first: 29_400, count: 2 },
      probe: async () => true,
      launcher: () => ({
        ready: Promise.resolve(),
        exited: new Promise<void>((resolve) => {
          resolveCustomExited = resolve;
        }),
        stop: () =>
          new Promise<void>((resolve) => {
            resolveCustomStop = resolve;
          }),
      }),
    });
    onTestFinished(() => {
      resolveCustomExited?.();
      resolveCustomStop?.();
    });
    customSup.start('alpha');
    const firstCustomStart = Date.now();
    await expect(customSup.close({ timeoutMs: 40 })).rejects.toThrow(/timed out/i);
    expect(Date.now() - firstCustomStart).toBeLessThan(1_000);
    const secondCustomStart = Date.now();
    await expect(customSup.close({ timeoutMs: 40 })).rejects.toThrow(/timed out/i);
    expect(Date.now() - secondCustomStart).toBeLessThan(1_000);
    resolveCustomExited?.();
    await Promise.resolve();
    const thirdCustomStart = Date.now();
    await expect(customSup.close({ timeoutMs: 40 })).rejects.toThrow(/timed out/i);
    expect(Date.now() - thirdCustomStart).toBeLessThan(1_000);
    resolveCustomStop?.();
    await Promise.resolve();
    await expect(customSup.close({ timeoutMs: 40 })).resolves.toBeUndefined();

    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('never sends fallback or sweep SIGKILL to a child whose exitCode or signalCode is already recorded after stdin.destroy or prepended exit throws', async () => {
    const root = makeTempDir();
    const childScript = join(root, 'reaped-pid-child.mjs');
    writeFileSync(
      childScript,
      [
        "process.on('SIGTERM', () => process.exit(0));",
        "process.stdout.write('Flightdeck is running.\\n');",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const origChildSpawn = Reflect.get(ChildProcess.prototype, 'spawn') as (
      this: ChildProcess,
      ...args: unknown[]
    ) => unknown;
    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    const origProcessKill = process.kill.bind(process);

    for (const faultMode of [
      'stdin-destroy-throw',
      'prepended-exit-throw',
      'prepended-exit-throw-signal',
    ] as const) {
      const modeScript = join(root, `exit-throw-child-${faultMode}.mjs`);
      writeFileSync(
        modeScript,
        faultMode === 'prepended-exit-throw-signal'
          ? ["process.stdout.write('Flightdeck is running.\\n');", 'setInterval(() => {}, 1000);'].join('\n')
          : [
              "process.on('SIGTERM', () => process.exit(0));",
              "process.stdout.write('Flightdeck is running.\\n');",
              'setInterval(() => {}, 1000);',
            ].join('\n'),
      );
      const caughtUncaught: Error[] = [];
      const onUncaught = (err: Error) => {
        if (
          err instanceof Error &&
          (err.message === 'unit-f1-stdin-destroy-boom' || err.message === 'unit-f1-prepended-exit-boom')
        ) {
          caughtUncaught.push(err);
          return;
        }
        throw err;
      };
      process.on('uncaughtException', onUncaught);

      const spawnedChildren: ChildProcess[] = [];
      const recordedStaleKills: Array<{
        readonly api: string;
        readonly signal: NodeJS.Signals | number | undefined;
        readonly alive: boolean;
        readonly exit: number | null;
        readonly sig: NodeJS.Signals | null;
      }> = [];
      let initialSignalSent = false;

      const wrappedSpawn = function (this: ChildProcess, ...args: unknown[]) {
        const res = origChildSpawn.apply(this, args);
        const cmdArgs = (args[0] as { args?: string[] } | undefined)?.args ?? [];
        if (cmdArgs.includes(modeScript)) {
          spawnedChildren.push(this);
          if (faultMode === 'prepended-exit-throw' || faultMode === 'prepended-exit-throw-signal') {
            this.prependOnceListener('exit', () => {
              throw new Error('unit-f1-prepended-exit-boom');
            });
          }
        }
        return res;
      };
      Reflect.set(ChildProcess.prototype, 'spawn', wrappedSpawn);

      const recordIfStale = (
        api: string,
        activeChild: ChildProcess,
        pid: number,
        signal: NodeJS.Signals | number | undefined,
      ) => {
        let alive: boolean;
        try {
          origProcessKill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        if (initialSignalSent || !alive || activeChild.exitCode !== null || activeChild.signalCode !== null) {
          recordedStaleKills.push({
            api,
            signal,
            alive,
            exit: activeChild.exitCode,
            sig: activeChild.signalCode,
          });
        }
      };

      const childKillSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
        this: ChildProcess,
        signal?: NodeJS.Signals | number,
      ) {
        if (this === spawnedChildren[0]) {
          if (this.pid !== undefined && signal !== 0) {
            recordIfStale('child.kill', this, this.pid, signal);
          }
          if (signal === 'SIGTERM' || signal === undefined) {
            initialSignalSent = true;
            if (faultMode === 'stdin-destroy-throw' && this.stdin) {
              this.stdin.destroy = () => {
                throw new Error('unit-f1-stdin-destroy-boom');
              };
            }
          }
        }
        return origChildKill.call(this, signal);
      });

      const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(((
        pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        const activeChild = spawnedChildren[0];
        if (activeChild !== undefined && pid === activeChild.pid && signal !== 0) {
          recordIfStale('process.kill', activeChild, pid, signal);
        }
        return origProcessKill(pid, signal);
      }) as typeof process.kill);

      onTestFinished(() => {
        process.off('uncaughtException', onUncaught);
        Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
        childKillSpy.mockRestore();
        processKillSpy.mockRestore();
        const activeChild = spawnedChildren[0];
        if (activeChild?.pid !== undefined && isConfirmedFixturePid(activeChild.pid, modeScript)) {
          try {
            origProcessKill(activeChild.pid, 'SIGKILL');
          } catch {
            void 0;
          }
        }
      });

      const directLauncher = nodeLauncher({
        cli: modeScript,
        command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
        graceMs: 500,
        postKillTimeoutMs: 500,
      });

      const launched = directLauncher({
        name: `f1-${faultMode}`,
        dataDir: join(root, `dir-${faultMode}`),
        origin: 'https://alpha.example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { wall: 29_410, dashboard: 29_411 },
      });
      await launched.ready;
      expect(spawnedChildren[0]?.pid).toBeDefined();

      await Promise.allSettled([launched.stop()]);
      await vi.waitFor(() => expect(caughtUncaught.length).toBe(1), { timeout: 5_000 });
      if (faultMode === 'prepended-exit-throw-signal') {
        await vi.waitFor(
          () => {
            expect(spawnedChildren[0]!.exitCode).toBeNull();
            expect(spawnedChildren[0]!.signalCode).toBe('SIGTERM');
          },
          { timeout: 5_000 },
        );
      } else {
        await vi.waitFor(() => expect(spawnedChildren[0]!.exitCode).toBe(0), { timeout: 5_000 });
      }
      expect(hasUnconfirmedChildren(), faultMode).toBe(false);
      await killUnreapedChildren();

      process.off('uncaughtException', onUncaught);
      Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
      childKillSpy.mockRestore();
      processKillSpy.mockRestore();

      expect(recordedStaleKills, faultMode).toEqual([]);
    }
  });

  it('requires confirmed process exit before premature close settles exited or cancels escalation while preserving no-PID spawn failure', async () => {
    const root = makeTempDir();
    const childScript = join(root, 'premature-close-child.mjs');
    writeFileSync(
      childScript,
      ["process.stdout.write('Flightdeck is running.\\n');", 'setInterval(() => {}, 1000);'].join('\n'),
    );

    const origChildSpawn = Reflect.get(ChildProcess.prototype, 'spawn') as (
      this: ChildProcess,
      ...args: unknown[]
    ) => unknown;
    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    const spawnedChildren: ChildProcess[] = [];

    const wrappedSpawn = function (this: ChildProcess, ...args: unknown[]) {
      const res = origChildSpawn.apply(this, args);
      const cmdArgs = (args[0] as { args?: string[] } | undefined)?.args ?? [];
      if (cmdArgs.includes(childScript)) {
        spawnedChildren.push(this);
      }
      return res;
    };
    Reflect.set(ChildProcess.prototype, 'spawn', wrappedSpawn);

    const childKillSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
      signal?: NodeJS.Signals | number,
    ) {
      const res = origChildKill.call(this, signal);
      if (this === spawnedChildren[0] && (signal === 'SIGTERM' || signal === undefined)) {
        setImmediate(() => {
          this.emit('close', 0, null);
        });
      }
      return res;
    });

    onTestFinished(() => {
      Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
      childKillSpy.mockRestore();
      const activeChild = spawnedChildren[0];
      if (activeChild?.pid !== undefined && isConfirmedFixturePid(activeChild.pid, childScript)) {
        try {
          process.kill(activeChild.pid, 'SIGKILL');
        } catch {
          void 0;
        }
      }
    });

    const directLauncher = nodeLauncher({
      cli: childScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      graceMs: 80,
      postKillTimeoutMs: 250,
    });

    const launched = directLauncher({
      name: 'f2-premature-close',
      dataDir: join(root, 'dir-f2'),
      origin: 'https://alpha.example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { wall: 29_420, dashboard: 29_421 },
    });
    await launched.ready;
    const targetChild = spawnedChildren[0]!;
    const targetPid = targetChild.pid!;
    process.kill(targetPid, 'SIGSTOP');

    let exitedSettled = false;
    void launched.exited.then(() => {
      exitedSettled = true;
    });
    const stopPromise = launched.stop();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    await Promise.resolve();
    expect(exitedSettled).toBe(false);
    expect(hasUnconfirmedChildren()).toBe(true);

    await stopPromise;
    await launched.exited;
    expect(hasUnconfirmedChildren()).toBe(false);
    await vi.waitFor(() => expect(isPidAlive(targetPid)).toBe(false), { timeout: 5_000 });

    Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
    childKillSpy.mockRestore();

    const missingBinaryLauncher = nodeLauncher({
      cli: childScript,
      command: () => ({ file: join(root, 'does-not-exist-binary'), args: [] }),
      graceMs: 80,
      postKillTimeoutMs: 80,
    });
    const failedSpawn = missingBinaryLauncher({
      name: 'f2-no-pid',
      dataDir: join(root, 'dir-no-pid'),
      origin: 'https://nopid.example.test',
      frontDoor: 'https://app.example.test',
      ticketKey: 'ed25519-public-key',
      ports: { wall: 29_422, dashboard: 29_423 },
    });
    await expect(failedSpawn.exited).resolves.toBeUndefined();
    await expect(failedSpawn.stop()).resolves.toBeUndefined();
  });

  it('bounds custom launcher stop in supervisor.close when exited settles before a permanently pending stop and cancels deadline across both settlement orders', async () => {
    const root = makeTempDir();

    for (const exitTiming of ['immediate-in-stop', 'async-before-deadline'] as const) {
      let resolveExited!: () => void;
      let timerHandle: ReturnType<typeof setTimeout> | undefined;
      onTestFinished(() => {
        if (timerHandle !== undefined) clearTimeout(timerHandle);
      });
      const sup = createSupervisor({
        root: join(root, `f6-hung-${exitTiming}`),
        domain: 'example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { first: 29_430, count: 2 },
        probe: async () => true,
        launcher: () => ({
          ready: Promise.resolve(),
          exited: new Promise<void>((resolve) => {
            resolveExited = resolve;
          }),
          stop: () => {
            if (exitTiming === 'immediate-in-stop') {
              resolveExited();
            } else {
              timerHandle = setTimeout(() => {
                resolveExited();
              }, 10);
            }
            return new Promise<void>(() => undefined);
          },
        }),
      });
      sup.start('alpha');

      const outcome = await Promise.race([
        sup.close({ timeoutMs: 40 }).then(
          () => 'resolved' as const,
          (err: unknown) => err,
        ),
        new Promise<'hung'>((resolveHung) => {
          setTimeout(() => resolveHung('hung'), 300);
        }),
      ]);
      expect(outcome, exitTiming).toBeInstanceOf(Error);
      expect((outcome as Error).message, exitTiming).toMatch(
        /Child stop for home "alpha" timed out after 40ms/,
      );
    }

    for (const order of ['stop-then-exit', 'exit-then-stop'] as const) {
      let resolveExited!: () => void;
      let resolveStop!: () => void;
      let stopSettled = false;
      let exitedSettled = false;
      const sup = createSupervisor({
        root: join(root, `f6-order-${order}`),
        domain: 'example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: 'ed25519-public-key',
        ports: { first: 29_434, count: 2 },
        probe: async () => true,
        launcher: () => ({
          ready: Promise.resolve(),
          exited: new Promise<void>((resolve) => {
            resolveExited = () => {
              exitedSettled = true;
              resolve();
            };
          }),
          stop: () => {
            const p = new Promise<void>((resolve) => {
              resolveStop = () => {
                stopSettled = true;
                resolve();
              };
            });
            if (order === 'stop-then-exit') {
              resolveStop();
              setImmediate(() => resolveExited());
            } else {
              resolveExited();
              setImmediate(() => resolveStop());
            }
            return p;
          },
        }),
      });
      sup.start('beta');
      await expect(sup.close({ timeoutMs: 200 })).resolves.toBeUndefined();
      expect(stopSettled, order).toBe(true);
      expect(exitedSettled, order).toBe(true);
    }
  });

  it('normalizes throwing proxies, unreadable Errors, cyclic AggregateErrors, and throwing socket or server close state without escaping or stranding waiters', async () => {
    const throwingProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('prototype trap');
        },
        get() {
          throw new Error('get trap');
        },
        has() {
          throw new Error('has trap');
        },
        ownKeys() {
          throw new Error('ownKeys trap');
        },
      },
    );
    const throwableProxy = throwingProxy as unknown as Error;
    const errorProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          return Error.prototype;
        },
        get() {
          throw new Error('error-proto get trap');
        },
      },
    );
    const throwingError = new Error('hidden');
    Object.defineProperty(throwingError, 'message', {
      get() {
        throw new Error('message getter trap');
      },
    });
    Object.defineProperty(throwingError, 'name', {
      get() {
        throw new Error('name getter trap');
      },
    });
    const throwingAggregate = new AggregateError([], 'bad-aggregate');
    Object.defineProperty(throwingAggregate, 'errors', {
      get() {
        throw new Error('errors getter trap');
      },
    });
    const cyclicAggregate = new AggregateError([], 'cyclic-aggregate');
    (cyclicAggregate.errors as unknown[]).push(cyclicAggregate);
    const cycleA = new AggregateError([], 'cycle-a');
    const cycleB = new AggregateError([cycleA], 'cycle-b');
    (cycleA.errors as unknown[]).push(cycleB);
    const deepLeaf = new Error('deep-leaf');
    let deepChain: Error = deepLeaf;
    for (let depth = 0; depth < 10_000; depth += 1) {
      deepChain = new AggregateError([deepChain], `depth-${depth}`);
    }

    for (const cause of [throwingProxy, errorProtoProxy, throwingError]) {
      const normalized = toCloseError(cause);
      expect(normalized).toBeInstanceOf(Error);
      expect(normalized.message).toBe('Socket close threw an unreadable error.');
      expect(normalized.cause).toBe(cause);
    }

    for (const cause of [
      throwingProxy,
      errorProtoProxy,
      throwingError,
      throwingAggregate,
      cyclicAggregate,
      cycleA,
    ]) {
      const out: Error[] = [];
      flattenCloseErrors(cause, out);
      expect(out).toHaveLength(1);
      expect(out[0]).toBeInstanceOf(Error);
      expect(out[0]).not.toBeInstanceOf(AggregateError);
      expect(out[0]!.cause).toBe(cause);
    }

    const deepOut: Error[] = [];
    flattenCloseErrors(deepChain, deepOut);
    expect(deepOut).toEqual([deepLeaf]);

    const destroyTarget = {
      destroyed: false,
      destroy() {
        throw throwableProxy;
      },
    };
    const destroyErr = destroySocket(destroyTarget);
    expect(destroyErr).toBeInstanceOf(Error);
    expect(destroyErr!.cause).toBe(throwingProxy);
    expect(socketDestroyFailure(destroyTarget)).toBe(destroyErr);
    expect(socketCloseFailure(destroyTarget)).toBe(destroyErr);

    const endTarget = {
      destroyed: false,
      end() {
        throw throwableProxy;
      },
      destroy() {
        return undefined;
      },
    };
    const endErr = endSocket(endTarget);
    expect(endErr).toBeInstanceOf(Error);
    expect(endErr!.cause).toBe(throwingProxy);
    expect(socketCloseFailure(endTarget)).toBe(endErr);

    const destroyedGetterTarget = {
      get destroyed(): boolean {
        throw throwableProxy;
      },
      destroy() {
        return undefined;
      },
    };
    const getterErr = destroySocket(destroyedGetterTarget);
    expect(getterErr).toBeInstanceOf(Error);
    expect(getterErr!.cause).toBe(throwingProxy);
    expect(socketDestroyFailure(destroyedGetterTarget)).toBe(getterErr);

    const fakeServer = {
      listening: true,
      close(cb: (err?: Error) => void) {
        setImmediate(() => {
          cb(throwingProxy as unknown as Error);
        });
      },
    } as unknown as NetServer;
    const closeStart = Date.now();
    let closeOutcome: unknown;
    try {
      await closeServerWithDeadline({
        server: fakeServer,
        timeoutMs: 5_000,
        maxTimeoutMs: 10_000,
        invalidTimeoutMessage: 'invalid timeout',
        aggregateMessage: 'aggregate close error',
        drainBeforeServerClose: async () => undefined,
        formatTimeoutError: () => new Error('close timed out'),
      });
    } catch (cause) {
      closeOutcome = cause;
    }
    expect(Date.now() - closeStart).toBeLessThan(1_500);
    expect(closeOutcome).toBeInstanceOf(Error);
    expect((closeOutcome as Error).cause).toBe(throwingProxy);

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    onTestFinished(() => {
      process.off('uncaughtException', onUncaught);
    });

    const router = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
      headTimeoutMs: 2_000,
    });
    router.on('connection', (socket) => {
      socket.end = () => {
        throw throwableProxy;
      };
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      router.once('error', rejectListen);
      router.listen(0, '127.0.0.1', () => {
        router.off('error', rejectListen);
        resolveListen();
      });
    });
    const routerPort = (router.address() as AddressInfo).port;
    const reqSocket = tcpConnect(routerPort, '127.0.0.1');
    await new Promise<void>((resolveConnect) => reqSocket.once('connect', resolveConnect));
    reqSocket.write('GET / HTTP/1.1\r\nHost: missing.example.test\r\n\r\n');
    await new Promise<void>((resolveClose) => reqSocket.once('close', resolveClose));
    expect(uncaught).toEqual([]);
    let routerCloseErr: unknown;
    try {
      await closeRouter(router, { timeoutMs: 1_000 });
    } catch (cause) {
      routerCloseErr = cause;
    }
    expect(routerCloseErr).toBeInstanceOf(Error);
    expect((routerCloseErr as Error).cause).toBe(throwingProxy);

    const cyclicRouter = createRouter({
      domain: 'example.test',
      frontDoor: { name: 'app.example.test', port: 1 },
      lookup: () => ({ state: 'unknown' }),
      headTimeoutMs: 2_000,
    });
    cyclicRouter.on('connection', (socket) => {
      socket.end = () => {
        throw cyclicAggregate;
      };
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      cyclicRouter.once('error', rejectListen);
      cyclicRouter.listen(0, '127.0.0.1', () => {
        cyclicRouter.off('error', rejectListen);
        resolveListen();
      });
    });
    const cyclicPort = (cyclicRouter.address() as AddressInfo).port;
    const cyclicSocket = tcpConnect(cyclicPort, '127.0.0.1');
    await new Promise<void>((resolveConnect) => cyclicSocket.once('connect', resolveConnect));
    cyclicSocket.write('GET / HTTP/1.1\r\nHost: missing.example.test\r\n\r\n');
    await new Promise<void>((resolveClose) => cyclicSocket.once('close', resolveClose));
    expect(uncaught).toEqual([]);
    let cyclicCloseErr: unknown;
    try {
      await closeRouter(cyclicRouter, { timeoutMs: 1_000 });
    } catch (cause) {
      cyclicCloseErr = cause;
    }
    expect(cyclicCloseErr).toBeInstanceOf(Error);
    expect(cyclicCloseErr).not.toBeInstanceOf(AggregateError);
    expect((cyclicCloseErr as Error).cause).toBe(cyclicAggregate);
  });

  it('retains cyclic AggregateError failures from accepted socket end and listener close callback in the real CLI', async () => {
    const root = makeTempDir();
    for (const mode of ['socket-end', 'listener-close'] as const) {
      const range = await reserveFreePortRange(3);
      const listenPort = range.first;
      const wallPort = range.first + 1;
      const dashPort = range.first + 2;
      const dataDir = join(root, `cyclic-cli-${mode}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const secretFile = join(root, `cyclic-secret-${mode}.txt`);
      writeFileSync(secretFile, 'cyclic-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      const preloadPath = join(root, `cyclic-preload-${mode}.mjs`);
      writeFileSync(
        preloadPath,
        [
          "import { Server as NetServer } from 'node:net';",
          `const mode = ${JSON.stringify(mode)};`,
          `const targetPort = ${String(listenPort)};`,
          "const cyclic = new AggregateError([], 'cyclic-close');",
          'cyclic.errors.push(cyclic);',
          'const origListen = NetServer.prototype.listen;',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === targetPort) {',
          "    if (mode === 'socket-end') {",
          "      this.on('connection', (socket) => {",
          '        socket.end = () => { throw cyclic; };',
          '      });',
          '    } else {',
          '      const origClose = this.close.bind(this);',
          '      this.close = function (cb) {',
          '        return origClose(() => { cb?.(cyclic); });',
          '      };',
          '    }',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
        ].join('\n'),
      );

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(wallPort),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      await vi.waitFor(() => expect(stdout).toContain('Flightdeck host is running.\n'), { timeout: 15_000 });
      if (mode === 'socket-end') {
        const reqSocket = tcpConnect(listenPort, '127.0.0.1');
        await new Promise<void>((resolveConnect) => reqSocket.once('connect', resolveConnect));
        reqSocket.write('GET / HTTP/1.1\r\nHost: missing.example.test\r\n\r\n');
        await new Promise<void>((resolveClose) => reqSocket.once('close', resolveClose));
        expect(stderr, mode).toBe('');
      }

      const stopStartedAt = Date.now();
      const exitOutcome = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error(`cyclic CLI ${mode} hung`)), 10_000);
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        child.kill('SIGTERM');
      });

      expect(Date.now() - stopStartedAt, mode).toBeLessThan(5_000);
      expect(exitOutcome, mode).toEqual({ code: 1, signal: null });
      expect(stderr, mode).toBe('Failed to stop Flightdeck host cleanly.\n');
      await expectPortRefused(listenPort);
      await expectPortRefused(wallPort);
      await expectPortRefused(dashPort);
    }
  });

  it('contains throwing proxies from accepted socket end and listener close callback in the real CLI', async () => {
    const root = makeTempDir();
    for (const mode of ['socket-end', 'listener-close'] as const) {
      const range = await reserveFreePortRange(3);
      const listenPort = range.first;
      const wallPort = range.first + 1;
      const dashPort = range.first + 2;
      const dataDir = join(root, `proxy-cli-${mode}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const secretFile = join(root, `proxy-secret-${mode}.txt`);
      writeFileSync(secretFile, 'proxy-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      const preloadPath = join(root, `proxy-preload-${mode}.mjs`);
      writeFileSync(
        preloadPath,
        [
          "import { Server as NetServer } from 'node:net';",
          `const mode = ${JSON.stringify(mode)};`,
          `const targetPort = ${String(listenPort)};`,
          'const throwingProxy = new Proxy({}, {',
          "  getPrototypeOf() { throw new Error('prototype trap'); },",
          "  get() { throw new Error('get trap'); },",
          "  has() { throw new Error('has trap'); },",
          "  ownKeys() { throw new Error('ownKeys trap'); },",
          '});',
          'const origListen = NetServer.prototype.listen;',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === targetPort) {',
          "    if (mode === 'socket-end') {",
          "      this.on('connection', (socket) => {",
          '        socket.end = () => { throw throwingProxy; };',
          '      });',
          '    } else {',
          '      const origClose = this.close.bind(this);',
          '      this.close = function (cb) {',
          '        return origClose(() => { cb?.(throwingProxy); });',
          '      };',
          '    }',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
        ].join('\n'),
      );

      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(wallPort),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      await vi.waitFor(() => expect(stdout).toContain('Flightdeck host is running.\n'), { timeout: 15_000 });
      if (mode === 'socket-end') {
        const reqSocket = tcpConnect(listenPort, '127.0.0.1');
        await new Promise<void>((resolveConnect) => reqSocket.once('connect', resolveConnect));
        reqSocket.write('GET / HTTP/1.1\r\nHost: missing.example.test\r\n\r\n');
        await new Promise<void>((resolveClose) => reqSocket.once('close', resolveClose));
        expect(stderr, mode).toBe('');
      }

      const stopStartedAt = Date.now();
      const exitOutcome = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error(`proxy CLI ${mode} hung`)), 10_000);
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        child.kill('SIGTERM');
      });

      expect(Date.now() - stopStartedAt, mode).toBeLessThan(5_000);
      expect(exitOutcome, mode).toEqual({ code: 1, signal: null });
      expect(stderr, mode).toBe('Failed to stop Flightdeck host cleanly.\n');
      await expectPortRefused(listenPort);
      await expectPortRefused(wallPort);
      await expectPortRefused(dashPort);
    }
  });

  it('defers launcher stop signals and killUnreapedChildren past a simultaneous multi-child exit batch', async () => {
    const root = makeTempDir();
    for (const exitMode of ['normal', 'signal'] as const) {
      const childScript = join(root, `batch-child-${exitMode}.mjs`);
      const flagFile = join(root, `batch-exit-${exitMode}.flag`);
      writeFileSync(
        childScript,
        exitMode === 'normal'
          ? [
              "import { existsSync } from 'node:fs';",
              "process.stdout.write('Flightdeck is running.\\n');",
              `const timer = setInterval(() => { if (existsSync(${JSON.stringify(flagFile)})) { clearInterval(timer); process.exit(0); } }, 5);`,
            ].join('\n')
          : ["process.stdout.write('Flightdeck is running.\\n');", 'setInterval(() => {}, 1000);'].join('\n'),
      );

      const origChildSpawn = Reflect.get(ChildProcess.prototype, 'spawn') as (
        this: ChildProcess,
        ...args: unknown[]
      ) => unknown;
      const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
        ChildProcess.prototype,
        'kill',
      );
      const origProcessKill = process.kill.bind(process);

      const spawnedChildren: ChildProcess[] = [];
      const launchedHandles: Array<{ readonly stop: () => Promise<void>; readonly exited: Promise<void> }> =
        [];
      const staleSignals: Array<{
        readonly api: string;
        readonly pid: number;
        readonly signal: NodeJS.Signals | number | undefined;
        readonly exitCode: number | null;
        readonly signalCode: NodeJS.Signals | null;
      }> = [];
      const deferredTasks: Array<Promise<void>> = [];
      let triggered = false;
      let stallResolve!: () => void;
      const firstExitObserved = new Promise<void>((resolve) => {
        stallResolve = resolve;
      });

      const checkAndRecord = (
        api: string,
        target: ChildProcess | undefined,
        pid: number | undefined,
        signal: NodeJS.Signals | number | undefined,
      ): boolean => {
        if (pid === undefined || signal === 0) return false;
        const tracked = spawnedChildren.find((c) => c.pid === pid);
        if (tracked === undefined) return false;
        let alive = true;
        try {
          origProcessKill(pid, 0);
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === 'ESRCH') {
            alive = false;
          }
        }
        if (!alive) {
          staleSignals.push({
            api,
            pid,
            signal,
            exitCode: target?.exitCode ?? tracked.exitCode,
            signalCode: target?.signalCode ?? tracked.signalCode,
          });
          return true;
        }
        return false;
      };

      const wrappedSpawn = function (this: ChildProcess, ...args: unknown[]) {
        const res = origChildSpawn.apply(this, args);
        const cmdArgs = (args[0] as { args?: string[] } | undefined)?.args ?? [];
        if (cmdArgs.includes(childScript)) {
          spawnedChildren.push(this);
          this.prependOnceListener('exit', () => {
            if (triggered) return;
            triggered = true;
            deferredTasks.push(killUnreapedChildren());
            for (const handle of launchedHandles) {
              deferredTasks.push(handle.stop());
            }
            void Promise.resolve().then(() => {
              deferredTasks.push(killUnreapedChildren());
              stallResolve();
            });
          });
        }
        return res;
      };
      Reflect.set(ChildProcess.prototype, 'spawn', wrappedSpawn);

      const childKillSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
        this: ChildProcess,
        signal?: NodeJS.Signals | number,
      ) {
        if (checkAndRecord('child.kill', this, this.pid, signal)) {
          return true;
        }
        return origChildKill.call(this, signal);
      });
      const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(((
        pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        const target = spawnedChildren.find((c) => c.pid === pid);
        if (checkAndRecord('process.kill', target, pid, signal)) {
          return true;
        }
        return origProcessKill(pid, signal);
      }) as typeof process.kill);

      onTestFinished(() => {
        Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
        childKillSpy.mockRestore();
        processKillSpy.mockRestore();
        for (const child of spawnedChildren) {
          if (child.pid !== undefined && isConfirmedFixturePid(child.pid, childScript)) {
            try {
              origProcessKill(child.pid, 'SIGKILL');
            } catch {
              void 0;
            }
          }
        }
      });

      const directLauncher = nodeLauncher({
        cli: childScript,
        command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
        graceMs: 0,
        postKillTimeoutMs: 100,
      });

      for (let index = 0; index < 3; index += 1) {
        const handle = directLauncher({
          name: `batch-${exitMode}-${index}`,
          dataDir: join(root, `batch-dir-${exitMode}-${index}`),
          origin: `https://batch-${index}.example.test`,
          frontDoor: 'https://app.example.test',
          ticketKey: 'ed25519-public-key',
          ports: { wall: 29_450 + index * 2, dashboard: 29_451 + index * 2 },
        });
        launchedHandles.push(handle);
        await handle.ready;
      }

      if (exitMode === 'normal') {
        writeFileSync(flagFile, '1');
      } else {
        for (const child of spawnedChildren) {
          origProcessKill(child.pid!, 'SIGTERM');
        }
      }

      const stallUntil = Date.now() + 300;
      while (Date.now() < stallUntil) {
        void 0;
      }

      await firstExitObserved;
      await Promise.allSettled(deferredTasks);
      await Promise.all(launchedHandles.map((h) => h.exited));
      expect(hasUnconfirmedChildren(), exitMode).toBe(false);
      expect(staleSignals, exitMode).toEqual([]);

      Reflect.set(ChildProcess.prototype, 'spawn', origChildSpawn);
      childKillSpy.mockRestore();
      processKillSpy.mockRestore();
    }
  });

  it('sends no stale signals when two homes are reaped together during a JS stall and triggers unhandled rejection or SIGTERM in the first exit callback', async () => {
    const root = makeTempDir();
    for (const scenario of ['unhandled-rejection', 'sigterm'] as const) {
      const range = await reserveFreePortRange(5);
      const listenPort = range.first;
      const dataDir = join(root, `reap-cli-${scenario}`);
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const secretFile = join(root, `reap-secret-${scenario}.txt`);
      writeFileSync(secretFile, 'reap-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);

      const drawnNames = ['k7m2q9xw4a', 'k7m2q9xw4b'];
      let drawIndex = 0;
      const seedDir = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => drawnNames[drawIndex++]!,
      });
      try {
        seedDir.invite('alpha@example.test', 1_000);
        seedDir.admit(
          {
            issuer: 'https://accounts.example.test',
            subject: 'sub-alpha',
            email: 'alpha@example.test',
          },
          1_000,
        );
        seedDir.invite('beta@example.test', 1_000);
        seedDir.admit(
          {
            issuer: 'https://accounts.example.test',
            subject: 'sub-beta',
            email: 'beta@example.test',
          },
          1_000,
        );
      } finally {
        seedDir.close();
      }

      const staleLogPath = join(root, `reap-stale-${scenario}.jsonl`);
      const childPidsPath = join(root, `reap-pids-${scenario}.jsonl`);
      const triggerPath = join(root, `reap-trigger-${scenario}.flag`);
      const stalledPath = join(root, `reap-stalled-${scenario}.flag`);
      const releasePath = join(root, `reap-release-${scenario}.flag`);
      const gateResultPath = join(root, `reap-gate-${scenario}.txt`);
      const preloadPath = join(root, `reap-preload-${scenario}.mjs`);
      writeFileSync(
        preloadPath,
        [
          "import { ChildProcess } from 'node:child_process';",
          "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
          `const staleLog = ${JSON.stringify(staleLogPath)};`,
          `const pidsLog = ${JSON.stringify(childPidsPath)};`,
          `const triggerPath = ${JSON.stringify(triggerPath)};`,
          `const stalledPath = ${JSON.stringify(stalledPath)};`,
          `const releasePath = ${JSON.stringify(releasePath)};`,
          `const gateResultPath = ${JSON.stringify(gateResultPath)};`,
          `const scenario = ${JSON.stringify(scenario)};`,
          'const origSpawn = ChildProcess.prototype.spawn;',
          'const origChildKill = ChildProcess.prototype.kill;',
          'const origProcessKill = process.kill.bind(process);',
          'const tracked = new Set();',
          'let fired = false;',
          'function recordIfDead(api, target, pid, signal) {',
          '  if (pid === undefined || signal === 0 || !tracked.has(pid)) return false;',
          '  let alive = true;',
          '  try { origProcessKill(pid, 0); } catch (cause) { if (cause?.code === "ESRCH") alive = false; }',
          '  if (!alive) {',
          '    appendFileSync(staleLog, JSON.stringify({ api, pid, signal, exitCode: target?.exitCode ?? null, signalCode: target?.signalCode ?? null }) + "\\n");',
          '    return true;',
          '  }',
          '  return false;',
          '}',
          'ChildProcess.prototype.spawn = function (...args) {',
          '  const res = origSpawn.apply(this, args);',
          '  const pid = this.pid;',
          '  if (pid !== undefined) {',
          '    tracked.add(pid);',
          '    appendFileSync(pidsLog, String(pid) + "\\n");',
          "    this.prependOnceListener('exit', () => {",
          '      if (fired) return;',
          '      fired = true;',
          "      if (scenario === 'unhandled-rejection') {",
          "        void Promise.reject(new Error('batch-reap-rejection'));",
          '      } else {',
          "        process.emit('SIGTERM', 'SIGTERM');",
          '      }',
          '    });',
          '  }',
          '  return res;',
          '};',
          'ChildProcess.prototype.kill = function (signal) {',
          '  if (recordIfDead("child.kill", this, this.pid, signal)) return true;',
          '  return origChildKill.call(this, signal);',
          '};',
          'process.kill = function (pid, signal) {',
          '  if (recordIfDead("process.kill", undefined, pid, signal)) return true;',
          '  return origProcessKill(pid, signal);',
          '};',
          'const stallTimer = setInterval(() => {',
          '  if (!existsSync(triggerPath)) return;',
          '  clearInterval(stallTimer);',
          "  writeFileSync(stalledPath, '1');",
          '  const gateDeadline = Date.now() + 5_000;',
          '  while (!existsSync(releasePath) && Date.now() < gateDeadline) {}',
          '  const released = existsSync(releasePath);',
          "  writeFileSync(gateResultPath, released ? 'released' : 'expired');",
          '  if (released) {',
          '    const settleUntil = Date.now() + 250;',
          '    while (Date.now() < settleUntil) {}',
          '  }',
          '}, 5);',
          'stallTimer.unref();',
        ].join('\n'),
      );

      const homeDirs = drawnNames.map((name) => join(dataDir, 'homes', name));
      const child = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          hostCliPath,
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '4',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        }
        for (const homeDir of homeDirs) {
          const remaining = new Set(findHomePids(homeDir));
          killConfirmedHomePids(remaining, homeDir);
        }
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      await vi.waitFor(() => expect(stdout).toContain('Flightdeck host is running.\n'), { timeout: 15_000 });
      await vi.waitFor(
        async () => {
          for (const name of drawnNames) {
            const reply = await rawHttp10Get(listenPort, '/healthz', `${name}.example.test`);
            expect(reply.statusLine).toContain('200');
          }
          expect(existsSync(childPidsPath)).toBe(true);
          const pids = readFileSync(childPidsPath, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => Number(line));
          expect(pids.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 25_000 },
      );

      const homePids = homeDirs.flatMap((dir) => findHomePids(dir));
      expect(homePids).toHaveLength(2);
      writeFileSync(triggerPath, '1');
      await vi.waitFor(() => expect(existsSync(stalledPath)).toBe(true), { timeout: 5_000 });
      for (const pid of homePids) {
        process.kill(pid, 'SIGKILL');
      }
      writeFileSync(releasePath, '1');

      const exitOutcome = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(
          () => rejectClose(new Error(`simultaneous reap CLI ${scenario} hung`)),
          15_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
      });

      expect(existsSync(gateResultPath), scenario).toBe(true);
      expect(readFileSync(gateResultPath, 'utf8'), scenario).toBe('released');

      const staleLines = existsSync(staleLogPath)
        ? readFileSync(staleLogPath, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
        : [];
      expect(staleLines, scenario).toEqual([]);
      if (scenario === 'unhandled-rejection') {
        expect(exitOutcome, scenario).toEqual({ code: 1, signal: null });
        expect(stderr, scenario).toBe(
          'Flightdeck host stopped after an unexpected error: batch-reap-rejection\n',
        );
      } else {
        expect(exitOutcome, scenario).toEqual({ code: 0, signal: null });
        expect(stderr, scenario).toBe('');
      }
      for (let offset = 0; offset < 5; offset += 1) {
        await expectPortRefused(range.first + offset);
      }
    }
  });
});
