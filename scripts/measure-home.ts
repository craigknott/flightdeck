import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bindOf, sealTicket, ticketKeyText } from '../packages/server/src/ticket.ts';

export type MeasureWorkload = 'idle' | 'active' | 'burst';

export interface ProcessMemorySample {
  readonly source: 'linux-proc' | 'ps';
  readonly rssBytes: number;
  readonly pssBytes: number | null;
  readonly peakRssBytes: number | null;
  readonly privateDirtyBytes: number | null;
}

export interface HomeMeasurement {
  readonly name: string;
  readonly pid: number;
  readonly startupMs: number;
  readonly pluginCount: number;
  readonly wallBytesReceived: number;
  readonly transport: 'unix' | 'tcp';
  readonly memory: ProcessMemorySample;
}

export interface MeasureSummary {
  readonly totalRssBytes: number;
  readonly totalPssBytes: number | null;
  readonly perHomeAvgRssBytes: number;
  readonly perHomeAvgPssBytes: number | null;
  readonly maxHomePeakRssBytes: number | null;
  readonly avgStartupMs: number;
}

export interface MeasureReport {
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly workload: MeasureWorkload;
  readonly transport: 'unix' | 'tcp';
  readonly settleMs: number;
  readonly homes: readonly HomeMeasurement[];
  readonly summary: MeasureSummary;
}

export interface MeasureOptions {
  readonly homes?: number;
  readonly workload?: MeasureWorkload;
  readonly settleMs?: number;
  readonly tcp?: boolean;
  readonly requestTimeoutMs?: number;
  readonly nodeBin?: string;
  readonly serverCli?: string;
}

const serverCliPath = fileURLToPath(new URL('../packages/server/src/cli.ts', import.meta.url));
const kib = 1024;
const maxHomes = 32;
const defaultHomes = 1;
const defaultSettleMs = 2_000;
const defaultRequestTimeoutMs = 10_000;
const startTimeoutMs = 20_000;
const stopTimeoutMs = 5_000;
const mib = 1024 * 1024;

function parseKilobytesLine(text: string, key: string): number | null {
  const prefix = `${key}:`;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(prefix)) continue;
    const match = /^(\d+)\s*kB$/i.exec(line.slice(prefix.length).trim());
    if (match?.[1] !== undefined) {
      return Number(match[1]) * kib;
    }
  }
  return null;
}

export function parseLinuxProcStatusMemory(statusText: string): {
  readonly rssBytes: number | null;
  readonly peakRssBytes: number | null;
} {
  return {
    rssBytes: parseKilobytesLine(statusText, 'VmRSS'),
    peakRssBytes: parseKilobytesLine(statusText, 'VmHWM'),
  };
}

export function parseLinuxSmapsRollup(rollupText: string): {
  readonly rssBytes: number | null;
  readonly pssBytes: number | null;
  readonly privateDirtyBytes: number | null;
} {
  return {
    rssBytes: parseKilobytesLine(rollupText, 'Rss'),
    pssBytes: parseKilobytesLine(rollupText, 'Pss'),
    privateDirtyBytes: parseKilobytesLine(rollupText, 'Private_Dirty'),
  };
}

