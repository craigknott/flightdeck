import { execFileSync, spawn } from 'node:child_process';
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
import { type AddressInfo, connect as tcpConnect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openDirectory, stopWatchdogMs } from '../src/index.ts';
import {
  findHomePids,
  isPidAlive,
  killConfirmedHomePids,
  rawHttp10Get,
  reserveFreePortRange,
  writeFileAtomic,
} from './support/harness.ts';

const hostCliPath = resolve(import.meta.dirname, '..', 'src', 'cli.ts');
const seededHomeName = 'k7m2q9xw4d';

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flightdeck-host-matrix-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectPortRefused(port: number): Promise<void> {
  return new Promise<void>((resolveRefused, rejectRefused) => {
    const probe = tcpConnect({ port, host: '127.0.0.1' });
    const timer = setTimeout(() => {
      probe.destroy();
      rejectRefused(new Error(`Timed out probing port ${port}`));
    }, 3_000);
    probe.once('connect', () => {
      clearTimeout(timer);
      probe.destroy();
      rejectRefused(new Error(`Expected port ${port} to refuse connections`));
    });
    probe.once('error', () => {
      clearTimeout(timer);
      probe.destroy();
      resolveRefused();
    });
  });
}

interface FullFifoPipe {
  readonly readFd: number;
  readonly writeFd: number;
  readonly fillerBytes: number;
  readonly drainPostFiller: () => string;
  readonly closeRead: () => void;
  readonly closeWrite: () => void;
}

function openFullFifoPipe(root: string, tag: string): FullFifoPipe {
  const fifoPath = join(root, `matrix-${tag}.fifo`);
  execFileSync('mkfifo', [fifoPath]);
  const readFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
  const writeFd = openSync(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK);
  const chunk = Buffer.alloc(4096, 0x78);
  let fillerBytes = 0;
  while (true) {
    try {
      const n = writeSync(writeFd, chunk);
      if (n <= 0) break;
      fillerBytes += n;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') break;
      throw cause;
    }
  }
  const collected: Buffer[] = [];
  let readClosed = false;
  let writeClosed = false;
  const pullAvailable = () => {
    if (readClosed) return;
    const buf = Buffer.alloc(16384);
    while (true) {
      try {
        const n = readSync(readFd, buf, 0, buf.length, null);
        if (n <= 0) break;
        collected.push(Buffer.from(buf.subarray(0, n)));
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === 'EAGAIN' || code === 'EWOULDBLOCK') break;
        throw cause;
      }
    }
  };
  const closeWrite = () => {
    if (writeClosed) return;
    writeClosed = true;
    try {
      closeSync(writeFd);
    } catch {
      void 0;
    }
  };
  const closeRead = () => {
    if (readClosed) return;
    readClosed = true;
    try {
      closeSync(readFd);
    } catch {
      void 0;
    }
  };
  return {
    readFd,
    writeFd,
    fillerBytes,
    drainPostFiller: () => {
      pullAvailable();
      return Buffer.concat(collected).subarray(fillerBytes).toString('utf8');
    },
    closeRead,
    closeWrite,
  };
}

interface MatrixRowContext {
  readonly root: string;
  readonly listenPort: number;
  readonly portFirst: number;
  readonly readyFlagFile: string;
  readonly frontDoorPortFile: string;
  readonly extraEnv: Record<string, string>;
}

interface MatrixRowSetupResult {
  readonly preloadLines?: readonly string[];
  readonly beforeWait?: (info: { readonly homePids: ReadonlySet<number> }) => Promise<void>;
  readonly afterSignal?: (info: { readonly homePids: ReadonlySet<number> }) => Promise<void>;
  readonly afterExit?: (info: { readonly elapsedMs: number }) => Promise<void>;
}

interface MatrixRow {
  readonly id: string;
  readonly seedHome: boolean;
  readonly expectHomeHealthyBeforeTrigger: boolean;
  readonly expectFrontDoorBound?: boolean;
  readonly cliArgs?: (info: {
    readonly dataDir: string;
    readonly listenPort: number;
    readonly portFirst: number;
    readonly secretFile: string;
  }) => readonly string[];
  readonly waitEvent: 'running-and-home' | 'router-home-ready' | 'ready-flag' | 'self-exit';
  readonly signal: NodeJS.Signals | null;
  readonly fullPipe?:
    'stdout' | 'stderr-unread' | 'stderr-drained' | 'stderr-drain-after-signal' | 'stderr-manual-drain';
  readonly closedReader?: 'stdout' | 'stderr';
  readonly occupyRouterPort?: boolean;
  readonly expectedStatus: number;
  readonly expectedStderr: string | ((listenPort: number) => string);
  readonly minElapsedMs: number;
  readonly maxElapsedMs: number;
  readonly setup?: (ctx: MatrixRowContext) => Promise<MatrixRowSetupResult> | MatrixRowSetupResult;
}

const basePortRecorderLines = [
  "import { renameSync as __atomicRenameSync, writeFileSync as __atomicWriteFileSync } from 'node:fs';",
  "import { Server as RecordNetServer } from 'node:net';",
  'let __atomicCounter = 0;',
  'function writeAtomic(filePath, content) {',
  '  __atomicCounter += 1;',
  '  const tempPath = `${filePath}.tmp.${process.pid}.${__atomicCounter}`;',
  '  __atomicWriteFileSync(tempPath, content);',
  '  __atomicRenameSync(tempPath, filePath);',
  '}',
  'const recordFrontDoorPortFile = process.env.FRONT_DOOR_PORT_FILE;',
  'const origBaseListen = RecordNetServer.prototype.listen;',
  'RecordNetServer.prototype.listen = function (...args) {',
  '  if (args[0] === 0) {',
  "    this.prependOnceListener('listening', () => {",
  '      const addr = this.address();',
  "      if (addr && typeof addr === 'object' && recordFrontDoorPortFile) {",
  '        writeAtomic(recordFrontDoorPortFile, String(addr.port));',
  '      }',
  '    });',
  '  }',
  '  return origBaseListen.apply(this, args);',
  '};',
];

async function setupAcknowledgedBindGate(
  ctx: MatrixRowContext,
  options: {
    readonly listener: 'frontDoor' | 'router';
    readonly closeFault: 'throw' | 'withheld';
  },
): Promise<MatrixRowSetupResult> {
  const eventsFile = join(ctx.root, `bind-events-${options.listener}-${options.closeFault}.txt`);
  let releaseBindSocket: Socket | undefined;
  let markAbortSeen!: () => void;
  const abortSeenPromise = new Promise<void>((resolveAbort) => {
    markAbortSeen = resolveAbort;
  });
  const gate = createServer((sock) => {
    releaseBindSocket = sock;
    sock.on('error', () => undefined);
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      if (buf.includes('pending\n') && !existsSync(ctx.readyFlagFile)) {
        writeFileAtomic(ctx.readyFlagFile, '1');
      }
      if (buf.includes('aborted\n')) {
        markAbortSeen();
      }
    });
  });
  await new Promise<void>((resolveListen) => gate.listen(0, '127.0.0.1', resolveListen));
  onTestFinished(() => {
    releaseBindSocket?.destroy();
    return new Promise<void>((resolveClose) => {
      gate.close(() => resolveClose());
    });
  });
  const gatePort = (gate.address() as AddressInfo).port;

  return {
    preloadLines: [
      "import { appendFileSync } from 'node:fs';",
      "import { connect, Server as NetServer } from 'node:net';",
      `const listenerKind = ${JSON.stringify(options.listener)};`,
      `const closeFault = ${JSON.stringify(options.closeFault)};`,
      `const routerPort = ${ctx.listenPort};`,
      `const gatePort = ${gatePort};`,
      `const eventsFile = ${JSON.stringify(eventsFile)};`,
      'const record = (ev) => appendFileSync(eventsFile, `${ev}\\n`);',
      'let gateConn;',
      'let abortNotified = false;',
      'const origAbort = AbortController.prototype.abort;',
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
      'const origClose = NetServer.prototype.close;',
      'let gatedServer;',
      'let intercepted = false;',
      'NetServer.prototype.listen = function (...args) {',
      "  const match = listenerKind === 'frontDoor' ? args[0] === 0 : args[0] === routerPort;",
      '  if (!intercepted && match) {',
      '    intercepted = true;',
      '    gatedServer = this;',
      "    gatedServer.prependOnceListener('listening', () => record('listening-fired'));",
      "    record('listen-intercepted');",
      "    gateConn = connect(gatePort, '127.0.0.1', () => gateConn.write('pending\\n'));",
      "    gateConn.on('error', () => undefined);",
      "    gateConn.once('data', () => {",
      "      record('bind-released');",
      '      origListen.apply(gatedServer, args);',
      '    });',
      '    return gatedServer;',
      '  }',
      '  return origListen.apply(this, args);',
      '};',
      'NetServer.prototype.close = function (...args) {',
      '  if (this === gatedServer) {',
      "    record('close-called');",
      "    if (closeFault === 'throw') {",
      '      throw new Error(`matrix-delayed-${listenerKind}-close-boom`);',
      '    }',
      '    return this;',
      '  }',
      '  return origClose.apply(this, args);',
      '};',
    ],
    afterSignal: async () => {
      await abortSeenPromise;
      releaseBindSocket?.end('release\n');
    },
    afterExit: async () => {
      expect(readFileSync(eventsFile, 'utf8').trim().split('\n')).toEqual([
        'listen-intercepted',
        'abort-started',
        'bind-released',
        'listening-fired',
        'close-called',
      ]);
    },
  };
}

