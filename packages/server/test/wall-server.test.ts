import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { connect as tcpConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Access } from '../src/access.ts';
import { FirmwareStore, minFirmwareOfferBytes } from '../src/firmware.ts';
import { pairingPicture, WallHub } from '../src/hub.ts';
import { startServer } from '../src/index.ts';
import { createWallServer } from '../src/wall-server.ts';
import { pictureBytes } from '../src/wire.ts';
import { CrashDisk } from './support/crash-disk.ts';
import { FakeWall, listen, plainPicture, rowsIn } from './support/wall.ts';

interface RawReply {
  readonly statusLine: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

function parseHead(chunk: Buffer): { statusLine: string; headers: Record<string, string>; rest: Buffer } {
  const split = chunk.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('Incomplete HTTP response headers.');
  const lines = chunk.subarray(0, split).toString('latin1').split('\r\n');
  const statusLine = lines[0] ?? '';
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { statusLine, headers, rest: chunk.subarray(split + 4) };
}

function rawGet(port: number, path: string, extraHeaders: readonly string[] = []): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      const lines = [`GET ${path} HTTP/1.0`, `Host: 127.0.0.1:${port}`, ...extraHeaders, '', ''];
      socket.write(lines.join('\r\n'));
    });
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const all = Buffer.concat(chunks);
      const parsed = parseHead(all);
      resolve({ statusLine: parsed.statusLine, headers: parsed.headers, body: parsed.rest });
    });
    socket.on('error', reject);
  });
}

