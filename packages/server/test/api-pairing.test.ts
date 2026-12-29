import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { type RunningServer, startServer } from '../src/index.ts';
import { type Feed, SimWall } from './support/sim-wall.ts';
import { pictureFromFrames, readWaitingNumber } from './support/wall.ts';

const password = 'correct horse battery';
const wallHostName = 'k7m2q9xw4d.example.com';
const caps = 'state,btn,hmac';
const id = '0a1b2c';

let rootDir: string;
let dataDir: string;
let pluginsDir: string;
let running: RunningServer | undefined;
let hostHeader: string;
let baseUrl: string;
let cookieHeader: string;
let now: number;
const openWalls: SimWall[] = [];

function customRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sameOriginHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Host: hostHeader,
    Origin: baseUrl,
    'Content-Type': 'application/json',
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    ...extra,
  };
}

function firstCookie(setCookie: string | string[] | undefined): string {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return first?.split(';')[0] ?? '';
}

async function boot(pairByNumber: boolean): Promise<RunningServer> {
  const server = await startServer({
    dataDir,
    pluginsDir,
    apiPort: 0,
    apiHost: '127.0.0.1',
    wallPort: 0,
    wallHost: '127.0.0.1',
    allowedHosts: pairByNumber ? [wallHostName] : undefined,
    pairByNumber,
    passwordCost: 1024,
    now: () => now,
  });
  running = server;
  hostHeader = `127.0.0.1:${server.apiPort}`;
  baseUrl = `http://${hostHeader}`;
  cookieHeader = '';
  const response = await customRequest(
    server.apiPort,
    'POST',
    '/api/auth/setup',
    sameOriginHeaders(),
    JSON.stringify({ code: server.setupCode, password, label: 'Test browser' }),
  );
  expect(response.status).toBe(200);
  cookieHeader = firstCookie(response.headers['set-cookie']);
  return server;
}

async function connectWaitingWall(
  wallPort: number,
  wallId = id,
  wallCaps = caps,
): Promise<{
  readonly wall: SimWall;
  readonly feed: Feed;
  readonly number: string | undefined;
}> {
  const wall = new SimWall(wallPort, wallId, '0.6.0');
  wall.host = wallHostName;
  openWalls.push(wall);
  const feed = await wall.open(wallCaps);
  await feed.until(() => feed.of('F').length >= 1);
  const picture = pictureFromFrames(feed.of('F'));
  return { wall, feed, number: readWaitingNumber(picture) };
}

function differentNumber(avoid: string): string {
  return avoid === '000000' ? '111111' : '000000';
}

beforeEach(() => {
  now = Date.parse('2026-12-28T18:00:00Z');
  rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-api-pair-'));
  dataDir = join(rootDir, 'data');
  pluginsDir = join(rootDir, 'plugins');
  mkdirSync(join(pluginsDir, 'clock'), { recursive: true });
  writeFileSync(
    join(pluginsDir, 'clock', 'index.ts'),
    readFileSync(join(process.cwd(), 'plugins', 'clock', 'index.ts')),
  );
});

afterEach(async () => {
  for (const wall of openWalls.splice(0)) wall.drop();
  await running?.close();
  running = undefined;
  rmSync(rootDir, { recursive: true, force: true });
});

