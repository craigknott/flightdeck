import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { type RunningServer, startServer } from '../src/index.ts';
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
  })
  .strict();

const strictLiveStateSnapshot = z
  .object({
    type: z.literal('state'),
    state: strictEngineState,
    walls: z.array(z.unknown()),
    pairByNumber: z.boolean(),
    waiting: strictWaiting,
    panel: strictPanel,
    revision: z.string(),
    epoch: z.string(),
    version: z.number(),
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
    const stateBody = JSON.parse(stateRes.body.toString('utf8')) as Record<string, unknown>;
    expect(strictStateResponse.parse(stateBody)).toMatchObject({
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
    expect(JSON.parse(wallsRes.body.toString('utf8'))).toEqual({
      walls: [],
      firmware: server.deck.firmware.status(),
      pairByNumber: false,
      waiting: { total: 0, numbered: 0 },
    });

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
      await vi.waitFor(() => expect(wsMessages.some((msg) => msg['type'] === 'state')).toBe(true));
      const firstSnapshot = wsMessages.find((msg) => msg['type'] === 'state') ?? {};
      expect(strictLiveStateSnapshot.parse(firstSnapshot)).toMatchObject({
        type: 'state',
        walls: [],
        pairByNumber: false,
        waiting: { total: 0, numbered: 0 },
        panel: server.deck.vault.settings.panel,
        revision: server.deck.vault.revision,
        epoch: server.deck.vault.epoch,
        version: server.deck.vault.version,
      });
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
        await vi.waitFor(() =>
          expect(messages.filter((msg) => msg['type'] === 'state').length).toBeGreaterThan(statesBefore),
        );
      };

      await vi.waitFor(() => expect(messages.some((msg) => msg['type'] === 'state')).toBe(true));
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
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeFirst));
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
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeSecond));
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
      await vi.waitFor(() => expect(wallsMessages().length).toBeGreaterThan(wallsBeforeDrop));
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
});