export function readProcessMemory(pid: number): ProcessMemorySample {
  if (process.platform === 'linux') {
    const statusText = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
    const statusMem = parseLinuxProcStatusMemory(statusText);
    let rollupMem: {
      readonly rssBytes: number | null;
      readonly pssBytes: number | null;
      readonly privateDirtyBytes: number | null;
    } = { rssBytes: null, pssBytes: null, privateDirtyBytes: null };
    try {
      const rollupText = readFileSync(`/proc/${String(pid)}/smaps_rollup`, 'utf8');
      rollupMem = parseLinuxSmapsRollup(rollupText);
    } catch {
      void 0;
    }
    const rssBytes = rollupMem.rssBytes ?? statusMem.rssBytes;
    if (rssBytes === null) {
      throw new Error(`Could not determine RSS memory for PID ${String(pid)}.`);
    }
    return {
      source: 'linux-proc',
      rssBytes,
      pssBytes: rollupMem.pssBytes,
      peakRssBytes: statusMem.peakRssBytes,
      privateDirtyBytes: rollupMem.privateDirtyBytes,
    };
  }
  const raw = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Could not determine RSS memory for PID ${String(pid)} from ps output "${raw}".`);
  }
  return {
    source: 'ps',
    rssBytes: Number(raw) * kib,
    pssBytes: null,
    peakRssBytes: null,
    privateDirtyBytes: null,
  };
}

export function summarizeMeasurements(samples: readonly HomeMeasurement[]): MeasureSummary {
  if (samples.length === 0) {
    return {
      totalRssBytes: 0,
      totalPssBytes: null,
      perHomeAvgRssBytes: 0,
      perHomeAvgPssBytes: null,
      maxHomePeakRssBytes: null,
      avgStartupMs: 0,
    };
  }
  const totalRssBytes = samples.reduce((sum, item) => sum + item.memory.rssBytes, 0);
  const allHavePss = samples.every((item) => item.memory.pssBytes !== null);
  const totalPssBytes = allHavePss
    ? samples.reduce((sum, item) => sum + (item.memory.pssBytes ?? 0), 0)
    : null;
  const peakValues = samples
    .map((item) => item.memory.peakRssBytes)
    .filter((value): value is number => value !== null);
  const maxHomePeakRssBytes = peakValues.length > 0 ? Math.max(...peakValues) : null;
  const avgStartupMs = samples.reduce((sum, item) => sum + item.startupMs, 0) / samples.length;
  return {
    totalRssBytes,
    totalPssBytes,
    perHomeAvgRssBytes: totalRssBytes / samples.length,
    perHomeAvgPssBytes: totalPssBytes === null ? null : totalPssBytes / samples.length,
    maxHomePeakRssBytes,
    avgStartupMs,
  };
}

interface Endpoint {
  readonly socketPath?: string;
  readonly port?: number;
}

interface HttpReply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

export function sendMeasureRequest(
  endpoint: Endpoint,
  host: string,
  path: string,
  headers: Record<string, string> = {},
  timeoutMs: number = defaultRequestTimeoutMs,
): Promise<HttpReply> {
  return new Promise((resolveReq, rejectReq) => {
    const safePath = path.split(/[?#]/, 1)[0] ?? '/';
    let settled = false;
    let ended = false;
    const req = httpRequest(
      {
        ...(endpoint.socketPath !== undefined
          ? { socketPath: endpoint.socketPath }
          : { hostname: '127.0.0.1', port: endpoint.port }),
        method: 'GET',
        path,
        headers: { Host: host, ...headers },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          ended = true;
          finish(() =>
            resolveReq({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        });
        res.on('close', () => {
          if (!ended) {
            finish(() => rejectReq(new Error(`Response closed early for ${safePath}.`)));
          }
        });
        res.on('error', (cause) => finish(() => rejectReq(cause)));
      },
    );
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const onTimeout = () => {
      const error = new Error(`Request to ${safePath} timed out after ${String(timeoutMs)} ms.`);
      req.destroy(error);
      finish(() => rejectReq(error));
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    req.setTimeout(timeoutMs, onTimeout);
    req.on('error', (cause) => finish(() => rejectReq(cause)));
    req.end();
  });
}

function extractCookieValue(raw: string | string[] | undefined, name: string): string | undefined {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const prefix = `${name}=`;
  for (const line of list) {
    const pair = line.split(';')[0]?.trim() ?? '';
    if (pair.startsWith(prefix)) {
      const value = pair.slice(prefix.length);
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

interface SpawnedHome {
  readonly name: string;
  readonly host: string;
  readonly pid: number;
  readonly startupMs: number;
  readonly child: ReturnType<typeof spawn>;
  readonly closed: Promise<void>;
  readonly dashboard: Endpoint;
  readonly wall: Endpoint;
  sessionCookie: string;
  pluginCount: number;
}

interface ChildEntry {
  readonly child: ReturnType<typeof spawn>;
  readonly closed: Promise<void>;
}

async function stopChild(entry: ChildEntry): Promise<void> {
  try {
    entry.child.stdin?.end();
  } catch {
    void 0;
  }
  const exitedInTime = await new Promise<boolean>((resolveWait) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveWait(value);
    };
    const timer = setTimeout(() => finish(false), stopTimeoutMs);
    void entry.closed.then(() => finish(true));
  });
  if (exitedInTime) return;
  try {
    entry.child.kill('SIGTERM');
  } catch {
    void 0;
  }
  const exitedAfterTerm = await new Promise<boolean>((resolveWait) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveWait(value);
    };
    const timer = setTimeout(() => finish(false), 2_000);
    void entry.closed.then(() => finish(true));
  });
  if (exitedAfterTerm) return;
  try {
    entry.child.kill('SIGKILL');
  } catch {
    void 0;
  }
  await entry.closed;
}

interface WallStream {
  readonly socket: Socket;
  isClosed(): boolean;
  bytesReceived(): number;
}

function openWallStream(
  endpoint: Endpoint,
  host: string,
  wallId: string,
  timeoutMs: number,
  trackSocket: (socket: Socket) => void,
): Promise<WallStream> {
  const socket =
    endpoint.socketPath !== undefined
      ? createConnection({ path: endpoint.socketPath })
      : createConnection({ host: '127.0.0.1', port: endpoint.port! });
  trackSocket(socket);
  return new Promise((resolveStream, rejectStream) => {
    let settled = false;
    let headersParsed = false;
    let headerBuf = Buffer.alloc(0);
    let bodyBytes = 0;
    let closed = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const stream: WallStream = {
      socket,
      isClosed: () => closed || socket.destroyed,
      bytesReceived: () => bodyBytes,
    };
    const timer = setTimeout(() => {
      const error = new Error(`Wall stream timed out after ${String(timeoutMs)} ms for ${host}.`);
      socket.destroy(error);
      finish(() => rejectStream(error));
    }, timeoutMs);
    socket.on('error', (cause) => {
      closed = true;
      socket.destroy();
      finish(() => rejectStream(cause));
    });
    socket.on('close', () => {
      closed = true;
      if (!settled) {
        finish(() => rejectStream(new Error(`Wall stream closed before opening for ${host}.`)));
      }
    });
    socket.on('connect', () => {
      socket.write(`GET /wall?id=${wallId}&v=0.6.0 HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      if (!headersParsed) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const sep = headerBuf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headText = headerBuf.subarray(0, sep).toString('latin1');
        const statusLine = headText.split('\r\n')[0] ?? '';
        if (!/^HTTP\/1\.[01] 200\b/.test(statusLine)) {
          socket.destroy();
          finish(() => rejectStream(new Error(`Wall stream rejected for ${host}: "${statusLine}".`)));
          return;
        }
        headersParsed = true;
        bodyBytes += headerBuf.byteLength - (sep + 4);
        headerBuf = Buffer.alloc(0);
      } else {
        bodyBytes += chunk.byteLength;
      }
      if (bodyBytes > 0) {
        finish(() => resolveStream(stream));
      }
    });
  });
}