function rawRequest(port: number, method: string, path: string): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.write(`${method} ${path} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    });
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const parsed = parseHead(Buffer.concat(chunks));
      resolve({ statusLine: parsed.statusLine, headers: parsed.headers, body: parsed.rest });
    });
    socket.on('error', reject);
  });
}

function openStream(port: number, path: string) {
  const socket = tcpConnect(port, '127.0.0.1');
  let buffer: Buffer = Buffer.alloc(0);
  let headerParsed: { statusLine: string; headers: Record<string, string> } | undefined;
  let stream: Buffer = Buffer.alloc(0);
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  socket.on('connect', () => {
    socket.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    if (!headerParsed) {
      const split = buffer.indexOf('\r\n\r\n');
      if (split >= 0) {
        const parsed = parseHead(buffer);
        headerParsed = { statusLine: parsed.statusLine, headers: parsed.headers };
        stream = parsed.rest;
        buffer = Buffer.alloc(0);
      }
    } else {
      stream = Buffer.concat([stream, buffer]);
      buffer = Buffer.alloc(0);
    }
    notify();
  });
  const waitUntil = (check: () => boolean, timeoutMs = 2000) =>
    new Promise<void>((resolve, reject) => {
      if (check()) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for stream bytes.')), timeoutMs);
      const poll = () => {
        if (check()) {
          clearTimeout(timer);
          resolve();
          return;
        }
        waiters.push(poll);
      };
      waiters.push(poll);
    });
  return {
    socket,
    get head() {
      return headerParsed;
    },
    get stream() {
      return stream;
    },
    waitUntil,
    close: () => socket.destroy(),
  };
}

let fwDir: string;
let access: Access;
let firmware: FirmwareStore;
let hub: WallHub;
let server: Server;
let port: number;

beforeEach(async () => {
  fwDir = mkdtempSync(join(tmpdir(), 'flightdeck-wall-srv-'));
  access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk: new CrashDisk() });
  firmware = new FirmwareStore(fwDir);
  hub = new WallHub({ access, timezone: () => 'America/Chicago', firmware: () => firmware.current() });
  hub.start();
  server = createWallServer({ hub, firmware, allowedHosts: ['wall.lan.example'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  hub.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(fwDir, { recursive: true, force: true });
});

describe('wall server HTTP/1.0 protocol', () => {
  it('answers /healthz with exact ok body and no chunked encoding', async () => {
    const reply = await rawGet(port, '/healthz');
    expect(reply.statusLine).toContain('200');
    expect(reply.headers['connection']).toBe('close');
    expect(reply.headers['transfer-encoding']).toBeUndefined();
    expect(reply.headers['content-length']).toBe('2');
    expect(reply.body.toString('utf8')).toBe('ok');
  });

  it('streams raw HTTP/1.0 frames without chunked encoding and transitions on approval', async () => {
    hub.show(plainPicture(0x1f));
    const client = openStream(port, '/wall?id=0a1b2c&v=0.1.7&rssi=-61&heap=123456&starts=1');
    try {
      await client.waitUntil(() => {
        try {
          return client.head !== undefined && listen(client.stream).some((msg) => msg.kind === 'F');
        } catch {
          return false;
        }
      });
      expect(client.head?.statusLine).toContain('200');
      expect(client.head?.headers['connection']).toBe('close');
      expect(client.head?.headers['transfer-encoding']).toBeUndefined();
      const firstMessages = listen(client.stream);
      expect(firstMessages.map((msg) => msg.kind)).toEqual(['T', 'L', 'F']);
      const number = hub.list()[0]?.number ?? '';
      const picture = Buffer.alloc(pictureBytes);
      const firstFrame = firstMessages[2]?.body ?? Buffer.alloc(8);
      rowsIn(firstFrame).forEach((row, index) => {
        firstFrame.copy(picture, row * 256, 8 + index * 256, 8 + (index + 1) * 256);
      });
      expect(picture.equals(Buffer.from(pairingPicture(number)))).toBe(true);

      access.approveWall('0a1b2c', 'Office', '127.0.0.1');
      await client.waitUntil(() => {
        try {
          return listen(client.stream).filter((msg) => msg.kind === 'F').length >= 2;
        } catch {
          return false;
        }
      });
      const frames = listen(client.stream).filter((msg) => msg.kind === 'F');
      const liveFrame = frames.at(-1)?.body ?? Buffer.alloc(8);
      rowsIn(liveFrame).forEach((row, index) => {
        liveFrame.copy(picture, row * 256, 8 + index * 256, 8 + (index + 1) * 256);
      });
      expect(picture.equals(Buffer.from(plainPicture(0x1f)))).toBe(true);
    } finally {
      client.close();
    }
  });

  it('accepts /alive only for a matching wall address and validates id', async () => {
    const bad = await rawGet(port, '/alive?id=bad');
    expect(bad.statusLine).toContain('400');

    const stream = openStream(port, '/wall?id=0a1b2c&v=0.1.7&rssi=-60&heap=100000');
    try {
      await stream.waitUntil(() => hub.list().length === 1);
      const ok = await rawGet(port, '/alive?id=0a1b2c&rssi=-55&heap=90000&low=50000');
      expect(ok.statusLine).toContain('200');
      expect(hub.list()[0]).toMatchObject({ signal: -55, heap: 90000, lowestHeap: 50000 });
    } finally {
      stream.close();
    }

    access.approveWall('abcdef', 'Other', '192.168.1.99');
    await rawGet(port, '/alive?id=abcdef&rssi=-10&heap=1&low=1');
    expect(hub.list().find((wall) => wall.id === 'abcdef')?.signal).toBeNull();
  });

  it('gates /firmware.bin by approval and serves exact Content-Length', async () => {
    const image = Buffer.alloc(minFirmwareOfferBytes, 0x33);
    image[0] = 0xe9;
    writeFileSync(join(fwDir, 'VERSION'), '0.2.0\n');
    writeFileSync(join(fwDir, 'firmware.bin'), image);

    const denied = await rawGet(port, '/firmware.bin');
    expect(denied.statusLine).toContain('403');

    access.approveWall('0a1b2c', 'Office', '127.0.0.1');
    access.changeWall('0a1b2c', { update: '0.2.0' });
    const stream = openStream(port, '/wall?id=0a1b2c&v=0.1.7');
    try {
      await stream.waitUntil(() => hub.mayFetchFirmware('127.0.0.1'));
      const reply = await rawGet(port, '/firmware.bin');
      expect(reply.statusLine).toContain('200');
      expect(reply.headers['transfer-encoding']).toBeUndefined();
      expect(reply.headers['connection']).toBe('close');
      expect(reply.headers['content-length']).toBe(String(image.length));
      expect(reply.body.equals(image)).toBe(true);

      const replaced = Buffer.alloc(minFirmwareOfferBytes, 0x77);
      replaced[0] = 0xe9;
      writeFileSync(join(fwDir, 'firmware.bin'), replaced);
      const mismatch = await rawGet(port, '/firmware.bin');
      expect(mismatch.statusLine).toContain('409');

      stream.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      access.changeWall('0a1b2c', { name: 'Renamed' });
      const stillMismatch = await rawGet(port, '/firmware.bin');
      expect(stillMismatch.statusLine).toContain('409');
    } finally {
      stream.close();
    }
  });

  it('refuses proxy headers, CORS headers, disallowed hosts, and non-GET methods', async () => {
    expect((await rawGet(port, '/healthz', ['X-Forwarded-For: 203.0.113.1'])).statusLine).toContain('403');
    expect((await rawGet(port, '/healthz', ['Forwarded: for=192.0.2.1'])).statusLine).toContain('403');
    expect((await rawGet(port, '/healthz', ['Via: 1.1 proxy'])).statusLine).toContain('403');
    expect((await rawGet(port, '/healthz', ['Origin: http://evil.com'])).statusLine).toContain('403');
    expect((await rawGet(port, '/healthz', ['Sec-Fetch-Site: cross-site'])).statusLine).toContain('403');
    expect((await rawRequest(port, 'POST', '/healthz')).statusLine).toContain('405');
    expect((await rawGet(port, '/unknown')).statusLine).toContain('404');

    const badHost = await new Promise<RawReply>((resolve, reject) => {
      const socket = tcpConnect(port, '127.0.0.1');
      const chunks: Buffer[] = [];
      socket.on('connect', () => {
        socket.write('GET /healthz HTTP/1.0\r\nHost: evil.com\r\n\r\n');
      });
      socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on('end', () => {
        const parsed = parseHead(Buffer.concat(chunks));
        resolve({ statusLine: parsed.statusLine, headers: parsed.headers, body: parsed.rest });
      });
      socket.on('error', reject);
    });
    expect(badHost.statusLine).toContain('403');
  });

  it('keeps the stream a wall has when a request it already hung up on arrives late', async () => {
    access.approveWall('aa01bb', 'Desk', '127.0.0.1');
    hub.show(plainPicture(0x1f));
    const live = openStream(port, '/wall?id=aa01bb&v=0.1.7&rssi=-50&heap=90000&starts=');
    await live.waitUntil(() => live.stream.length >= pictureBytes);
    const before = live.stream.length;
    let ended = false;
    live.socket.on('close', () => {
      ended = true;
    });

    const late = tcpConnect(port, '127.0.0.1');
    await new Promise<void>((resolve) => late.on('connect', resolve));
    late.end(
      `GET /wall?id=aa01bb&v=0.1.7&rssi=-50&heap=90000&starts= HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
    );
    await new Promise<void>((resolve) => late.on('close', resolve));

    hub.setLight({ on: true, brightness: 33, alert: false });
    await live.waitUntil(() => live.stream.length > before);
    expect(ended).toBe(false);
    expect(hub.list().find((wall) => wall.id === 'aa01bb')?.connected).toBe(true);
    live.close();
  });

  it('returns 503 when the hub rejects a connection', async () => {
    access.approveWall('0a1b2c', 'Office', '192.168.1.50');
    hub.connect(
      { id: '0a1b2c', address: '192.168.1.50', version: '0.1.7', signal: -60, heap: 100000, starts: '' },
      new FakeWall(),
    );
    const reply = await rawGet(port, '/wall?id=0a1b2c&v=0.1.7');
    expect(reply.statusLine).toContain('503');
  });

  it('closes promptly with an active /wall stream and releases the folder lock', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'flightdeck-close-'));
    const dataDir = join(tempRoot, 'data');
    const pluginsDir = join(tempRoot, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
    let client: ReturnType<typeof openStream> | undefined;
    try {
      const first = await startServer({
        dataDir,
        pluginsDir,
        apiPort: 0,
        apiHost: '127.0.0.1',
        wallPort: 0,
        wallHost: '127.0.0.1',
        passwordCost: 1024,
      });
      client = openStream(first.wallPort, '/wall?id=0a1b2c&v=0.1.7');
      await client.waitUntil(() => first.deck.hub.list().length === 1);
      const began = Date.now();
      await first.close();
      expect(Date.now() - began).toBeLessThan(3000);

      const second = await startServer({
        dataDir,
        pluginsDir,
        apiPort: 0,
        apiHost: '127.0.0.1',
        wallPort: 0,
        wallHost: '127.0.0.1',
        passwordCost: 1024,
      });
      await second.close();
    } finally {
      client?.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