describe('POST /api/walls/pair outcomes and validation', () => {
  it('handles sent, confirm with again: true, unknown, failed, and 400 validation', async () => {
    const server = await boot(true);
    const first = await connectWaitingWall(server.wallPort, id);
    const number = first.number ?? '';
    expect(number).toMatch(/^\d{6}$/);

    for (const badBody of [
      { number: '12345', name: 'Hall' },
      { number: '1234567', name: 'Hall' },
      { number: '12ab56', name: 'Hall' },
      { number: '', name: 'Hall' },
      { number, name: '' },
      { number, name: '   ' },
      { number, name: 'x'.repeat(61) },
    ]) {
      const bad = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        sameOriginHeaders(),
        JSON.stringify(badBody),
      );
      expect(bad.status).toBe(400);
    }

    const wrong = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: differentNumber(number), name: 'Hall' }),
    );
    expect(wrong.status).toBe(404);
    const wrongBody = JSON.parse(wrong.body.toString('utf8')) as { state: string; error: string };
    expect(wrongBody.state).toBe('unknown');
    expect(wrongBody.error.length).toBeGreaterThan(0);

    const pairFailSpy = vi.spyOn(server.deck, 'pairWall').mockReturnValueOnce({ state: 'failed' });
    const failed = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number, name: 'Hall' }),
    );
    pairFailSpy.mockRestore();
    expect(failed.status).toBe(503);
    const failedBody = JSON.parse(failed.body.toString('utf8')) as { error: string; state: string };
    expect(failedBody.state).toBe('failed');
    expect(failedBody.error).toMatch(/could not be saved/i);
    expect(failedBody.error).toMatch(/still good/i);

    const spaced = `${number.slice(0, 3)} ${number.slice(3)}`;
    const sent = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: ` ${spaced} `, name: 'Hall' }),
    );
    expect(sent.status).toBe(200);
    const sentBody = JSON.parse(sent.body.toString('utf8')) as {
      ok: boolean;
      state: string;
      id: string;
      walls: { id: string; name: string; pairing: string | null }[];
    };
    expect(sentBody).toMatchObject({
      ok: true,
      state: 'sent',
      id,
      walls: [{ id, name: 'Hall', pairing: 'waiting' }],
    });

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);
    expect(server.deck.hub.list()[0]).toMatchObject({ id, connected: true, pairing: null });

    const second = await connectWaitingWall(server.wallPort, id);
    const secondNumber = second.number ?? '';
    expect(secondNumber).toMatch(/^\d{6}$/);

    const confirm = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: secondNumber, name: 'Other name' }),
    );
    expect(confirm.status).toBe(200);
    expect(JSON.parse(confirm.body.toString('utf8'))).toEqual({
      ok: false,
      state: 'confirm',
      id,
      name: 'Hall',
    });
    expect(signed.ended).toBe(false);
    expect(second.feed.of('K')).toEqual([]);

    const again = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: secondNumber, name: 'Other name', again: true }),
    );
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body.toString('utf8'))).toMatchObject({
      ok: true,
      state: 'sent',
      id,
      walls: [{ id, name: 'Hall', pairing: 'waiting' }],
    });
    await second.feed.until(() => second.feed.ended);
    expect(second.feed.of('K')).toHaveLength(1);
  });

  it('pairs a right number with more than 26 spaces and rejects raw numbers over 256 characters', async () => {
    const server = await boot(true);
    const waiting = await connectWaitingWall(server.wallPort, id);
    const number = waiting.number ?? '';
    expect(number).toMatch(/^\d{6}$/);

    const tooLong = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: `${' '.repeat(251)}${number}`, name: 'Hall' }),
    );
    expect(tooLong.status).toBe(400);

    const padded = `${' '.repeat(15)}${number.slice(0, 3)}   ${number.slice(3)}${' '.repeat(15)}`;
    expect(padded.replaceAll(/\S/g, '').length).toBeGreaterThan(26);
    const sent = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: padded, name: 'Hall' }),
    );
    expect(sent.status).toBe(200);
    expect(JSON.parse(sent.body.toString('utf8'))).toMatchObject({
      ok: true,
      state: 'sent',
      id,
    });
    await waiting.feed.until(() => waiting.feed.ended);
    expect(waiting.feed.of('K')).toHaveLength(1);
  });
});