function parseHomesCount(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > maxHomes) {
    throw new Error(`Invalid --homes "${raw}". Use an integer between 1 and ${String(maxHomes)}.`);
  }
  return value;
}

function parseWorkload(raw: string): MeasureWorkload {
  if (raw === 'idle' || raw === 'active' || raw === 'burst') {
    return raw;
  }
  throw new Error(`Invalid --workload "${raw}". Use idle, active, or burst.`);
}

function parseSettleMs(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid --settle-ms "${raw}". Use a non-negative integer.`);
  }
  return value;
}

export async function measureHomes(options: MeasureOptions = {}): Promise<MeasureReport> {
  const count = options.homes ?? defaultHomes;
  if (!Number.isInteger(count) || count < 1 || count > maxHomes) {
    throw new Error(`Invalid homes count ${String(count)}. Use 1..${String(maxHomes)}.`);
  }
  const workload = options.workload ?? 'active';
  const settleMs = options.settleMs ?? defaultSettleMs;
  if (!Number.isInteger(settleMs) || settleMs < 0) {
    throw new Error(`Invalid settleMs ${String(settleMs)}. Use a non-negative integer.`);
  }
  const useTcp = options.tcp === true;
  const transport: 'unix' | 'tcp' = useTcp ? 'tcp' : 'unix';
  const requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new Error(`Invalid requestTimeoutMs ${String(requestTimeoutMs)}. Use a positive integer.`);
  }
  const nodeBin = options.nodeBin ?? process.execPath;
  const cliPath = options.serverCli ?? serverCliPath;

  const rootDir =
    process.platform === 'win32' ? mkdtempSync(join(tmpdir(), 'fdm-')) : mkdtempSync('/tmp/fdm-');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ticketKey = ticketKeyText(publicKey);
  const children: ChildEntry[] = [];
  const spawned: SpawnedHome[] = [];
  const wallSockets: Socket[] = [];
  const wallStreams = new Map<string, WallStream>();

  try {
    for (let index = 0; index < count; index += 1) {
      const name = `home${String(index).padStart(2, '0')}`;
      const host = `${name}.example.test`;
      const dataDir = join(rootDir, `d${String(index)}`);
      const dashboardSocket = join(rootDir, `a${String(index)}.sock`);
      const wallSocket = join(rootDir, `w${String(index)}.sock`);
      const args = [
        cliPath,
        'start',
        `--data=${dataDir}`,
        ...(useTcp
          ? ['--port=0', '--host=127.0.0.1', '--wall-port=0', '--wall-host=127.0.0.1']
          : [`--socket=${dashboardSocket}`, `--wall-socket=${wallSocket}`]),
        '--no-mdns',
        '--hosted',
        '--stop-with-stdin',
        `--origin=https://${host}`,
        '--front-door=https://app.example.test',
        `--ticket-key=${ticketKey}`,
      ];
      const startedAt = Date.now();
      const child = spawn(nodeBin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env['PATH'] ?? '/usr/bin:/bin',
          TZ: process.env['TZ'] ?? 'UTC',
        },
      });
      let spawnError: Error | undefined;
      const closed = new Promise<void>((resolveClosed) => {
        child.once('error', (cause) => {
          spawnError = cause;
          resolveClosed();
        });
        child.once('close', () => resolveClosed());
      });
      children.push({ child, closed });
      let stderrText = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });
      const ready = await new Promise<{ readonly dashboard: Endpoint; readonly wall: Endpoint }>(
        (resolveReady, rejectReady) => {
          let stdoutText = '';
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn();
          };
          const timer = setTimeout(
            () =>
              finish(() => rejectReady(new Error(`Home ${name} timed out waiting to start: ${stderrText}`))),
            startTimeoutMs,
          );
          if (spawnError !== undefined) {
            finish(() =>
              rejectReady(
                new Error(`Failed to spawn home ${name}: ${spawnError!.message}`, { cause: spawnError }),
              ),
            );
            return;
          }
          child.once('error', (cause) => {
            finish(() => rejectReady(new Error(`Failed to spawn home ${name}: ${cause.message}`, { cause })));
          });
          child.stdout?.on('data', (chunk: Buffer) => {
            stdoutText += chunk.toString('utf8');
            if (!stdoutText.includes('Flightdeck is running.')) return;
            if (!useTcp) {
              finish(() =>
                resolveReady({
                  dashboard: { socketPath: dashboardSocket },
                  wall: { socketPath: wallSocket },
                }),
              );
              return;
            }
            const dashMatch = /Dashboard:\s+http:\/\/[^\s:]+:(\d+)/.exec(stdoutText);
            const wallMatch = /Wall feed:\s+http:\/\/[^\s:]+:(\d+)/.exec(stdoutText);
            if (dashMatch?.[1] !== undefined && wallMatch?.[1] !== undefined) {
              finish(() =>
                resolveReady({
                  dashboard: { port: Number(dashMatch[1]) },
                  wall: { port: Number(wallMatch[1]) },
                }),
              );
            }
          });
          child.once('exit', (code) => {
            finish(() =>
              rejectReady(new Error(`Home ${name} exited early with code ${String(code)}: ${stderrText}`)),
            );
          });
        },
      );
      if (child.pid === undefined) {
        throw new Error(`Failed to spawn home ${name}.`);
      }
      const home: SpawnedHome = {
        name,
        host,
        pid: child.pid,
        startupMs: Date.now() - startedAt,
        child,
        closed,
        dashboard: ready.dashboard,
        wall: ready.wall,
        sessionCookie: '',
        pluginCount: 0,
      };
      spawned.push(home);

      const signInRes = await sendMeasureRequest(
        home.dashboard,
        home.host,
        '/auth/sign-in',
        {},
        requestTimeoutMs,
      );
      if (signInRes.status !== 302) {
        throw new Error(`Expected 302 from /auth/sign-in for ${name}, got ${String(signInRes.status)}.`);
      }
      const signInValue = extractCookieValue(signInRes.headers['set-cookie'], '__Host-fd-signin');
      if (signInValue === undefined) {
        throw new Error(`Missing __Host-fd-signin cookie for ${name}.`);
      }
      const ticket = sealTicket(
        {
          v: 1,
          home: home.host,
          iss: 'https://measure.example.test',
          sub: 'measure-user',
          email: 'measure@example.test',
          bind: bindOf(signInValue),
          id: randomBytes(16).toString('base64url'),
          at: Date.now(),
        },
        privateKey,
      );
      const ticketRes = await sendMeasureRequest(
        home.dashboard,
        home.host,
        `/auth/ticket?t=${encodeURIComponent(ticket)}`,
        { Cookie: `__Host-fd-signin=${signInValue}` },
        requestTimeoutMs,
      );
      if (ticketRes.status !== 200) {
        throw new Error(`Expected 200 from /auth/ticket for ${name}, got ${String(ticketRes.status)}.`);
      }
      const sessionValue = extractCookieValue(ticketRes.headers['set-cookie'], '__Host-fd-session');
      if (sessionValue === undefined) {
        throw new Error(`Missing __Host-fd-session cookie for ${name}.`);
      }
      home.sessionCookie = `__Host-fd-session=${sessionValue}`;

      const pluginDeadline = Date.now() + 15_000;
      while (Date.now() < pluginDeadline) {
        const remainingMs = Math.min(requestTimeoutMs, Math.max(1, pluginDeadline - Date.now()));
        const pluginsRes = await sendMeasureRequest(
          home.dashboard,
          home.host,
          '/api/plugins',
          { Cookie: home.sessionCookie },
          remainingMs,
        );
        if (pluginsRes.status === 200) {
          const parsed = JSON.parse(pluginsRes.body.toString('utf8')) as { plugins?: unknown[] };
          if (Array.isArray(parsed.plugins) && parsed.plugins.length > 0) {
            home.pluginCount = parsed.plugins.length;
            break;
          }
        }
        await new Promise((done) => setTimeout(done, 100));
      }
      if (home.pluginCount === 0) {
        throw new Error(`Timed out waiting for plugins catalogue on ${name}.`);
      }
    }

    if (workload === 'active') {
      for (let round = 0; round < 5; round += 1) {
        for (const home of spawned) {
          const stateRes = await sendMeasureRequest(
            home.dashboard,
            home.host,
            '/api/state',
            { Cookie: home.sessionCookie },
            requestTimeoutMs,
          );
          if (stateRes.status !== 200) {
            throw new Error(`Expected 200 from /api/state on ${home.name}, got ${String(stateRes.status)}.`);
          }
          const frameRes = await sendMeasureRequest(
            home.dashboard,
            home.host,
            '/api/frame.png',
            { Cookie: home.sessionCookie },
            requestTimeoutMs,
          );
          if (frameRes.status !== 200) {
            throw new Error(
              `Expected 200 from /api/frame.png on ${home.name}, got ${String(frameRes.status)}.`,
            );
          }
        }
      }
    } else if (workload === 'burst') {
      for (const [index, home] of spawned.entries()) {
        const wallId = `a100${index.toString(16).padStart(2, '0')}`;
        const stream = await openWallStream(home.wall, home.host, wallId, requestTimeoutMs, (socket) => {
          wallSockets.push(socket);
        });
        wallStreams.set(home.name, stream);
      }
      await Promise.all(
        spawned.flatMap((home) =>
          Array.from({ length: 3 }, async () => {
            const stateRes = await sendMeasureRequest(
              home.dashboard,
              home.host,
              '/api/state',
              { Cookie: home.sessionCookie },
              requestTimeoutMs,
            );
            if (stateRes.status !== 200) {
              throw new Error(
                `Expected 200 from /api/state on ${home.name}, got ${String(stateRes.status)}.`,
              );
            }
            const frameRes = await sendMeasureRequest(
              home.dashboard,
              home.host,
              '/api/frame.png',
              { Cookie: home.sessionCookie },
              requestTimeoutMs,
            );
            if (frameRes.status !== 200) {
              throw new Error(
                `Expected 200 from /api/frame.png on ${home.name}, got ${String(frameRes.status)}.`,
              );
            }
          }),
        ),
      );
    }

    if (settleMs > 0) {
      await new Promise((done) => setTimeout(done, settleMs));
    }

    if (workload === 'burst') {
      for (const home of spawned) {
        const stream = wallStreams.get(home.name);
        if (stream === undefined || stream.isClosed() || stream.bytesReceived() === 0) {
          throw new Error(`Wall stream did not stay open with data for ${home.name}.`);
        }
      }
    }

    const homes: HomeMeasurement[] = spawned.map((home) => ({
      name: home.name,
      pid: home.pid,
      startupMs: home.startupMs,
      pluginCount: home.pluginCount,
      wallBytesReceived: wallStreams.get(home.name)?.bytesReceived() ?? 0,
      transport,
      memory: readProcessMemory(home.pid),
    }));

    return {
      platform: process.platform,
      nodeVersion: process.version,
      workload,
      transport,
      settleMs,
      homes,
      summary: summarizeMeasurements(homes),
    };
  } finally {
    for (const socket of wallSockets) {
      socket.destroy();
    }
    await Promise.all(children.map((entry) => stopChild(entry)));
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const usage = `Usage: node scripts/measure-home.ts [options]

Options:
  --homes <1..32>        Number of hosted homes to run concurrently (default: 1)
  --workload <mode>      idle | active | burst (default: active)
  --settle-ms <ms>       Wait time before sampling memory (default: 2000)
  --tcp                  Use localhost TCP ports instead of Unix domain sockets
  --json                 Print machine-readable JSON output
  -h, --help             Show this help
`;

function formatMib(bytes: number | null): string {
  return bytes === null ? 'n/a' : `${(bytes / mib).toFixed(1)} MiB`;
}

function formatReport(report: MeasureReport): string {
  const lines = [
    `Platform: ${report.platform} | Node ${report.nodeVersion} | workload=${report.workload} | transport=${report.transport} | settle=${String(report.settleMs)}ms`,
  ];
  for (const home of report.homes) {
    lines.push(
      `  ${home.name} (pid ${String(home.pid)}): rss=${formatMib(home.memory.rssBytes)} pss=${formatMib(home.memory.pssBytes)} peak=${formatMib(home.memory.peakRssBytes)} plugins=${String(home.pluginCount)} startup=${String(home.startupMs)}ms (${home.memory.source})`,
    );
  }
  lines.push(
    `Summary (${String(report.homes.length)} homes): totalRss=${formatMib(report.summary.totalRssBytes)} totalPss=${formatMib(report.summary.totalPssBytes)} avgRss=${formatMib(report.summary.perHomeAvgRssBytes)} avgPss=${formatMib(report.summary.perHomeAvgPssBytes)} maxPeak=${formatMib(report.summary.maxHomePeakRssBytes)} avgStartup=${report.summary.avgStartupMs.toFixed(0)}ms`,
  );
  return `${lines.join('\n')}\n`;
}

function sameEntry(left: string | undefined, right: string): boolean {
  if (left === undefined || left.length === 0) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      homes: { type: 'string' },
      workload: { type: 'string' },
      'settle-ms': { type: 'string' },
      tcp: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help === true) {
    process.stdout.write(usage);
    return;
  }
  const report = await measureHomes({
    homes: values.homes === undefined ? defaultHomes : parseHomesCount(values.homes),
    workload: values.workload === undefined ? 'active' : parseWorkload(values.workload),
    settleMs: values['settle-ms'] === undefined ? defaultSettleMs : parseSettleMs(values['settle-ms']),
    tcp: values.tcp === true,
  });
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReport(report));
  }
}

if (sameEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
