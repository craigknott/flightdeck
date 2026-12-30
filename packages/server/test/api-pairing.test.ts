import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { realDisk, type RunningServer, startServer } from '../src/index.ts';
import { NumberBook } from '../src/numbers.ts';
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

const strictShowing = z
  .object({
    kind: z.enum(['turn', 'alert', 'asked', 'idle']),
    screen: z.string().nullable(),
    item: z.string().nullable(),
    title: z.string(),
    plugin: z.string().nullable(),
    began: z.number(),
    until: z.number().nullable(),
  })
  .strict();

const strictDisplay = z
  .object({
    on: z.boolean(),
    brightness: z.number(),
    theme: z.string(),
    by: z.record(z.string(), z.string()),
  })
  .strict();

const strictSignal = z
  .object({
    key: z.string(),
    name: z.string(),
    type: z.string(),
    unit: z.string().nullable(),
    choices: z.array(z.string()).nullable(),
    value: z.union([z.boolean(), z.number(), z.string()]).nullable(),
  })
  .strict();

const strictJob = z
  .object({
    id: z.string(),
    running: z.boolean(),
    startedAt: z.number().nullable(),
    finishedAt: z.number().nullable(),
    nextAt: z.number().nullable(),
    failures: z.number(),
    error: z.string().nullable(),
  })
  .strict();

const strictPluginStatus = z
  .object({
    status: z.enum(['off', 'needs-setup', 'running', 'broken', 'held']),
    message: z.string().nullable(),
  })
  .strict();

const strictPanel = z
  .object({
    width: z.number(),
    height: z.number(),
  })
  .strict();

const strictFirmware = z
  .object({
    available: z
      .object({
        version: z.string(),
        sha256: z.string(),
        size: z.number(),
      })
      .strict()
      .nullable(),
    error: z.string().nullable(),
  })
  .strict();

const strictWaiting = z
  .object({
    total: z.number(),
    numbered: z.number(),
  })
  .strict();

const strictWallsOrder = z
  .object({
    start: z.number().int().positive().refine(Number.isSafeInteger),
    n: z.number().int().positive().refine(Number.isSafeInteger),
  })
  .strict();

const strictEngineStateFields = {
  at: z.number(),
  showing: strictShowing,
  display: strictDisplay,
  automations: z.array(z.string()),
  signals: z.array(strictSignal),
  jobs: z.record(z.string(), z.array(strictJob)),
  statuses: z.record(z.string(), strictPluginStatus),
};

const strictEngineState = z.object(strictEngineStateFields).strict();