async function setupLateBindAfterAbortDeadlineGate(
  ctx: MatrixRowContext,
  listener: 'frontDoor' | 'router',
): Promise<MatrixRowSetupResult> {
  const eventsFile = join(ctx.root, `late-bind-events-${listener}.txt`);
  let releaseBindSocket: Socket | undefined;
  let markDeadlineExpired!: () => void;
  const deadlineExpiredPromise = new Promise<void>((resolveExpired) => {
    markDeadlineExpired = resolveExpired;
  });
  const gate = createServer((sock) => {
    releaseBindSocket = sock;
    sock.on('error', () => undefined);
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      if (buf.includes('pending\n') && !existsSync(ctx.readyFlagFile)) {
        writeFileAtomic(ctx.readyFlagFile, '1');
      }
      if (buf.includes('deadline-expired\n')) {
        markDeadlineExpired();
      }
    });
  });
  await new Promise<void>((resolveListen) => gate.listen(0, '127.0.0.1', resolveListen));
  onTestFinished(() => {
    releaseBindSocket?.destroy();
    return new Promise<void>((resolveClose) => {
      gate.close(() => resolveClose());
    });
  });
  const gatePort = (gate.address() as AddressInfo).port;

  return {
    preloadLines: [
      "import { appendFileSync } from 'node:fs';",
      "import { connect, Server as NetServer } from 'node:net';",
      `const listenerKind = ${JSON.stringify(listener)};`,
      `const routerPort = ${ctx.listenPort};`,
      `const gatePort = ${gatePort};`,
      `const eventsFile = ${JSON.stringify(eventsFile)};`,
      'const record = (ev) => appendFileSync(eventsFile, `${ev}\\n`);',
      'let gateConn;',
      'let abortNotified = false;',
      'let deadlineNotified = false;',
      'const origAbort = AbortController.prototype.abort;',
      'AbortController.prototype.abort = function (...args) {',
      '  const res = origAbort.apply(this, args);',
      '  if (gateConn && !abortNotified) {',
      '    abortNotified = true;',
      "    record('abort-started');",
      '  }',
      '  return res;',
      '};',
      'const origStderrWrite = process.stderr.write.bind(process.stderr);',
      'let heldDiagArgs;',
      'process.stderr.write = function (...args) {',
      '  const chunk = typeof args[0] === "string" ? args[0] : "";',
      '  if (!deadlineNotified && chunk.includes("Failed to stop Flightdeck host cleanly.")) {',
      '    deadlineNotified = true;',
      "    record('deadline-expired');",
      '    heldDiagArgs = args;',
      "    gateConn?.write('deadline-expired\\n');",
      '    return true;',
      '  }',
      '  return origStderrWrite(...args);',
      '};',
      'const origListen = NetServer.prototype.listen;',
      'const origClose = NetServer.prototype.close;',
      'let gatedServer;',
      'let intercepted = false;',
      'NetServer.prototype.listen = function (...args) {',
      "  const match = listenerKind === 'frontDoor' ? args[0] === 0 : args[0] === routerPort;",
      '  if (!intercepted && match) {',
      '    intercepted = true;',
      '    gatedServer = this;',
      "    gatedServer.prependOnceListener('listening', () => record('listening-fired'));",
      "    record('listen-intercepted');",
      "    gateConn = connect(gatePort, '127.0.0.1', () => gateConn.write('pending\\n'));",
      "    gateConn.on('error', () => undefined);",
      "    gateConn.once('data', () => {",
      "      record('bind-released');",
      '      origListen.apply(gatedServer, args);',
      '    });',
      '    return gatedServer;',
      '  }',
      '  return origListen.apply(this, args);',
      '};',
      'NetServer.prototype.close = function (...args) {',
      '  if (this === gatedServer) {',
      "    record('close-called');",
      '    if (heldDiagArgs) {',
      '      const pendingArgs = heldDiagArgs;',
      '      heldDiagArgs = undefined;',
      '      origStderrWrite(...pendingArgs);',
      '    }',
      '    return this;',
      '  }',
      '  return origClose.apply(this, args);',
      '};',
    ],
    afterSignal: async () => {
      await deadlineExpiredPromise;
      releaseBindSocket?.end('release\n');
    },
    afterExit: async () => {
      expect(readFileSync(eventsFile, 'utf8').trim().split('\n')).toEqual([
        'listen-intercepted',
        'abort-started',
        'deadline-expired',
        'bind-released',
        'listening-fired',
        'close-called',
      ]);
    },
  };
}

