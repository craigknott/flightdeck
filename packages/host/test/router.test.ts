import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAllowedDashboardHost, startServer, ticketKeyText } from '@flightdeck/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

let captureUpstreamConnects = false;
const capturedConnectSockets: net.Socket[] = [];
const refusedUpstreamPorts = new Set<number>();

function extractConnectPort(args: readonly unknown[]): number | undefined {
  const first = args[0];
  if (typeof first === 'number') {
    return first;
  }
  if (typeof first === 'object' && first !== null && 'port' in first) {
    const candidate = (first as { readonly port?: unknown }).port;
    return typeof candidate === 'number' ? candidate : undefined;
  }
  return undefined;
}

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof net>();
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>) => {
      const targetPort = extractConnectPort(args);
      if (
        targetPort !== undefined &&
        refusedUpstreamPorts.has(targetPort) &&
        /src[/\\]router\.ts/.test(new Error().stack ?? '')
      ) {
        const socket = new actual.Socket();
        const refused = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${String(targetPort)}`), {
          code: 'ECONNREFUSED',
          errno: -61,
          syscall: 'connect',
          address: '127.0.0.1',
          port: targetPort,
        });
        process.nextTick(() => {
          if (!socket.destroyed) {
            socket.destroy(refused);
          }
        });
        if (captureUpstreamConnects) {
          capturedConnectSockets.push(socket);
        }
        return socket;
      }
      const socket = actual.connect(...args);
      if (captureUpstreamConnects) {
        capturedConnectSockets.push(socket);
      }
      return socket;
    },
  };
});
import { createRouter, type Lookup, type Route } from '../src/index.ts';
import {
  closeNetServer,
  createStandInServer,
  getServerConnectionCount,
  listenServer,
  parseAsWallFirmware,
  sendRawRequest,
  type StandInServer,
} from './support/stand-in.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const defaultPluginsDir = join(repoRoot, 'plugins');

const activeStandIns: StandInServer[] = [];
const activeRouters: net.Server[] = [];
const activeClients = new Set<net.Socket>();

function trackClient(socket: net.Socket): net.Socket {
  activeClients.add(socket);
  socket.on('close', () => {
    activeClients.delete(socket);
  });
  return socket;
}

async function startStandIn(onSocket: (socket: net.Socket) => void): Promise<StandInServer> {
  const standIn = await createStandInServer(onSocket);
  activeStandIns.push(standIn);
  return standIn;
}

async function startTestRouter(options: {
  readonly domain?: string;
  readonly frontDoor?: { readonly name: string; readonly port: number };
  readonly lookup: Lookup;
  readonly headTimeoutMs?: number;
  readonly maxHeadBytes?: number;
  readonly flushMs?: number;
  readonly lingerMs?: number;
  readonly maxConnections?: number;
  readonly maxUndecided?: number;
  readonly maxFrontDoor?: number;
  readonly maxPerHome?: number;
  readonly proxyProtocol?: boolean;
  readonly maxPerIp?: number;
  readonly maxUndecidedPerIp?: number;
  readonly maxFrontDoorPerIp?: number;
  readonly maxPerHomePerIp?: number;
  readonly maxNewConnectionsPerIpPerMinute?: number;
  readonly maxTrackedIps?: number;
  readonly now?: () => number;
  readonly onFrontDoorConnect?: (localPort: number, clientIp: string) => void;
}): Promise<{ readonly server: net.Server; readonly port: number }> {
  const server = createRouter({
    domain: options.domain ?? 'example.com',
    frontDoor: options.frontDoor ?? { name: 'app.example.com', port: 1 },
    lookup: options.lookup,
    headTimeoutMs: options.headTimeoutMs,
    maxHeadBytes: options.maxHeadBytes,
    flushMs: options.flushMs,
    lingerMs: options.lingerMs,
    maxConnections: options.maxConnections,
    maxUndecided: options.maxUndecided,
    maxFrontDoor: options.maxFrontDoor,
    maxPerHome: options.maxPerHome,
    proxyProtocol: options.proxyProtocol,
    maxPerIp: options.maxPerIp,
    maxUndecidedPerIp: options.maxUndecidedPerIp,
    maxFrontDoorPerIp: options.maxFrontDoorPerIp,
    maxPerHomePerIp: options.maxPerHomePerIp,
    maxNewConnectionsPerIpPerMinute: options.maxNewConnectionsPerIpPerMinute,
    maxTrackedIps: options.maxTrackedIps,
    now: options.now,
    onFrontDoorConnect: options.onFrontDoorConnect,
  });
  activeRouters.push(server);
  const port = await listenServer(server);
  return { server, port };
}

function waitForCondition(check: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const step = async () => {
      try {
        if (await check()) {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error('Timed out waiting for condition'));
          return;
        }
        setTimeout(() => void step(), 5);
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error('Condition failed', { cause }));
      }
    };
    void step();
  });
}

function waitForImmediateCondition(check: () => Promise<boolean> | boolean, maxTurns = 400): Promise<void> {
  let turns = 0;
  return new Promise((resolve, reject) => {
    const step = async () => {
      try {
        if (await check()) {
          resolve();
          return;
        }
        turns += 1;
        if (turns >= maxTurns) {
          reject(new Error('Timed out waiting for immediate condition'));
          return;
        }
        setImmediate(() => void step());
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error('Condition failed', { cause }));
      }
    };
    void step();
  });
}

afterEach(async () => {
  captureUpstreamConnects = false;
  capturedConnectSockets.length = 0;
  refusedUpstreamPorts.clear();
  for (const client of activeClients) {
    client.destroy();
  }
  activeClients.clear();
  while (activeStandIns.length > 0) {
    const standIn = activeStandIns.pop()!;
    await standIn.close();
  }
  while (activeRouters.length > 0) {
    const router = activeRouters.pop()!;
    await closeNetServer(router);
  }
});

describe('host TCP router', () => {
  it('passes bytes unchanged in both directions when the head arrives in one chunk with a body after it', async () => {
    const requestHead = Buffer.from(
      'POST /api/upload HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\nContent-Length: 65536\r\n\r\n',
      'latin1',
    );
    const requestBody = randomBytes(65_536);
    const fullRequest = Buffer.concat([requestHead, requestBody]);
    const expectedRequestHash = createHash('sha256').update(fullRequest).digest('hex');

    const responseHead = Buffer.from(
      'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 65536\r\nConnection: close\r\n\r\n',
      'latin1',
    );
    const responseBody = randomBytes(65_536);
    const fullResponse = Buffer.concat([responseHead, responseBody]);
    const expectedResponseHash = createHash('sha256').update(fullResponse).digest('hex');

    let homeReceivedHash = '';
    const dashboard = await startStandIn((socket) => {
      const hash = createHash('sha256');
      let count = 0;
      socket.on('data', (chunk) => {
        hash.update(chunk);
        count += chunk.length;
        if (count === fullRequest.length) {
          homeReceivedHash = hash.digest('hex');
          socket.end(fullResponse);
        }
      });
    });

    const { port } = await startTestRouter({
      lookup: (name) =>
        name === 'k7m2q9xw4d'
          ? { state: 'running', ports: { wall: 1, dashboard: dashboard.port } }
          : { state: 'unknown' },
    });

    const received = await sendRawRequest(port, fullRequest);
    const receivedResponseHash = createHash('sha256').update(received).digest('hex');

    expect(homeReceivedHash).toBe(expectedRequestHash);
    expect(receivedResponseHash).toBe(expectedResponseHash);
  });

  it('passes bytes unchanged in both directions when the head arrives one byte at a time', async () => {
    const requestHead = Buffer.from(
      'GET /wall?id=0a1b2c&v=0.6.0 HTTP/1.0\r\nHost: k7m2q9xw4d.example.com\r\nX-Check: bytewise\r\n\r\n',
      'latin1',
    );
    const trailingBytes = randomBytes(4096);
    const expectedRequestHash = createHash('sha256').update(requestHead).update(trailingBytes).digest('hex');

    const fullResponse = Buffer.concat([
      Buffer.from('HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n'),
      randomBytes(16_384),
    ]);
    const expectedResponseHash = createHash('sha256').update(fullResponse).digest('hex');

    let homeReceivedHash = '';
    const wall = await startStandIn((socket) => {
      const hash = createHash('sha256');
      let count = 0;
      socket.on('data', (chunk) => {
        hash.update(chunk);
        count += chunk.length;
        if (count === requestHead.length + trailingBytes.length) {
          homeReceivedHash = hash.digest('hex');
          socket.end(fullResponse);
        }
      });
    });

    const { port } = await startTestRouter({
      lookup: (name) =>
        name === 'k7m2q9xw4d'
          ? { state: 'running', ports: { wall: wall.port, dashboard: 1 } }
          : { state: 'unknown' },
    });

    const clientReceivedHash = await new Promise<string>((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const hash = createHash('sha256');
      client.on('error', reject);
      client.on('data', (chunk) => {
        hash.update(chunk);
      });
      client.on('end', () => {
        client.end();
        resolve(hash.digest('hex'));
      });
      client.on('connect', () => {
        let index = 0;
        const sendNextByte = () => {
          if (index < requestHead.length) {
            const slice = requestHead.subarray(index, index + 1);
            index += 1;
            client.write(slice, () => {
              setImmediate(sendNextByte);
            });
            return;
          }
          client.write(trailingBytes);
        };
        sendNextByte();
      });
    });

    expect(homeReceivedHash).toBe(expectedRequestHash);
    expect(clientReceivedHash).toBe(expectedResponseHash);
  });

  it('streams 8 MB in each direction with a slow reader under back-pressure and bounded memory', async () => {
    const streamSize = 8 * 1024 * 1024;
    const blockSize = 64 * 1024;
    const totalBlocks = streamSize / blockSize;
    const templateA = randomBytes(blockSize);
    const templateB = randomBytes(blockSize);

    const makeBlock = (template: Buffer, index: number): Buffer => {
      const copy = Buffer.from(template);
      copy.writeUInt32LE(index >>> 0, 0);
      copy.writeUInt32LE((index ^ 0xa5a5_5a5a) >>> 0, copy.length - 4);
      return copy;
    };

    const requestHead = Buffer.from(
      `POST /api/stream HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\nContent-Length: ${streamSize}\r\n\r\n`,
      'latin1',
    );
    const responseHead = Buffer.from(
      `HTTP/1.1 200 OK\r\nContent-Length: ${streamSize}\r\nConnection: close\r\n\r\n`,
      'latin1',
    );

    const sentToHomeHash = createHash('sha256');
    const receivedAtHomeHash = createHash('sha256');
    const sentToClientHash = createHash('sha256');
    const receivedAtClientHash = createHash('sha256');

    let routerClientSocket: net.Socket | undefined;
    let routerUpstreamSocket: net.Socket | undefined;
    let peakQueueTowardsHome = 0;
    let peakQueueTowardsClient = 0;

    const sampleRouterQueues = () => {
      if (routerUpstreamSocket) {
        const towardsHome = routerUpstreamSocket.writableLength;
        if (towardsHome > peakQueueTowardsHome) {
          peakQueueTowardsHome = towardsHome;
        }
      }
      if (routerClientSocket) {
        const towardsClient = routerClientSocket.writableLength;
        if (towardsClient > peakQueueTowardsClient) {
          peakQueueTowardsClient = towardsClient;
        }
      }
    };

    const pumpStream = (
      socket: net.Socket,
      head: Buffer,
      template: Buffer,
      hash: ReturnType<typeof createHash>,
      state: { sentBytes: number; backpressured: number; finished: boolean },
      endWhenDone: boolean,
    ) => {
      hash.update(head);
      socket.write(head);
      state.sentBytes += head.length;
      let index = 0;
      const writeMore = () => {
        while (index < totalBlocks && !socket.destroyed) {
          const block = makeBlock(template, index);
          index += 1;
          hash.update(block);
          state.sentBytes += block.length;
          sampleRouterQueues();
          const ok = socket.write(block);
          sampleRouterQueues();
          if (!ok) {
            state.backpressured += 1;
            if (index < totalBlocks) {
              socket.once('drain', writeMore);
              return;
            }
          }
        }
        if (index >= totalBlocks) {
          state.finished = true;
          sampleRouterQueues();
          if (endWhenDone && !socket.destroyed) {
            socket.end();
          }
        }
      };
      setImmediate(writeMore);
    };

    const attachHeldSlowReader = (
      socket: net.Socket,
      hash: ReturnType<typeof createHash>,
      expectedBytes: number,
    ): { readonly done: Promise<void>; release: () => void } => {
      socket.pause();
      let received = 0;
      let sincePause = 0;
      let resolveDone!: () => void;
      let rejectDone!: (cause: Error) => void;
      const done = new Promise<void>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      socket.on('data', (chunk) => {
        hash.update(chunk);
        received += chunk.length;
        sincePause += chunk.length;
        sampleRouterQueues();
        if (received === expectedBytes) {
          resolveDone();
          return;
        }
        if (received > expectedBytes) {
          rejectDone(new Error(`Received ${received} bytes, expected ${expectedBytes}`));
          return;
        }
        if (sincePause >= 512 * 1024) {
          sincePause = 0;
          socket.pause();
          setTimeout(() => {
            if (!socket.destroyed) socket.resume();
          }, 1);
        }
      });
      socket.on('error', (cause) => {
        rejectDone(cause instanceof Error ? cause : new Error('Socket error', { cause }));
      });
      return {
        done,
        release: () => {
          if (!socket.destroyed) {
            socket.resume();
          }
        },
      };
    };

    let homeSocketRef: net.Socket | undefined;
    let homeReader: { readonly done: Promise<void>; release: () => void } | undefined;
    let homeAcceptedResolve!: () => void;
    const homeAccepted = new Promise<void>((resolve) => {
      homeAcceptedResolve = resolve;
    });

    const home = await startStandIn((socket) => {
      homeSocketRef = socket;
      homeReader = attachHeldSlowReader(socket, receivedAtHomeHash, requestHead.length + streamSize);
      homeAcceptedResolve();
    });

    captureUpstreamConnects = true;
    const { server: routerServer, port } = await startTestRouter({
      lookup: (name) =>
        name === 'k7m2q9xw4d'
          ? { state: 'running', ports: { wall: 1, dashboard: home.port } }
          : { state: 'unknown' },
    });
    routerServer.on('connection', (sock) => {
      routerClientSocket = sock;
      sock.on('data', sampleRouterQueues);
    });

    const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
    client.setNoDelay(true);
    await new Promise<void>((resolve, reject) => {
      client.once('error', reject);
      client.once('connect', () => {
        client.off('error', reject);
        resolve();
      });
    });

    const clientReader = attachHeldSlowReader(client, receivedAtClientHash, responseHead.length + streamSize);
    const uploadState = { sentBytes: 0, backpressured: 0, finished: false };
    pumpStream(client, requestHead, templateA, sentToHomeHash, uploadState, false);

    await homeAccepted;
    await waitForCondition(() => {
      routerUpstreamSocket = capturedConnectSockets.find((sock) => sock !== client);
      return routerUpstreamSocket !== undefined;
    });
    routerUpstreamSocket!.on('data', sampleRouterQueues);

    await waitForCondition(() => {
      sampleRouterQueues();
      return (
        ((routerUpstreamSocket?.writableLength ?? 0) > 0 && (routerClientSocket?.isPaused() ?? false)) ||
        uploadState.finished
      );
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    sampleRouterQueues();

    expect(routerClientSocket?.isPaused()).toBe(true);
    expect(uploadState.backpressured).toBeGreaterThan(0);
    expect(uploadState.finished).toBe(false);
    expect(uploadState.sentBytes).toBeLessThan(requestHead.length + streamSize);
    expect(peakQueueTowardsHome).toBeGreaterThan(0);
    expect(peakQueueTowardsHome).toBeLessThan(512 * 1024);

    homeReader!.release();
    await homeReader!.done;
    expect(peakQueueTowardsHome).toBeLessThan(512 * 1024);
    expect(receivedAtHomeHash.digest('hex')).toBe(sentToHomeHash.digest('hex'));

    const downloadState = { sentBytes: 0, backpressured: 0, finished: false };
    pumpStream(homeSocketRef!, responseHead, templateB, sentToClientHash, downloadState, true);

    await waitForCondition(() => {
      sampleRouterQueues();
      return (
        ((routerClientSocket?.writableLength ?? 0) > 0 && (routerUpstreamSocket?.isPaused() ?? false)) ||
        downloadState.finished
      );
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
    sampleRouterQueues();

    expect(routerUpstreamSocket?.isPaused()).toBe(true);
    expect(downloadState.backpressured).toBeGreaterThan(0);
    expect(downloadState.finished).toBe(false);
    expect(downloadState.sentBytes).toBeLessThan(responseHead.length + streamSize);
    expect(peakQueueTowardsClient).toBeGreaterThan(0);
    expect(peakQueueTowardsClient).toBeLessThan(512 * 1024);

    clientReader.release();
    await clientReader.done;
    client.end();
    expect(peakQueueTowardsClient).toBeLessThan(512 * 1024);
    expect(receivedAtClientHash.digest('hex')).toBe(sentToClientHash.digest('hex'));
  });

  it('routes the seven wall paths with and without queries to the wall port and other paths to the dashboard port', async () => {
    const wallHits: string[] = [];
    const dashboardHits: string[] = [];

    const makeRecorder = (hits: string[], label: string) => (socket: net.Socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        const lineEnd = raw.indexOf('\r\n');
        if (lineEnd >= 0 && raw.includes('\r\n\r\n')) {
          const target = raw.slice(0, lineEnd).split(' ')[1] ?? '';
          hits.push(target);
          socket.end(
            `HTTP/1.0 200 OK\r\nContent-Length: ${label.length}\r\nConnection: close\r\n\r\n${label}`,
          );
        }
      });
    };

    const wall = await startStandIn(makeRecorder(wallHits, 'wall'));
    const dashboard = await startStandIn(makeRecorder(dashboardHits, 'dashboard'));

    const { port } = await startTestRouter({
      lookup: (name) =>
        name === 'home1'
          ? { state: 'running', ports: { wall: wall.port, dashboard: dashboard.port } }
          : { state: 'unknown' },
    });

    const wallPaths = ['/wall', '/challenge', '/healthz', '/alive', '/button', '/film', '/firmware.bin'];
    for (const path of wallPaths) {
      const plain = await sendRawRequest(port, `GET ${path} HTTP/1.0\r\nHost: home1.example.com\r\n\r\n`);
      expect(plain.toString('latin1').endsWith('\r\n\r\nwall')).toBe(true);

      const withQuery = await sendRawRequest(
        port,
        `GET ${path}?id=0a1b2c&x=1 HTTP/1.0\r\nHost: home1.example.com\r\n\r\n`,
      );
      expect(withQuery.toString('latin1').endsWith('\r\n\r\nwall')).toBe(true);
    }

    const dashboardPaths = [
      '/wallx',
      '/wall/',
      '/WALL',
      '/',
      '/api/x',
      '/auth/ticket?t=a',
      '/wallx?id=0a1b2c',
      '/WALL?id=0a1b2c',
    ];
    for (const path of dashboardPaths) {
      const reply = await sendRawRequest(port, `GET ${path} HTTP/1.1\r\nHost: home1.example.com\r\n\r\n`);
      expect(reply.toString('latin1').endsWith('\r\n\r\ndashboard')).toBe(true);
    }

    expect(wallHits).toEqual(wallPaths.flatMap((path) => [path, `${path}?id=0a1b2c&x=1`]));
    expect(dashboardHits).toEqual(dashboardPaths);
  });

  it('accepts valid Host forms and refuses malformed or unroutable Host headers with 400 or 404', async () => {
    const home = await startStandIn((socket) => {
      socket.on('data', (chunk) => {
        if (chunk.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    const lookedUp: string[] = [];
    const homes = new Map<string, Route>([
      ['k7m2q9xw4d', { state: 'running', ports: { wall: home.port, dashboard: home.port } }],
    ]);
    const { port } = await startTestRouter({
      lookup: (name) => {
        lookedUp.push(name);
        return homes.get(name) ?? { state: 'unknown' };
      },
    });

    const acceptedHosts = [
      'Host: K7M2Q9XW4D.EXAMPLE.COM',
      'host: k7m2q9xw4d.example.com:8443',
      'HOST: k7m2q9xw4d.example.com.',
      'HoSt:   K7M2Q9XW4D.EXAMPLE.COM.:443  ',
      'Host:\tk7m2q9xw4d.example.com\t',
    ];
    for (const hostLine of acceptedHosts) {
      const reply = await sendRawRequest(port, `GET /healthz HTTP/1.0\r\n${hostLine}\r\n\r\n`);
      expect(reply.toString('latin1')).toContain('HTTP/1.0 200 OK');
    }
    expect(home.connections).toBe(acceptedHosts.length);

    const badRequests = [
      'GET /healthz HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\nhost: other.example.com\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nAccept: */*\r\n\r\n',
      'GET /healthz HTTP/1.0\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\n folded: yes\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nX-First: one\r\n\tcontinuation\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nHost : k7m2q9xw4d.example.com\r\n\r\n',
      'GET /healthz HTTP/1.1\r\nX-Bad\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET http://k7m2q9xw4d.example.com/healthz HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET * HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET /healthz HTTP/2.0\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
      'GET  /healthz HTTP/1.1\r\nHost: k7m2q9xw4d.example.com\r\n\r\n',
    ];
    for (const raw of badRequests) {
      const reply = await sendRawRequest(port, raw);
      expect(reply.toString('latin1').startsWith('HTTP/1.0 400 Bad Request\r\n')).toBe(true);
    }

    const notFoundHosts = [
      'example.com',
      'example.com.',
      'example.com:443',
      '.example.com',
      'a.b.example.com',
      '127.0.0.1',
      '127.0.0.1:8770',
      '[::1]',
      '[::1]:8770',
      'other.domain.k7m2q9xw4d',
      'k7m2q9xw4d.other.domain',
      'k7m2q9xw4d.notexample.com',
      'k7m2q9xw4d.example.com..',
      'with-dash.example.com',
      'with_underscore.example.com',
      `${'a'.repeat(64)}.example.com`,
      'k7m2q9xw4d.example.com@evil.example.com',
      'constructor.example.com',
    ];
    const connectionsBefore = home.connections;
    for (const host of notFoundHosts) {
      const reply = await sendRawRequest(port, `GET /healthz HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
      expect(reply.toString('latin1').startsWith('HTTP/1.0 404 Not Found\r\n')).toBe(true);
    }
    expect(home.connections).toBe(connectionsBefore);
    expect(lookedUp).toEqual([...acceptedHosts.flatMap(() => ['k7m2q9xw4d', 'k7m2q9xw4d']), 'constructor']);
  });

  it('answers 404 for unknown and 503 for starting, stopped, or refused upstream with exact HTTP/1.0 bytes', async () => {
    const tempServer = net.createServer();
    const closedPort = await listenServer(tempServer);
    await closeNetServer(tempServer);

    const routes = new Map<string, Route>([
      ['starting1', { state: 'starting' }],
      ['stopped1', { state: 'stopped' }],
      ['refused1', { state: 'running', ports: { wall: closedPort, dashboard: closedPort } }],
    ]);

    const { port } = await startTestRouter({
      lookup: (name) => routes.get(name) ?? { state: 'unknown' },
    });

    const expected400 = Buffer.from(
      'HTTP/1.0 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nbad request',
      'utf8',
    );
    const expected404 = Buffer.from(
      'HTTP/1.0 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found',
      'utf8',
    );
    const expected503 = Buffer.from(
      'HTTP/1.0 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 19\r\nConnection: close\r\n\r\nservice unavailable',
      'utf8',
    );

    const reply400 = await sendRawRequest(port, 'GET /healthz HTTP/1.0\r\n\r\n');
    const replyUnknown = await sendRawRequest(
      port,
      'GET /challenge?id=0a1b2c HTTP/1.0\r\nHost: missing1.example.com\r\n\r\n',
    );
    const replyStarting = await sendRawRequest(
      port,
      'GET /healthz HTTP/1.0\r\nHost: starting1.example.com\r\n\r\n',
    );
    const replyStopped = await sendRawRequest(
      port,
      'GET /healthz HTTP/1.0\r\nHost: stopped1.example.com\r\n\r\n',
    );
    const replyRefused = await sendRawRequest(
      port,
      'GET /wall?id=0a1b2c HTTP/1.0\r\nHost: refused1.example.com\r\n\r\n',
    );

    expect(reply400.equals(expected400)).toBe(true);
    expect(replyUnknown.equals(expected404)).toBe(true);
    expect(replyStarting.equals(expected503)).toBe(true);
    expect(replyStopped.equals(expected503)).toBe(true);
    expect(replyRefused.equals(expected503)).toBe(true);

    for (const [raw, status, body] of [
      [reply400, 400, 'bad request'],
      [replyUnknown, 404, 'not found'],
      [replyStarting, 503, 'service unavailable'],
      [replyRefused, 503, 'service unavailable'],
    ] as const) {
      const parsed = parseAsWallFirmware(raw);
      expect(parsed.bad).toBe(false);
      expect(parsed.done).toBe(true);
      expect(parsed.code).toBe(status);
      expect(parsed.length).toBe(body.length);
      expect(parsed.body.toString('utf8')).toBe(body);
    }
  });

  it('keeps a connection pinned to home A even when a second request on that connection names home B', async () => {
    const seenByA: string[] = [];
    const seenByB: string[] = [];

    const serveRequests = (seen: string[], tag: string) => (socket: net.Socket) => {
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk.toString('latin1');
        for (let split = pending.indexOf('\r\n\r\n'); split >= 0; split = pending.indexOf('\r\n\r\n')) {
          const head = pending.slice(0, split);
          pending = pending.slice(split + 4);
          seen.push(head);
          const body = `${tag}:${seen.length}`;
          const response = `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
          if (head.toLowerCase().includes('connection: close')) {
            socket.end(response);
          } else {
            socket.write(response);
          }
        }
      });
    };

    const homeA = await startStandIn(serveRequests(seenByA, 'A'));
    const homeB = await startStandIn(serveRequests(seenByB, 'B'));

    const { port } = await startTestRouter({
      lookup: (name) => {
        if (name === 'homea') return { state: 'running', ports: { wall: homeA.port, dashboard: homeA.port } };
        if (name === 'homeb') return { state: 'running', ports: { wall: homeB.port, dashboard: homeB.port } };
        return { state: 'unknown' };
      },
    });

    const responses = await new Promise<string>((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      let collected = '';
      client.on('error', reject);
      client.on('connect', () => {
        client.write('GET /first HTTP/1.1\r\nHost: homea.example.com\r\n\r\n');
      });
      client.on('data', (chunk) => {
        collected += chunk.toString('latin1');
        if (collected.includes('A:1') && !collected.includes('A:2')) {
          client.write('GET /second HTTP/1.1\r\nHost: homeb.example.com\r\n\r\n');
        } else if (collected.includes('A:2')) {
          client.end();
          resolve(collected);
        }
      });
    });

    expect(responses).toContain('A:1');
    expect(responses).toContain('A:2');
    expect(seenByA).toHaveLength(2);
    expect(seenByA[1]).toContain('Host: homeb.example.com');
    expect(seenByB).toHaveLength(0);
    expect(homeB.connections).toBe(0);

    const pipelined = await sendRawRequest(
      port,
      'GET /p1 HTTP/1.1\r\nHost: homea.example.com\r\n\r\nGET /p2 HTTP/1.1\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n',
    );
    expect(pipelined.toString('latin1')).toContain('A:3');
    expect(pipelined.toString('latin1')).toContain('A:4');
    expect(seenByA).toHaveLength(4);
    expect(seenByA[3]).toContain('Host: homeb.example.com');
    expect(homeB.connections).toBe(0);
  });

  it('routes every path for the front door name, including wall paths, to the front door port', async () => {
    const frontDoorPaths: string[] = [];
    const frontDoor = await startStandIn((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          const firstLine = raw.slice(0, raw.indexOf('\r\n'));
          frontDoorPaths.push(firstLine.split(' ')[1] ?? '');
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndoor');
        }
      });
    });

    const home = await startStandIn((socket) => {
      socket.destroy();
    });

    const lookedUp: string[] = [];
    const { port } = await startTestRouter({
      frontDoor: { name: 'app.example.com', port: frontDoor.port },
      lookup: (name) => {
        lookedUp.push(name);
        return { state: 'running', ports: { wall: home.port, dashboard: home.port } };
      },
    });

    const paths = ['/', '/sign-in?home=homea', '/wall', '/wall?id=0a1b2c', '/healthz', '/firmware.bin'];
    for (const path of paths) {
      const reply = await sendRawRequest(port, `GET ${path} HTTP/1.0\r\nHost: APP.EXAMPLE.COM.:443\r\n\r\n`);
      expect(reply.toString('latin1').endsWith('\r\n\r\ndoor')).toBe(true);
    }

    expect(frontDoorPaths).toEqual(paths);
    expect(lookedUp).toHaveLength(0);
    expect(home.connections).toBe(0);
  });

  it('destroys connections whose head exceeds headTimeoutMs or maxHeadBytes without sending bytes or dialing a home', async () => {
    const home = await startStandIn((socket) => {
      socket.on('data', (chunk) => {
        if (chunk.includes('\r\n\r\n')) {
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    let lookupCalls = 0;
    const { port } = await startTestRouter({
      headTimeoutMs: 60,
      maxHeadBytes: 128,
      lookup: (name) => {
        lookupCalls += 1;
        return name === 'homea'
          ? { state: 'running', ports: { wall: home.port, dashboard: home.port } }
          : { state: 'unknown' };
      },
    });

    const timedOutBytes = await new Promise<Buffer>((resolve) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const chunks: Buffer[] = [];
      let trickleTimer: ReturnType<typeof setInterval> | undefined;
      client.on('connect', () => {
        client.write('GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n');
        trickleTimer = setInterval(() => {
          if (!client.destroyed) {
            client.write('a');
          }
        }, 20);
      });
      client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      client.on('error', () => {});
      client.on('close', () => {
        if (trickleTimer) clearInterval(trickleTimer);
        resolve(Buffer.concat(chunks));
      });
    });

    expect(timedOutBytes.length).toBe(0);
    expect(lookupCalls).toBe(0);
    expect(home.connections).toBe(0);

    const overLimitBytes = await new Promise<Buffer>((resolve) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const chunks: Buffer[] = [];
      client.on('connect', () => {
        const hugeHeader = `GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\nX-Pad: ${'x'.repeat(120)}\r\n\r\n`;
        client.write(hugeHeader);
      });
      client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      client.on('error', () => {});
      client.on('close', () => {
        resolve(Buffer.concat(chunks));
      });
    });

    expect(overLimitBytes.length).toBe(0);
    expect(lookupCalls).toBe(0);
    expect(home.connections).toBe(0);

    const prefix = 'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\nX-P: ';
    const padLen = 128 - prefix.length - 4;
    const exactLimitHead = `${prefix}${'z'.repeat(padLen)}\r\n\r\n`;
    expect(Buffer.byteLength(exactLimitHead)).toBe(128);

    await new Promise<void>((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      let gotOk = false;
      let text = '';
      client.on('error', reject);
      client.on('connect', () => {
        client.write(`${exactLimitHead}trailing-body-after-128-byte-head`);
      });
      client.on('data', (chunk) => {
        text += chunk.toString('latin1');
        if (text.includes('200 OK') && !gotOk) {
          gotOk = true;
          setTimeout(() => {
            expect(client.destroyed).toBe(false);
            client.destroy();
            resolve();
          }, 140);
        }
      });
    });

    expect(lookupCalls).toBe(2);
    expect(home.connections).toBe(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const defaultRouter = await startTestRouter({
        lookup: () => ({ state: 'running', ports: { wall: home.port, dashboard: home.port } }),
      });
      const acceptedByRouter = new Promise<net.Socket>((resolve) => {
        defaultRouter.server.once('connection', resolve);
      });
      const defaultClient = trackClient(net.connect(defaultRouter.port, '127.0.0.1'));
      defaultClient.setNoDelay(true);
      defaultClient.on('error', () => {});
      let closed = false;
      const receivedDefault: Buffer[] = [];
      defaultClient.on('data', (chunk) => receivedDefault.push(Buffer.from(chunk)));
      const closedPromise = new Promise<void>((resolve) => {
        defaultClient.on('close', () => {
          closed = true;
          resolve();
        });
      });

      await new Promise<void>((resolve) => defaultClient.on('connect', resolve));
      const routerSocket = await acceptedByRouter;

      const firstChunk = new Promise<void>((resolve) => routerSocket.once('data', () => resolve()));
      defaultClient.write('GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n');
      await firstChunk;

      vi.advanceTimersByTime(4999);
      const secondChunk = new Promise<void>((resolve) => routerSocket.once('data', () => resolve()));
      defaultClient.write('X-Still: incomplete\r\n');
      await secondChunk;
      expect(closed).toBe(false);

      vi.advanceTimersByTime(1);
      await closedPromise;
      expect(receivedDefault).toHaveLength(0);
      expect(home.connections).toBe(1);

      const overDefaultBytes = await new Promise<Buffer>((resolve) => {
        const bigClient = trackClient(net.connect(defaultRouter.port, '127.0.0.1'));
        bigClient.setNoDelay(true);
        const chunks: Buffer[] = [];
        bigClient.on('error', () => {});
        bigClient.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        bigClient.on('close', () => resolve(Buffer.concat(chunks)));
        bigClient.on('connect', () => {
          bigClient.write(
            `GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\nX-Big: ${'b'.repeat(4060)}\r\n\r\n`,
          );
        });
      });
      expect(overDefaultBytes).toHaveLength(0);
      expect(home.connections).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the paired socket when either client or home disconnects and leaves zero open sockets after many connections', async () => {
    let latestHomeSocket: net.Socket | undefined;
    const home = await startStandIn((socket) => {
      latestHomeSocket = socket;
      let greeted = false;
      socket.on('data', (chunk) => {
        if (!greeted && chunk.includes('\r\n\r\n')) {
          greeted = true;
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nready');
        }
      });
    });

    const tempServer = net.createServer();
    const closedPort = await listenServer(tempServer);
    await closeNetServer(tempServer);

    const { server: routerServer, port } = await startTestRouter({
      maxHeadBytes: 256,
      lookup: (name) => {
        if (name === 'homea') return { state: 'running', ports: { wall: home.port, dashboard: home.port } };
        if (name === 'stopped') return { state: 'stopped' };
        if (name === 'deadport') {
          return { state: 'running', ports: { wall: closedPort, dashboard: closedPort } };
        }
        return { state: 'unknown' };
      },
    });

    const openReadyStream = () =>
      new Promise<net.Socket>((resolve, reject) => {
        const client = trackClient(net.connect(port, '127.0.0.1'));
        client.setNoDelay(true);
        let text = '';
        client.on('error', reject);
        client.on('connect', () => {
          client.write('GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n\r\n');
        });
        client.on('data', (chunk) => {
          text += chunk.toString('latin1');
          if (text.endsWith('ready')) {
            client.off('error', reject);
            client.on('error', () => {});
            resolve(client);
          }
        });
      });

    const clientClosedFirst = await openReadyStream();
    expect(home.sockets.size).toBe(1);
    clientClosedFirst.destroy();
    await waitForCondition(
      async () => home.sockets.size === 0 && (await getServerConnectionCount(routerServer)) === 0,
    );

    const homeClosedFirst = await openReadyStream();
    expect(home.sockets.size).toBe(1);
    const clientClosedPromise = new Promise<void>((resolve) => {
      homeClosedFirst.once('close', () => resolve());
    });
    latestHomeSocket?.destroy();
    await clientClosedPromise;
    await waitForCondition(
      async () => home.sockets.size === 0 && (await getServerConnectionCount(routerServer)) === 0,
    );

    const survivor = await openReadyStream();
    const survivorHome = latestHomeSocket!;
    const faultyAccepted = new Promise<net.Socket>((resolve) => {
      routerServer.once('connection', resolve);
    });
    const faulty = trackClient(net.connect(port, '127.0.0.1'));
    faulty.on('error', () => {});
    await new Promise<void>((resolve) => faulty.on('connect', resolve));
    const faultyRouterSide = await faultyAccepted;
    const faultyData = new Promise<void>((resolve) => faultyRouterSide.once('data', () => resolve()));
    faulty.write('GET /wall HTTP/1.0\r\nHost: homea.example.com');
    await faultyData;
    faulty.resetAndDestroy();
    await new Promise<void>((resolve) => faulty.once('close', () => resolve()));

    const pingReceived = new Promise<string>((resolve) => {
      survivor.once('data', (chunk) => resolve(chunk.toString('latin1')));
    });
    survivorHome.write('still-alive');
    expect(await pingReceived).toBe('still-alive');
    survivor.destroy();
    await waitForCondition(
      async () => home.sockets.size === 0 && (await getServerConnectionCount(routerServer)) === 0,
    );

    for (let i = 0; i < 40; i += 1) {
      const mode = i % 8;
      if (mode === 0) {
        const sock = await openReadyStream();
        sock.destroy();
      } else if (mode === 1) {
        const sock = await openReadyStream();
        const done = new Promise<void>((resolve) => sock.once('close', () => resolve()));
        latestHomeSocket?.end();
        await done;
      } else if (mode === 2) {
        await sendRawRequest(port, 'BAD REQUEST\r\n\r\n');
      } else if (mode === 3) {
        await sendRawRequest(port, 'GET / HTTP/1.0\r\nHost: unknown.example.com\r\n\r\n');
      } else if (mode === 4) {
        await sendRawRequest(port, 'GET / HTTP/1.0\r\nHost: stopped.example.com\r\n\r\n');
      } else if (mode === 5) {
        await sendRawRequest(port, 'GET / HTTP/1.0\r\nHost: deadport.example.com\r\n\r\n');
      } else if (mode === 6) {
        await new Promise<void>((resolve) => {
          const sock = trackClient(net.connect(port, '127.0.0.1'));
          sock.on('error', () => {});
          sock.on('close', () => resolve());
          sock.on('connect', () => {
            sock.write('x'.repeat(300));
          });
        });
      } else {
        await new Promise<void>((resolve) => {
          const sock = trackClient(net.connect(port, '127.0.0.1'));
          sock.on('error', () => {});
          sock.on('close', () => resolve());
          sock.on('connect', () => {
            sock.end('GET /truncated HTTP/1.0\r\n');
          });
        });
      }
    }

    await waitForCondition(
      async () =>
        activeClients.size === 0 &&
        home.sockets.size === 0 &&
        (await getServerConnectionCount(routerServer)) === 0 &&
        (await getServerConnectionCount(home.server)) === 0,
    );

    expect(activeClients.size).toBe(0);
    expect(home.sockets.size).toBe(0);
    expect(await getServerConnectionCount(routerServer)).toBe(0);
    expect(await getServerConnectionCount(home.server)).toBe(0);
  });

  it('passes a 101 upgrade answer and bidirectional raw stream unchanged', async () => {
    const upgradeRequest = Buffer.from(
      'GET /wall?id=0a1b2c&v=0.6.0 HTTP/1.1\r\nHost: homea.example.com\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\n\r\n',
      'latin1',
    );
    const upgradeResponse = Buffer.from(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\n\r\n',
      'latin1',
    );
    const serverStreamPart1 = Buffer.concat([Buffer.from('A\x20\x00', 'latin1'), randomBytes(32)]);
    const serverStreamPart2 = Buffer.concat([
      Buffer.from('F\x08\x40\r\n\r\n', 'latin1'),
      randomBytes(16_388),
    ]);
    const clientStreamPart1 = Buffer.from('/alive?id=0a1b2c&c=1&sig=abcd\n', 'latin1');
    const clientStreamPart2 = Buffer.concat([
      Buffer.from('/button?id=0a1b2c&e=1&c=2\r\n\r\n', 'latin1'),
      randomBytes(1024),
    ]);

    const expectedToHome = Buffer.concat([upgradeRequest, clientStreamPart1, clientStreamPart2]);
    const expectedToClient = Buffer.concat([upgradeResponse, serverStreamPart1, serverStreamPart2]);

    let receivedAtHome: Buffer = Buffer.alloc(0);
    const wall = await startStandIn((socket) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let upgraded = false;
      socket.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
        total += chunk.length;
        if (!upgraded && total >= upgradeRequest.length) {
          upgraded = true;
          socket.write(upgradeResponse);
          socket.write(serverStreamPart1);
        }
        if (total === expectedToHome.length) {
          receivedAtHome = Buffer.concat(chunks);
          socket.end(serverStreamPart2);
        }
      });
    });

    const { port } = await startTestRouter({
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: wall.port, dashboard: 1 } }
          : { state: 'unknown' },
    });

    const receivedAtClient = await new Promise<Buffer>((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const chunks: Buffer[] = [];
      let total = 0;
      let sentRest = false;
      client.on('error', reject);
      client.on('connect', () => {
        client.write(upgradeRequest);
      });
      client.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
        total += chunk.length;
        if (!sentRest && total >= upgradeResponse.length + serverStreamPart1.length) {
          sentRest = true;
          client.write(clientStreamPart1);
          client.write(clientStreamPart2);
        }
      });
      client.on('end', () => {
        client.end();
        resolve(Buffer.concat(chunks));
      });
    });

    expect(receivedAtHome.equals(expectedToHome)).toBe(true);
    expect(receivedAtClient.equals(expectedToClient)).toBe(true);
  });

  it('forwards GET /healthz to a real Flightdeck server byte for byte identically to a direct request', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-router-'));
    const homeHost = 'k7m2q9xw4d.example.com';
    let running: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      running = await startServer({
        dataDir: join(tempDir, 'data'),
        pluginsDir: defaultPluginsDir,
        discovery: false,
        apiPort: 0,
        apiHost: '127.0.0.1',
        wallPort: 0,
        wallHost: '127.0.0.1',
        allowedHosts: [homeHost],
        passwordCost: 1024,
      });

      const activeServer = running;
      const { port: routerPort } = await startTestRouter({
        domain: 'example.com',
        frontDoor: { name: 'app.example.com', port: 1 },
        lookup: (name) =>
          name === 'k7m2q9xw4d'
            ? {
                state: 'running',
                ports: { wall: activeServer.wallPort, dashboard: activeServer.apiPort },
              }
            : { state: 'unknown' },
      });

      const rawHealthz = `GET /healthz HTTP/1.0\r\nHost: ${homeHost}\r\n\r\n`;

      let directAnswer: Buffer = Buffer.alloc(0);
      let routedAnswer: Buffer = Buffer.alloc(0);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const msIntoSecond = Date.now() % 1000;
        if (msIntoSecond > 800) {
          await new Promise<void>((resolve) => setTimeout(resolve, 1010 - msIntoSecond));
        }
        const beforeSec = Math.floor(Date.now() / 1000);
        directAnswer = await sendRawRequest(activeServer.wallPort, rawHealthz);
        routedAnswer = await sendRawRequest(routerPort, rawHealthz);
        const afterSec = Math.floor(Date.now() / 1000);
        if (beforeSec === afterSec) {
          break;
        }
      }

      expect(routedAnswer.equals(directAnswer)).toBe(true);
      expect(routedAnswer.toString('latin1').endsWith('\r\n\r\nok')).toBe(true);
      const parsed = parseAsWallFirmware(routedAnswer);
      expect(parsed.bad).toBe(false);
      expect(parsed.done).toBe(true);
      expect(parsed.code).toBe(200);
      expect(parsed.body.toString('utf8')).toBe('ok');
    } finally {
      await running?.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces the default 4096-byte head limit at 4096 and 4097 bytes without overriding maxHeadBytes', async () => {
    const receivedPayloads: Buffer[] = [];
    let expectedLength = 0;
    const home = await startStandIn((socket) => {
      const chunks: Buffer[] = [];
      let total = 0;
      socket.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
        total += chunk.length;
        if (total >= expectedLength) {
          receivedPayloads.push(Buffer.concat(chunks));
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    let lookupCalls = 0;
    const defaultServer = createRouter({
      domain: 'example.com',
      frontDoor: { name: 'app.example.com', port: 1 },
      lookup: (name) => {
        lookupCalls += 1;
        return name === 'homea'
          ? { state: 'running', ports: { wall: home.port, dashboard: home.port } }
          : { state: 'unknown' };
      },
    });
    activeRouters.push(defaultServer);
    const port = await listenServer(defaultServer);

    const buildHeadOfLength = (totalByteLength: number): Buffer => {
      const prefix = 'POST /api/boundary HTTP/1.1\r\nHost: homea.example.com\r\nX-Pad: ';
      const suffix = '\r\n\r\n';
      const padLength = totalByteLength - prefix.length - suffix.length;
      return Buffer.from(`${prefix}${'p'.repeat(padLength)}${suffix}`, 'latin1');
    };

    const head4096 = buildHeadOfLength(4096);
    expect(head4096.length).toBe(4096);

    expectedLength = 4096;
    const singleChunkReply = await sendRawRequest(port, head4096);
    expect(singleChunkReply.toString('latin1').endsWith('\r\n\r\nok')).toBe(true);
    expect(receivedPayloads).toHaveLength(1);
    expect(receivedPayloads[0]?.equals(head4096)).toBe(true);

    for (const splitOffset of [4094, 4095]) {
      expectedLength = 4096;
      const accepted = new Promise<net.Socket>((resolve) => {
        defaultServer.once('connection', resolve);
      });
      const splitReply = await new Promise<Buffer>((resolve, reject) => {
        const client = trackClient(net.connect(port, '127.0.0.1'));
        client.setNoDelay(true);
        const chunks: Buffer[] = [];
        client.on('error', reject);
        client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        client.on('end', () => client.end());
        client.on('close', () => resolve(Buffer.concat(chunks)));
        client.on('connect', () => {
          void (async () => {
            const routerSide = await accepted;
            const firstArrived = new Promise<void>((r) => routerSide.once('data', () => r()));
            client.write(head4096.subarray(0, splitOffset));
            await firstArrived;
            client.write(head4096.subarray(splitOffset));
          })();
        });
      });
      expect(splitReply.toString('latin1').endsWith('\r\n\r\nok')).toBe(true);
      expect(receivedPayloads.at(-1)?.equals(head4096)).toBe(true);
    }

    const bodyAfter4096 = randomBytes(2048);
    const combined4096AndBody = Buffer.concat([head4096, bodyAfter4096]);
    expectedLength = combined4096AndBody.length;
    const withBodyReply = await sendRawRequest(port, combined4096AndBody);
    expect(withBodyReply.toString('latin1').endsWith('\r\n\r\nok')).toBe(true);
    expect(receivedPayloads.at(-1)?.equals(combined4096AndBody)).toBe(true);

    const connectionsBeforeRefusal = home.connections;
    const lookupsBeforeRefusal = lookupCalls;
    const head4097 = buildHeadOfLength(4097);
    expect(head4097.length).toBe(4097);
    expectedLength = 4097;

    const refusedSingle = await new Promise<Buffer>((resolve) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const chunks: Buffer[] = [];
      client.on('error', () => {});
      client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      client.on('close', () => resolve(Buffer.concat(chunks)));
      client.on('connect', () => {
        client.write(head4097);
      });
    });
    expect(refusedSingle.length).toBe(0);
    expect(home.connections).toBe(connectionsBeforeRefusal);
    expect(lookupCalls).toBe(lookupsBeforeRefusal);

    const acceptedForSplitRefusal = new Promise<net.Socket>((resolve) => {
      defaultServer.once('connection', resolve);
    });
    const refusedSplit = await new Promise<Buffer>((resolve) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      const chunks: Buffer[] = [];
      client.on('error', () => {});
      client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      client.on('close', () => resolve(Buffer.concat(chunks)));
      client.on('connect', () => {
        void (async () => {
          const routerSide = await acceptedForSplitRefusal;
          const firstArrived = new Promise<void>((r) => routerSide.once('data', () => r()));
          client.write(head4097.subarray(0, 4095));
          await firstArrived;
          if (!client.destroyed) {
            client.write(head4097.subarray(4095));
          }
        })();
      });
    });
    expect(refusedSplit.length).toBe(0);
    expect(home.connections).toBe(connectionsBeforeRefusal);
    expect(lookupCalls).toBe(lookupsBeforeRefusal);
  });

  it('agrees with real node:http servers on Host and path or refuses ambiguous and smuggling heads', async () => {
    interface SeenHttpRequest {
      readonly server: string;
      readonly method: string;
      readonly url: string;
      readonly hostHeader: string | undefined;
      readonly rawHeaders: readonly string[];
    }

    const seen: SeenHttpRequest[] = [];
    const httpServers: http.Server[] = [];

    const startHttpEndpoint = async (
      label: string,
      expectedHost: string,
    ): Promise<{
      readonly server: http.Server;
      readonly port: number;
      readonly tcpConnections: () => number;
    }> => {
      let tcpCount = 0;
      const sockets = new Set<net.Socket>();
      const server = http.createServer((req, res) => {
        const entry: SeenHttpRequest = {
          server: label,
          method: req.method ?? '',
          url: req.url ?? '',
          hostHeader: req.headers.host,
          rawHeaders: [...req.rawHeaders],
        };
        seen.push(entry);
        req.resume();
        req.on('end', () => {
          if (!isAllowedDashboardHost(req.headers.host, [expectedHost])) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('forbidden');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ server: label, url: entry.url, host: entry.hostHeader }));
        });
      });
      server.on('connection', (sock) => {
        tcpCount += 1;
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });
      httpServers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }
      return {
        server,
        port: address.port,
        tcpConnections: () => tcpCount,
      };
    };

    try {
      const homeAWall = await startHttpEndpoint('homea:wall', 'homea.example.com');
      const homeADash = await startHttpEndpoint('homea:dash', 'homea.example.com');
      const homeBWall = await startHttpEndpoint('homeb:wall', 'homeb.example.com');
      const homeBDash = await startHttpEndpoint('homeb:dash', 'homeb.example.com');
      const frontDoor = await startHttpEndpoint('door', 'app.example.com');

      const { port } = await startTestRouter({
        domain: 'example.com',
        frontDoor: { name: 'app.example.com', port: frontDoor.port },
        lookup: (name) => {
          if (name === 'homea') {
            return { state: 'running', ports: { wall: homeAWall.port, dashboard: homeADash.port } };
          }
          if (name === 'homeb') {
            return { state: 'running', ports: { wall: homeBWall.port, dashboard: homeBDash.port } };
          }
          return { state: 'unknown' };
        },
      });

      const refused400Heads = [
        'GET / HTTP/1.1\r\nHost: homea.example.com\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nhost: homeb.example.com\r\nHOST: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: homea.example.com\r\n homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nX-Fold: 1\r\n\tHost: homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nX-Line: 1\nHost: homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET /secret HTTP/1.1\r\nHost: homeb.example.com\r\n\nGET / HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nX-Cr: 1\rHost: homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost : homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost\t: homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\n Host: homeb.example.com\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET http://homeb.example.com/wall HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'CONNECT homeb.example.com:443 HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'OPTIONS * HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
        'GET /healthz HTTP/1.0\r\n\r\n',
        '\r\nGET / HTTP/1.1\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: homea.example.com\x00.homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: \x0bhomea.example.com\r\nConnection: close\r\n\r\n',
      ];

      for (const raw of refused400Heads) {
        const reply = await sendRawRequest(port, Buffer.from(raw, 'latin1'));
        expect(reply.toString('latin1').startsWith('HTTP/1.0 400 Bad Request\r\n')).toBe(true);
      }

      const refused404Heads = [
        'GET / HTTP/1.1\r\nHost: \xa0homea.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: homea.example.com@homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: homea.example.com, homeb.example.com\r\nConnection: close\r\n\r\n',
        'GET / HTTP/1.1\r\nHost: homea.example.com :443\r\nConnection: close\r\n\r\n',
      ];

      for (const raw of refused404Heads) {
        const reply = await sendRawRequest(port, Buffer.from(raw, 'latin1'));
        expect(reply.toString('latin1').startsWith('HTTP/1.0 404 Not Found\r\n')).toBe(true);
      }

      expect(seen).toHaveLength(0);
      expect(homeAWall.tcpConnections()).toBe(0);
      expect(homeADash.tcpConnections()).toBe(0);
      expect(homeBWall.tcpConnections()).toBe(0);
      expect(homeBDash.tcpConnections()).toBe(0);
      expect(frontDoor.tcpConnections()).toBe(0);

      const normalizeSeenHost = (raw: string | undefined): string => {
        const stripped = (raw ?? '')
          .replace(/^[ \t]+|[ \t]+$/g, '')
          .toLowerCase()
          .replace(/:\d+$/, '');
        return stripped.endsWith('.') ? stripped.slice(0, -1) : stripped;
      };

      const validCases = [
        {
          raw: 'GET /wall?id=0a1b2c HTTP/1.1\r\nHost: HOMEA.EXAMPLE.COM:8443\r\nConnection: close\r\n\r\n',
          expectedServer: 'homea:wall',
          expectedHost: 'homea.example.com',
          expectedPath: '/wall',
          expectedUrl: '/wall?id=0a1b2c',
        },
        {
          raw: 'GET /api/x?next=/wall HTTP/1.1\r\nHost:\tHOMEA.EXAMPLE.COM.:443 \r\nConnection: close\r\n\r\n',
          expectedServer: 'homea:dash',
          expectedHost: 'homea.example.com',
          expectedPath: '/api/x',
          expectedUrl: '/api/x?next=/wall',
        },
        {
          raw: 'GET //homeb.example.com/wall HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
          expectedServer: 'homea:dash',
          expectedHost: 'homea.example.com',
          expectedPath: '//homeb.example.com/wall',
          expectedUrl: '//homeb.example.com/wall',
        },
        {
          raw: 'GET /a/../wall HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
          expectedServer: 'homea:dash',
          expectedHost: 'homea.example.com',
          expectedPath: '/a/../wall',
          expectedUrl: '/a/../wall',
        },
      ];

      for (const testCase of validCases) {
        seen.length = 0;
        const reply = await sendRawRequest(port, Buffer.from(testCase.raw, 'latin1'));
        expect(reply.toString('latin1').startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
        expect(seen).toHaveLength(1);
        const hit = seen[0]!;
        expect(hit.server).toBe(testCase.expectedServer);
        expect(normalizeSeenHost(hit.hostHeader)).toBe(testCase.expectedHost);
        expect(hit.url).toBe(testCase.expectedUrl);
        expect(hit.url.split('?')[0]).toBe(testCase.expectedPath);
      }

      expect(homeBWall.tcpConnections()).toBe(0);
      expect(homeBDash.tcpConnections()).toBe(0);

      seen.length = 0;
      const clTeSmuggle =
        'POST /api/x HTTP/1.1\r\nHost: homea.example.com\r\nContent-Length: 73\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /wall HTTP/1.1\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n';
      const teClSmuggle =
        'POST /api/x HTTP/1.1\r\nHost: homea.example.com\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n0\r\n\r\nGET /wall HTTP/1.1\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n';

      for (const smuggle of [clTeSmuggle, teClSmuggle]) {
        const reply = await sendRawRequest(port, Buffer.from(smuggle, 'latin1'));
        expect(reply.toString('latin1').startsWith('HTTP/1.1 400 Bad Request\r\n')).toBe(true);
      }
      expect(seen).toHaveLength(0);
      expect(homeBWall.tcpConnections()).toBe(0);
      expect(homeBDash.tcpConnections()).toBe(0);

      const chunkedKeepAlive =
        'POST /api/first HTTP/1.1\r\nHost: homea.example.com\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /wall HTTP/1.1\r\nHost: homeb.example.com\r\nConnection: close\r\n\r\n';
      const keepAliveReply = await sendRawRequest(port, Buffer.from(chunkedKeepAlive, 'latin1'));
      const keepAliveText = keepAliveReply.toString('latin1');
      expect(keepAliveText).toContain('HTTP/1.1 200 OK');
      expect(keepAliveText).toContain('HTTP/1.1 403 Forbidden');
      expect(seen).toHaveLength(2);
      expect(seen[0]?.server).toBe('homea:dash');
      expect(normalizeSeenHost(seen[0]?.hostHeader)).toBe('homea.example.com');
      expect(seen[1]?.server).toBe('homea:dash');
      expect(normalizeSeenHost(seen[1]?.hostHeader)).toBe('homeb.example.com');
      expect(homeBWall.tcpConnections()).toBe(0);
      expect(homeBDash.tcpConnections()).toBe(0);
    } finally {
      for (const srv of httpServers) {
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it('destroys clients that never close after 400, 404, 503, or upstream end once lingerMs passes', async () => {
    const tempServer = net.createServer();
    const closedPort = await listenServer(tempServer);
    await closeNetServer(tempServer);

    const home = await startStandIn((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    const expected400 = Buffer.from(
      'HTTP/1.0 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nbad request',
      'utf8',
    );
    const expected404 = Buffer.from(
      'HTTP/1.0 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found',
      'utf8',
    );
    const expected503 = Buffer.from(
      'HTTP/1.0 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 19\r\nConnection: close\r\n\r\nservice unavailable',
      'utf8',
    );
    const expected200 = Buffer.from(
      'HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok',
      'utf8',
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server: routerServer, port } = await startTestRouter({
        lookup: (name) => {
          if (name === 'homea') return { state: 'running', ports: { wall: home.port, dashboard: home.port } };
          if (name === 'starting1') return { state: 'starting' };
          if (name === 'refused1') {
            return { state: 'running', ports: { wall: closedPort, dashboard: closedPort } };
          }
          return { state: 'unknown' };
        },
      });

      const cases: ReadonlyArray<{ readonly request: string; readonly expected: Buffer }> = [
        { request: 'x\r\n\r\n', expected: expected400 },
        { request: 'GET /healthz HTTP/1.0\r\nHost: missing1.example.com\r\n\r\n', expected: expected404 },
        { request: 'GET /healthz HTTP/1.0\r\nHost: starting1.example.com\r\n\r\n', expected: expected503 },
        { request: 'GET /healthz HTTP/1.0\r\nHost: refused1.example.com\r\n\r\n', expected: expected503 },
        { request: 'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n', expected: expected200 },
      ];

      for (const testCase of cases) {
        const accepted = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
        client.setNoDelay(true);
        client.on('error', () => {});
        const chunks: Buffer[] = [];
        const endedPromise = new Promise<Buffer>((resolve) => {
          client.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          client.once('end', () => resolve(Buffer.concat(chunks)));
        });

        client.on('connect', () => {
          client.write(testCase.request);
        });

        const routerSide = await accepted;
        let routerClosed = false;
        const routerClosedPromise = new Promise<void>((resolve) => {
          routerSide.once('close', () => {
            routerClosed = true;
            resolve();
          });
        });
        const reply = await endedPromise;
        expect(reply.equals(testCase.expected)).toBe(true);
        expect(await getServerConnectionCount(routerServer)).toBe(1);

        vi.advanceTimersByTime(1999);
        expect(routerSide.destroyed).toBe(false);
        expect(routerClosed).toBe(false);
        expect(await getServerConnectionCount(routerServer)).toBe(1);

        vi.advanceTimersByTime(1);
        expect(routerSide.destroyed).toBe(true);
        await routerClosedPromise;
        expect(await getServerConnectionCount(routerServer)).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        client.destroy();
      }

      const customRouter = await startTestRouter({
        lingerMs: 350,
        lookup: () => ({ state: 'unknown' }),
      });
      const acceptedCustom = new Promise<net.Socket>((resolve) => {
        customRouter.server.once('connection', resolve);
      });
      const customClient = trackClient(
        net.connect({ port: customRouter.port, host: '127.0.0.1', allowHalfOpen: true }),
      );
      customClient.setNoDelay(true);
      customClient.on('error', () => {});
      const customEnded = new Promise<void>((resolve) => {
        customClient.resume();
        customClient.once('end', () => resolve());
      });
      customClient.on('connect', () => {
        customClient.write('x\r\n\r\n');
      });
      const customRouterSide = await acceptedCustom;
      const customRouterClosed = new Promise<void>((resolve) => {
        customRouterSide.once('close', () => resolve());
      });
      await customEnded;

      vi.advanceTimersByTime(349);
      expect(customRouterSide.destroyed).toBe(false);
      expect(await getServerConnectionCount(customRouter.server)).toBe(1);
      vi.advanceTimersByTime(1);
      expect(customRouterSide.destroyed).toBe(true);
      await customRouterClosed;
      expect(await getServerConnectionCount(customRouter.server)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      customClient.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not buffer megabytes sent after 400 and destroys the socket within lingerMs', async () => {
    const { server: routerServer, port } = await startTestRouter({
      lingerMs: 120,
      lookup: () => ({ state: 'unknown' }),
    });

    const accepted = new Promise<net.Socket>((resolve) => {
      routerServer.once('connection', resolve);
    });

    const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
    client.setNoDelay(true);
    client.on('error', () => {});
    const replyChunks: Buffer[] = [];
    const replyEnded = new Promise<Buffer>((resolve) => {
      client.on('data', (chunk) => replyChunks.push(Buffer.from(chunk)));
      client.once('end', () => resolve(Buffer.concat(replyChunks)));
    });

    client.on('connect', () => {
      client.write('x\r\n\r\n');
    });

    const routerSide = await accepted;
    let routerClosed = false;
    const routerClosedPromise = new Promise<void>((resolve) => {
      routerSide.once('close', () => {
        routerClosed = true;
        resolve();
      });
    });
    let peakRouterReadable = 0;
    routerSide.on('data', () => {
      if (routerSide.readableLength > peakRouterReadable) {
        peakRouterReadable = routerSide.readableLength;
      }
    });

    const reply = await replyEnded;
    expect(reply.toString('latin1').startsWith('HTTP/1.0 400 Bad Request\r\n')).toBe(true);

    const block = Buffer.alloc(64 * 1024, 0x61);
    const totalBlocks = 128;
    let sentBlocks = 0;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const pump = () => {
        while (sentBlocks < totalBlocks && !client.destroyed && !settled) {
          sentBlocks += 1;
          if (routerSide.readableLength > peakRouterReadable) {
            peakRouterReadable = routerSide.readableLength;
          }
          if (!client.write(block)) {
            client.once('drain', pump);
            return;
          }
        }
        done();
      };
      void routerClosedPromise.then(done);
      client.once('close', done);
      pump();
    });

    await waitForCondition(() => routerSide.destroyed, 200);
    await routerClosedPromise;
    expect(routerClosed).toBe(true);
    expect(peakRouterReadable).toBe(0);
    expect(routerSide.bytesRead).toBeLessThan(512 * 1024);
    await waitForCondition(async () => (await getServerConnectionCount(routerServer)) === 0);
    client.destroy();
  });

  it('delivers a long answer in full when the client ends its side first', async () => {
    const responseBody = randomBytes(2 * 1024 * 1024);
    const responseHead = Buffer.from(
      `HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${responseBody.length}\r\nConnection: close\r\n\r\n`,
      'latin1',
    );
    const fullResponse = Buffer.concat([responseHead, responseBody]);
    const expectedHash = createHash('sha256').update(fullResponse).digest('hex');

    let upstreamSawClientEnd = false;
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    let markClientEndedAtHome!: () => void;
    const clientEndedAtHome = new Promise<void>((resolve) => {
      markClientEndedAtHome = resolve;
    });

    const halfOpenSockets = new Set<net.Socket>();
    const halfOpenServer = net.createServer({ allowHalfOpen: true }, (socket) => {
      socket.setNoDelay(true);
      halfOpenSockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => halfOpenSockets.delete(socket));
      socket.resume();
      socket.once('end', () => {
        upstreamSawClientEnd = true;
        markClientEndedAtHome();
        void responseGate.then(() => {
          const stepSize = 64 * 1024;
          let offset = 0;
          const sendMore = () => {
            while (offset < fullResponse.length && !socket.destroyed) {
              const next = Math.min(offset + stepSize, fullResponse.length);
              const ok = socket.write(fullResponse.subarray(offset, next));
              offset = next;
              if (!ok && offset < fullResponse.length) {
                socket.once('drain', sendMore);
                return;
              }
            }
            if (!socket.destroyed) {
              socket.end();
            }
          };
          sendMore();
        });
      });
    });
    const halfOpenPort = await listenServer(halfOpenServer);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server: routerServer, port } = await startTestRouter({
        lingerMs: 100,
        lookup: (name) =>
          name === 'homea'
            ? { state: 'running', ports: { wall: halfOpenPort, dashboard: halfOpenPort } }
            : { state: 'unknown' },
      });

      const receivedHash = createHash('sha256');
      let receivedBytes = 0;
      const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
      client.setNoDelay(true);
      const clientDone = new Promise<void>((resolve, reject) => {
        client.on('error', reject);
        client.on('data', (chunk) => {
          receivedHash.update(chunk);
          receivedBytes += chunk.length;
        });
        client.once('end', () => resolve());
      });

      client.on('connect', () => {
        client.end('GET /film HTTP/1.0\r\nHost: homea.example.com\r\n\r\n');
      });

      await clientEndedAtHome;
      expect(upstreamSawClientEnd).toBe(true);
      vi.advanceTimersByTime(5_000);
      expect(client.destroyed).toBe(false);

      releaseResponse();
      await clientDone;
      expect(receivedBytes).toBe(fullResponse.length);
      expect(receivedHash.digest('hex')).toBe(expectedHash);

      await waitForImmediateCondition(async () => (await getServerConnectionCount(routerServer)) === 0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await closeNetServer(halfOpenServer, halfOpenSockets);
    }
  });

  it('caps concurrent connections with maxConnections without dialing upstream and serves again after close', async () => {
    const heldAtHome: net.Socket[] = [];
    const home = await startStandIn((socket) => {
      heldAtHome.push(socket);
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          socket.write('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    const defaultRouter = createRouter({
      domain: 'example.com',
      frontDoor: { name: 'app.example.com', port: 1 },
      lookup: () => ({ state: 'unknown' }),
    });
    expect(defaultRouter.maxConnections).toBe(4096);

    for (const invalidLinger of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() =>
        createRouter({
          domain: 'example.com',
          frontDoor: { name: 'app.example.com', port: 1 },
          lookup: () => ({ state: 'unknown' }),
          lingerMs: invalidLinger,
        }),
      ).toThrow('Invalid router linger timeout.');
    }

    for (const invalidCap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createRouter({
          domain: 'example.com',
          frontDoor: { name: 'app.example.com', port: 1 },
          lookup: () => ({ state: 'unknown' }),
          maxConnections: invalidCap,
        }),
      ).toThrow('Invalid router connection limit.');
    }

    const limit = 3;
    let lookupCalls = 0;
    const { server: routerServer, port } = await startTestRouter({
      maxConnections: limit,
      maxUndecided: 1,
      maxFrontDoor: 1,
      maxPerHome: 1,
      lookup: (name) => {
        lookupCalls += 1;
        return /^home[0-9]$/.test(name)
          ? { state: 'running', ports: { wall: home.port, dashboard: home.port } }
          : { state: 'unknown' };
      },
    });
    expect(routerServer.maxConnections).toBe(limit);

    const activeHolders: net.Socket[] = [];
    for (let i = 0; i < limit; i += 1) {
      const sock = await new Promise<net.Socket>((resolve, reject) => {
        const client = trackClient(net.connect(port, '127.0.0.1'));
        client.setNoDelay(true);
        let text = '';
        client.on('error', reject);
        client.on('connect', () => {
          client.write(`GET /wall HTTP/1.0\r\nHost: home${i}.example.com\r\n\r\n`);
        });
        client.on('data', (chunk) => {
          text += chunk.toString('latin1');
          if (text.endsWith('ok')) {
            client.off('error', reject);
            client.on('error', () => {});
            resolve(client);
          }
        });
      });
      activeHolders.push(sock);
    }

    expect(home.connections).toBe(limit);
    expect(lookupCalls).toBe(limit * 2);
    expect(await getServerConnectionCount(routerServer)).toBe(limit);

    const excessBytes = await new Promise<Buffer>((resolve, reject) => {
      const excess = trackClient(net.connect(port, '127.0.0.1'));
      excess.setNoDelay(true);
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        excess.destroy();
        reject(new Error('Excess connection remained open past maxConnections cap'));
      }, 300);
      excess.on('error', () => {});
      excess.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      excess.on('connect', () => {
        excess.write('GET /wall HTTP/1.0\r\nHost: home3.example.com\r\n\r\n');
      });
      excess.on('close', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
    });

    expect(excessBytes.length).toBe(0);
    expect(home.connections).toBe(limit);
    expect(lookupCalls).toBe(limit * 2);

    const releasedClient = activeHolders.shift()!;
    const releasedHome = heldAtHome.shift()!;
    releasedHome.destroy();
    releasedClient.destroy();
    await waitForCondition(async () => (await getServerConnectionCount(routerServer)) === limit - 1);

    const nextReply = await new Promise<string>((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      let text = '';
      client.on('error', reject);
      client.on('connect', () => {
        client.write('GET /healthz HTTP/1.0\r\nHost: home0.example.com\r\n\r\n');
      });
      client.on('data', (chunk) => {
        text += chunk.toString('latin1');
        if (text.endsWith('ok')) {
          client.destroy();
          resolve(text);
        }
      });
    });

    expect(nextReply).toContain('HTTP/1.0 200 OK');
    expect(home.connections).toBe(limit + 1);
    expect(lookupCalls).toBe((limit + 1) * 2);
  });

  it('enables 60-second TCP keep-alive on accepted client sockets and leaves zero timers after varied traffic', async () => {
    const keepAliveSpy = vi.spyOn(net.Socket.prototype, 'setKeepAlive');
    try {
      const tempServer = net.createServer();
      const closedPort = await listenServer(tempServer);
      await closeNetServer(tempServer);

      let latestHomeSocket: net.Socket | undefined;
      const home = await startStandIn((socket) => {
        latestHomeSocket = socket;
        socket.on('data', (chunk) => {
          const text = chunk.toString('latin1');
          if (text.includes('GET /hold ')) {
            socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nhold');
            return;
          }
          if (text.includes('\r\n\r\n')) {
            socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
          }
        });
      });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { server: routerServer, port } = await startTestRouter({
          lingerMs: 250,
          headTimeoutMs: 400,
          maxHeadBytes: 256,
          lookup: (name) => {
            if (name === 'homea') {
              return { state: 'running', ports: { wall: home.port, dashboard: home.port } };
            }
            if (name === 'starting1') return { state: 'starting' };
            if (name === 'refused1') {
              return { state: 'running', ports: { wall: closedPort, dashboard: closedPort } };
            }
            return { state: 'unknown' };
          },
        });

        keepAliveSpy.mockClear();
        const accepted = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const firstReply = await sendRawRequest(
          port,
          'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
        );
        const acceptedSocket = await accepted;
        expect(firstReply.toString('latin1').endsWith('\r\n\r\nok')).toBe(true);
        const acceptedKeepAliveCall = keepAliveSpy.mock.calls.find(
          (_call, idx) => keepAliveSpy.mock.instances[idx] === acceptedSocket,
        );
        expect(acceptedKeepAliveCall).toEqual([true, 60_000]);

        await new Promise<void>((resolve) => {
          const overHead = trackClient(net.connect(port, '127.0.0.1'));
          overHead.on('error', () => {});
          overHead.once('close', () => resolve());
          overHead.on('connect', () => {
            overHead.write('x'.repeat(300));
          });
        });

        await new Promise<void>((resolve) => {
          const truncated = trackClient(net.connect(port, '127.0.0.1'));
          truncated.on('error', () => {});
          truncated.once('close', () => resolve());
          truncated.on('connect', () => {
            truncated.end('GET /truncated HTTP/1.0\r\n');
          });
        });

        const floodAccepted = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const flooder = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
        flooder.setNoDelay(true);
        flooder.on('error', () => {});
        flooder.resume();
        const floodReplyEnded = new Promise<void>((resolve) => flooder.once('end', () => resolve()));
        flooder.on('connect', () => {
          flooder.write('x\r\n\r\n');
        });
        const floodRouterSide = await floodAccepted;
        const floodRouterClosed = new Promise<void>((resolve) => {
          floodRouterSide.once('close', () => resolve());
        });
        await floodReplyEnded;
        flooder.write(Buffer.alloc(32 * 1024, 0x7a));
        await floodRouterClosed;
        flooder.destroy();

        const abortedStream = await new Promise<net.Socket>((resolve, reject) => {
          const client = trackClient(net.connect(port, '127.0.0.1'));
          client.setNoDelay(true);
          let text = '';
          client.on('error', reject);
          client.on('connect', () => {
            client.write('GET /hold HTTP/1.0\r\nHost: homea.example.com\r\n\r\n');
          });
          client.on('data', (chunk) => {
            text += chunk.toString('latin1');
            if (text.endsWith('hold')) {
              client.off('error', reject);
              client.on('error', () => {});
              resolve(client);
            }
          });
        });
        const abortedClosed = new Promise<void>((resolve) => abortedStream.once('close', () => resolve()));
        latestHomeSocket?.destroy();
        await abortedClosed;

        const routerAcceptedSockets: net.Socket[] = [];
        const onRouterConn = (sock: net.Socket) => {
          routerAcceptedSockets.push(sock);
        };
        routerServer.on('connection', onRouterConn);

        const openLingering = (req: string) =>
          new Promise<net.Socket>((resolve) => {
            const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
            client.setNoDelay(true);
            client.on('error', () => {});
            client.resume();
            client.once('end', () => resolve(client));
            client.on('connect', () => {
              client.write(req);
            });
          });

        const lingerers = await Promise.all([
          openLingering('x\r\n\r\n'),
          openLingering('GET / HTTP/1.0\r\nHost: unknown.example.com\r\n\r\n'),
          openLingering('GET / HTTP/1.0\r\nHost: starting1.example.com\r\n\r\n'),
          openLingering('GET / HTTP/1.0\r\nHost: refused1.example.com\r\n\r\n'),
          openLingering('GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n'),
        ]);
        expect(await getServerConnectionCount(routerServer)).toBe(5);

        const stalledAccepted = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const stalled = trackClient(net.connect(port, '127.0.0.1'));
        stalled.on('error', () => {});
        stalled.on('connect', () => {
          stalled.write('GET /incomplete HTTP/1.0\r\n');
        });
        const stalledRouterSide = await stalledAccepted;
        await new Promise<void>((resolve) => stalledRouterSide.once('data', () => resolve()));
        routerServer.off('connection', onRouterConn);

        const routerSidesClosed = Promise.all(
          routerAcceptedSockets.map((sock) =>
            sock.destroyed
              ? Promise.resolve()
              : new Promise<void>((resolve) => sock.once('close', () => resolve())),
          ),
        );

        vi.advanceTimersByTime(250);
        expect(await getServerConnectionCount(routerServer)).toBe(1);

        vi.advanceTimersByTime(150);
        await routerSidesClosed;

        await waitForImmediateCondition(
          async () =>
            home.sockets.size === 0 &&
            (await getServerConnectionCount(routerServer)) === 0 &&
            (await getServerConnectionCount(home.server)) === 0,
        );
        expect(vi.getTimerCount()).toBe(0);
        for (const sock of lingerers) {
          sock.destroy();
        }
        stalled.destroy();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      keepAliveSpy.mockRestore();
    }
  });

  const homeA: Lookup = (name) =>
    name === 'homea' ? { state: 'running', ports: { wall: 0, dashboard: 0 } } : { state: 'unknown' };

  function lookupAt(port: number): Lookup {
    return (name) => {
      const found = homeA(name);
      return found.state === 'running' ? { state: 'running', ports: { wall: port, dashboard: port } } : found;
    };
  }

  function holdWrites(socket: net.Socket): () => void {
    const held: (() => void)[] = [];
    socket._writev = undefined;
    socket._write = (chunk: unknown, encoding, callback) => {
      held.push(() => {
        socket._write(chunk, encoding, callback);
      });
    };
    return () => {
      Reflect.deleteProperty(socket, '_write');
      Reflect.deleteProperty(socket, '_writev');
      for (const run of held.splice(0)) run();
    };
  }

  function answerOf(bodySize: number): Buffer {
    return Buffer.concat([
      Buffer.from(
        `HTTP/1.0 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${bodySize}\r\nConnection: close\r\n\r\n`,
        'latin1',
      ),
      randomBytes(bodySize),
    ]);
  }

  async function heldClient(options: { readonly flushMs?: number }): Promise<{
    readonly server: net.Server;
    readonly client: net.Socket;
    readonly routerSide: net.Socket;
    readonly answer: Buffer;
    readonly release: () => void;
  }> {
    const answer = answerOf(20_000);
    const home = await startStandIn((socket) => {
      socket.once('data', () => {
        socket.end(answer);
      });
    });
    const { server, port } = await startTestRouter({
      lingerMs: 2_000,
      flushMs: options.flushMs,
      lookup: lookupAt(home.port),
    });
    const accepted = new Promise<net.Socket>((resolve) => {
      server.once('connection', resolve);
    });
    const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
    client.on('error', () => {});
    const routerSide = await accepted;
    const release = holdWrites(routerSide);
    client.write('GET /firmware.bin HTTP/1.0\r\nHost: homea.example.com\r\n\r\n');
    await waitForImmediateCondition(() => routerSide.writableEnded, 200_000);
    return { server, client, routerSide, answer, release };
  }

  it('keeps a client whose answer is not written out yet past the linger time, and then delivers it in full', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server, client, routerSide, answer, release } = await heldClient({ flushMs: 30_000 });
      const received: Buffer[] = [];
      client.on('data', (piece: Buffer) => received.push(piece));
      const ended = new Promise<void>((resolve) => {
        client.once('end', () => {
          client.end();
          resolve();
        });
      });

      expect(routerSide.writableFinished).toBe(false);
      expect(routerSide.writableLength).toBe(answer.length);

      vi.advanceTimersByTime(12_000);
      expect(routerSide.destroyed).toBe(false);
      expect(received).toEqual([]);

      const closed = new Promise<void>((resolve) => {
        routerSide.once('close', () => resolve());
      });
      release();
      await ended;

      expect(Buffer.concat(received).equals(answer)).toBe(true);
      await closed;
      expect(await getServerConnectionCount(server)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts the linger time only from the moment the answer was written out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server, client, routerSide, answer, release } = await heldClient({ flushMs: 30_000 });
      let size = 0;
      client.on('data', (piece: Buffer) => {
        size += piece.length;
      });
      const all = new Promise<void>((resolve) => {
        client.once('end', resolve);
      });
      const closed = new Promise<void>((resolve) => {
        routerSide.once('close', () => resolve());
      });

      vi.advanceTimersByTime(29_000);
      release();
      await all;
      expect(size).toBe(answer.length);
      expect(routerSide.writableFinished).toBe(true);

      vi.advanceTimersByTime(1_999);
      expect(routerSide.destroyed).toBe(false);
      expect(await getServerConnectionCount(server)).toBe(1);

      vi.advanceTimersByTime(1);
      expect(routerSide.destroyed).toBe(true);
      await closed;
      expect(await getServerConnectionCount(server)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that is not written out yet when the client sends more than the router reads after its end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server, client, routerSide, answer, release } = await heldClient({ flushMs: 30_000 });
      const received: Buffer[] = [];
      client.on('data', (piece: Buffer) => received.push(piece));
      const ended = new Promise<void>((resolve) => {
        client.once('end', resolve);
      });
      const closed = new Promise<void>((resolve) => {
        routerSide.once('close', () => resolve());
      });

      const before = routerSide.bytesRead;
      client.write(Buffer.alloc(16_385, 0x61));
      await waitForImmediateCondition(() => routerSide.bytesRead - before >= 16_385, 200_000);
      await waitForImmediateCondition(() => routerSide.isPaused(), 200_000);
      expect(routerSide.destroyed).toBe(false);
      expect(received).toEqual([]);

      release();
      await ended;
      expect(Buffer.concat(received).equals(answer)).toBe(true);

      await closed;
      expect(await getServerConnectionCount(server)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a client that does not take its answer within the flush time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { server, routerSide } = await heldClient({});
      const closed = new Promise<void>((resolve) => {
        routerSide.once('close', () => resolve());
      });

      vi.advanceTimersByTime(29_999);
      expect(routerSide.destroyed).toBe(false);
      expect(await getServerConnectionCount(server)).toBe(1);

      vi.advanceTimersByTime(1);
      expect(routerSide.destroyed).toBe(true);
      await closed;
      expect(await getServerConnectionCount(server)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'refuses a flush time of %s',
    (flushMs) => {
      expect(() =>
        createRouter({
          domain: 'example.com',
          frontDoor: { name: 'app.example.com', port: 1 },
          lookup: () => ({ state: 'unknown' }),
          flushMs,
        }),
      ).toThrow('Invalid router flush timeout.');
    },
  );

  it('delivers 8 MB in full to a reader that is slower than the linger time', async () => {
    const answer = answerOf(8 * 1024 * 1024);
    const home = await startStandIn((socket) => {
      socket.once('data', () => {
        socket.end(answer);
      });
    });
    const { server, port } = await startTestRouter({ lingerMs: 50, lookup: lookupAt(home.port) });
    const client = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
    const hash = createHash('sha256');
    let size = 0;
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      client.once('error', reject);
      client.on('data', (piece: Buffer) => {
        hash.update(piece);
        size += piece.length;
        client.pause();
        setTimeout(() => client.resume(), 3);
      });
      client.once('end', () => {
        client.end();
        resolve();
      });
      client.write('GET /firmware.bin HTTP/1.0\r\nHost: homea.example.com\r\n\r\n');
    });

    expect(Date.now() - started).toBeGreaterThan(50);
    expect(size).toBe(answer.length);
    expect(hash.digest('hex')).toBe(createHash('sha256').update(answer).digest('hex'));
    await waitForCondition(async () => (await getServerConnectionCount(server)) === 0);
  });

  function openHeldHttpStream(port: number, requestHead: string, expectedTail: string): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      let text = '';
      let settled = false;
      const onPrematureClose = () => {
        if (!settled) {
          settled = true;
          reject(new Error(`Connection closed before receiving "${expectedTail}"`));
        }
      };
      client.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      client.on('close', onPrematureClose);
      client.on('connect', () => {
        client.write(requestHead);
      });
      client.on('data', (chunk) => {
        text += chunk.toString('latin1');
        if (!settled && text.endsWith(expectedTail)) {
          settled = true;
          client.off('close', onPrematureClose);
          client.on('error', () => {});
          resolve(client);
        }
      });
    });
  }

  function expectRefusedWithZeroBytes(port: number, payload?: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const sock = trackClient(net.connect(port, '127.0.0.1'));
      sock.setNoDelay(true);
      const chunks: Buffer[] = [];
      sock.on('error', () => {});
      sock.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      sock.on('connect', () => {
        if (payload !== undefined && !sock.destroyed) {
          sock.write(payload);
        }
      });
      sock.on('close', () => {
        resolve(Buffer.concat(chunks));
      });
      sock.setTimeout(300, () => {
        sock.destroy();
        reject(new Error('Expected connection to be refused by share limit'));
      });
    });
  }

  it('serves a /wall connection and a dashboard request for a running home when the front door share is full', async () => {
    const frontDoor = await startStandIn((socket) => {
      let pending = '';
      socket.on('data', (chunk) => {
        pending += chunk.toString('latin1');
        while (pending.includes('\r\n\r\n')) {
          pending = pending.slice(pending.indexOf('\r\n\r\n') + 4);
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndoor');
        }
      });
    });

    const homeWall = await startStandIn((socket) => {
      let greeted = false;
      socket.on('data', (chunk) => {
        if (!greeted && chunk.includes('\r\n\r\n')) {
          greeted = true;
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nwall-stream');
        }
      });
    });

    const homeDash = await startStandIn((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ndashboard');
        }
      });
    });

    const { port } = await startTestRouter({
      frontDoor: { name: 'app.example.com', port: frontDoor.port },
      maxConnections: 6,
      maxUndecided: 2,
      maxFrontDoor: 2,
      maxPerHome: 2,
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: homeWall.port, dashboard: homeDash.port } }
          : { state: 'unknown' },
    });

    const door1 = await openHeldHttpStream(port, 'GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n', 'door');
    const door2 = await openHeldHttpStream(port, 'GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n', 'door');
    expect(frontDoor.connections).toBe(2);

    for (let extra = 0; extra < 5; extra += 1) {
      const excessDoorBytes = await expectRefusedWithZeroBytes(
        port,
        'GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n',
      );
      expect(excessDoorBytes.length).toBe(0);
    }
    expect(frontDoor.connections).toBe(2);

    const repeatReply = new Promise<string>((resolve) => {
      door1.once('data', (chunk) => resolve(chunk.toString('latin1')));
    });
    door1.write('GET / HTTP/1.1\r\nHost: app.example.com\r\n\r\n');
    expect(await repeatReply).toContain('door');

    const wallStream = await openHeldHttpStream(
      port,
      'GET /wall?id=0a1b2c HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'wall-stream',
    );
    expect(homeWall.connections).toBe(1);

    const dashReply = await sendRawRequest(
      port,
      'GET /api/status HTTP/1.1\r\nHost: homea.example.com\r\nConnection: close\r\n\r\n',
    );
    expect(dashReply.toString('latin1').endsWith('\r\n\r\ndashboard')).toBe(true);
    expect(homeDash.connections).toBe(1);

    wallStream.destroy();
    door1.destroy();
    door2.destroy();
  });

  it('serves another home and the front door when one home share is full', async () => {
    const makeHoldServer = (tag: string) =>
      startStandIn((socket) => {
        let greeted = false;
        socket.on('data', (chunk) => {
          if (!greeted && chunk.includes('\r\n\r\n')) {
            greeted = true;
            socket.write(`HTTP/1.0 200 OK\r\nConnection: close\r\n\r\n${tag}`);
          }
        });
      });

    const frontDoor = await startStandIn((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndoor');
        }
      });
    });
    const homeA = await makeHoldServer('homea-ok');
    const homeB = await startStandIn((socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('latin1');
        if (raw.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nhomeb-ok');
        }
      });
    });

    let homeALookups = 0;
    const { port } = await startTestRouter({
      frontDoor: { name: 'app.example.com', port: frontDoor.port },
      maxConnections: 8,
      maxUndecided: 2,
      maxFrontDoor: 2,
      maxPerHome: 2,
      lookup: (name) => {
        if (name === 'homea') {
          homeALookups += 1;
          return { state: 'running', ports: { wall: homeA.port, dashboard: homeA.port } };
        }
        if (name === 'homeb') {
          return { state: 'running', ports: { wall: homeB.port, dashboard: homeB.port } };
        }
        return { state: 'unknown' };
      },
    });

    const heldA1 = await openHeldHttpStream(
      port,
      'GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'homea-ok',
    );
    const heldA2 = await openHeldHttpStream(
      port,
      'GET /api/live HTTP/1.1\r\nHost: homea.example.com\r\n\r\n',
      'homea-ok',
    );
    expect(homeA.connections).toBe(2);
    expect(homeALookups).toBe(4);

    const refusedHomeABytes = await expectRefusedWithZeroBytes(
      port,
      'GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
    );
    expect(refusedHomeABytes.length).toBe(0);
    expect(homeA.connections).toBe(2);

    const homeBWallReply = await sendRawRequest(
      port,
      'GET /healthz HTTP/1.0\r\nHost: homeb.example.com\r\n\r\n',
    );
    expect(homeBWallReply.toString('latin1').endsWith('\r\n\r\nhomeb-ok')).toBe(true);

    const homeBDashReply = await sendRawRequest(port, 'GET / HTTP/1.0\r\nHost: homeb.example.com\r\n\r\n');
    expect(homeBDashReply.toString('latin1').endsWith('\r\n\r\nhomeb-ok')).toBe(true);

    const doorReply = await sendRawRequest(port, 'GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n');
    expect(doorReply.toString('latin1').endsWith('\r\n\r\ndoor')).toBe(true);

    heldA1.destroy();
    heldA2.destroy();
  });

  it('refuses the next connection when the undecided share is full while an already targeted connection keeps working', async () => {
    let activeHomeSocket: net.Socket | undefined;
    const homeSeen: string[] = [];
    let notifyHomeData: (() => void) | undefined;
    const homeA = await startStandIn((socket) => {
      activeHomeSocket = socket;
      let greeted = false;
      socket.on('data', (chunk) => {
        const piece = chunk.toString('latin1');
        homeSeen.push(piece);
        notifyHomeData?.();
        if (!greeted && piece.includes('\r\n\r\n')) {
          greeted = true;
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nready');
        }
      });
    });

    const { server: routerServer, port } = await startTestRouter({
      maxConnections: 8,
      maxUndecided: 2,
      maxFrontDoor: 2,
      maxPerHome: 2,
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: homeA.port, dashboard: homeA.port } }
          : { state: 'unknown' },
    });

    const established = await openHeldHttpStream(
      port,
      'GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'ready',
    );

    const openUndecided = async (): Promise<net.Socket> => {
      const accepted = new Promise<net.Socket>((resolve) => {
        routerServer.once('connection', resolve);
      });
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      client.on('error', () => {});
      await new Promise<void>((resolve) => client.once('connect', resolve));
      const routerSide = await accepted;
      const gotPartial = new Promise<void>((resolve) => routerSide.once('data', () => resolve()));
      client.write('GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n');
      await gotPartial;
      return client;
    };

    const undecided1 = await openUndecided();
    const undecided2 = await openUndecided();

    const refusedBytes = await expectRefusedWithZeroBytes(port);
    expect(refusedBytes.length).toBe(0);

    const sawAliveAtHome = new Promise<void>((resolve) => {
      notifyHomeData = () => {
        if (homeSeen.join('').includes('/alive?c=1\n')) {
          notifyHomeData = undefined;
          resolve();
        }
      };
    });
    established.write('/alive?c=1\n');
    await sawAliveAtHome;

    const frameAtClient = new Promise<string>((resolve) => {
      established.once('data', (chunk) => resolve(chunk.toString('latin1')));
    });
    activeHomeSocket!.write('frame-while-undecided-full');
    expect(await frameAtClient).toBe('frame-while-undecided-full');

    undecided1.destroy();
    await waitForCondition(async () => (await getServerConnectionCount(routerServer)) === 2);

    const nextServed = await openHeldHttpStream(
      port,
      'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'ready',
    );
    nextServed.destroy();
    undecided2.destroy();
    established.destroy();
  });

  it('sets no limit of its own on connections that have not named their target unless one is given', async () => {
    const homeA = await startStandIn((socket) => {
      let greeted = false;
      socket.on('data', (chunk) => {
        if (!greeted && chunk.toString('latin1').includes('\r\n\r\n')) {
          greeted = true;
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nready');
        }
      });
    });

    const { server: routerServer, port } = await startTestRouter({
      maxConnections: 6,
      maxFrontDoor: 1,
      maxPerHome: 1,
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: homeA.port, dashboard: homeA.port } }
          : { state: 'unknown' },
    });

    const waiting: net.Socket[] = [];
    for (let at = 0; at < 5; at += 1) {
      const accepted = new Promise<net.Socket>((resolve) => {
        routerServer.once('connection', resolve);
      });
      const client = trackClient(net.connect(port, '127.0.0.1'));
      client.setNoDelay(true);
      client.on('error', () => {});
      await new Promise<void>((resolve) => client.once('connect', resolve));
      const routerSide = await accepted;
      const gotPartial = new Promise<void>((resolve) => routerSide.once('data', () => resolve()));
      client.write('GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n');
      await gotPartial;
      waiting.push(client);
    }
    expect(await getServerConnectionCount(routerServer)).toBe(5);

    const served = await openHeldHttpStream(
      port,
      'GET /wall HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'ready',
    );
    served.destroy();
    for (const client of waiting) client.destroy();
  });

  it('returns every share count to zero across all connection ending paths', async () => {
    const occupiedUpstream = await startStandIn((socket) => {
      socket.destroy();
    });
    const closedPort = occupiedUpstream.port;
    refusedUpstreamPorts.add(closedPort);

    let latestDoorSocket: net.Socket | undefined;
    const frontDoor = await startStandIn((socket) => {
      latestDoorSocket = socket;
      socket.on('data', (chunk) => {
        const text = chunk.toString('latin1');
        if (text.includes('GET /hold ')) {
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\ndoor-hold');
          return;
        }
        if (text.includes('GET /big ')) {
          socket.end(answerOf(20_000));
          return;
        }
        if (text.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndoor');
        }
      });
    });

    let latestHomeSocket: net.Socket | undefined;
    const homeA = await startStandIn((socket) => {
      latestHomeSocket = socket;
      socket.on('data', (chunk) => {
        const text = chunk.toString('latin1');
        if (text.includes('GET /hold ')) {
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nhome-hold');
          return;
        }
        if (text.includes('GET /big ')) {
          socket.end(answerOf(20_000));
          return;
        }
        if (text.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        }
      });
    });

    const homeB = await startStandIn((socket) => {
      socket.on('data', (chunk) => {
        const text = chunk.toString('latin1');
        if (text.includes('GET /hold ')) {
          socket.write('HTTP/1.0 200 OK\r\nConnection: close\r\n\r\nhomeb-hold');
          return;
        }
        if (text.includes('\r\n\r\n')) {
          socket.end('HTTP/1.0 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhomeb');
        }
      });
    });

    const expected400 =
      'HTTP/1.0 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nbad request';
    const expected404 =
      'HTTP/1.0 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found';
    const expected503 =
      'HTTP/1.0 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 19\r\nConnection: close\r\n\r\nservice unavailable';
    const expectedHomeOk = 'HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok';
    const expectedHomeBOk = 'HTTP/1.0 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhomeb';
    const expectedDoorOk = 'HTTP/1.0 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndoor';

    const routerOptions = {
      frontDoor: { name: 'app.example.com', port: frontDoor.port },
      maxConnections: 4,
      maxUndecided: 1,
      maxFrontDoor: 1,
      maxPerHome: 1,
      headTimeoutMs: 200,
      maxHeadBytes: 128,
      lingerMs: 100,
      flushMs: 300,
      lookup: (name: string): Route => {
        if (name === 'homea') {
          return { state: 'running', ports: { wall: homeA.port, dashboard: homeA.port } };
        }
        if (name === 'homeb') {
          return { state: 'running', ports: { wall: homeB.port, dashboard: homeB.port } };
        }
        if (name === 'stopped') return { state: 'stopped' };
        if (name === 'starting') return { state: 'starting' };
        if (name === 'deadport') {
          return { state: 'running', ports: { wall: closedPort, dashboard: closedPort } };
        }
        if (name === 'throwing') {
          throw new Error('lookup failure');
        }
        return { state: 'unknown' };
      },
    } as const;

    const waitServerIdle = (activeServer: net.Server) =>
      waitForImmediateCondition(
        async () =>
          homeA.sockets.size === 0 &&
          homeB.sockets.size === 0 &&
          frontDoor.sockets.size === 0 &&
          (await getServerConnectionCount(activeServer)) === 0,
        4000,
      );

    const expectSameAnswerAndClose = async (
      targetPort: number,
      activeServer: net.Server,
      rawRequest: string,
      expectedReply: string,
    ): Promise<void> => {
      const routerSideClosed = new Promise<void>((resolve) => {
        activeServer.once('connection', (routerSide) => {
          if (routerSide.destroyed) {
            resolve();
            return;
          }
          routerSide.once('close', () => resolve());
        });
      });
      const reply = await sendRawRequest(targetPort, rawRequest);
      expect(reply.toString('latin1')).toBe(expectedReply);
      await routerSideClosed;
      await waitServerIdle(activeServer);
    };

    const expectUndecidedShareFree = async (targetPort: number, activeServer: net.Server): Promise<void> => {
      const accepted = new Promise<net.Socket>((resolve) => {
        activeServer.once('connection', resolve);
      });
      const probe = trackClient(net.connect(targetPort, '127.0.0.1'));
      probe.setNoDelay(true);
      const chunks: Buffer[] = [];
      probe.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      const probeClosed = new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.once('close', () => resolve());
      });
      await new Promise<void>((resolve) => probe.once('connect', resolve));
      const routerSide = await accepted;
      const routerSideClosed = routerSide.destroyed
        ? Promise.resolve()
        : new Promise<void>((resolve) => routerSide.once('close', () => resolve()));
      const gotPartial = new Promise<void>((resolve) => routerSide.once('data', () => resolve()));
      probe.write('GET / HTTP/1.0\r\n');
      await gotPartial;
      probe.once('end', () => probe.end());
      probe.write('Host: unknown.example.com\r\n\r\n');
      await probeClosed;
      expect(Buffer.concat(chunks).toString('latin1')).toBe(expected404);
      await routerSideClosed;
      await waitServerIdle(activeServer);
    };

    let routerServer!: net.Server;
    let port = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      ({ server: routerServer, port } = await startTestRouter(routerOptions));

      const waitRouterIdle = () => waitServerIdle(routerServer);

      for (const [hostHeader, tail, expectedOk, getUpstream] of [
        ['homea.example.com', 'home-hold', expectedHomeOk, () => latestHomeSocket],
        ['app.example.com', 'door-hold', expectedDoorOk, () => latestDoorSocket],
      ] as const) {
        const probeRequest = `GET / HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`;

        const clientDestroyed = await openHeldHttpStream(
          port,
          `GET /hold HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`,
          tail,
        );
        const clientDestroyedClosed = new Promise<void>((resolve) =>
          clientDestroyed.once('close', () => resolve()),
        );
        clientDestroyed.destroy();
        await clientDestroyedClosed;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, probeRequest, expectedOk);

        const clientReset = await openHeldHttpStream(
          port,
          `GET /hold HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`,
          tail,
        );
        const clientResetClosed = new Promise<void>((resolve) => clientReset.once('close', () => resolve()));
        clientReset.resetAndDestroy();
        await clientResetClosed;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, probeRequest, expectedOk);

        const upstreamEnded = await openHeldHttpStream(
          port,
          `GET /hold HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`,
          tail,
        );
        const upstreamEndedClosed = new Promise<void>((resolve) =>
          upstreamEnded.once('close', () => resolve()),
        );
        getUpstream()?.end();
        await new Promise<void>((resolve) => {
          upstreamEnded.once('end', () => {
            upstreamEnded.end();
            resolve();
          });
        });
        await upstreamEndedClosed;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, probeRequest, expectedOk);

        const upstreamDestroyed = await openHeldHttpStream(
          port,
          `GET /hold HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`,
          tail,
        );
        const closedByUpstream = new Promise<void>((resolve) =>
          upstreamDestroyed.once('close', () => resolve()),
        );
        getUpstream()?.destroy();
        await closedByUpstream;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, probeRequest, expectedOk);

        const acceptedFlush = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const stalledReader = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
        stalledReader.on('error', () => {});
        const stalledClosed = new Promise<void>((resolve) => stalledReader.once('close', () => resolve()));
        const routerSideFlush = await acceptedFlush;
        holdWrites(routerSideFlush);
        const flushClosed = new Promise<void>((resolve) => routerSideFlush.once('close', () => resolve()));
        stalledReader.write(`GET /big HTTP/1.0\r\nHost: ${hostHeader}\r\n\r\n`);
        await waitForImmediateCondition(() => routerSideFlush.writableEnded, 4000);
        vi.advanceTimersByTime(300);
        await flushClosed;
        stalledReader.destroy();
        await stalledClosed;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, probeRequest, expectedOk);
      }

      const acceptedTimeout = new Promise<net.Socket>((resolve) => {
        routerServer.once('connection', resolve);
      });
      const headTimedOut = trackClient(net.connect(port, '127.0.0.1'));
      headTimedOut.on('error', () => {});
      const headTimedOutClosed = new Promise<void>((resolve) => headTimedOut.once('close', () => resolve()));
      await new Promise<void>((resolve) => headTimedOut.once('connect', resolve));
      const timeoutRouterSide = await acceptedTimeout;
      const timeoutClosed = new Promise<void>((resolve) => timeoutRouterSide.once('close', () => resolve()));
      const partialArrived = new Promise<void>((resolve) => timeoutRouterSide.once('data', () => resolve()));
      headTimedOut.write('GET /incomplete HTTP/1.0\r\n');
      await partialArrived;
      vi.advanceTimersByTime(200);
      await timeoutClosed;
      headTimedOut.destroy();
      await headTimedOutClosed;
      await waitRouterIdle();
      await expectUndecidedShareFree(port, routerServer);

      await new Promise<void>((resolve) => {
        const overHead = trackClient(net.connect(port, '127.0.0.1'));
        overHead.on('error', () => {});
        overHead.once('close', () => resolve());
        overHead.on('connect', () => {
          overHead.write('x'.repeat(200));
        });
      });
      await waitRouterIdle();
      await expectUndecidedShareFree(port, routerServer);

      await new Promise<void>((resolve) => {
        const truncated = trackClient(net.connect(port, '127.0.0.1'));
        truncated.on('error', () => {});
        truncated.once('close', () => resolve());
        truncated.on('connect', () => {
          truncated.end('GET /truncated HTTP/1.0\r\n');
        });
      });
      await waitRouterIdle();
      await expectUndecidedShareFree(port, routerServer);

      const acceptedReset = new Promise<net.Socket>((resolve) => {
        routerServer.once('connection', resolve);
      });
      const headReset = trackClient(net.connect(port, '127.0.0.1'));
      headReset.on('error', () => {});
      const headResetClosed = new Promise<void>((resolve) => headReset.once('close', () => resolve()));
      await new Promise<void>((resolve) => headReset.once('connect', resolve));
      const resetRouterSide = await acceptedReset;
      const resetData = new Promise<void>((resolve) => resetRouterSide.once('data', () => resolve()));
      headReset.write('GET /wall HTTP/1.0\r\nHost: homea.example.com');
      await resetData;
      headReset.resetAndDestroy();
      await headResetClosed;
      await waitRouterIdle();
      await expectUndecidedShareFree(port, routerServer);

      const directCases = [
        ['BAD REQUEST\r\n\r\n', expected400],
        ['GET / HTTP/1.0\r\nHost: unknown.example.com\r\n\r\n', expected404],
        ['GET / HTTP/1.0\r\nHost: throwing.example.com\r\n\r\n', expected503],
        ['GET / HTTP/1.0\r\nHost: stopped.example.com\r\n\r\n', expected503],
        ['GET / HTTP/1.0\r\nHost: starting.example.com\r\n\r\n', expected503],
        ['GET / HTTP/1.0\r\nHost: deadport.example.com\r\n\r\n', expected503],
        ['GET / HTTP/1.0\r\nHost: homea.example.com\r\n\r\n', expectedHomeOk],
        ['GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n', expectedDoorOk],
      ] as const;

      for (const [req, expectedReply] of directCases) {
        await expectSameAnswerAndClose(port, routerServer, req, expectedReply);
        await expectSameAnswerAndClose(port, routerServer, req, expectedReply);

        const acceptedLinger = new Promise<net.Socket>((resolve) => {
          routerServer.once('connection', resolve);
        });
        const lingerClient = trackClient(net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }));
        lingerClient.setNoDelay(true);
        lingerClient.on('error', () => {});
        const receivedChunks: Buffer[] = [];
        lingerClient.on('data', (chunk) => receivedChunks.push(Buffer.from(chunk)));
        const lingerClientClosed = new Promise<void>((resolve) =>
          lingerClient.once('close', () => resolve()),
        );
        const endedAtClient = new Promise<void>((resolve) => lingerClient.once('end', () => resolve()));
        lingerClient.on('connect', () => {
          lingerClient.write(req);
        });
        const lingerRouterSide = await acceptedLinger;
        const lingerClosed = new Promise<void>((resolve) => lingerRouterSide.once('close', () => resolve()));
        await endedAtClient;
        expect(Buffer.concat(receivedChunks).toString('latin1')).toBe(expectedReply);
        vi.advanceTimersByTime(100);
        await lingerClosed;
        lingerClient.destroy();
        await lingerClientClosed;
        await waitRouterIdle();
        await expectSameAnswerAndClose(port, routerServer, req, expectedReply);
      }

      const deadDoorRouter = await startTestRouter({
        frontDoor: { name: 'app.example.com', port: closedPort },
        maxConnections: 3,
        maxUndecided: 1,
        maxFrontDoor: 1,
        maxPerHome: 1,
        lookup: () => ({ state: 'unknown' }),
      });
      await expectSameAnswerAndClose(
        deadDoorRouter.port,
        deadDoorRouter.server,
        'GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n',
        expected503,
      );
      await expectSameAnswerAndClose(
        deadDoorRouter.port,
        deadDoorRouter.server,
        'GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n',
        expected503,
      );
      await closeNetServer(deadDoorRouter.server);

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    const fullDoor = await openHeldHttpStream(
      port,
      'GET /hold HTTP/1.0\r\nHost: app.example.com\r\n\r\n',
      'door-hold',
    );
    expect(
      (await expectRefusedWithZeroBytes(port, 'GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n')).length,
    ).toBe(0);

    const fullHomeA = await openHeldHttpStream(
      port,
      'GET /hold HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'home-hold',
    );
    expect(
      (await expectRefusedWithZeroBytes(port, 'GET / HTTP/1.0\r\nHost: homea.example.com\r\n\r\n')).length,
    ).toBe(0);

    const fullHomeB = await openHeldHttpStream(
      port,
      'GET /hold HTTP/1.0\r\nHost: homeb.example.com\r\n\r\n',
      'homeb-hold',
    );
    expect(
      (await expectRefusedWithZeroBytes(port, 'GET / HTTP/1.0\r\nHost: homeb.example.com\r\n\r\n')).length,
    ).toBe(0);

    const acceptedUndecided = new Promise<net.Socket>((resolve) => {
      routerServer.once('connection', resolve);
    });
    const fullUndecided = trackClient(net.connect(port, '127.0.0.1'));
    fullUndecided.setNoDelay(true);
    fullUndecided.on('error', () => {});
    await new Promise<void>((resolve) => fullUndecided.once('connect', resolve));
    const undecidedRouterSide = await acceptedUndecided;
    const gotUndecidedBytes = new Promise<void>((resolve) =>
      undecidedRouterSide.once('data', () => resolve()),
    );
    fullUndecided.write('GET /incomplete HTTP/1.0\r\n');
    await gotUndecidedBytes;

    expect(await getServerConnectionCount(routerServer)).toBe(4);
    expect((await expectRefusedWithZeroBytes(port)).length).toBe(0);

    const upstreamSocketsToClose = [...frontDoor.sockets, ...homeA.sockets, ...homeB.sockets];
    await closeNetServer(routerServer, [
      fullDoor,
      fullHomeA,
      fullHomeB,
      fullUndecided,
      undecidedRouterSide,
      ...upstreamSocketsToClose,
    ]);
    await waitForCondition(
      () => frontDoor.sockets.size === 0 && homeA.sockets.size === 0 && homeB.sockets.size === 0,
    );
    expect(await getServerConnectionCount(routerServer)).toBe(0);

    const reopenedPort = await listenServer(routerServer);
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n',
      expectedDoorOk,
    );
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      expectedHomeOk,
    );
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: homeb.example.com\r\n\r\n',
      expectedHomeBOk,
    );
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: stopped.example.com\r\n\r\n',
      expected503,
    );
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: starting.example.com\r\n\r\n',
      expected503,
    );
    await expectSameAnswerAndClose(
      reopenedPort,
      routerServer,
      'GET / HTTP/1.0\r\nHost: deadport.example.com\r\n\r\n',
      expected503,
    );
    await expectUndecidedShareFree(reopenedPort, routerServer);
    await closeNetServer(routerServer);
  });

  it('validates maxUndecided, maxFrontDoor, maxPerHome, and their sum against maxConnections', () => {
    const base = {
      domain: 'example.com',
      frontDoor: { name: 'app.example.com', port: 1 },
      lookup: (): Route => ({ state: 'unknown' }),
    };

    const invalidNumbers = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ];

    for (const bad of invalidNumbers) {
      expect(() => createRouter({ ...base, maxUndecided: bad })).toThrow('Invalid router connection limit.');
      expect(() => createRouter({ ...base, maxFrontDoor: bad })).toThrow('Invalid router connection limit.');
      expect(() => createRouter({ ...base, maxPerHome: bad })).toThrow('Invalid router connection limit.');
      expect(() => createRouter({ ...base, maxConnections: bad })).toThrow(
        'Invalid router connection limit.',
      );
    }

    expect(() => createRouter({ ...base, maxConnections: 1280 })).toThrow('Invalid router connection limit.');
    expect(createRouter({ ...base, maxConnections: 1281 }).maxConnections).toBe(1281);
    expect(() => createRouter({ ...base, maxUndecided: 2816, maxConnections: 4095 })).toThrow(
      'Invalid router connection limit.',
    );
    expect(createRouter({ ...base, maxUndecided: 2816 }).maxConnections).toBe(4096);

    expect(() =>
      createRouter({
        ...base,
        maxUndecided: 4,
        maxFrontDoor: 3,
        maxPerHome: 2,
        maxConnections: 8,
      }),
    ).toThrow('Invalid router connection limit.');

    expect(
      createRouter({
        ...base,
        maxUndecided: 4,
        maxFrontDoor: 3,
        maxPerHome: 2,
        maxConnections: 9,
      }).maxConnections,
    ).toBe(9);

    for (const bad of invalidNumbers) {
      expect(() => createRouter({ ...base, maxPerIp: bad })).toThrow('Invalid router connection limit.');
      expect(() => createRouter({ ...base, maxUndecidedPerIp: bad })).toThrow(
        'Invalid router connection limit.',
      );
      expect(() => createRouter({ ...base, maxFrontDoorPerIp: bad })).toThrow(
        'Invalid router connection limit.',
      );
      expect(() => createRouter({ ...base, maxPerHomePerIp: bad })).toThrow(
        'Invalid router connection limit.',
      );
      expect(() => createRouter({ ...base, maxNewConnectionsPerIpPerMinute: bad })).toThrow(
        'Invalid router connection limit.',
      );
      expect(() => createRouter({ ...base, maxTrackedIps: bad })).toThrow('Invalid router connection limit.');
    }
    expect(() => createRouter({ ...base, maxConnections: 1281, maxPerIp: 1282 })).toThrow(
      'Invalid router connection limit.',
    );
    expect(() => createRouter({ ...base, maxFrontDoor: 10, maxFrontDoorPerIp: 11 })).toThrow(
      'Invalid router connection limit.',
    );
    expect(() => createRouter({ ...base, maxPerHome: 10, maxPerHomePerIp: 11 })).toThrow(
      'Invalid router connection limit.',
    );
  });

  it('strips PROXY v1 headers byte-by-byte and coalesced without forwarding proxy bytes or headers', async () => {
    const receivedChunks: Buffer[] = [];
    const seenFrontDoorIps: string[] = [];
    const wallStandIn = await startStandIn((socket) => {
      socket.on('data', (chunk: Buffer) => {
        receivedChunks.push(Buffer.from(chunk));
        if (Buffer.concat(receivedChunks).includes('\r\n\r\n')) {
          socket.end(
            'HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok',
          );
        }
      });
    });
    const frontStandIn = await startStandIn((socket) => {
      socket.once('data', () => {
        socket.end(
          'HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndoor',
        );
      });
    });

    const { server: routerServer, port: routerPort } = await startTestRouter({
      proxyProtocol: true,
      frontDoor: { name: 'app.example.com', port: frontStandIn.port },
      onFrontDoorConnect: (_localPort, ip) => {
        seenFrontDoorIps.push(ip);
      },
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: wallStandIn.port, dashboard: 1 } }
          : { state: 'unknown' },
    });

    const httpReq = 'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n';
    const coalesced = `PROXY TCP4 198.51.100.42 10.0.0.1 55555 443\r\n${httpReq}`;
    const reply1 = await sendRawRequest(routerPort, coalesced);
    expect(reply1.toString('utf8')).toContain('200 OK');
    expect(Buffer.concat(receivedChunks).toString('utf8')).toBe(httpReq);

    receivedChunks.length = 0;
    const splitClient = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => splitClient.once('connect', resolveConnect));
    const splitPayload = `PROXY TCP6 ::ffff:203.0.113.9 ::ffff:10.0.0.1 50000 443\r\nGET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n`;
    const splitReplyPromise = new Promise<Buffer>((resolveReply) => {
      const parts: Buffer[] = [];
      splitClient.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
      splitClient.on('end', () => resolveReply(Buffer.concat(parts)));
    });
    for (let i = 0; i < splitPayload.length; i += 1) {
      splitClient.write(splitPayload[i]!);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    const splitReply = await splitReplyPromise;
    expect(splitReply.toString('utf8')).toContain('door');
    expect(seenFrontDoorIps).toEqual(['203.0.113.9']);

    await closeNetServer(routerServer);
  });

  it('forwards real Flightdeck wall /healthz and Upgrade: flightdeck-wall unchanged behind PROXY v1', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-router-proxy-'));
    const server = await startServer({
      dataDir,
      pluginsDir: defaultPluginsDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      allowedHosts: ['homea.example.com'],
      pairByNumber: true,
      discovery: false,
    });
    const { server: routerServer, port: routerPort } = await startTestRouter({
      proxyProtocol: true,
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: server.wallPort, dashboard: server.apiPort } }
          : { state: 'unknown' },
    });
    try {
      const directHealth = await sendRawRequest(
        server.wallPort,
        'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      );
      const proxiedHealth = await sendRawRequest(
        routerPort,
        'PROXY TCP4 198.51.100.10 10.0.0.1 54321 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      );
      const normalizeDateHeader = (raw: Buffer): Buffer => {
        const separator = raw.indexOf('\r\n\r\n');
        expect(separator).toBeGreaterThanOrEqual(0);
        const head = raw.subarray(0, separator).toString('latin1');
        const body = raw.subarray(separator);
        const lines = head.split('\r\n');
        const dateIndexes = lines.flatMap((line, index) => (line.startsWith('Date: ') ? [index] : []));
        expect(dateIndexes).toHaveLength(1);
        const dateIndex = dateIndexes[0]!;
        const dateValue = lines[dateIndex]!.slice('Date: '.length);
        expect(Number.isFinite(Date.parse(dateValue))).toBe(true);
        lines[dateIndex] = 'Date: <date>';
        return Buffer.concat([Buffer.from(lines.join('\r\n'), 'latin1'), body]);
      };
      expect(normalizeDateHeader(proxiedHealth).equals(normalizeDateHeader(directHealth))).toBe(true);
      expect(proxiedHealth.toString('utf8')).toContain('200 OK');
      expect(proxiedHealth.toString('utf8')).toMatch(/\r\n\r\nok$/);

      const upgradeClient = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
      await new Promise<void>((resolveConnect) => upgradeClient.once('connect', resolveConnect));
      const head = await new Promise<string>((resolveHead, rejectHead) => {
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => rejectHead(new Error('Timed out waiting for 101')), 3000);
        upgradeClient.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
          const combined = Buffer.concat(chunks);
          const end = combined.indexOf('\r\n\r\n');
          if (end >= 0) {
            clearTimeout(timer);
            resolveHead(combined.subarray(0, end).toString('utf8'));
          }
        });
        upgradeClient.on('error', (cause) => {
          clearTimeout(timer);
          rejectHead(cause);
        });
        upgradeClient.write(
          'PROXY TCP4 198.51.100.10 10.0.0.1 54322 443\r\nGET /wall?id=aabbcc&v=0.6.0&caps=rle,state,hmac HTTP/1.1\r\nHost: homea.example.com\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\n\r\n',
        );
      });
      expect(head).toContain('101 Switching Protocols');
      expect(head.toLowerCase()).toContain('upgrade: flightdeck-wall');
      upgradeClient.destroy();
    } finally {
      await closeNetServer(routerServer);
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('destroys sockets immediately without dialing upstream or replying 400 when PROXY v1 is missing or malformed', async () => {
    const upstreamHits: number[] = [];
    const wallStandIn = await startStandIn((socket) => {
      upstreamHits.push(1);
      socket.destroy();
    });
    const { server: routerServer, port: routerPort } = await startTestRouter({
      proxyProtocol: true,
      lookup: () => ({ state: 'running', ports: { wall: wallStandIn.port, dashboard: wallStandIn.port } }),
    });

    const badPayloads = [
      'GET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'PROXY TCP4 999.0.0.1 10.0.0.1 123 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      'PROXY UNKNOWN\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      `PROXY UNKNOWN ${'a'.repeat(120)}\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n`,
      'PROXY TCP4 198.51.100.1 10.0.0.1 123',
    ];
    for (const payload of badPayloads) {
      const reply = await new Promise<Buffer>((resolveReply) => {
        const socket = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
        const parts: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
        socket.on('close', () => resolveReply(Buffer.concat(parts)));
        socket.on('error', () => undefined);
        socket.once('connect', () => {
          if (payload === 'PROXY TCP4 198.51.100.1 10.0.0.1 123') {
            socket.end(payload);
          } else {
            socket.write(payload);
          }
        });
      });
      expect(reply.length).toBe(0);
    }
    expect(upstreamHits).toHaveLength(0);
    await closeNetServer(routerServer);
  });

  it('enforces per-IP connection and rate limits while allowing a second IP and releasing counts on close', async () => {
    const heldSockets = new Set<net.Socket>();
    const wallStandIn = await startStandIn((socket) => {
      heldSockets.add(socket);
      socket.on('close', () => heldSockets.delete(socket));
      socket.once('data', () => {
        socket.write(
          'HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\n',
        );
      });
    });
    let clock = 1_000;
    const { server: routerServer, port: routerPort } = await startTestRouter({
      proxyProtocol: true,
      maxPerIp: 2,
      maxUndecidedPerIp: 1,
      maxFrontDoorPerIp: 1,
      maxPerHomePerIp: 1,
      maxNewConnectionsPerIpPerMinute: 4,
      now: () => clock,
      frontDoor: { name: 'app.example.com', port: wallStandIn.port },
      lookup: (name) =>
        name === 'homea'
          ? { state: 'running', ports: { wall: wallStandIn.port, dashboard: wallStandIn.port } }
          : { state: 'unknown' },
    });

    const ipA1 = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => ipA1.once('connect', resolveConnect));
    ipA1.write(
      'PROXY TCP4 198.51.100.1 10.0.0.1 1001 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
    );
    await waitForCondition(() => heldSockets.size === 1);

    const ipA2Refused = await new Promise<Buffer>((resolveReply) => {
      const s = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
      const parts: Buffer[] = [];
      s.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
      s.on('close', () => resolveReply(Buffer.concat(parts)));
      s.on('error', () => undefined);
      s.write(
        'PROXY TCP4 198.51.100.1 10.0.0.1 1002 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      );
    });
    expect(ipA2Refused.length).toBe(0);

    const ipB1 = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => ipB1.once('connect', resolveConnect));
    ipB1.write(
      'PROXY TCP4 198.51.100.2 10.0.0.1 2001 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
    );
    await waitForCondition(() => heldSockets.size === 2);

    const ipA3 = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => ipA3.once('connect', resolveConnect));
    ipA3.write(
      'PROXY TCP4 198.51.100.1 10.0.0.1 1003 443\r\nGET / HTTP/1.0\r\nHost: app.example.com\r\n\r\n',
    );
    await waitForCondition(() => heldSockets.size === 3);

    ipA1.destroy();
    ipA3.destroy();
    ipB1.destroy();
    await waitForCondition(
      async () => heldSockets.size === 0 && (await getServerConnectionCount(routerServer)) === 0,
    );

    const ipA4 = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => ipA4.once('connect', resolveConnect));
    ipA4.write(
      'PROXY TCP4 198.51.100.1 10.0.0.1 1004 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
    );
    await waitForCondition(() => heldSockets.size === 1);
    ipA4.destroy();
    await waitForCondition(
      async () => heldSockets.size === 0 && (await getServerConnectionCount(routerServer)) === 0,
    );

    const ipA5RateLimited = await new Promise<Buffer>((resolveReply) => {
      const s = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
      const parts: Buffer[] = [];
      s.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
      s.on('close', () => resolveReply(Buffer.concat(parts)));
      s.on('error', () => undefined);
      s.write(
        'PROXY TCP4 198.51.100.1 10.0.0.1 1005 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
      );
    });
    expect(ipA5RateLimited.length).toBe(0);

    clock += 60_000;
    const ipAAfterWindow = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
    await new Promise<void>((resolveConnect) => ipAAfterWindow.once('connect', resolveConnect));
    ipAAfterWindow.write(
      'PROXY TCP4 198.51.100.1 10.0.0.1 1006 443\r\nGET /healthz HTTP/1.0\r\nHost: homea.example.com\r\n\r\n',
    );
    await waitForCondition(() => heldSockets.size === 1);
    ipAAfterWindow.destroy();
    await waitForCondition(() => heldSockets.size === 0);
    await closeNetServer(routerServer);
  });

  it('re-checks the home route on upstream connect and drops without forwarding bytes when the port, state, or home changed', async () => {
    const receivedBytes: Buffer[] = [];
    const impostor = await startStandIn((socket) => {
      socket.on('data', (chunk) => {
        receivedBytes.push(Buffer.from(chunk));
      });
    });

    const other = await startStandIn((socket) => {
      socket.on('data', () => {
        socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      });
    });

    const expected404 = Buffer.from(
      'HTTP/1.0 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found',
      'utf8',
    );
    const expected503 = Buffer.from(
      'HTTP/1.0 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 19\r\nConnection: close\r\n\r\nservice unavailable',
      'utf8',
    );

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly request: string;
      readonly second: () => Route;
      readonly expected: Buffer;
    }> = [
      {
        label: 'port-moved',
        request:
          'GET /api/state HTTP/1.0\r\nHost: alpha.example.com\r\nCookie: __Host-fd-session=secret-alpha-cookie\r\n\r\n',
        second: () => ({ state: 'running', ports: { wall: other.port, dashboard: other.port } }),
        expected: expected503,
      },
      {
        label: 'home-stopped',
        request:
          'GET /api/state HTTP/1.0\r\nHost: alpha.example.com\r\nCookie: __Host-fd-session=secret-alpha-cookie\r\n\r\n',
        second: () => ({ state: 'stopped' }),
        expected: expected503,
      },
      {
        label: 'home-removed',
        request:
          'GET /api/state HTTP/1.0\r\nHost: alpha.example.com\r\nCookie: __Host-fd-session=secret-alpha-cookie\r\n\r\n',
        second: () => ({ state: 'unknown' }),
        expected: expected404,
      },
      {
        label: 'lookup-throws',
        request:
          'GET /api/state HTTP/1.0\r\nHost: alpha.example.com\r\nCookie: __Host-fd-session=secret-alpha-cookie\r\n\r\n',
        second: () => {
          throw new Error('connect-lookup-boom');
        },
        expected: expected503,
      },
      {
        label: 'target-kind-mismatch',
        request:
          'GET /api/state HTTP/1.0\r\nHost: alpha.example.com\r\nCookie: __Host-fd-session=secret-alpha-cookie\r\n\r\n',
        second: () => ({ state: 'running', ports: { wall: impostor.port, dashboard: other.port } }),
        expected: expected503,
      },
    ];

    let activeCase = cases[0]!;
    let callCount = 0;
    const { port } = await startTestRouter({
      lookup: (name) => {
        if (name !== 'alpha') return { state: 'unknown' };
        callCount += 1;
        if (callCount === 1) {
          return { state: 'running', ports: { wall: impostor.port, dashboard: impostor.port } };
        }
        return activeCase.second();
      },
    });

    for (const item of cases) {
      activeCase = item;
      callCount = 0;
      const reply = await sendRawRequest(port, item.request);
      expect(callCount, item.label).toBe(2);
      expect(reply, item.label).toEqual(item.expected);
      expect(Buffer.concat(receivedBytes).length, item.label).toBe(0);
    }
  });

  it('forwards real Flightdeck wall and dashboard over Unix sockets unchanged and rejects changed socket path on connect', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-router-unix-data-'));
    const sockDir = mkdtempSync('/tmp/fds-rt-');
    const wallSocket = join(sockDir, 'wall.sock');
    const apiSocket = join(sockDir, 'dashboard.sock');
    const { publicKey } = generateKeyPairSync('ed25519');
    const homeHost = 'homeu.example.com';
    const server = await startServer({
      dataDir,
      pluginsDir: defaultPluginsDir,
      wallSocket,
      apiSocket,
      hosted: {
        origin: `https://${homeHost}`,
        frontDoor: 'https://app.example.com',
        ticketKey: ticketKeyText(publicKey),
      },
      discovery: false,
    });
    const sendUnixRaw = (socketPath: string, payload: string): Promise<Buffer> =>
      new Promise((resolveRaw, rejectRaw) => {
        const socket = trackClient(net.connect({ path: socketPath }));
        const parts: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => parts.push(Buffer.from(chunk)));
        socket.on('end', () => resolveRaw(Buffer.concat(parts)));
        socket.on('error', rejectRaw);
        socket.once('connect', () => {
          socket.write(payload);
        });
      });

    try {
      const { port: routerPort } = await startTestRouter({
        lookup: (name) =>
          name === 'homeu'
            ? { state: 'running', sockets: { wall: wallSocket, dashboard: apiSocket } }
            : { state: 'unknown' },
      });
      const normalizeDateHeader = (raw: Buffer): Buffer => {
        const separator = raw.indexOf('\r\n\r\n');
        expect(separator).toBeGreaterThanOrEqual(0);
        const head = raw.subarray(0, separator).toString('latin1');
        const body = raw.subarray(separator);
        const lines = head.split('\r\n');
        const dateIndexes = lines.flatMap((line, index) => (line.startsWith('Date: ') ? [index] : []));
        expect(dateIndexes).toHaveLength(1);
        const dateIndex = dateIndexes[0]!;
        expect(Number.isFinite(Date.parse(lines[dateIndex]!.slice('Date: '.length)))).toBe(true);
        lines[dateIndex] = 'Date: <date>';
        return Buffer.concat([Buffer.from(lines.join('\r\n'), 'latin1'), body]);
      };

      const healthReq = `GET /healthz HTTP/1.0\r\nHost: ${homeHost}\r\n\r\n`;
      const directHealth = await sendUnixRaw(wallSocket, healthReq);
      const routedHealth = await sendRawRequest(routerPort, healthReq);
      expect(normalizeDateHeader(routedHealth).equals(normalizeDateHeader(directHealth))).toBe(true);
      expect(routedHealth.toString('utf8')).toMatch(/\r\n\r\nok$/);

      const statusReq = `GET /api/auth/status HTTP/1.0\r\nHost: ${homeHost}\r\n\r\n`;
      const directStatus = await sendUnixRaw(apiSocket, statusReq);
      const routedStatus = await sendRawRequest(routerPort, statusReq);
      expect(normalizeDateHeader(routedStatus).equals(normalizeDateHeader(directStatus))).toBe(true);
      expect(JSON.parse(routedStatus.toString('utf8').split('\r\n\r\n')[1] ?? '')).toMatchObject({
        hosted: true,
      });

      const upgradeHead = await new Promise<string>((resolveHead, rejectHead) => {
        const client = trackClient(net.connect({ host: '127.0.0.1', port: routerPort }));
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => rejectHead(new Error('Timed out waiting for 101')), 5_000);
        client.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
          const combined = Buffer.concat(chunks).toString('utf8');
          const end = combined.indexOf('\r\n\r\n');
          if (end >= 0) {
            clearTimeout(timer);
            client.destroy();
            resolveHead(combined.slice(0, end));
          }
        });
        client.on('error', (cause) => {
          clearTimeout(timer);
          rejectHead(cause);
        });
        client.once('connect', () => {
          client.write(
            `GET /wall?id=aabbcc&v=0.6.0&caps=rle,state,hmac HTTP/1.1\r\nHost: ${homeHost}\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\n\r\n`,
          );
        });
      });
      expect(upgradeHead).toContain('HTTP/1.1 101 Switching Protocols');
      expect(upgradeHead.toLowerCase()).toContain('upgrade: flightdeck-wall');

      const receivedBytes: Buffer[] = [];
      let acceptedCount = 0;
      let notifyAccepted!: () => void;
      const upstreamAccepted = new Promise<void>((resolveAccepted) => {
        notifyAccepted = resolveAccepted;
      });
      let notifyClosed!: () => void;
      const upstreamClosed = new Promise<void>((resolveClosed) => {
        notifyClosed = resolveClosed;
      });
      const impostorSock = join(sockDir, 'impostor.sock');
      const impostorServer = net.createServer((socket) => {
        socket.on('error', () => undefined);
        acceptedCount += 1;
        notifyAccepted();
        socket.on('data', (chunk: Buffer) => receivedBytes.push(Buffer.from(chunk)));
        socket.once('close', () => notifyClosed());
      });
      await new Promise<void>((resolveListen) => impostorServer.listen(impostorSock, resolveListen));
      try {
        let calls = 0;
        const { port: recheckPort } = await startTestRouter({
          lookup: (name) => {
            if (name !== 'homeu') return { state: 'unknown' };
            calls += 1;
            return {
              state: 'running',
              sockets: {
                wall: impostorSock,
                dashboard: calls === 1 ? impostorSock : join(sockDir, 'other.sock'),
              },
            };
          },
        });
        const reply = await sendRawRequest(
          recheckPort,
          `GET /api/state HTTP/1.0\r\nHost: ${homeHost}\r\nCookie: __Host-fd-session=secret\r\n\r\n`,
        );
        await upstreamAccepted;
        await upstreamClosed;
        expect(calls).toBe(2);
        expect(acceptedCount).toBe(1);
        expect(reply.toString('utf8')).toContain('503 Service Unavailable');
        expect(Buffer.concat(receivedBytes).length).toBe(0);
      } finally {
        await closeNetServer(impostorServer);
      }
    } finally {
      await server.close();
      rmSync(sockDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