const strictStateResponse = z
  .object({
    ...strictEngineStateFields,
    revision: z.string(),
    panel: strictPanel,
    firmware: strictFirmware,
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const strictWallsResponse = z
  .object({
    walls: z.array(z.unknown()),
    firmware: strictFirmware,
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const strictLiveStateSnapshot = z
  .object({
    type: z.literal('state'),
    state: strictEngineState,
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
    panel: strictPanel,
    revision: z.string(),
    epoch: z.string(),
    version: z.number(),
  })
  .strict();

const strictLiveWallsMessage = z
  .object({
    type: z.literal('walls'),
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const strictPairSentResponse = z
  .object({
    ok: z.literal(true),
    state: z.literal('sent'),
    id: z.string(),
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const strictPairConfirmResponse = z
  .object({
    ok: z.literal(false),
    state: z.literal('confirm'),
    id: z.string(),
    name: z.string(),
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const strictWallFailureResponse = z
  .object({
    error: z.string().min(1),
    state: z.enum(['failed', 'unknown']).optional(),
    walls: z.array(z.object({ id: z.string(), connected: z.boolean(), pairing: z.string().nullable() })),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

const listFields = ['walls', 'pairByNumber', 'waiting', 'wallsOrder'] as const;

const strictWallMutationResponse = z
  .object({
    ok: z.literal(true),
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    wallsOrder: strictWallsOrder,
  })
  .strict();

function escapePattern(raw: string): string {
  return raw.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsBoundedToken(text: string, token: string): boolean {
  return new RegExp(`(?<![0-9a-zA-Z])${escapePattern(token)}(?![0-9a-zA-Z])`).test(text);
}

function hasSecretInPayload(value: unknown, digits: string, tokens: readonly string[]): boolean {
  if (typeof value === 'number') {
    return String(value) === digits;
  }
  if (typeof value === 'string') {
    return tokens.some((token) => value === token || containsBoundedToken(value, token));
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSecretInPayload(item, digits, tokens));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => hasSecretInPayload(key, digits, tokens) || hasSecretInPayload(entry, digits, tokens),
    );
  }
  return false;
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
    expect(strictPairConfirmResponse.parse(JSON.parse(confirm.body.toString('utf8')))).toMatchObject({
      ok: false,
      state: 'confirm',
      id,
      name: 'Hall',
      walls: [{ id, name: 'Hall', connected: true, pairing: null }],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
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

  it('answers 409 without pairByNumber and leaves state/walls payloads unchanged apart from the three fields', async () => {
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
    const stateBody = JSON.parse(stateRes.body.toString('utf8')) as Record<string, unknown>;
    const parsedState = strictStateResponse.parse(stateBody);
    expect(parsedState).toMatchObject({
      revision: server.deck.vault.revision,
      panel: server.deck.vault.settings.panel,
      firmware: server.deck.firmware.status(),
      pairByNumber: false,
      waiting: { total: 0, numbered: 0 },
      walls: [],
    });
    expect(() => strictStateResponse.parse({ ...stateBody, extra: true })).toThrow();

    const wallsRes = await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders());
    expect(wallsRes.status).toBe(200);
    const wallsBody = JSON.parse(wallsRes.body.toString('utf8')) as Record<string, unknown>;
    const parsedWalls = strictWallsResponse.parse(wallsBody);
    expect(parsedWalls).toMatchObject({
      walls: [],
      firmware: server.deck.firmware.status(),
      pairByNumber: false,
      waiting: { total: 0, numbered: 0 },
    });
    expect(parsedWalls.wallsOrder.start).toBe(parsedState.wallsOrder.start);
    expect(parsedWalls.wallsOrder.n).toBeGreaterThan(parsedState.wallsOrder.n);
    expect(() => strictWallsResponse.parse({ ...wallsBody, extra: true })).toThrow();

    const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    const wsMessages: Record<string, unknown>[] = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      wsMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    try {
      await vi.waitFor(() => expect(wsMessages.some((msg) => msg['type'] === 'state')).toBe(true), {
        timeout: 5_000,
      });
      const firstSnapshot = wsMessages.find((msg) => msg['type'] === 'state') ?? {};
      const parsedSnapshot = strictLiveStateSnapshot.parse(firstSnapshot);
      expect(parsedSnapshot).toMatchObject({
        type: 'state',
        walls: [],
        pairByNumber: false,
        waiting: { total: 0, numbered: 0 },
        panel: server.deck.vault.settings.panel,
        revision: server.deck.vault.revision,
        epoch: server.deck.vault.epoch,
        version: server.deck.vault.version,
      });
      expect(parsedSnapshot.wallsOrder.start).toBe(parsedState.wallsOrder.start);
      expect(parsedSnapshot.wallsOrder.n).toBeGreaterThan(parsedWalls.wallsOrder.n);
      expect(() => strictLiveStateSnapshot.parse({ ...firstSnapshot, extra: true })).toThrow();
    } finally {
      ws.terminate();
    }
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
      const wallsMessages = () => messages.filter((msg) => msg['type'] === 'walls');
      const latestWalls = () => messages.findLast((msg) => msg['type'] === 'walls');
      const interleaveState = async () => {
        const statesBefore = messages.filter((msg) => msg['type'] === 'state').length;
        server.deck.emit('state', server.deck.state());
        await vi.waitFor(
          () =>
            expect(messages.filter((msg) => msg['type'] === 'state').length).toBeGreaterThan(statesBefore),
          { timeout: 5_000 },
        );
      };

      await vi.waitFor(() => expect(messages.some((msg) => msg['type'] === 'state')).toBe(true), {
        timeout: 5_000,
      });
      const initial = messages.find((msg) => msg['type'] === 'state');
      expect(initial).toMatchObject({
        pairByNumber: true,
        waiting: { total: 0, numbered: 0 },
        walls: [],
      });

      const timestampPrefix = String((initial?.['state'] as { readonly at: number }).at).slice(0, 6);
      expect(timestampPrefix).toMatch(/^\d{6}$/);
      const wallsBeforeFirst = wallsMessages().length;
      const issueSpy = vi.spyOn(NumberBook.prototype, 'issue').mockReturnValueOnce(timestampPrefix);
      const first = await connectWaitingWall(server.wallPort, 'fe12dc', caps);
      issueSpy.mockRestore();
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeFirst), {
        timeout: 5_000,
      });
      await interleaveState();
      const firstNumber = first.number ?? '';
      expect(firstNumber).toBe(timestampPrefix);
      const firstSpaced = `${firstNumber.slice(0, 3)} ${firstNumber.slice(3)}`;

      expect(messages.at(-1)?.['type']).toBe('state');
      expect(latestWalls()).toMatchObject({
        type: 'walls',
        pairByNumber: true,
        waiting: { total: 1, numbered: 1 },
        walls: [],
      });

      const wallsBeforeSecond = wallsMessages().length;
      const unnumbered = await connectWaitingWall(server.wallPort, 'ab34ef', 'state,card');
      expect(unnumbered.number).toBeUndefined();
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeSecond), {
        timeout: 5_000,
      });
      await interleaveState();
      expect(latestWalls()).toMatchObject({
        type: 'walls',
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        walls: [],
      });

      const statePayload = JSON.parse(
        (await customRequest(server.apiPort, 'GET', '/api/state', sameOriginHeaders())).body.toString('utf8'),
      ) as unknown;
      const wallsPayload = JSON.parse(
        (await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders())).body.toString('utf8'),
      ) as unknown;
      expect(statePayload).toMatchObject({
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        walls: [],
      });
      expect(wallsPayload).toMatchObject({
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        walls: [],
      });

      const secrets = ['fe12dc', 'ab34ef', '127.0.0.1', firstNumber, firstSpaced];
      expect(JSON.stringify(statePayload)).toContain(firstNumber);
      expect(hasSecretInPayload([statePayload, wallsPayload, messages], firstNumber, secrets)).toBe(false);
      expect(hasSecretInPayload({ leaked: Number(firstNumber) }, firstNumber, secrets)).toBe(true);
      expect(hasSecretInPayload({ note: `Number ${firstSpaced}` }, firstNumber, secrets)).toBe(true);

      const wallsBeforeDrop = wallsMessages().length;
      unnumbered.wall.drop();
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeDrop), {
        timeout: 5_000,
      });
      await interleaveState();
      expect(latestWalls()).toMatchObject({
        type: 'walls',
        pairByNumber: true,
        waiting: { total: 1, numbered: 1 },
      });
    } finally {
      ws.terminate();
    }
  });

  it('numbers wall lists with constant start and rising n per server, raises start across restarts even when the clock goes back, and keeps narrow tokens scoped', async () => {
    const server = await boot(true);
    let restarted: RunningServer | undefined;

    const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    const wsMessages: Record<string, unknown>[] = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      wsMessages.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    try {
      await vi.waitFor(() => expect(wsMessages.some((msg) => msg['type'] === 'state')).toBe(true), {
        timeout: 5_000,
      });
      const initialWs = strictLiveStateSnapshot.parse(
        wsMessages.find((msg) => msg['type'] === 'state') ?? {},
      );
      const firstStart = initialWs.wallsOrder.start;
      expect(firstStart).toBe(server.deck.startNumber);
      const firstStartsSeen: number[] = [firstStart];

      const firstWaiting = await connectWaitingWall(server.wallPort, id);
      const secondWaiting = await connectWaitingWall(server.wallPort, 'cd34ef');
      const firstNumber = firstWaiting.number ?? '';
      const secondNumber = secondWaiting.number ?? '';
      expect(firstNumber).toMatch(/^\d{6}$/);
      expect(secondNumber).toMatch(/^\d{6}$/);
      await vi.waitFor(
        () =>
          expect(
            wsMessages.filter(
              (msg) =>
                msg['type'] === 'walls' &&
                (msg['waiting'] as { readonly total?: number } | undefined)?.total === 2,
            ).length,
          ).toBeGreaterThanOrEqual(1),
        { timeout: 5_000 },
      );

      now += 10_000;
      const stateOne = strictStateResponse.parse(
        JSON.parse(
          (await customRequest(server.apiPort, 'GET', '/api/state', sameOriginHeaders())).body.toString(
            'utf8',
          ),
        ),
      );
      expect(stateOne.wallsOrder.start).toBe(firstStart);
      expect(stateOne.wallsOrder.n).toBeGreaterThan(initialWs.wallsOrder.n);
      firstStartsSeen.push(stateOne.wallsOrder.start);

      now += 10_000;
      const wallsOne = strictWallsResponse.parse(
        JSON.parse(
          (await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders())).body.toString(
            'utf8',
          ),
        ),
      );
      expect(wallsOne.wallsOrder.start).toBe(firstStart);
      expect(wallsOne.wallsOrder.n).toBeGreaterThan(stateOne.wallsOrder.n);
      expect(wallsOne.waiting).toEqual({ total: 2, numbered: 2 });
      firstStartsSeen.push(wallsOne.wallsOrder.start);

      now += 10_000;
      const wsWallsBeforePair = wsMessages.filter((msg) => msg['type'] === 'walls').length;
      const pairRes = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        sameOriginHeaders(),
        JSON.stringify({ number: firstNumber, name: 'Hall' }),
      );
      expect(pairRes.status).toBe(200);
      const pairBody = strictPairSentResponse.parse(JSON.parse(pairRes.body.toString('utf8')));
      expect(pairBody.pairByNumber).toBe(true);
      expect(pairBody.wallsOrder.start).toBe(firstStart);
      expect(pairBody.wallsOrder.n).toBeGreaterThan(wallsOne.wallsOrder.n);
      expect(pairBody.waiting).toEqual({ total: 1, numbered: 1 });
      firstStartsSeen.push(pairBody.wallsOrder.start);

      await vi.waitFor(
        () =>
          expect(wsMessages.filter((msg) => msg['type'] === 'walls').length).toBeGreaterThan(
            wsWallsBeforePair,
          ),
        { timeout: 5_000 },
      );
      const pairBroadcast = strictLiveWallsMessage.parse(
        wsMessages.filter((msg) => msg['type'] === 'walls').at(-1),
      );
      expect(pairBroadcast.wallsOrder.start).toBe(firstStart);
      expect(pairBody.wallsOrder.n).toBeGreaterThan(pairBroadcast.wallsOrder.n);
      firstStartsSeen.push(pairBroadcast.wallsOrder.start);

      now += 10_000;
      const wallsAfterPair = strictWallsResponse.parse(
        JSON.parse(
          (await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders())).body.toString(
            'utf8',
          ),
        ),
      );
      expect(wallsAfterPair.waiting).toEqual(pairBody.waiting);
      expect(wallsAfterPair.wallsOrder.start).toBe(firstStart);
      expect(wallsAfterPair.wallsOrder.n).toBeGreaterThan(pairBody.wallsOrder.n);
      firstStartsSeen.push(wallsAfterPair.wallsOrder.start);

      now += 10_000;
      const wsWallsBeforeConnect = wsMessages.filter((msg) => msg['type'] === 'walls').length;
      const thirdWaiting = await connectWaitingWall(server.wallPort, 'fe98dc');
      const thirdNumber = thirdWaiting.number ?? '';
      expect(thirdNumber).toMatch(/^\d{6}$/);
      await vi.waitFor(
        () =>
          expect(wsMessages.filter((msg) => msg['type'] === 'walls').length).toBeGreaterThan(
            wsWallsBeforeConnect,
          ),
        { timeout: 5_000 },
      );
      const connectBroadcast = strictLiveWallsMessage.parse(
        wsMessages.filter((msg) => msg['type'] === 'walls').at(-1),
      );
      expect(connectBroadcast.wallsOrder.start).toBe(firstStart);
      expect(connectBroadcast.wallsOrder.n).toBeGreaterThan(wallsAfterPair.wallsOrder.n);
      firstStartsSeen.push(connectBroadcast.wallsOrder.start);

      now += 10_000;
      const wallsTwo = strictWallsResponse.parse(
        JSON.parse(
          (await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders())).body.toString(
            'utf8',
          ),
        ),
      );
      expect(wallsTwo.wallsOrder.start).toBe(firstStart);
      expect(wallsTwo.wallsOrder.n).toBeGreaterThan(connectBroadcast.wallsOrder.n);
      firstStartsSeen.push(wallsTwo.wallsOrder.start);

      now += 10_000;
      const patchPinRes = await customRequest(
        server.apiPort,
        'PATCH',
        `/api/walls/${id}`,
        sameOriginHeaders(),
        JSON.stringify({ location: { latitude: 30.27, longitude: -97.74 } }),
      );
      expect(patchPinRes.status).toBe(200);
      const patchPinBody = strictWallMutationResponse.parse(JSON.parse(patchPinRes.body.toString('utf8')));
      expect(patchPinBody.pairByNumber).toBe(true);
      expect(patchPinBody.wallsOrder.start).toBe(firstStart);
      firstStartsSeen.push(patchPinBody.wallsOrder.start);

      for (const scope of ['read', 'control'] as const) {
        const { secret } = server.deck.access.createToken({
          name: `narrow-${scope}`,
          scope,
          input: {},
          inUrl: false,
          expires: null,
        });
        const tokenHeaders = { Host: hostHeader, Authorization: `Bearer ${secret}` };
        const narrowState = strictStateResponse.parse(
          JSON.parse(
            (await customRequest(server.apiPort, 'GET', '/api/state', tokenHeaders)).body.toString('utf8'),
          ),
        );
        const narrowWalls = strictWallsResponse.parse(
          JSON.parse(
            (await customRequest(server.apiPort, 'GET', '/api/walls', tokenHeaders)).body.toString('utf8'),
          ),
        );
        expect(narrowState.wallsOrder.start).toBe(firstStart);
        expect(narrowWalls.wallsOrder.start).toBe(firstStart);
        expect(narrowState.waiting).toEqual({ total: 2, numbered: 2 });
        expect(narrowWalls.waiting).toEqual({ total: 2, numbered: 2 });
        expect(narrowState.walls).toMatchObject([{ id, location: null }]);
        expect(narrowWalls.walls).toMatchObject([{ id, location: null }]);
        const forbidden = [
          'cd34ef',
          'fe98dc',
          '127.0.0.1',
          secondNumber,
          `${secondNumber.slice(0, 3)} ${secondNumber.slice(3)}`,
          thirdNumber,
          `${thirdNumber.slice(0, 3)} ${thirdNumber.slice(3)}`,
        ];
        expect(hasSecretInPayload([narrowState, narrowWalls], secondNumber, forbidden)).toBe(false);
        expect(hasSecretInPayload([narrowState, narrowWalls], thirdNumber, forbidden)).toBe(false);
      }

      const { secret: wsReadSecret } = server.deck.access.createToken({
        name: 'narrow-ws-read',
        scope: 'read',
        input: {},
        inUrl: false,
        expires: null,
      });
      const narrowWs = new WebSocket(`ws://${hostHeader}/api/live`, {
        headers: { Host: hostHeader, Authorization: `Bearer ${wsReadSecret}` },
      });
      const narrowWsMsgs: Record<string, unknown>[] = [];
      narrowWs.on('message', (data, isBinary) => {
        if (isBinary || !Buffer.isBuffer(data)) return;
        narrowWsMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        narrowWs.once('open', resolve);
        narrowWs.once('error', reject);
      });
      try {
        await vi.waitFor(() => expect(narrowWsMsgs.some((msg) => msg['type'] === 'state')).toBe(true), {
          timeout: 5_000,
        });
        thirdWaiting.wall.drop();
        await vi.waitFor(() => expect(narrowWsMsgs.some((msg) => msg['type'] === 'walls')).toBe(true), {
          timeout: 5_000,
        });
        const narrowWsState = strictLiveStateSnapshot.parse(
          narrowWsMsgs.find((msg) => msg['type'] === 'state'),
        );
        const narrowWsWalls = strictLiveWallsMessage.parse(
          narrowWsMsgs.findLast((msg) => msg['type'] === 'walls'),
        );
        expect(narrowWsState.wallsOrder.start).toBe(firstStart);
        expect(narrowWsWalls.wallsOrder.start).toBe(firstStart);
        expect(narrowWsState.waiting).toEqual({ total: 2, numbered: 2 });
        expect(narrowWsWalls.waiting).toEqual({ total: 1, numbered: 1 });
        expect(narrowWsState.walls).toMatchObject([{ id, location: null }]);
        expect(narrowWsWalls.walls).toMatchObject([{ id, location: null }]);
        const wsForbidden = [
          'cd34ef',
          'fe98dc',
          '127.0.0.1',
          secondNumber,
          `${secondNumber.slice(0, 3)} ${secondNumber.slice(3)}`,
          thirdNumber,
          `${thirdNumber.slice(0, 3)} ${thirdNumber.slice(3)}`,
        ];
        expect(hasSecretInPayload(narrowWsMsgs, secondNumber, wsForbidden)).toBe(false);
        expect(hasSecretInPayload(narrowWsMsgs, thirdNumber, wsForbidden)).toBe(false);
      } finally {
        narrowWs.terminate();
      }

      ws.terminate();
      for (const wall of openWalls.splice(0)) wall.drop();
      await server.close();
      running = undefined;

      now -= 86_400_000;
      restarted = await startServer({
        dataDir,
        pluginsDir,
        apiPort: 0,
        apiHost: '127.0.0.1',
        wallPort: 0,
        wallHost: '127.0.0.1',
        allowedHosts: [wallHostName],
        pairByNumber: true,
        passwordCost: 1024,
        now: () => now,
      });
      running = restarted;
      const secondHost = `127.0.0.1:${restarted.apiPort}`;
      const secondOrigin = `http://${secondHost}`;
      const secondHeaders = {
        Host: secondHost,
        Origin: secondOrigin,
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      };

      const secondWs = new WebSocket(`ws://${secondHost}/api/live`, {
        headers: { Host: secondHost, Origin: secondOrigin, Cookie: cookieHeader },
      });
      const secondWsMsgs: Record<string, unknown>[] = [];
      secondWs.on('message', (data, isBinary) => {
        if (isBinary || !Buffer.isBuffer(data)) return;
        secondWsMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        secondWs.once('open', resolve);
        secondWs.once('error', reject);
      });
      try {
        await vi.waitFor(() => expect(secondWsMsgs.some((msg) => msg['type'] === 'state')).toBe(true), {
          timeout: 5_000,
        });
        const secondInitWs = strictLiveStateSnapshot.parse(
          secondWsMsgs.find((msg) => msg['type'] === 'state'),
        );
        const secondStart = secondInitWs.wallsOrder.start;
        expect(secondStart).toBe(restarted.deck.startNumber);
        for (const prevStart of firstStartsSeen) {
          expect(secondStart).toBeGreaterThan(prevStart);
        }

        now += 5000;
        const secondState = strictStateResponse.parse(
          JSON.parse(
            (await customRequest(restarted.apiPort, 'GET', '/api/state', secondHeaders)).body.toString(
              'utf8',
            ),
          ),
        );
        now += 5000;
        const secondWalls = strictWallsResponse.parse(
          JSON.parse(
            (await customRequest(restarted.apiPort, 'GET', '/api/walls', secondHeaders)).body.toString(
              'utf8',
            ),
          ),
        );
        const nextWaiting = await connectWaitingWall(restarted.wallPort, 'ab99cd');
        await vi.waitFor(() => expect(secondWsMsgs.some((msg) => msg['type'] === 'walls')).toBe(true), {
          timeout: 5_000,
        });
        const secondLiveWalls = strictLiveWallsMessage.parse(
          secondWsMsgs.findLast((msg) => msg['type'] === 'walls'),
        );
        now += 5000;
        const secondPairRes = await customRequest(
          restarted.apiPort,
          'POST',
          '/api/walls/pair',
          secondHeaders,
          JSON.stringify({ number: nextWaiting.number ?? '', name: 'Restarted Wall' }),
        );
        expect(secondPairRes.status).toBe(200);
        const secondPair = strictPairSentResponse.parse(JSON.parse(secondPairRes.body.toString('utf8')));

        for (const itemStart of [
          secondState.wallsOrder.start,
          secondWalls.wallsOrder.start,
          secondLiveWalls.wallsOrder.start,
          secondPair.wallsOrder.start,
        ]) {
          expect(itemStart).toBe(secondStart);
          for (const prevStart of firstStartsSeen) {
            expect(itemStart).toBeGreaterThan(prevStart);
          }
        }
        expect(secondState.wallsOrder.n).toBeGreaterThan(secondInitWs.wallsOrder.n);
        expect(secondWalls.wallsOrder.n).toBeGreaterThan(secondState.wallsOrder.n);
        expect(secondLiveWalls.wallsOrder.n).toBeGreaterThan(secondWalls.wallsOrder.n);
        expect(secondPair.wallsOrder.n).toBeGreaterThan(secondLiveWalls.wallsOrder.n);
      } finally {
        secondWs.terminate();
      }
    } finally {
      ws.terminate();
    }
  });
});