describe('POST /api/walls/pair authorization and mode guard', () => {
  it('refuses callers that approve refuses', async () => {
    const server = await boot(true);
    const payload = JSON.stringify({ number: '123456', name: 'Hall' });

    expect(
      (
        await customRequest(
          server.apiPort,
          'POST',
          '/api/walls/pair',
          { Host: hostHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
          payload,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await customRequest(
          server.apiPort,
          'POST',
          '/api/walls/pair',
          {
            Host: 'evil.com',
            Origin: 'http://evil.com',
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          payload,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await customRequest(
          server.apiPort,
          'POST',
          '/api/walls/pair',
          { Host: hostHeader, Cookie: cookieHeader, 'Content-Type': 'application/json' },
          payload,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await customRequest(
          server.apiPort,
          'POST',
          '/api/walls/pair',
          {
            Host: hostHeader,
            Origin: 'http://evil.example',
            Cookie: cookieHeader,
            'Content-Type': 'application/json',
          },
          payload,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await customRequest(
          server.apiPort,
          'POST',
          '/api/walls/pair',
          sameOriginHeaders({ 'Sec-Fetch-Site': 'cross-site' }),
          payload,
        )
      ).status,
    ).toBe(403);

    for (const scope of ['read', 'control', 'hooks'] as const) {
      const { secret } = server.deck.access.createToken({
        name: scope,
        scope,
        input: {},
        inUrl: false,
        expires: null,
      });
      const res = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        { Host: hostHeader, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        payload,
      );
      expect(res.status).toBe(403);
    }
  });

  it('answers 409 without pairByNumber and leaves state/walls payloads unchanged apart from the two fields', async () => {
    const server = await boot(false);
    const pair = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: '123456', name: 'Hall' }),
    );
    expect(pair.status).toBe(409);
    expect(server.deck.access.walls).toEqual([]);

    const stateRes = await customRequest(server.apiPort, 'GET', '/api/state', sameOriginHeaders());
    expect(stateRes.status).toBe(200);
    expect(JSON.parse(stateRes.body.toString('utf8'))).toMatchObject({
      pairByNumber: false,
      waiting: { total: 0, numbered: 0 },
      walls: [],
    });

    const wallsRes = await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders());
    expect(wallsRes.status).toBe(200);
    expect(JSON.parse(wallsRes.body.toString('utf8'))).toEqual({
      walls: [],
      firmware: server.deck.firmware.status(),
      pairByNumber: false,
      waiting: { total: 0, numbered: 0 },
    });
  });
});

describe('POST /api/walls/pair brake', () => {
  it('brakes wrong numbers like wrong passwords, refuses a right number while braked, and accepts it after the wait', async () => {
    const server = await boot(true);
    const waiting = await connectWaitingWall(server.wallPort, id);
    const rightNumber = waiting.number ?? '';
    expect(rightNumber).toMatch(/^\d{6}$/);
    const wrongNumber = differentNumber(rightNumber);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const badLogin = await customRequest(
        server.apiPort,
        'POST',
        '/api/auth/login',
        sameOriginHeaders(),
        JSON.stringify({ password: 'not the right password' }),
      );
      expect(badLogin.status).toBe(401);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const badPair = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        sameOriginHeaders(),
        JSON.stringify({ number: wrongNumber, name: 'Hall' }),
      );
      expect(badPair.status).toBe(404);
    }

    const brakedPair = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: rightNumber, name: 'Hall' }),
    );
    expect(brakedPair.status).toBe(429);
    expect(brakedPair.headers['retry-after']).toBe('5');
    expect(waiting.feed.of('K')).toEqual([]);
    expect(waiting.feed.ended).toBe(false);
    expect(server.deck.hub.waiting).toEqual({ total: 1, numbered: 1 });

    const brakedLogin = await customRequest(
      server.apiPort,
      'POST',
      '/api/auth/login',
      sameOriginHeaders(),
      JSON.stringify({ password }),
    );
    expect(brakedLogin.status).toBe(429);
    expect(brakedLogin.headers['retry-after']).toBe('5');

    now += 5000;
    const paired = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: rightNumber, name: 'Hall' }),
    );
    expect(paired.status).toBe(200);
    expect(JSON.parse(paired.body.toString('utf8'))).toMatchObject({ ok: true, state: 'sent', id });
    await waiting.feed.until(() => waiting.feed.ended);
    expect(waiting.feed.of('K')).toHaveLength(1);
  });
});

describe('dashboard payloads and live socket in pair mode', () => {
  it('reports pairByNumber and waiting live, and leaks no waiting wall id, address, or number', async () => {
    const server = await boot(true);
    const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    const messages: Record<string, unknown>[] = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      messages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    try {
      await vi.waitFor(() => expect(messages.some((msg) => msg['type'] === 'state')).toBe(true));
      const initial = messages.find((msg) => msg['type'] === 'state');
      expect(initial).toMatchObject({
        pairByNumber: true,
        waiting: { total: 0, numbered: 0 },
        walls: [],
      });

      const first = await connectWaitingWall(server.wallPort, 'fe12dc', caps);
      const firstNumber = first.number ?? '';
      expect(firstNumber).toMatch(/^\d{6}$/);
      const firstSpaced = `${firstNumber.slice(0, 3)} ${firstNumber.slice(3)}`;

      await vi.waitFor(() =>
        expect(messages.at(-1)).toMatchObject({
          type: 'walls',
          pairByNumber: true,
          waiting: { total: 1, numbered: 1 },
          walls: [],
        }),
      );

      const unnumbered = await connectWaitingWall(server.wallPort, 'ab34ef', 'state,card');
      expect(unnumbered.number).toBeUndefined();
      await vi.waitFor(() =>
        expect(messages.at(-1)).toMatchObject({
          type: 'walls',
          pairByNumber: true,
          waiting: { total: 2, numbered: 1 },
          walls: [],
        }),
      );

      const stateText = (
        await customRequest(server.apiPort, 'GET', '/api/state', sameOriginHeaders())
      ).body.toString('utf8');
      const wallsText = (
        await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders())
      ).body.toString('utf8');
      expect(JSON.parse(stateText)).toMatchObject({
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        walls: [],
      });
      expect(JSON.parse(wallsText)).toMatchObject({
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        walls: [],
      });

      const allPayloads = [stateText, wallsText, JSON.stringify(messages)].join('\n');
      for (const secret of ['fe12dc', 'ab34ef', '127.0.0.1', firstNumber, firstSpaced]) {
        expect(allPayloads).not.toContain(secret);
      }

      unnumbered.wall.drop();
      await vi.waitFor(() =>
        expect(messages.at(-1)).toMatchObject({
          type: 'walls',
          pairByNumber: true,
          waiting: { total: 1, numbered: 1 },
        }),
      );
    } finally {
      ws.terminate();
    }
  });
});