const shutdownMatrixRows: readonly MatrixRow[] = [
  {
    id: 'finding-1-full-stdout',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'router-home-ready',
    signal: 'SIGTERM',
    fullPipe: 'stdout',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 1_500,
    maxElapsedMs: 12_000,
  },
  {
    id: 'finding-1-full-stderr-unread',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'self-exit',
    signal: null,
    fullPipe: 'stderr-drain-after-signal',
    occupyRouterPort: true,
    expectedStatus: 1,
    expectedStderr: '',
    minElapsedMs: 1_500,
    maxElapsedMs: 12_000,
  },
  {
    id: 'finding-1-full-stderr-drained',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'self-exit',
    signal: null,
    fullPipe: 'stderr-drained',
    occupyRouterPort: true,
    expectedStatus: 1,
    expectedStderr: (listenPort) => `listen EADDRINUSE: address already in use 127.0.0.1:${listenPort}\n`,
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
  },
  {
    id: 'r5-finding-5-closed-stdout-homes',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: ({ dataDir }) => ['homes', '--data', dataDir],
    waitEvent: 'self-exit',
    signal: null,
    closedReader: 'stdout',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
  },
  {
    id: 'r5-finding-5-closed-stdout-start',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'router-home-ready',
    signal: 'SIGTERM',
    closedReader: 'stdout',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
  },
  {
    id: 'r5-finding-5-closed-stderr-refused-start',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: ({ dataDir }) => ['start', '--data', dataDir],
    waitEvent: 'self-exit',
    signal: null,
    closedReader: 'stderr',
    expectedStatus: 1,
    expectedStderr: '',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
  },
  {
    id: 'r5-finding-4-early-refusal-backpressure-signals',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: ({ dataDir }) => ['start', '--data', dataDir],
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    fullPipe: 'stderr-drain-after-signal',
    expectedStatus: 1,
    expectedStderr: 'flightdeck-host start requires --domain <name>.\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        `const readyFlag = ${JSON.stringify(ctx.readyFlagFile)};`,
        'const origStderrWrite = process.stderr.write.bind(process.stderr);',
        'let flagged = false;',
        'process.stderr.write = function (...args) {',
        '  const res = origStderrWrite(...args);',
        '  if (!flagged) {',
        '    flagged = true;',
        "    writeAtomic(readyFlag, '1');",
        '  }',
        '  return res;',
        '};',
      ],
      afterSignal: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGINT');
      },
    }),
  },
  {
    id: 'r5-finding-4-early-refusal-leaked-interval',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: ({ dataDir, listenPort, portFirst }) => [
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
    ],
    waitEvent: 'self-exit',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'flightdeck-host start requires --oidc-client-id <text>.\n',
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: () => ({
      preloadLines: ['const leaked = setInterval(() => {}, 60_000);', 'void leaked;'],
    }),
  },
  {
    id: 'finding-2-delayed-front-door-throw',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
    setup: (ctx) => setupAcknowledgedBindGate(ctx, { listener: 'frontDoor', closeFault: 'throw' }),
  },
  {
    id: 'finding-2-delayed-front-door-withheld',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 1_500,
    maxElapsedMs: 14_000,
    setup: (ctx) => setupAcknowledgedBindGate(ctx, { listener: 'frontDoor', closeFault: 'withheld' }),
  },
  {
    id: 'finding-2-delayed-router-throw',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 0,
    maxElapsedMs: 14_000,
    setup: (ctx) => setupAcknowledgedBindGate(ctx, { listener: 'router', closeFault: 'throw' }),
  },
  {
    id: 'finding-2-delayed-router-withheld',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 1_500,
    maxElapsedMs: 14_000,
    setup: (ctx) => setupAcknowledgedBindGate(ctx, { listener: 'router', closeFault: 'withheld' }),
  },
  {
    id: 'r5-finding-2-late-front-door-after-deadline',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 1_500,
    maxElapsedMs: 14_000,
    setup: (ctx) => setupLateBindAfterAbortDeadlineGate(ctx, 'frontDoor'),
  },
  {
    id: 'r5-finding-2-late-router-after-deadline',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 1_500,
    maxElapsedMs: 14_000,
    setup: (ctx) => setupLateBindAfterAbortDeadlineGate(ctx, 'router'),
  },
  {
    id: 'finding-3-child-stdin-destroy',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: matrix-stdin-destroy-boom\n',
    minElapsedMs: 9_000,
    maxElapsedMs: stopWatchdogMs(),
    setup: () => ({
      preloadLines: [
        "import { ChildProcess } from 'node:child_process';",
        'const origKill = ChildProcess.prototype.kill;',
        'ChildProcess.prototype.kill = function (signal) {',
        "  if ((signal === 'SIGTERM' || signal === undefined) && this.stdin) {",
        '    this.stdin.destroy = () => {',
        "      throw new Error('matrix-stdin-destroy-boom');",
        '    };',
        '  }',
        '  return origKill.call(this, signal);',
        '};',
      ],
    }),
  },
  {
    id: 'finding-3-child-stdout-destroy',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: matrix-stdout-destroy-boom\n',
    minElapsedMs: 9_000,
    maxElapsedMs: stopWatchdogMs(),
    setup: () => ({
      preloadLines: [
        "import { ChildProcess } from 'node:child_process';",
        'const origKill = ChildProcess.prototype.kill;',
        'ChildProcess.prototype.kill = function (signal) {',
        "  if ((signal === 'SIGTERM' || signal === undefined) && this.stdout) {",
        '    this.stdout.destroy = () => {',
        "      throw new Error('matrix-stdout-destroy-boom');",
        '    };',
        '  }',
        '  return origKill.call(this, signal);',
        '};',
      ],
    }),
  },
  {
    id: 'finding-4-failed-kill-escalation',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 10_500,
    maxElapsedMs: stopWatchdogMs(),
    setup: () => ({
      preloadLines: [
        "import { ChildProcess } from 'node:child_process';",
        'const origProcessKill = process.kill.bind(process);',
        'let childPid;',
        'const origSpawn = ChildProcess.prototype.spawn;',
        'ChildProcess.prototype.spawn = function (...args) {',
        '  const res = origSpawn.apply(this, args);',
        '  childPid = this.pid;',
        '  return res;',
        '};',
        'ChildProcess.prototype.kill = function () {',
        "  throw new Error('matrix-kill-eperm');",
        '};',
        'process.kill = function (pid, signal) {',
        '  if (pid === childPid) {',
        "    throw new Error('matrix-process-kill-eperm');",
        '  }',
        '  return origProcessKill(pid, signal);',
        '};',
      ],
    }),
  },
  {
    id: 'r5-finding-1-sigstop-failed-child-kill',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 8_500,
    maxElapsedMs: stopWatchdogMs(),
    setup: (ctx) => {
      const armKillThrowFile = join(ctx.root, 'arm-sigstop-kill-throw.flag');
      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          "import { existsSync } from 'node:fs';",
          `const armFile = ${JSON.stringify(armKillThrowFile)};`,
          'const origKill = ChildProcess.prototype.kill;',
          'ChildProcess.prototype.kill = function (signal) {',
          "  if (existsSync(armFile) && (signal === 'SIGTERM' || signal === 'SIGKILL' || signal === undefined)) {",
          '    throw new Error(`sigstop-child-kill-boom-${String(signal)}`);',
          '  }',
          '  return origKill.call(this, signal);',
          '};',
        ],
        beforeWait: async ({ homePids }) => {
          for (const port of [ctx.portFirst, ctx.portFirst + 1]) {
            const probe = tcpConnect({ port, host: '127.0.0.1' });
            probe.on('error', () => undefined);
            await new Promise<void>((resolveConn, rejectConn) => {
              probe.once('connect', () => resolveConn());
              probe.once('error', rejectConn);
            });
            probe.destroy();
          }
          expect(homePids.size).toBe(1);
          for (const pid of homePids) {
            process.kill(pid, 'SIGSTOP');
          }
          writeFileAtomic(armKillThrowFile, '1');
        },
      };
    },
  },
  {
    id: 'finding-5-held-health-probe',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'ready-flag',
    signal: 'SIGTERM',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: async (ctx) => {
      const heldProbeSockets = new Set<Socket>();
      let probeClosedAt = 0;
      let probeAcceptedAt = 0;
      const holdServer = createServer((sock) => {
        heldProbeSockets.add(sock);
        sock.on('error', () => undefined);
        sock.once('close', () => {
          probeClosedAt = Date.now();
          heldProbeSockets.delete(sock);
        });
        let head = '';
        sock.on('data', (chunk: Buffer) => {
          head += chunk.toString('latin1');
          if (head.includes('\r\n\r\n') && probeAcceptedAt === 0) {
            probeAcceptedAt = Date.now();
            writeFileAtomic(ctx.readyFlagFile, '1');
          }
        });
      });
      await new Promise<void>((resolveListen) => holdServer.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(async () => {
        for (const sock of heldProbeSockets) {
          sock.destroy();
        }
        if (holdServer.listening) {
          await new Promise<void>((resolveClose) => holdServer.close(() => resolveClose()));
        }
      });
      const holdPort = (holdServer.address() as AddressInfo).port;
      return {
        preloadLines: [
          "import { Socket } from 'node:net';",
          `const wallPort = ${ctx.portFirst};`,
          `const holdPort = ${holdPort};`,
          'const origConnect = Socket.prototype.connect;',
          'Socket.prototype.connect = function (...args) {',
          '  const first = args[0];',
          '  if (Array.isArray(first) && first[0] && typeof first[0] === "object" && first[0].port === wallPort) {',
          '    first[0] = { ...first[0], port: holdPort };',
          '    return origConnect.apply(this, args);',
          '  }',
          "  if (first && typeof first === 'object' && !Array.isArray(first) && first.port === wallPort) {",
          '    return origConnect.call(this, { ...first, port: holdPort }, ...args.slice(1));',
          '  }',
          '  return origConnect.apply(this, args);',
          '};',
        ],
        afterExit: async () => {
          expect(probeAcceptedAt).toBeGreaterThan(0);
          expect(probeClosedAt).toBeGreaterThan(0);
          expect(heldProbeSockets.size).toBe(0);
          await new Promise<void>((resolveClose) => holdServer.close(() => resolveClose()));
        },
      };
    },
  },
  {
    id: 'finding-6-throwing-router-end',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => {
      const armFile = join(ctx.root, 'arm-end-throw.flag');
      return {
        preloadLines: [
          "import { existsSync } from 'node:fs';",
          "import { Server as NetServer } from 'node:net';",
          `const routerPort = ${ctx.listenPort};`,
          `const armFile = ${JSON.stringify(armFile)};`,
          'const origListen = NetServer.prototype.listen;',
          'NetServer.prototype.listen = function (...args) {',
          '  if (args[0] === routerPort) {',
          "    this.on('connection', (sock) => {",
          '      if (existsSync(armFile)) {',
          '        sock.end = () => {',
          "          throw new Error('matrix-router-end-boom');",
          '        };',
          '      }',
          '    });',
          '  }',
          '  return origListen.apply(this, args);',
          '};',
        ],
        beforeWait: async () => {
          writeFileAtomic(armFile, '1');
          const client = tcpConnect({ port: ctx.listenPort, host: '127.0.0.1' });
          client.on('error', () => undefined);
          await new Promise<void>((resolveConn, rejectConn) => {
            client.once('connect', () => resolveConn());
            client.once('error', rejectConn);
          });
          const closed = new Promise<void>((resolveClosed) => {
            client.once('close', () => resolveClosed());
          });
          client.write('GET /healthz HTTP/1.0\r\nHost: missing.example.test\r\n\r\n');
          await closed;
        },
      };
    },
  },
  {
    id: 'c1-timer-uncaught-exception',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: matrix-timer-uncaught-boom\n',
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
    setup: (ctx) => {
      const firedFile = join(ctx.root, 'timer-uncaught-fired.flag');
      return {
        preloadLines: [
          `const firedFile = ${JSON.stringify(firedFile)};`,
          "process.on('SIGUSR2', () => {",
          '  setTimeout(() => {',
          "    writeAtomic(firedFile, '1');",
          '    setTimeout(() => {',
          "      throw new Error('ignored-second-uncaught');",
          '    }, 5);',
          "    throw new Error('matrix-timer-uncaught-boom');",
          '  }, 10);',
          '});',
        ],
        beforeWait: async () => {
          const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
          process.kill(hostPid, 'SIGUSR2');
          await vi.waitFor(() => expect(existsSync(firedFile)).toBe(true), { timeout: 5_000 });
        },
      };
    },
  },
  {
    id: 'c1-unhandled-rejection',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: matrix-unhandled-rejection-boom\n',
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
    setup: (ctx) => {
      const firedFile = join(ctx.root, 'rejection-fired.flag');
      return {
        preloadLines: [
          `const firedFile = ${JSON.stringify(firedFile)};`,
          "process.on('SIGUSR2', () => {",
          "  writeAtomic(firedFile, '1');",
          "  void Promise.reject(new Error('matrix-unhandled-rejection-boom'));",
          "  void Promise.reject(new Error('ignored-second-rejection'));",
          '});',
        ],
        beforeWait: async () => {
          const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
          process.kill(hostPid, 'SIGUSR2');
          await vi.waitFor(() => expect(existsSync(firedFile)).toBe(true), { timeout: 5_000 });
        },
      };
    },
  },
  {
    id: 'c1-non-error-rejection',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: non-error value\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => {
      const firedFile = join(ctx.root, 'non-error-fired.flag');
      return {
        preloadLines: [
          `const firedFile = ${JSON.stringify(firedFile)};`,
          "process.on('SIGUSR2', () => {",
          "  writeAtomic(firedFile, '1');",
          "  void Promise.reject('raw-non-error-reason');",
          '});',
        ],
        beforeWait: async () => {
          const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
          process.kill(hostPid, 'SIGUSR2');
          await vi.waitFor(() => expect(existsSync(firedFile)).toBe(true), { timeout: 5_000 });
        },
      };
    },
  },
  {
    id: 'r5-finding-6-number-message',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: unknown error\n',
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
    setup: (ctx) => ({
      preloadLines: [
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    const err = new Error('ignored');",
        "    Object.defineProperty(err, 'message', { value: 42 });",
        '    throw err;',
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r5-finding-6-throwing-message-accessor',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: unknown error\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    const err = new Error('ignored');",
        "    Object.defineProperty(err, 'message', { get() { throw new Error('getter-boom'); } });",
        '    throw err;',
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r5-finding-6-multiline-name-empty-message',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: Custom Multiline Name\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    const err = new Error('');",
        "    err.name = 'Custom\\nMultiline\\r\\nName';",
        '    throw err;',
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r5-finding-6-thrown-null',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: non-error value\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        '    throw null;',
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r5-finding-6-long-message',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: `Flightdeck host stopped after an unexpected error: ${'x'.repeat(500)}\n`,
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    throw new Error('x'.repeat(2_000));",
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'c2-watchdog-leaked-handle',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: (ctx) => {
      const fakedCloseFile = join(ctx.root, 'faked-home-close.flag');
      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          `const fakedCloseFile = ${JSON.stringify(fakedCloseFile)};`,
          'let leakedHandle;',
          'ChildProcess.prototype.kill = function (signal) {',
          "  if (signal === 'SIGTERM' || signal === undefined) {",
          '    if (this.stdin) {',
          '      this.stdin.destroy = () => this.stdin;',
          '    }',
          '    leakedHandle = setInterval(() => {}, 60_000);',
          '    void leakedHandle;',
          '    setImmediate(() => {',
          "      this.emit('exit', 0, null);",
          "      this.emit('close', 0, null);",
          "      writeAtomic(fakedCloseFile, '1');",
          '    });',
          '    return true;',
          '  }',
          '  return true;',
          '};',
        ],
        afterSignal: async ({ homePids }) => {
          await vi.waitFor(() => expect(existsSync(fakedCloseFile)).toBe(true), { timeout: 5_000 });
          expect(homePids.size).toBe(1);
          for (const pid of homePids) {
            expect(isPidAlive(pid)).toBe(true);
          }
        },
      };
    },
  },
  {
    id: 'r5-finding-3-pending-stop-no-handles',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: () => ({
      preloadLines: [
        "import { registerHooks } from 'node:module';",
        'registerHooks({',
        '  load(url, context, nextLoad) {',
        '    const loaded = nextLoad(url, context);',
        "    if (url.endsWith('/packages/host/src/supervisor.ts') && loaded.source) {",
        "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
        '      return {',
        '        ...loaded,',
        '        source: text.replace(',
        "          'export function createSupervisor(options: SupervisorOptions): HomeSupervisor {',",
        "          'export function createSupervisor(options: SupervisorOptions): HomeSupervisor { const __sup = __origCreateSupervisor(options); const __origClose = __sup.close.bind(__sup); return { ...__sup, close: (opts) => __origClose(opts).then(() => new Promise<void>(() => {})) }; }\\nfunction __origCreateSupervisor(options: SupervisorOptions): HomeSupervisor {',",
        '        ),',
        '      };',
        '    }',
        '    return loaded;',
        '  },',
        '});',
      ],
    }),
  },
  {
    id: 'r5-finding-3-pending-stop-with-live-handle',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: () => ({
      preloadLines: [
        "import { registerHooks } from 'node:module';",
        'registerHooks({',
        '  load(url, context, nextLoad) {',
        '    const loaded = nextLoad(url, context);',
        "    if (url.endsWith('/packages/host/src/supervisor.ts') && loaded.source) {",
        "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
        '      return {',
        '        ...loaded,',
        '        source: text.replace(',
        "          'export function createSupervisor(options: SupervisorOptions): HomeSupervisor {',",
        "          'export function createSupervisor(options: SupervisorOptions): HomeSupervisor { const __sup = __origCreateSupervisor(options); const __origClose = __sup.close.bind(__sup); return { ...__sup, close: (opts) => { const __liveHandle = setInterval(() => {}, 60_000); void __liveHandle; return __origClose(opts).then(() => new Promise<void>(() => {})); } }; }\\nfunction __origCreateSupervisor(options: SupervisorOptions): HomeSupervisor {',",
        '        ),',
        '      };',
        '    }',
        '    return loaded;',
        '  },',
        '});',
      ],
    }),
  },
  {
    id: 'r5-finding-7a-sync-host-close-on-fatal',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: fatal-before-sync-host-close\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => ({
      preloadLines: [
        "import { registerHooks } from 'node:module';",
        'registerHooks({',
        '  load(url, context, nextLoad) {',
        '    const loaded = nextLoad(url, context);',
        "    if (url.endsWith('/packages/host/src/host.ts') && loaded.source) {",
        "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
        '      return {',
        '        ...loaded,',
        '        source: text.replace(',
        "          'export async function startHost(options: HostOptions): Promise<Host> {',",
        '          \'export async function startHost(options: HostOptions): Promise<Host> { const __h = await __origStartHost(options); return { ...__h, close: () => { throw new Error("sync-host-close-boom"); } }; }\\nasync function __origStartHost(options: HostOptions): Promise<Host> {\',',
        '        ),',
        '      };',
        '    }',
        '    return loaded;',
        '  },',
        '});',
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    throw new Error('fatal-before-sync-host-close');",
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r5-finding-7b-close-fail-plus-flush-throw',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    fullPipe: 'stderr-manual-drain',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
    setup: (ctx) => {
      const threwDuringFlushFile = join(ctx.root, 'threw-during-flush.flag');
      return {
        preloadLines: [
          "import { Server as NetServer } from 'node:net';",
          `const routerPort = ${ctx.listenPort};`,
          `const threwFile = ${JSON.stringify(threwDuringFlushFile)};`,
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
          '    origClose.call(this);',
          "    throw new Error('router-close-boom-7b');",
          '  }',
          '  return origClose.call(this, cb);',
          '};',
          'const origStderrWrite = process.stderr.write.bind(process.stderr);',
          'let scheduled = false;',
          'process.stderr.write = function (...args) {',
          '  const res = origStderrWrite(...args);',
          '  if (!scheduled) {',
          '    scheduled = true;',
          '    setTimeout(() => {',
          "      writeAtomic(threwFile, '1');",
          "      throw new Error('timer-throw-during-flush-7b');",
          '    }, 10);',
          '  }',
          '  return res;',
          '};',
        ],
        afterSignal: async () => {
          await vi.waitFor(() => expect(existsSync(threwDuringFlushFile)).toBe(true), { timeout: 5_000 });
        },
      };
    },
  },
  {
    id: 'r5-finding-7c-eaddrinuse-plus-leaked-handle',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'self-exit',
    signal: null,
    occupyRouterPort: true,
    expectedStatus: 1,
    expectedStderr: (listenPort) => `listen EADDRINUSE: address already in use 127.0.0.1:${listenPort}\n`,
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: () => ({
      preloadLines: ['const leaked = setInterval(() => {}, 60_000);', 'void leaked;'],
    }),
  },
  {
    id: 'r6-finding-1a-no-sigkill-after-stdin-destroy-reap',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: r6-f1-stdin-destroy-boom\n',
    minElapsedMs: 0,
    maxElapsedMs: stopWatchdogMs(),
    setup: (ctx) => {
      const attemptsFile = join(ctx.root, 'f1a-kill-attempts.jsonl');
      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          "import { appendFileSync } from 'node:fs';",
          `const attemptsFile = ${JSON.stringify(attemptsFile)};`,
          'const origProcessKill = process.kill.bind(process);',
          'let homeChild;',
          'const origSpawn = ChildProcess.prototype.spawn;',
          'ChildProcess.prototype.spawn = function (...args) {',
          '  const res = origSpawn.apply(this, args);',
          '  homeChild = this;',
          '  return res;',
          '};',
          'const origKill = ChildProcess.prototype.kill;',
          'let initialTermSeen = false;',
          'const recordAttempt = (api, target, pid, signal) => {',
          '  let alive = false;',
          '  try {',
          '    origProcessKill(pid, 0);',
          '    alive = true;',
          '  } catch {',
          '    alive = false;',
          '  }',
          '  if (initialTermSeen || !alive || target.exitCode !== null || target.signalCode !== null) {',
          '    appendFileSync(attemptsFile, JSON.stringify({ api, signal, alive, exit: target.exitCode, sig: target.signalCode }) + "\\n");',
          '  }',
          '};',
          'ChildProcess.prototype.kill = function (signal) {',
          '  if (this === homeChild && signal !== 0) {',
          "    recordAttempt('child.kill', this, this.pid, signal);",
          "    if (signal === 'SIGTERM' || signal === undefined) {",
          '      initialTermSeen = true;',
          '      if (this.stdin) {',
          '        this.stdin.destroy = () => {',
          "          throw new Error('r6-f1-stdin-destroy-boom');",
          '        };',
          '      }',
          '    }',
          '  }',
          '  return origKill.call(this, signal);',
          '};',
          'process.kill = function (pid, signal) {',
          '  if (homeChild && pid === homeChild.pid && signal !== 0) {',
          "    recordAttempt('process.kill', homeChild, pid, signal);",
          '  }',
          '  return origProcessKill(pid, signal);',
          '};',
        ],
        afterExit: async () => {
          const lines = existsSync(attemptsFile)
            ? readFileSync(attemptsFile, 'utf8')
                .trim()
                .split('\n')
                .filter((line) => line.length > 0)
                .map(
                  (line) =>
                    JSON.parse(line) as {
                      readonly api: string;
                      readonly signal: string;
                      readonly alive: boolean;
                      readonly exit: number | null;
                      readonly sig: string | null;
                    },
                )
            : [];
          const staleAttempts = lines.filter(
            (item) => !item.alive || item.exit !== null || item.sig !== null,
          );
          expect(staleAttempts).toEqual([]);
        },
      };
    },
  },
  {
    id: 'r6-finding-1b-no-sigkill-after-prepended-exit-throw',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: r6-f1-prepended-exit-boom\n',
    minElapsedMs: 0,
    maxElapsedMs: stopWatchdogMs(),
    setup: (ctx) => {
      const attemptsFile = join(ctx.root, 'f1b-kill-attempts.jsonl');
      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          "import { appendFileSync } from 'node:fs';",
          `const attemptsFile = ${JSON.stringify(attemptsFile)};`,
          'const origProcessKill = process.kill.bind(process);',
          'let homeChild;',
          'const origSpawn = ChildProcess.prototype.spawn;',
          'ChildProcess.prototype.spawn = function (...args) {',
          '  const res = origSpawn.apply(this, args);',
          '  homeChild = this;',
          "  this.prependOnceListener('exit', () => {",
          "    throw new Error('r6-f1-prepended-exit-boom');",
          '  });',
          '  return res;',
          '};',
          'const origKill = ChildProcess.prototype.kill;',
          'let initialTermSeen = false;',
          'const recordAttempt = (api, target, pid, signal) => {',
          '  let alive = false;',
          '  try {',
          '    origProcessKill(pid, 0);',
          '    alive = true;',
          '  } catch {',
          '    alive = false;',
          '  }',
          '  if (initialTermSeen || !alive || target.exitCode !== null || target.signalCode !== null) {',
          '    appendFileSync(attemptsFile, JSON.stringify({ api, signal, alive, exit: target.exitCode, sig: target.signalCode }) + "\\n");',
          '  }',
          '};',
          'ChildProcess.prototype.kill = function (signal) {',
          '  if (this === homeChild && signal !== 0) {',
          "    recordAttempt('child.kill', this, this.pid, signal);",
          "    if (signal === 'SIGTERM' || signal === undefined) {",
          '      initialTermSeen = true;',
          '    }',
          '  }',
          '  return origKill.call(this, signal);',
          '};',
          'process.kill = function (pid, signal) {',
          '  if (homeChild && pid === homeChild.pid && signal !== 0) {',
          "    recordAttempt('process.kill', homeChild, pid, signal);",
          '  }',
          '  return origProcessKill(pid, signal);',
          '};',
        ],
        afterExit: async () => {
          const lines = existsSync(attemptsFile)
            ? readFileSync(attemptsFile, 'utf8')
                .trim()
                .split('\n')
                .filter((line) => line.length > 0)
                .map(
                  (line) =>
                    JSON.parse(line) as {
                      readonly api: string;
                      readonly signal: string;
                      readonly alive: boolean;
                      readonly exit: number | null;
                      readonly sig: string | null;
                    },
                )
            : [];
          const staleAttempts = lines.filter(
            (item) => !item.alive || item.exit !== null || item.sig !== null,
          );
          expect(staleAttempts).toEqual([]);
        },
      };
    },
  },
  {
    id: 'r6-finding-1c-no-sigkill-after-signal-prepended-exit-throw',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: r6-f1-signal-prepended-exit-boom\n',
    minElapsedMs: 0,
    maxElapsedMs: stopWatchdogMs(),
    setup: (ctx) => {
      const attemptsFile = join(ctx.root, 'f1c-kill-attempts.jsonl');
      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          "import { appendFileSync } from 'node:fs';",
          `const attemptsFile = ${JSON.stringify(attemptsFile)};`,
          'const origProcessKill = process.kill.bind(process);',
          'let homeChild;',
          'const origSpawn = ChildProcess.prototype.spawn;',
          'ChildProcess.prototype.spawn = function (...args) {',
          '  const res = origSpawn.apply(this, args);',
          '  homeChild = this;',
          "  this.prependOnceListener('exit', () => {",
          "    throw new Error('r6-f1-signal-prepended-exit-boom');",
          '  });',
          '  return res;',
          '};',
          'const origKill = ChildProcess.prototype.kill;',
          'let initialKillSent = false;',
          'const recordAttempt = (api, target, pid, signal) => {',
          '  let alive = false;',
          '  try {',
          '    origProcessKill(pid, 0);',
          '    alive = true;',
          '  } catch {',
          '    alive = false;',
          '  }',
          '  if (initialKillSent || !alive || target.exitCode !== null || target.signalCode !== null) {',
          '    appendFileSync(attemptsFile, JSON.stringify({ api, signal, alive, exit: target.exitCode, sig: target.signalCode }) + "\\n");',
          '  }',
          '};',
          'ChildProcess.prototype.kill = function (signal) {',
          '  if (this === homeChild && signal !== 0) {',
          "    if (!initialKillSent && (signal === 'SIGTERM' || signal === undefined)) {",
          '      initialKillSent = true;',
          "      return origKill.call(this, 'SIGKILL');",
          '    }',
          "    recordAttempt('child.kill', this, this.pid, signal);",
          '  }',
          '  return origKill.call(this, signal);',
          '};',
          'process.kill = function (pid, signal) {',
          '  if (homeChild && pid === homeChild.pid && signal !== 0) {',
          "    recordAttempt('process.kill', homeChild, pid, signal);",
          '  }',
          '  return origProcessKill(pid, signal);',
          '};',
        ],
        afterExit: async () => {
          const lines = existsSync(attemptsFile)
            ? readFileSync(attemptsFile, 'utf8')
                .trim()
                .split('\n')
                .filter((line) => line.length > 0)
                .map(
                  (line) =>
                    JSON.parse(line) as {
                      readonly api: string;
                      readonly signal: string;
                      readonly alive: boolean;
                      readonly exit: number | null;
                      readonly sig: string | null;
                    },
                )
            : [];
          expect(lines).toEqual([]);
        },
      };
    },
  },
  {
    id: 'r6-finding-2-premature-child-close-full-stdout',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'router-home-ready',
    signal: 'SIGTERM',
    fullPipe: 'stdout',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 10_000,
    maxElapsedMs: stopWatchdogMs() + 5_000,
    setup: (ctx) => ({
      preloadLines: [
        "import { ChildProcess } from 'node:child_process';",
        'let homeChild;',
        'const origSpawn = ChildProcess.prototype.spawn;',
        'ChildProcess.prototype.spawn = function (...args) {',
        '  const res = origSpawn.apply(this, args);',
        '  homeChild = this;',
        '  return res;',
        '};',
        'const origKill = ChildProcess.prototype.kill;',
        'ChildProcess.prototype.kill = function (signal) {',
        '  const res = origKill.call(this, signal);',
        "  if (this === homeChild && (signal === 'SIGTERM' || signal === undefined)) {",
        '    setImmediate(() => {',
        "      this.emit('close', 0, null);",
        '    });',
        '  }',
        '  return res;',
        '};',
      ],
      beforeWait: async ({ homePids }) => {
        for (const pid of homePids) {
          process.kill(pid, 'SIGSTOP');
        }
      },
      afterSignal: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGINT');
      },
    }),
  },
  {
    id: 'r6-finding-3-watchdog-full-stderr-drained',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    fullPipe: 'stderr-manual-drain',
    expectedStatus: 1,
    expectedStderr: `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    minElapsedMs: stopWatchdogMs() - 1_500,
    maxElapsedMs: stopWatchdogMs() + 10_000,
    setup: (ctx) => {
      const writeAckFile = join(ctx.root, 'f3-watchdog-write-ack.txt');
      return {
        preloadLines: [
          `const writeAckFile = ${JSON.stringify(writeAckFile)};`,
          'const leaked = setInterval(() => {}, 60_000);',
          'void leaked;',
          'const origStderrWrite = process.stderr.write.bind(process.stderr);',
          'let recorded = false;',
          'process.stderr.write = function (...args) {',
          '  const res = origStderrWrite(...args);',
          '  if (!recorded) {',
          '    recorded = true;',
          '    writeAtomic(writeAckFile, String(process.stderr.writableLength));',
          '  }',
          '  return res;',
          '};',
        ],
        afterSignal: async () => {
          await vi.waitFor(() => expect(existsSync(writeAckFile)).toBe(true), {
            timeout: stopWatchdogMs() + 8_000,
          });
          expect(Number(readFileSync(writeAckFile, 'utf8'))).toBeGreaterThan(0);
        },
      };
    },
  },
  {
    id: 'r6-finding-4a-ambiguous-parseargs-single-line',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: () => ['start', '--domain', '--listen', '8770'],
    waitEvent: 'self-exit',
    signal: null,
    expectedStatus: 1,
    expectedStderr:
      "Option '--domain' argument is ambiguous. Did you forget to specify the option argument for '--domain'? To specify an option argument starting with a dash use '--domain=-XYZ'.\n",
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
  },
  {
    id: 'r6-finding-4b-embedded-newline-domain-single-line',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    expectFrontDoorBound: false,
    cliArgs: ({ dataDir, listenPort, portFirst, secretFile }) => [
      'start',
      '--data',
      dataDir,
      '--domain',
      'alpha\nbeta\r\ngamma',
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
    waitEvent: 'self-exit',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Invalid host domain "alpha beta gamma".\n',
    minElapsedMs: 0,
    maxElapsedMs: 10_000,
  },
  {
    id: 'r6-finding-5-eaddrinuse-then-sigterm-during-cleanup',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: false,
    occupyRouterPort: true,
    waitEvent: 'self-exit',
    signal: null,
    expectedStatus: 1,
    expectedStderr: (listenPort) => `listen EADDRINUSE: address already in use 127.0.0.1:${listenPort}\n`,
    minElapsedMs: 0,
    maxElapsedMs: 12_000,
    setup: async (ctx) => {
      let gateSocket: Socket | undefined;
      const gate = createServer((sock) => {
        gateSocket = sock;
        sock.on('error', () => undefined);
        let buf = '';
        let sentTerm = false;
        let released = false;
        sock.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (!sentTerm && buf.includes('child-term-pending\n')) {
            sentTerm = true;
            const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
            process.kill(hostPid, 'SIGTERM');
          }
          if (!released && buf.includes('host-term-seen\n')) {
            released = true;
            sock.write('release\n');
          }
        });
      });
      await new Promise<void>((resolveListen) => gate.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(() => {
        gateSocket?.destroy();
        return new Promise<void>((resolveClose) => gate.close(() => resolveClose()));
      });
      const gatePort = (gate.address() as AddressInfo).port;

      return {
        preloadLines: [
          "import { ChildProcess } from 'node:child_process';",
          "import { connect } from 'node:net';",
          `const gatePort = ${gatePort};`,
          'let homeChild;',
          'let gateSock;',
          'const origSpawn = ChildProcess.prototype.spawn;',
          'ChildProcess.prototype.spawn = function (...args) {',
          '  const res = origSpawn.apply(this, args);',
          '  homeChild = this;',
          '  return res;',
          '};',
          "process.on('SIGTERM', () => {",
          '  if (gateSock) {',
          "    gateSock.write('host-term-seen\\n');",
          '  }',
          '});',
          'const origKill = ChildProcess.prototype.kill;',
          'let gatedOnce = false;',
          'ChildProcess.prototype.kill = function (signal) {',
          "  if (this === homeChild && !gatedOnce && (signal === 'SIGTERM' || signal === undefined)) {",
          '    gatedOnce = true;',
          '    const target = this;',
          "    gateSock = connect({ port: gatePort, host: '127.0.0.1' }, () => {",
          "      gateSock.write('child-term-pending\\n');",
          '    });',
          "    gateSock.on('error', () => {});",
          "    let recv = '';",
          "    gateSock.on('data', (chunk) => {",
          "      recv += chunk.toString('utf8');",
          "      if (recv.includes('release\\n')) {",
          '        gateSock.end();',
          '        origKill.call(target, signal);',
          '      }',
          '    });',
          '    return true;',
          '  }',
          '  return origKill.call(this, signal);',
          '};',
        ],
      };
    },
  },
  {
    id: 'r6-finding-7-single-absolute-flush-deadline',
    seedHome: false,
    expectHomeHealthyBeforeTrigger: false,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    fullPipe: 'stderr-unread',
    expectedStatus: 1,
    expectedStderr: '',
    minElapsedMs: 1_500,
    maxElapsedMs: 8_000,
    setup: (ctx) => {
      const fatalAtFile = join(ctx.root, 'f7-fatal-at.txt');
      return {
        preloadLines: [
          `const fatalAtFile = ${JSON.stringify(fatalAtFile)};`,
          "process.prependOnceListener('SIGTERM', () => {",
          '  process.stdout.cork();',
          "  process.stdout.write('corked-pending-chunk\\n');",
          '});',
          'const origStdoutWrite = process.stdout.write.bind(process.stdout);',
          'let armed = false;',
          'process.stdout.write = function (chunk, ...rest) {',
          '  const res = origStdoutWrite(chunk, ...rest);',
          "  if (!armed && chunk === '') {",
          '    armed = true;',
          '    setTimeout(() => {',
          '      writeAtomic(fatalAtFile, String(Date.now()));',
          "      throw new Error('r6-f7-overlap-boom');",
          '    }, 120);',
          '    setTimeout(() => {',
          '      process.stdout.uncork();',
          '    }, 1_600);',
          '  }',
          '  return res;',
          '};',
        ],
        afterExit: async () => {
          const exitAt = Date.now();
          expect(existsSync(fatalAtFile)).toBe(true);
          const fatalAt = Number(readFileSync(fatalAtFile, 'utf8'));
          const fatalToExitMs = exitAt - fatalAt;
          expect(fatalToExitMs).toBeLessThan(2_600);
        },
      };
    },
  },
  {
    id: 'r6-finding-8a-null-proto-sync-close-on-signal',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 0,
    maxElapsedMs: 8_000,
    setup: () => ({
      preloadLines: [
        "import { registerHooks } from 'node:module';",
        'registerHooks({',
        '  load(url, context, nextLoad) {',
        '    const loaded = nextLoad(url, context);',
        "    if (url.endsWith('/packages/host/src/host.ts') && loaded.source) {",
        "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
        '      return {',
        '        ...loaded,',
        '        source: text.replace(',
        "          'export async function startHost(options: HostOptions): Promise<Host> {',",
        "          'export async function startHost(options: HostOptions): Promise<Host> { const __h = await __origStartHost(options); return { ...__h, close: () => { throw Object.create(null); } }; }\\nasync function __origStartHost(options: HostOptions): Promise<Host> {',",
        '        ),',
        '      };',
        '    }',
        '    return loaded;',
        '  },',
        '});',
      ],
    }),
  },
  {
    id: 'r6-finding-8b-null-proto-sync-close-on-fatal',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: null,
    expectedStatus: 1,
    expectedStderr: 'Flightdeck host stopped after an unexpected error: fatal-before-null-proto-close\n',
    minElapsedMs: 0,
    maxElapsedMs: 8_000,
    setup: (ctx) => ({
      preloadLines: [
        "import { registerHooks } from 'node:module';",
        'registerHooks({',
        '  load(url, context, nextLoad) {',
        '    const loaded = nextLoad(url, context);',
        "    if (url.endsWith('/packages/host/src/host.ts') && loaded.source) {",
        "      const text = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');",
        '      return {',
        '        ...loaded,',
        '        source: text.replace(',
        "          'export async function startHost(options: HostOptions): Promise<Host> {',",
        "          'export async function startHost(options: HostOptions): Promise<Host> { const __h = await __origStartHost(options); return { ...__h, close: () => { throw Object.create(null); } }; }\\nasync function __origStartHost(options: HostOptions): Promise<Host> {',",
        '        ),',
        '      };',
        '    }',
        '    return loaded;',
        '  },',
        '});',
        "process.on('SIGUSR2', () => {",
        '  setImmediate(() => {',
        "    throw new Error('fatal-before-null-proto-close');",
        '  });',
        '});',
      ],
      beforeWait: async () => {
        const hostPid = Number(readFileSync(join(ctx.root, 'host.pid'), 'utf8'));
        process.kill(hostPid, 'SIGUSR2');
      },
    }),
  },
  {
    id: 'r6-finding-9-close-callback-without-error-while-listening-full-stdout',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'router-home-ready',
    signal: 'SIGTERM',
    fullPipe: 'stdout',
    expectedStatus: 1,
    expectedStderr: 'Failed to stop Flightdeck host cleanly.\n',
    minElapsedMs: 1_500,
    maxElapsedMs: 12_000,
    setup: (ctx) => ({
      preloadLines: [
        "import { Server as NetServer } from 'node:net';",
        `const targetRouterPort = ${ctx.listenPort};`,
        'const origNetClose = NetServer.prototype.close;',
        'NetServer.prototype.close = function (cb) {',
        '  const addr = this.address();',
        "  if (addr && typeof addr === 'object' && addr.port === targetRouterPort) {",
        '    queueMicrotask(() => {',
        "      if (typeof cb === 'function') cb();",
        '    });',
        '    return this;',
        '  }',
        '  return origNetClose.call(this, cb);',
        '};',
      ],
    }),
  },
  {
    id: 'r6-control-child-kill-false-process-kill-succeeds',
    seedHome: true,
    expectHomeHealthyBeforeTrigger: true,
    waitEvent: 'running-and-home',
    signal: 'SIGTERM',
    expectedStatus: 0,
    expectedStderr: '',
    minElapsedMs: 9_000,
    maxElapsedMs: stopWatchdogMs(),
    setup: () => ({
      preloadLines: [
        "import { ChildProcess } from 'node:child_process';",
        'ChildProcess.prototype.kill = function () {',
        '  return false;',
        '};',
      ],
      beforeWait: async ({ homePids }) => {
        for (const pid of homePids) {
          process.kill(pid, 'SIGSTOP');
        }
      },
    }),
  },
];

async function runMatrixRow(row: MatrixRow): Promise<void> {
  const root = makeTempDir();
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const secretFile = join(root, 'secret.txt');
  writeFileSync(secretFile, `matrix-secret-${row.id}\n`, { mode: 0o600 });
  chmodSync(secretFile, 0o600);

  if (row.seedHome) {
    const dir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHomeName });
    try {
      dir.invite('owner@example.test', 1_000);
      dir.admit(
        {
          issuer: 'https://accounts.example.test',
          subject: `sub-${row.id}`,
          email: 'owner@example.test',
        },
        1_000,
      );
    } finally {
      dir.close();
    }
  }

  const range = await reserveFreePortRange(3);
  const listenPort = range.first;
  const portFirst = range.first + 1;
  const frontDoorPortFile = join(root, 'front-door.port');
  const readyFlagFile = join(root, 'ready.flag');
  const stderrDrainAckFile = join(root, 'stderr-drain-ack.txt');
  const homeDataDir = join(dataDir, 'homes', seededHomeName);
  const extraEnv: Record<string, string> = {};

  let blocker: ReturnType<typeof createServer> | undefined;
  if (row.occupyRouterPort) {
    blocker = createServer();
    await new Promise<void>((resolveListen) => blocker!.listen(listenPort, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      if (blocker !== undefined && blocker.listening) {
        await new Promise<void>((resolveClose) => blocker!.close(() => resolveClose()));
      }
    });
  }

  const setupResult = await row.setup?.({
    root,
    listenPort,
    portFirst,
    readyFlagFile,
    frontDoorPortFile,
    extraEnv,
  });

  const stderrDrainAckLines =
    row.fullPipe === 'stderr-drained'
      ? [
          `const stderrDrainAckPath = ${JSON.stringify(stderrDrainAckFile)};`,
          'const origDrainStderrWrite = process.stderr.write.bind(process.stderr);',
          'let drainStderrAcked = false;',
          'process.stderr.write = function (...args) {',
          '  const res = origDrainStderrWrite(...args);',
          '  if (!drainStderrAcked) {',
          '    drainStderrAcked = true;',
          '    writeAtomic(stderrDrainAckPath, String(process.stderr.writableLength));',
          '  }',
          '  return res;',
          '};',
        ]
      : [];

  const preloadPath = join(root, 'preload.mjs');
  writeFileSync(
    preloadPath,
    [...basePortRecorderLines, ...stderrDrainAckLines, ...(setupResult?.preloadLines ?? [])].join('\n'),
  );

  let fullPipe: FullFifoPipe | undefined;
  if (row.fullPipe !== undefined) {
    fullPipe = openFullFifoPipe(root, row.id);
    onTestFinished(() => {
      fullPipe?.closeWrite();
      fullPipe?.closeRead();
    });
  }

  let closedPipeWriteFd: number | undefined;
  let closeClosedPipeWrite: (() => void) | undefined;
  if (row.closedReader !== undefined) {
    const fifoPath = join(root, `matrix-closed-${row.id}.fifo`);
    execFileSync('mkfifo', [fifoPath]);
    const readFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeFd = openSync(fifoPath, constants.O_WRONLY);
    closeSync(readFd);
    closedPipeWriteFd = writeFd;
    let closed = false;
    closeClosedPipeWrite = () => {
      if (closed) return;
      closed = true;
      try {
        closeSync(writeFd);
      } catch {
        void 0;
      }
    };
    onTestFinished(closeClosedPipeWrite);
  }

  const stdio: ['ignore', 'pipe' | number, 'pipe' | number] = [
    'ignore',
    row.fullPipe === 'stdout'
      ? fullPipe!.writeFd
      : row.closedReader === 'stdout'
        ? closedPipeWriteFd!
        : 'pipe',
    row.fullPipe === 'stderr-unread' ||
    row.fullPipe === 'stderr-drained' ||
    row.fullPipe === 'stderr-drain-after-signal' ||
    row.fullPipe === 'stderr-manual-drain'
      ? fullPipe!.writeFd
      : row.closedReader === 'stderr'
        ? closedPipeWriteFd!
        : 'pipe',
  ];

  const resolvedCliArgs =
    row.cliArgs !== undefined
      ? row.cliArgs({ dataDir, listenPort, portFirst, secretFile })
      : [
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
        ];

  let stopClockStart = Date.now();
  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(preloadPath).href, hostCliPath, ...resolvedCliArgs],
    {
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: root,
        FRONT_DOOR_PORT_FILE: frontDoorPortFile,
        ...extraEnv,
      },
      stdio,
    },
  );
  if (fullPipe !== undefined) {
    fullPipe.closeWrite();
  }
  closeClosedPipeWrite?.();
  if (child.pid !== undefined) {
    writeFileAtomic(join(root, 'host.pid'), String(child.pid));
  }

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
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  let drainInterval: ReturnType<typeof setInterval> | undefined;
  let drainDisposed = false;
  onTestFinished(() => {
    drainDisposed = true;
    if (drainInterval !== undefined) clearInterval(drainInterval);
  });

  if (row.fullPipe === 'stderr-drained' && fullPipe !== undefined) {
    const activePipe = fullPipe;
    void vi
      .waitFor(() => expect(existsSync(stderrDrainAckFile)).toBe(true), { timeout: 15_000 })
      .then(
        () => {
          if (drainDisposed) return;
          stderr = activePipe.drainPostFiller();
          drainInterval = setInterval(() => {
            stderr = activePipe.drainPostFiller();
          }, 15);
        },
        () => undefined,
      );
  }

  const closeGuardMs = stopWatchdogMs() + 20_000;
  const closePromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolveClose, rejectClose) => {
    const timer = setTimeout(
      () => rejectClose(new Error(`Matrix row ${row.id} child did not exit within ${closeGuardMs}ms`)),
      closeGuardMs,
    );
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveClose({ code, signal });
    });
  });

  if (row.waitEvent === 'running-and-home') {
    await vi.waitFor(
      () => {
        expect(stdout).toContain('Flightdeck host is running.\n');
      },
      { timeout: 15_000 },
    );
  } else if (row.waitEvent === 'ready-flag') {
    await vi.waitFor(() => expect(existsSync(readyFlagFile)).toBe(true), { timeout: 15_000 });
  }

  if (row.expectHomeHealthyBeforeTrigger) {
    await vi.waitFor(
      async () => {
        const pids = findHomePids(homeDataDir);
        expect(pids.length).toBe(1);
        trackedHomePids.add(pids[0]!);
        const reply = await rawHttp10Get(listenPort, '/healthz', `${seededHomeName}.example.test`);
        expect(reply.statusLine).toContain('200');
      },
      { timeout: 20_000 },
    );
  } else if (row.seedHome && row.waitEvent !== 'self-exit') {
    for (const pid of findHomePids(homeDataDir)) {
      trackedHomePids.add(pid);
    }
  }

  if (setupResult?.beforeWait !== undefined) {
    stopClockStart = Date.now();
    await setupResult.beforeWait({ homePids: trackedHomePids });
  }

  if (row.signal !== null) {
    if (setupResult?.beforeWait === undefined) {
      stopClockStart = Date.now();
    }
    child.kill(row.signal);
    if (setupResult?.afterSignal !== undefined) {
      await setupResult.afterSignal({ homePids: trackedHomePids });
    }
    if (
      (row.fullPipe === 'stderr-drain-after-signal' || row.fullPipe === 'stderr-manual-drain') &&
      fullPipe !== undefined
    ) {
      const activePipe = fullPipe;
      stderr = activePipe.drainPostFiller();
      drainInterval = setInterval(() => {
        stderr = activePipe.drainPostFiller();
      }, 15);
    }
  }

  const exitOutcome = await closePromise;
  const elapsedMs = Date.now() - stopClockStart;

  drainDisposed = true;
  if (drainInterval !== undefined) clearInterval(drainInterval);
  if (
    row.fullPipe === 'stderr-unread' ||
    row.fullPipe === 'stderr-drained' ||
    row.fullPipe === 'stderr-drain-after-signal' ||
    row.fullPipe === 'stderr-manual-drain'
  ) {
    stderr = fullPipe!.drainPostFiller();
  }
  fullPipe?.closeRead();

  if (blocker !== undefined && blocker.listening) {
    const activeBlocker = blocker;
    await new Promise<void>((resolveClose) => activeBlocker.close(() => resolveClose()));
  }

  let frontDoorPort: number | undefined;
  if (row.expectFrontDoorBound !== false) {
    await vi.waitFor(() => expect(existsSync(frontDoorPortFile)).toBe(true), { timeout: 5_000 });
    frontDoorPort = Number(readFileSync(frontDoorPortFile, 'utf8').trim());
    expect(frontDoorPort).toBeGreaterThan(0);
  } else {
    expect(existsSync(frontDoorPortFile)).toBe(false);
  }

  const expectedErrText =
    typeof row.expectedStderr === 'function' ? row.expectedStderr(listenPort) : row.expectedStderr;
  const expectedDiagnosticCount = expectedErrText === '' ? 0 : 1;
  const actualDiagnosticLines = stderr === '' ? [] : stderr.replace(/\r?\n$/, '').split(/\r\n|\r|\n/);

  if (row.fullPipe === 'stderr-drained') {
    expect(existsSync(stderrDrainAckFile)).toBe(true);
    expect(Number(readFileSync(stderrDrainAckFile, 'utf8'))).toBeGreaterThan(0);
  }

  expect(exitOutcome).toEqual({ code: row.expectedStatus, signal: null });
  if (row.closedReader === 'stderr') {
    expect(stdout).toBe('');
  }
  expect(stderr).not.toMatch(/^ {4}at /m);
  if (stderr !== '') {
    expect(stderr.endsWith('\n')).toBe(true);
  }
  expect(actualDiagnosticLines.length).toBe(expectedDiagnosticCount);
  expect(stderr).toBe(expectedErrText);

  await vi.waitFor(
    () => {
      for (const pid of trackedHomePids) {
        expect(isPidAlive(pid)).toBe(false);
      }
      expect(findHomePids(homeDataDir)).toEqual([]);
    },
    { timeout: 10_000 },
  );

  await expectPortRefused(listenPort);
  if (frontDoorPort !== undefined) {
    await expectPortRefused(frontDoorPort);
  }
  await expectPortRefused(portFirst);
  await expectPortRefused(portFirst + 1);

  expect(elapsedMs).toBeGreaterThanOrEqual(row.minElapsedMs);
  expect(elapsedMs).toBeLessThan(row.maxElapsedMs);

  if (setupResult?.afterExit !== undefined) {
    await setupResult.afterExit({ elapsedMs });
  }
}

describe('subprocess shutdown matrix', () => {
  it.each(shutdownMatrixRows)(
    '$id',
    async (row) => {
      await runMatrixRow(row);
    },
    stopWatchdogMs() + 30_000,
  );
});