describe('answers of wall changes that fail', () => {
  it('carry the numbered list on every failure of the five routes, and no refused caller gets one', async () => {
    const server = await boot(true);
    const waiting = await connectWaitingWall(server.wallPort, id);
    const number = waiting.number ?? '';
    expect(number).toMatch(/^\d{6}$/);
    const json = (body: unknown) => JSON.stringify(body);
    let lastN = 0;
    const failure = async (
      method: string,
      path: string,
      body: string | undefined,
      status: number,
    ): Promise<z.infer<typeof strictWallFailureResponse>> => {
      const res = await customRequest(server.apiPort, method, path, sameOriginHeaders(), body);
      expect(res.status).toBe(status);
      const parsed = strictWallFailureResponse.parse(JSON.parse(res.body.toString('utf8')));
      expect(parsed.wallsOrder.start).toBe(server.deck.startNumber);
      expect(parsed.wallsOrder.n).toBeGreaterThan(lastN);
      lastN = parsed.wallsOrder.n;
      expect(parsed.pairByNumber).toBe(true);
      expect(parsed.waiting).toEqual({ total: 1, numbered: 1 });
      return parsed;
    };

    await failure('POST', '/api/walls/pair', json({ number: '12ab56', name: 'Hall' }), 400);
    await failure('POST', '/api/walls/pair', '{', 400);
    const unknown = await failure(
      'POST',
      '/api/walls/pair',
      json({ number: differentNumber(number), name: 'Hall' }),
      404,
    );
    expect(unknown.state).toBe('unknown');

    const pairSpy = vi.spyOn(server.deck, 'pairWall').mockReturnValueOnce({ state: 'failed' });
    const failed = await failure('POST', '/api/walls/pair', json({ number, name: 'Hall' }), 503);
    pairSpy.mockRestore();
    expect(failed.state).toBe('failed');

    const approve = await failure('POST', `/api/walls/${id}/approve`, json({ name: 'Hall' }), 400);
    expect(approve.error).toBe('This server pairs a wall by its number.');
    await failure('POST', '/api/walls/not-a-wall/approve', json({ name: 'Hall' }), 400);
    await failure('PATCH', `/api/walls/${id}`, json({ name: '' }), 400);

    const dismissSpy = vi.spyOn(server.deck, 'dismissWall').mockImplementationOnce(() => {
      throw new Error('The disk is gone.');
    });
    const dismissed = await failure('POST', `/api/walls/${id}/dismiss`, undefined, 500);
    dismissSpy.mockRestore();
    expect(dismissed.error).toBe('Something went wrong.');

    const removeSpy = vi
      .spyOn(server.deck, 'removeWall')
      .mockRejectedValueOnce(new Error('The disk is gone.'));
    const removed = await failure('DELETE', `/api/walls/${id}`, undefined, 500);
    removeSpy.mockRestore();
    expect(removed.error).toBe('Something went wrong.');

    for (let wrong = 0; wrong < 12; wrong += 1) {
      const res = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        sameOriginHeaders(),
        json({ number: differentNumber(number), name: 'Hall' }),
      );
      if (res.status === 429) break;
      expect(res.status).toBe(404);
    }
    lastN = 0;
    const braked = await failure('POST', '/api/walls/pair', json({ number, name: 'Hall' }), 429);
    expect(braked.walls).toEqual([]);

    const { secret } = server.deck.access.createToken({
      name: 'reader',
      scope: 'read',
      input: {},
      inUrl: false,
      expires: null,
    });
    const routes: readonly (readonly [string, string, string | undefined])[] = [
      ['POST', '/api/walls/pair', json({ number, name: 'Hall' })],
      ['POST', `/api/walls/${id}/approve`, json({ name: 'Hall' })],
      ['PATCH', `/api/walls/${id}`, json({ name: 'Hall' })],
      ['POST', `/api/walls/${id}/dismiss`, undefined],
      ['DELETE', `/api/walls/${id}`, undefined],
    ];
    const refusals: readonly (readonly [number, Record<string, string>])[] = [
      [401, { Host: hostHeader, Origin: baseUrl, 'Content-Type': 'application/json' }],
      [403, { Host: hostHeader, Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }],
      [
        403,
        {
          Host: hostHeader,
          Origin: 'http://evil.example',
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
        },
      ],
    ];
    for (const [method, path, body] of routes) {
      for (const [status, headers] of refusals) {
        const res = await customRequest(server.apiPort, method, path, headers, body);
        expect(res.status).toBe(status);
        const text = res.body.toString('utf8');
        for (const field of listFields) expect(text).not.toContain(field);
        expect(text).not.toContain(id);
      }
    }

    const elsewhere = await customRequest(
      server.apiPort,
      'PATCH',
      '/api/settings',
      sameOriginHeaders(),
      json({ nothing: true }),
    );
    expect(elsewhere.status).toBeGreaterThanOrEqual(400);
    const elsewhereBody = JSON.parse(elsewhere.body.toString('utf8')) as Record<string, unknown>;
    for (const field of listFields) expect(elsewhereBody).not.toHaveProperty(field);
  });

  it('shows a wall whose second pairing was not saved for good as not finished and not connected in the 503 answer itself', async () => {
    const server = await boot(true);
    const first = await connectWaitingWall(server.wallPort, id);
    const sent = await customRequest(
      server.apiPort,
      'POST',
      '/api/walls/pair',
      sameOriginHeaders(),
      JSON.stringify({ number: first.number ?? '', name: 'Hall' }),
    );
    expect(sent.status).toBe(200);
    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    const before = await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders());
    const beforeBody = strictWallsResponse.parse(JSON.parse(before.body.toString('utf8')));
    expect(beforeBody.walls).toMatchObject([{ id, connected: true, pairing: null }]);

    const second = await connectWaitingWall(server.wallPort, id);
    const real = { ...realDisk };
    let armed = false;
    let failures = 0;
    const renameSpy = vi.spyOn(realDisk, 'rename').mockImplementation((from, to) => {
      real.rename(from, to);
      if (basename(to) === 'secrets.json') armed = true;
    });
    const syncSpy = vi.spyOn(realDisk, 'syncFolder').mockImplementation((path) => {
      if (armed) {
        armed = false;
        failures += 1;
        throw new Error('The folder could not be synced.');
      }
      real.syncFolder(path);
    });
    let failed: Awaited<ReturnType<typeof customRequest>>;
    try {
      failed = await customRequest(
        server.apiPort,
        'POST',
        '/api/walls/pair',
        sameOriginHeaders(),
        JSON.stringify({ number: second.number ?? '', name: 'Hall', again: true }),
      );
    } finally {
      renameSpy.mockRestore();
      syncSpy.mockRestore();
    }
    expect(failures).toBe(1);
    expect(failed.status).toBe(503);
    const failedBody = strictWallFailureResponse.parse(JSON.parse(failed.body.toString('utf8')));
    expect(failedBody.state).toBe('failed');
    expect(failedBody.error).toMatch(/could not be saved/i);
    expect(failedBody.walls).toMatchObject([{ id, connected: false, pairing: 'stalled' }]);
    expect(failedBody.waiting).toEqual({ total: 1, numbered: 1 });
    expect(failedBody.wallsOrder.start).toBe(beforeBody.wallsOrder.start);
    expect(failedBody.wallsOrder.n).toBeGreaterThan(beforeBody.wallsOrder.n);
    await signed.until(() => signed.ended);
    expect(second.feed.of('K')).toEqual([]);
    expect(second.feed.ended).toBe(false);

    const after = await customRequest(server.apiPort, 'GET', '/api/walls', sameOriginHeaders());
    const afterBody = strictWallsResponse.parse(JSON.parse(after.body.toString('utf8')));
    expect(afterBody.walls).toMatchObject([{ id, connected: false, pairing: 'stalled' }]);
    expect(afterBody.wallsOrder.n).toBeGreaterThan(failedBody.wallsOrder.n);
  });
});
