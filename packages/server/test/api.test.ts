import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RestartError } from '@flightdeck/engine';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { z } from 'zod';
import { minFirmwareOfferBytes } from '../src/firmware.ts';
import { type RunningServer, startServer } from '../src/index.ts';
import { openStream } from './support/stream.ts';

const password = 'correct horse battery';

const testPluginSource = `import { definePlugin, field, z } from '@flightdeck/sdk';

export default definePlugin({
  sdk: 1,
  id: 'demo',
  name: 'Demo',
  summary: 'A test plugin for API checks.',
  icon: 'clock',
  category: 'tools',
  network: [],
  config: z.object({
    label: field.text('Label', { fallback: 'Hi' }),
    secret: field.secret('API key'),
  }),
  setup: (wall) => {
    wall.screen('card', {
      name: 'Card',
      samples: [{ name: 'Default', data: 'hello' }],
      items: () => [{ id: 'card-1', data: wall.config.label }],
      render: (canvas, { data }) => {
        canvas.text(String(data), 4, 20, { color: 'white' });
      },
    });
    wall.action('echo', {
      name: 'Echo',
      input: z.object({
        who: field.text('Who', { fallback: 'guest' }),
        note: field.text('Note', { fallback: '' }),
      }),
      hook: { guide: 'Echo input back.', example: { who: 'alex', note: 'hi' } },
      run: (input) => ({ received: input }),
    });
    wall.action('silent', {
      name: 'Silent',
      input: z.object({}),
      hook: { guide: 'Returns nothing.', example: {} },
      run: () => undefined,
    });
    wall.action('internal', {
      name: 'Internal',
      input: z.object({}),
      run: () => ({ internal: true }),
    });
    wall.action('location', {
      name: 'Location',
      input: z.object({}),
      run: () => ({ latitude: wall.place.latitude, longitude: wall.place.longitude }),
    });
    wall.theme('glow', {
      name: 'Glow',
      palette: { accent: '#00ff88' },
    });
  },
});
`;

let rootDir: string;
let dataDir: string;
let pluginsDir: string;
let dashboardDir: string;
let running: RunningServer;
let baseUrl: string;
let hostHeader: string;
let cookieHeader: string;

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

beforeEach(async () => {
  rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-api-'));
  dataDir = join(rootDir, 'data');
  pluginsDir = join(rootDir, 'plugins');
  dashboardDir = join(rootDir, 'dist');
  mkdirSync(join(pluginsDir, 'demo'), { recursive: true });
  mkdirSync(join(pluginsDir, 'clock'), { recursive: true });
  mkdirSync(join(dashboardDir, 'assets'), { recursive: true });
  writeFileSync(join(pluginsDir, 'demo', 'index.ts'), testPluginSource);
  writeFileSync(
    join(pluginsDir, 'clock', 'index.ts'),
    readFileSync(join(process.cwd(), 'plugins', 'clock', 'index.ts')),
  );
  writeFileSync(join(dashboardDir, 'index.html'), '<!doctype html><title>Flightdeck</title>');
  writeFileSync(join(dashboardDir, 'assets', 'app.js'), 'export const ok = true;\n');

  running = await startServer({
    dataDir,
    pluginsDir,
    dashboardDir,
    apiPort: 0,
    apiHost: '127.0.0.1',
    wallPort: 0,
    wallHost: '127.0.0.1',
    passwordCost: 1024,
  });
  hostHeader = `127.0.0.1:${running.apiPort}`;
  baseUrl = `http://${hostHeader}`;
  cookieHeader = '';
});

afterEach(async () => {
  await running.close();
  rmSync(rootDir, { recursive: true, force: true });
});

async function setupOwner(): Promise<void> {
  const response = await customRequest(
    running.apiPort,
    'POST',
    '/api/auth/setup',
    sameOriginHeaders(),
    JSON.stringify({ code: running.setupCode, password, label: 'Test browser' }),
  );
  expect(response.status).toBe(200);
  const setCookie = response.headers['set-cookie'];
  const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  expect(raw).toContain('HttpOnly');
  expect(raw).toContain('SameSite=Strict');
  cookieHeader = firstCookie(setCookie);
}

describe('authentication, CSRF, and host allowlists', () => {
  it('completes setup, initializes starter clock settings, and manages sessions and tokens', async () => {
    const before = await customRequest(running.apiPort, 'GET', '/api/auth/status', { Host: hostHeader });
    expect(JSON.parse(before.body.toString('utf8'))).toMatchObject({
      setupRequired: true,
      authenticated: false,
    });

    const unauth = await customRequest(running.apiPort, 'GET', '/api/state', { Host: hostHeader });
    expect(unauth.status).toBe(401);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await customRequest(
        running.apiPort,
        'POST',
        '/api/auth/setup',
        sameOriginHeaders(),
        JSON.stringify({ code: `0000-000${attempt}`, password }),
      );
      expect(wrong.status).toBe(401);
    }
    const throttled = await customRequest(
      running.apiPort,
      'POST',
      '/api/auth/setup',
      sameOriginHeaders(),
      JSON.stringify({ code: running.setupCode, password }),
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers['retry-after']).toBeDefined();

    await running.close();
    running = await startServer({
      dataDir,
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });
    hostHeader = `127.0.0.1:${running.apiPort}`;
    baseUrl = `http://${hostHeader}`;

    await setupOwner();
    const settingsRes = await customRequest(running.apiPort, 'GET', '/api/settings', sameOriginHeaders());
    expect(settingsRes.status).toBe(200);
    const settingsData = JSON.parse(settingsRes.body.toString('utf8')) as {
      settings: { playlist: Array<{ screen: string }>; plugins: Record<string, { on: boolean }> };
    };
    expect(settingsData.settings.plugins['clock']?.on).toBe(true);
    expect(settingsData.settings.playlist.map((entry) => entry.screen)).toContain('clock/digital');

    const created = await customRequest(
      running.apiPort,
      'POST',
      '/api/auth/tokens',
      sameOriginHeaders(),
      JSON.stringify({ name: 'Reader', scope: 'read', input: {}, inUrl: false, expires: null }),
    );
    expect(created.status).toBe(201);
    const createdJson = JSON.parse(created.body.toString('utf8')) as {
      secret: string;
      token: Record<string, unknown>;
    };
    expect(createdJson.token['hash']).toBeUndefined();

    const listTokens = await customRequest(running.apiPort, 'GET', '/api/auth/tokens', sameOriginHeaders());
    expect(listTokens.body.toString('utf8')).not.toContain('hash');

    const readOk = await customRequest(running.apiPort, 'GET', '/api/state', {
      Host: hostHeader,
      Authorization: `Bearer ${createdJson.secret}`,
    });
    expect(readOk.status).toBe(200);

    const writeDenied = await customRequest(
      running.apiPort,
      'POST',
      '/api/skip',
      { Host: hostHeader, Authorization: `Bearer ${createdJson.secret}` },
      '{}',
    );
    expect(writeDenied.status).toBe(403);
  });

  it('blocks disallowed Host headers and cross-origin cookie writes', async () => {
    await setupOwner();
    const badHost = await customRequest(running.apiPort, 'GET', '/api/auth/status', { Host: 'evil.com' });
    expect(badHost.status).toBe(403);

    const noOrigin = await customRequest(
      running.apiPort,
      'POST',
      '/api/skip',
      { Host: hostHeader, Cookie: cookieHeader, 'Content-Type': 'application/json' },
      '{}',
    );
    expect(noOrigin.status).toBe(403);

    const crossOrigin = await customRequest(
      running.apiPort,
      'POST',
      '/api/skip',
      {
        Host: hostHeader,
        Origin: 'http://evil.example',
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      '{}',
    );
    expect(crossOrigin.status).toBe(403);

    const crossSite = await customRequest(
      running.apiPort,
      'POST',
      '/api/skip',
      sameOriginHeaders({ 'Sec-Fetch-Site': 'cross-site' }),
      '{}',
    );
    expect(crossSite.status).toBe(403);

    const control = await customRequest(
      running.apiPort,
      'POST',
      '/api/auth/tokens',
      sameOriginHeaders(),
      JSON.stringify({ name: 'Script', scope: 'control', input: {}, inUrl: false, expires: null }),
    );
    const { secret } = JSON.parse(control.body.toString('utf8')) as { secret: string };
    const bearerOk = await customRequest(
      running.apiPort,
      'POST',
      '/api/skip',
      { Host: hostHeader, Authorization: `Bearer ${secret}` },
      '{}',
    );
    expect(bearerOk.status).toBe(200);

    const badBearerCsrf = await customRequest(
      running.apiPort,
      'POST',
      '/api/auth/login',
      { Host: hostHeader, Authorization: 'Bearer invalid', 'Content-Type': 'application/json' },
      JSON.stringify({ password }),
    );
    expect(badBearerCsrf.status).toBe(403);
  });

  it('enforces least-privilege scopes for read and control tokens', async () => {
    await setupOwner();
    const makeToken = async (scope: 'read' | 'control') => {
      const res = await customRequest(
        running.apiPort,
        'POST',
        '/api/auth/tokens',
        sameOriginHeaders(),
        JSON.stringify({ name: scope, scope, input: {}, inUrl: false, expires: null }),
      );
      return (JSON.parse(res.body.toString('utf8')) as { secret: string }).secret;
    };

    const readSecret = await makeToken('read');
    const readHeaders = { Host: hostHeader, Authorization: `Bearer ${readSecret}` };
    expect((await customRequest(running.apiPort, 'GET', '/api/settings', readHeaders)).status).toBe(403);
    expect((await customRequest(running.apiPort, 'GET', '/api/media', readHeaders)).status).toBe(403);
    const readPlugins = await customRequest(running.apiPort, 'GET', '/api/plugins', readHeaders);
    expect(readPlugins.status).toBe(200);
    const readPluginsBody = JSON.parse(readPlugins.body.toString('utf8')) as Record<string, unknown>;
    expect(readPluginsBody['plugins']).toBeDefined();
    expect(readPluginsBody['configs']).toBeUndefined();

    const controlSecret = await makeToken('control');
    const controlHeaders = {
      Host: hostHeader,
      Authorization: `Bearer ${controlSecret}`,
      'Content-Type': 'application/json',
    };
    expect(
      (await customRequest(running.apiPort, 'PATCH', '/api/settings', controlHeaders, '{}')).status,
    ).toBe(403);
    expect(
      (
        await customRequest(
          running.apiPort,
          'PUT',
          '/api/plugins/demo',
          controlHeaders,
          JSON.stringify({ on: true, config: {} }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await customRequest(running.apiPort, 'POST', '/api/media', controlHeaders, 'not-an-image')).status,
    ).toBe(403);
    expect(
      (
        await customRequest(
          running.apiPort,
          'POST',
          '/api/display',
          controlHeaders,
          JSON.stringify({ brightness: 50 }),
        )
      ).status,
    ).toBe(200);
    expect((await customRequest(running.apiPort, 'POST', '/api/skip', controlHeaders, '{}')).status).toBe(
      200,
    );
  });
});

describe('secrets, revisions, hooks, and previews', () => {
  beforeEach(setupOwner);

  it('isolates plugin secrets and rejects stale revisions and misplaced refs', async () => {
    const initial = JSON.parse(
      (await customRequest(running.apiPort, 'GET', '/api/settings', sameOriginHeaders())).body.toString(
        'utf8',
      ),
    ) as { revision: string };

    const saved = await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({
        on: true,
        config: { label: 'First', secret: 'super-secret-value' },
        revision: initial.revision,
      }),
    );
    expect(saved.status).toBe(200);
    const savedJson = JSON.parse(saved.body.toString('utf8')) as {
      revision: string;
      config: { config: { label: string; secret: { $secret: string } } };
    };
    const secretRef = savedJson.config.config.secret;
    expect(secretRef.$secret).toBeTypeOf('string');
    expect(readFileSync(join(dataDir, 'settings.json'), 'utf8')).not.toContain('super-secret-value');
    expect(readFileSync(join(dataDir, 'secrets.json'), 'utf8')).toContain('super-secret-value');

    const stale = await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({
        on: true,
        config: { label: 'Stale', secret: secretRef },
        revision: initial.revision,
      }),
    );
    expect(stale.status).toBe(409);

    const misplaced = await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({
        on: true,
        config: { label: secretRef, secret: '' },
        revision: savedJson.revision,
      }),
    );
    expect(misplaced.status).toBe(400);

    const kept = await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({
        on: true,
        config: { label: 'Second', secret: secretRef },
        revision: savedJson.revision,
      }),
    );
    expect(kept.status).toBe(200);
    expect(readFileSync(join(dataDir, 'secrets.json'), 'utf8')).toContain('super-secret-value');

    const cleared = await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({
        on: true,
        config: { label: 'Third', secret: '' },
        revision: (JSON.parse(kept.body.toString('utf8')) as { revision: string }).revision,
      }),
    );
    expect(cleared.status).toBe(200);
    expect(readFileSync(join(dataDir, 'secrets.json'), 'utf8')).not.toContain('super-secret-value');
  });

  it('enforces hook token rules, overrides caller input with pinned input, and handles void results', async () => {
    await customRequest(
      running.apiPort,
      'PUT',
      '/api/plugins/demo',
      sameOriginHeaders(),
      JSON.stringify({ on: true, config: { label: 'Hooked', secret: '' } }),
    );

    const cookieOnly = await customRequest(
      running.apiPort,
      'POST',
      '/hooks/demo/echo',
      sameOriginHeaders(),
      JSON.stringify({ who: 'attacker', note: 'hello' }),
    );
    expect(cookieOnly.status).toBe(401);

    const makeHook = async (
      scope: string,
      input: Record<string, unknown>,
      inUrl: boolean,
    ): Promise<string> => {
      const res = await customRequest(
        running.apiPort,
        'POST',
        '/api/auth/tokens',
        sameOriginHeaders(),
        JSON.stringify({ name: scope, scope, input, inUrl, expires: null }),
      );
      return (JSON.parse(res.body.toString('utf8')) as { secret: string }).secret;
    };

    const pinned = await makeHook('hook:demo/echo', { who: 'alice' }, false);
    const inUrlDenied = await customRequest(
      running.apiPort,
      'POST',
      `/hooks/demo/echo?token=${pinned}`,
      { Host: hostHeader, 'Content-Type': 'application/json' },
      JSON.stringify({ who: 'mallory', note: 'hi' }),
    );
    expect(inUrlDenied.status).toBe(401);

    const overridden = await customRequest(
      running.apiPort,
      'POST',
      '/hooks/demo/echo',
      { Host: hostHeader, Authorization: `Bearer ${pinned}`, 'Content-Type': 'application/json' },
      '{"who":"mallory","note":"hi","__proto__":{"polluted":true}}',
    );
    expect(overridden.status).toBe(200);
    expect(JSON.parse(overridden.body.toString('utf8'))).toEqual({
      ok: true,
      result: { received: { who: 'alice', note: 'hi' } },
    });

    const wrongScope = await customRequest(
      running.apiPort,
      'POST',
      '/hooks/demo/silent',
      { Host: hostHeader, Authorization: `Bearer ${pinned}`, 'Content-Type': 'application/json' },
      '{}',
    );
    expect(wrongScope.status).toBe(403);

    const queryAllowed = await makeHook('hook:demo/silent', {}, true);
    const voidHook = await customRequest(
      running.apiPort,
      'POST',
      `/hooks/demo/silent?token=${queryAllowed}`,
      { Host: hostHeader, 'Content-Type': 'application/json' },
      '{}',
    );
    expect(voidHook.status).toBe(200);
    expect(JSON.parse(voidHook.body.toString('utf8'))).toEqual({ ok: true, result: null });

    const allHooks = await makeHook('hooks', {}, false);
    const notExposed = await customRequest(
      running.apiPort,
      'POST',
      '/hooks/demo/internal',
      { Host: hostHeader, Authorization: `Bearer ${allHooks}`, 'Content-Type': 'application/json' },
      '{}',
    );
    expect(notExposed.status).toBe(404);
  });

  it('uses the wall pin for plugins and lets the owner choose a source', async () => {
    const hall = '0a1b2c';
    const office = '0a1b2d';
    const home = { latitude: 30.27, longitude: -97.74 };
    const hallPin = { latitude: 0, longitude: -73.98 };
    const officePin = { latitude: -33.86, longitude: 151.21 };
    const location = () => running.deck.act('demo/location', {}, 'dashboard');
    const patch = async (route: string, data: unknown) => {
      const response = await customRequest(
        running.apiPort,
        'PATCH',
        route,
        sameOriginHeaders(),
        JSON.stringify(data),
      );
      expect(response.status).toBe(200);
    };

    await running.deck.savePluginConfig('demo', { on: true, config: {} });
    await patch('/api/settings', { place: { ...running.deck.vault.settings.place, ...home } });
    running.deck.approveWall(hall, 'Hall');
    running.deck.approveWall(office, 'Office');
    await expect(location()).resolves.toEqual(home);

    await patch(`/api/walls/${hall}`, { location: hallPin });
    await expect(location()).resolves.toEqual(hallPin);
    await patch(`/api/walls/${office}`, { location: officePin });
    await expect(location()).resolves.toEqual(home);

    await patch('/api/settings', { locationSource: office });
    await expect(location()).resolves.toEqual(officePin);
    await patch('/api/settings', { place: running.deck.vault.settings.place });
    await expect(location()).resolves.toEqual(officePin);

    await patch('/api/settings', { locationSource: 'manual' });
    await expect(location()).resolves.toEqual(home);
    await patch('/api/settings', { locationSource: hall });
    await patch(`/api/walls/${hall}`, { location: null });
    await expect(location()).resolves.toEqual(home);
    await patch(`/api/walls/${hall}`, { location: hallPin });
    await expect(location()).resolves.toEqual(hallPin);
    await patch('/api/settings', { locationSource: 'auto' });
    const removed = await customRequest(running.apiPort, 'DELETE', `/api/walls/${hall}`, sameOriginHeaders());
    expect(removed.status).toBe(200);
    await expect(location()).resolves.toEqual(officePin);

    await running.close();
    running = await startServer({
      dataDir,
      pluginsDir,
      apiHost: '127.0.0.1',
      apiPort: 0,
      wallHost: '127.0.0.1',
      wallPort: 0,
    });
    await expect(location()).resolves.toEqual(officePin);
    expect(running.deck.vault.settings.place).toMatchObject(home);
  });

  it('reapplies a pin after the engine loses a configuration acknowledgement', async () => {
    const { deck } = running;
    const wall = '0a1b2c';
    const previous = { latitude: 10, longitude: 10 };
    const next = { latitude: 20, longitude: 20 };
    await deck.savePluginConfig('demo', { on: true, config: {} });
    deck.approveWall(wall, 'Hall');
    await deck.updateWall(wall, { location: previous });

    const configure = deck.host.configure.bind(deck.host);
    vi.spyOn(deck.host, 'configure').mockImplementationOnce(async (configuration) => {
      await configure(configuration);
      throw new RestartError('The plugins restarted. Try again.');
    });
    await expect(deck.updateWall(wall, { location: next })).rejects.toThrow(RestartError);
    await expect(deck.act('demo/location', {}, 'dashboard')).resolves.toEqual(next);

    await deck.updateWall(wall, { location: previous });
    await expect(deck.act('demo/location', {}, 'dashboard')).resolves.toEqual(previous);
  });

  it('revokes a wall immediately while the plugin worker is busy', async () => {
    const { deck } = running;
    const wall = '0a1b2c';
    deck.approveWall(wall, 'Hall', '127.0.0.1');
    await deck.updateWall(wall, { location: { latitude: 10, longitude: 10 } });

    const configuring = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const configure = deck.host.configure.bind(deck.host);
    vi.spyOn(deck.host, 'configure').mockImplementationOnce(async (configuration) => {
      configuring.resolve();
      await resume.promise;
      await configure(configuration);
    });
    const display = deck.updateDisplay({ brightness: 60 });
    await configuring.promise;
    const removal = deck.removeWall(wall);
    try {
      expect(deck.access.trustsWall(wall, '127.0.0.1')).toBe(false);
    } finally {
      resume.resolve();
      await Promise.all([display, removal]);
    }
  });

  it('saves and clears coordinates for one approved wall at a time', async () => {
    running.deck.approveWall('0a1b2c', 'Hall');
    running.deck.approveWall('0a1b2d', 'Office');
    const sharedPlace = running.deck.vault.settings.place;
    const location = { latitude: 0, longitude: -73.98 };
    const patch = (id: string, change: unknown) =>
      customRequest(
        running.apiPort,
        'PATCH',
        `/api/walls/${id}`,
        sameOriginHeaders(),
        JSON.stringify(change),
      );

    const saved = await patch('0a1b2c', { location });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body.toString('utf8'))).toMatchObject({
      walls: [
        { id: '0a1b2c', location },
        { id: '0a1b2d', location: null },
      ],
    });
    const { secret } = running.deck.access.createToken({
      name: 'Dashboard monitor',
      scope: 'read',
      input: {},
      inUrl: false,
      expires: null,
    });
    for (const path of ['/api/state', '/api/walls']) {
      const read = await customRequest(running.apiPort, 'GET', path, {
        Host: hostHeader,
        Authorization: `Bearer ${secret}`,
      });
      expect(read.status).toBe(200);
      expect(JSON.parse(read.body.toString('utf8'))).toMatchObject({
        walls: [
          { id: '0a1b2c', location: null },
          { id: '0a1b2d', location: null },
        ],
      });
    }
    expect((await patch('0a1b2d', { location: { latitude: 91, longitude: 0 } })).status).toBe(400);
    expect((await patch('0a1b2d', { location: { latitude: 0 } })).status).toBe(400);
    expect((await patch('0a1b2d', { location: { latitude: -33.86, longitude: 151.21 } })).status).toBe(200);

    running.deck.approveWall('0a1b2c', 'Front Hall');
    expect(running.deck.access.wall('0a1b2c')).toMatchObject({ location });
    const persisted = JSON.parse(readFileSync(join(dataDir, 'access.json'), 'utf8')) as {
      walls: { id: string; location?: unknown }[];
    };
    expect(persisted.walls.find((wall) => wall.id === '0a1b2c')?.location).toEqual(location);
    const cleared = await patch('0a1b2c', { location: null });
    expect(cleared.status).toBe(200);
    expect(JSON.parse(cleared.body.toString('utf8'))).toMatchObject({
      walls: [
        { id: '0a1b2d', location: { latitude: -33.86, longitude: 151.21 } },
        { id: '0a1b2c', location: null },
      ],
    });
    expect(running.deck.vault.settings.place).toEqual(sharedPlace);
  });

  it('serves PNG and RGB565 previews, walls, media, and static dashboard safely', async () => {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const livePng = await customRequest(
      running.apiPort,
      'GET',
      '/api/frame.png?scale=2',
      sameOriginHeaders(),
    );
    expect(livePng.status).toBe(200);
    expect(livePng.body.subarray(0, 4).equals(pngMagic)).toBe(true);

    const screenPng = await customRequest(
      running.apiPort,
      'GET',
      '/api/preview/screen/demo/card?scale=2',
      sameOriginHeaders(),
    );
    expect(screenPng.status).toBe(200);
    expect(screenPng.body.subarray(0, 4).equals(pngMagic)).toBe(true);

    const themeRgb = await customRequest(
      running.apiPort,
      'GET',
      '/api/preview/theme/demo/glow?format=rgb565',
      sameOriginHeaders(),
    );
    expect(themeRgb.status).toBe(200);
    expect(themeRgb.body.length).toBe(128 * 64 * 2);

    const approved = await customRequest(
      running.apiPort,
      'POST',
      '/api/walls/0a1b2c/approve',
      sameOriginHeaders(),
      JSON.stringify({ name: 'Hall', address: '192.168.1.236' }),
    );
    expect(approved.status).toBe(200);
    expect(running.deck.access.trustsWall('0a1b2c', '192.168.1.236')).toBe(true);
    expect(running.deck.access.trustsWall('0a1b2c', '192.168.1.99')).toBe(false);

    const dismissed = await customRequest(
      running.apiPort,
      'POST',
      '/api/walls/0a1b2c/dismiss',
      sameOriginHeaders(),
    );
    expect(dismissed.status).toBe(200);
    expect(running.deck.access.trustsWall('0a1b2c', '192.168.1.236')).toBe(true);

    const removed = await customRequest(running.apiPort, 'DELETE', '/api/walls/0a1b2c', sameOriginHeaders());
    expect(removed.status).toBe(200);
    expect(running.deck.access.wall('0a1b2c')).toBeUndefined();

    const samplePng = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const uploaded = await customRequest(
      running.apiPort,
      'POST',
      '/api/media',
      sameOriginHeaders({ 'Content-Type': 'image/png' }),
      samplePng,
    );
    expect(uploaded.status).toBe(201);
    const { media } = JSON.parse(uploaded.body.toString('utf8')) as { media: { id: string } };
    const fetched = await customRequest(
      running.apiPort,
      'GET',
      `/api/media/${media.id}`,
      sameOriginHeaders(),
    );
    expect(fetched.status).toBe(200);
    expect(fetched.headers['x-content-type-options']).toBe('nosniff');
    expect(fetched.headers['content-security-policy']).toContain('sandbox');

    const badUpload = await customRequest(
      running.apiPort,
      'POST',
      '/api/media',
      sameOriginHeaders({ 'Content-Type': 'text/plain' }),
      'not an image',
    );
    expect(badUpload.status).toBe(400);

    const delMedia = await customRequest(
      running.apiPort,
      'DELETE',
      `/api/media/${media.id}`,
      sameOriginHeaders(),
    );
    expect(delMedia.status).toBe(200);

    const indexPage = await customRequest(running.apiPort, 'GET', '/', { Host: hostHeader });
    expect(indexPage.status).toBe(200);
    expect(indexPage.body.toString('utf8')).toContain('Flightdeck');

    const spaRoute = await customRequest(running.apiPort, 'GET', '/plugins/demo', { Host: hostHeader });
    expect(spaRoute.status).toBe(200);
    expect(spaRoute.body.toString('utf8')).toContain('Flightdeck');

    const traversal = await customRequest(running.apiPort, 'GET', '/..%2fsecrets.json', { Host: hostHeader });
    expect(traversal.status).toBe(404);
  });

  it('rejects unsupported panel sizes and invalid locales without mutating persisted settings', async () => {
    const before = JSON.parse(
      (await customRequest(running.apiPort, 'GET', '/api/settings', sameOriginHeaders())).body.toString(
        'utf8',
      ),
    ) as { revision: string; settings: { place: Record<string, unknown> } };

    const badPanel = await customRequest(
      running.apiPort,
      'PATCH',
      '/api/settings',
      sameOriginHeaders(),
      JSON.stringify({ panel: { width: 64, height: 64 }, revision: before.revision }),
    );
    expect(badPanel.status).toBe(400);

    const badLocale = await customRequest(
      running.apiPort,
      'PATCH',
      '/api/settings',
      sameOriginHeaders(),
      JSON.stringify({
        place: { ...before.settings.place, locale: 'en-USA' },
        revision: before.revision,
      }),
    );
    expect(badLocale.status).toBe(400);

    const after = JSON.parse(
      (await customRequest(running.apiPort, 'GET', '/api/settings', sameOriginHeaders())).body.toString(
        'utf8',
      ),
    ) as { revision: string; settings: { place: { locale: string }; panel: { width: number } } };
    expect(after.revision).toBe(before.revision);
    expect(after.settings.panel.width).toBe(128);
    expect(after.settings.place.locale).not.toBe('en-USA');
  });

  it('preserves omitted display fields on partial POST /api/display updates', async () => {
    const full = await customRequest(
      running.apiPort,
      'POST',
      '/api/display',
      sameOriginHeaders(),
      JSON.stringify({ on: false, theme: 'none', seconds: 25, brightness: 80 }),
    );
    expect(full.status).toBe(200);

    const partial = await customRequest(
      running.apiPort,
      'POST',
      '/api/display',
      sameOriginHeaders(),
      JSON.stringify({ brightness: 30 }),
    );
    expect(partial.status).toBe(200);
    const body = JSON.parse(partial.body.toString('utf8')) as {
      display: { on: boolean; theme: string; seconds: number; brightness: number };
    };
    expect(body.display).toMatchObject({ on: false, theme: 'none', seconds: 25, brightness: 30 });
  });

  it('answers a display change with its own revision, so that a save from before a later change is refused', async () => {
    const { deck } = running;
    const before = deck.vault.revision;
    const playlist = deck.vault.settings.playlist;
    expect(playlist.length).toBeGreaterThan(0);
    const change = deck.updateDisplay.bind(deck);
    let later: Promise<unknown> | undefined;
    vi.spyOn(deck, 'updateDisplay').mockImplementation((patch, revision) => {
      const first = change(patch, revision);
      later = deck.saveSettings({ playlist: [] });
      return first;
    });
    const response = await customRequest(
      running.apiPort,
      'POST',
      '/api/display',
      sameOriginHeaders(),
      JSON.stringify({ brightness: 31, revision: before }),
    );
    await later;
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body.toString('utf8')) as {
      previous: string;
      revision: string;
      display: { brightness: number };
    };
    expect(body).toMatchObject({ previous: before, display: { brightness: 31 } });
    expect(body.revision).not.toBe(before);
    expect(body.revision).not.toBe(deck.vault.revision);
    const stale = await customRequest(
      running.apiPort,
      'PATCH',
      '/api/settings',
      sameOriginHeaders(),
      JSON.stringify({ revision: body.revision, playlist }),
    );
    expect(stale.status).toBe(409);
    expect(deck.vault.settings.playlist).toEqual([]);
  });

  it('serializes concurrent plugin reloads and rejects malformed multipart uploads with 400', async () => {
    const reloads = await Promise.all([
      customRequest(running.apiPort, 'POST', '/api/plugins/reload', sameOriginHeaders(), '{}'),
      customRequest(running.apiPort, 'POST', '/api/plugins/reload', sameOriginHeaders(), '{}'),
    ]);
    expect(reloads.map((response) => response.status)).toEqual([200, 200]);

    const malformed = await customRequest(
      running.apiPort,
      'POST',
      '/api/media',
      sameOriginHeaders({ 'Content-Type': 'multipart/form-data; boundary=broken' }),
      '--broken\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\n',
    );
    expect(malformed.status).toBe(400);
  });

  it('brackets IPv6 bind addresses in CLI output and shuts down cleanly', async () => {
    const cliData = mkdtempSync(join(tmpdir(), 'flightdeck-cli-'));
    const child = spawn(
      process.execPath,
      [
        join(process.cwd(), 'packages', 'server', 'src', 'cli.ts'),
        '--data',
        cliData,
        '--plugins',
        pluginsDir,
        '--host',
        '::1',
        '--wall-host',
        '::1',
        '--port',
        '0',
        '--wall-port',
        '0',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    try {
      let stdout = '';
      let stderr = '';
      const started = await new Promise<'ok' | 'no-ipv6'>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`CLI did not start: ${stderr}`)), 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('Wall feed:')) {
            clearTimeout(timer);
            resolve('ok');
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (/EADDRNOTAVAIL|EAFNOSUPPORT/.test(stderr)) {
            resolve('no-ipv6');
            return;
          }
          reject(new Error(`CLI exited early (${code}): ${stderr}`));
        });
      });
      if (started === 'ok') {
        expect(stdout).toMatch(/Dashboard: http:\/\/\[::1\]:\d+/);
        expect(stdout).toMatch(/Wall feed: http:\/\/\[::1\]:\d+/);
        const exitCode = await new Promise<number | null>((resolve) => {
          child.once('exit', (code) => resolve(code));
          child.kill('SIGTERM');
        });
        expect(exitCode).toBe(0);
      }
    } finally {
      child.kill('SIGTERM');
      rmSync(cliData, { recursive: true, force: true });
    }
  });
});

describe('live WebSocket', () => {
  beforeEach(setupOwner);

  it('enforces auth and same-origin, streams state + frame, and closes immediately on revocation', async () => {
    const wsUrl = `ws://${hostHeader}/api/live`;
    const wallId = '0a1b2c';
    running.deck.approveWall(wallId, 'Office');
    await running.deck.updateWall(wallId, { location: { latitude: 51.5072, longitude: -0.1276 } });

    const unauthStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Host: hostHeader, Origin: baseUrl } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => undefined);
    });
    expect(unauthStatus).toBe(401);

    const cswshStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Host: hostHeader, Origin: 'http://evil.example', Cookie: cookieHeader },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => undefined);
    });
    expect(cswshStatus).toBe(403);

    const tokenRes = await customRequest(
      running.apiPort,
      'POST',
      '/api/auth/tokens',
      sameOriginHeaders(),
      JSON.stringify({ name: 'Live', scope: 'read', input: {}, inUrl: true, expires: null }),
    );
    const { secret, token } = JSON.parse(tokenRes.body.toString('utf8')) as {
      secret: string;
      token: { id: string };
    };

    const queryStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsUrl}?token=${secret}`, { headers: { Host: hostHeader } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => undefined);
    });
    expect(queryStatus).toBe(401);

    const ws = new WebSocket(wsUrl, {
      headers: { Host: hostHeader, Authorization: `Bearer ${secret}` },
    });
    const received = {
      state: false,
      frameSize: 0,
      initialWalls: undefined as unknown,
      walls: undefined as unknown,
    };
    const gotInitial = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS initial messages.')), 3000);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          received.frameSize = Buffer.from(data as Buffer).length;
        } else {
          const text = Buffer.isBuffer(data)
            ? data.toString('utf8')
            : Buffer.from(data as ArrayBuffer).toString('utf8');
          const parsed = JSON.parse(text) as { type?: string; walls?: unknown };
          if (parsed.type === 'state') {
            received.state = true;
            if (parsed.walls) received.initialWalls = parsed.walls;
          }
          if (parsed.type === 'walls') received.walls = parsed.walls;
        }
        if (received.state && received.frameSize > 0) {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', reject);
    });
    await gotInitial;
    expect(received.frameSize).toBe(128 * 64 * 2);
    expect(received.initialWalls).toMatchObject([{ id: wallId, location: null }]);
    await running.deck.updateWall(wallId, { location: { latitude: -33.86, longitude: 151.21 } });
    await vi.waitFor(() => expect(received.walls).toMatchObject([{ id: wallId, location: null }]), {
      timeout: 5_000,
    });

    const closed = new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
    });
    const revoke = await customRequest(
      running.apiPort,
      'DELETE',
      `/api/auth/tokens/${token.id}`,
      sameOriginHeaders(),
    );
    expect(revoke.status).toBe(200);
    expect(await closed).toBe(4001);
  });

  it('shows pictures to viewers while the only wall draws its own clock', async () => {
    running.deck.access.approveWall('0a1b2c', 'Office', '127.0.0.1');
    const wall = openStream(running.wallPort, '/wall?id=0a1b2c&v=0.3.0&caps=state,card');
    const cardsOnly = { pictures: false, cards: true };
    try {
      await vi.waitFor(
        () => {
          expect(running.deck.host.audience).toEqual(cardsOnly);
          expect(running.deck.liveFrame()).toBeUndefined();
        },
        { timeout: 5_000 },
      );

      const still = await customRequest(
        running.apiPort,
        'GET',
        '/api/frame.png?scale=1&led=0',
        sameOriginHeaders(),
      );
      const { channels } = await sharp(still.body).stats();
      expect(Math.max(...channels.map(({ max }) => max))).toBe(255);
      expect(running.deck.host.audience).toEqual(cardsOnly);

      const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
        headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
      });
      const frames: Buffer[] = [];
      ws.on('message', (data, isBinary) => {
        if (isBinary) frames.push(Buffer.from(data as Buffer));
      });
      await vi.waitFor(() => expect(frames.at(-1)?.some((byte) => byte !== 0)).toBe(true), {
        timeout: 5_000,
      });
      expect(running.deck.host.audience).toEqual({ pictures: true, cards: true });

      ws.close();
      await vi.waitFor(() => expect(running.deck.host.audience).toEqual(cardsOnly), { timeout: 5_000 });
    } finally {
      wall.close();
    }
  });

  it('closes promptly with an unresponsive WebSocket, drains in-flight setup writes, and returns 503 on password queue saturation', async () => {
    const wsUrl = `ws://${hostHeader}/api/live`;
    const ws = new WebSocket(wsUrl, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const origClose = ws.close.bind(ws);
    ws.close = () => {
      void origClose;
    };
    const closeBegan = Date.now();
    await running.close();
    expect(Date.now() - closeBegan).toBeLessThan(2000);
    ws.terminate();

    const heavyRoot = mkdtempSync(join(tmpdir(), 'flightdeck-busy-'));
    const heavyData = join(heavyRoot, 'data');
    const heavy = await startServer({
      dataDir: heavyData,
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 16384,
    });
    const heavyHost = `127.0.0.1:${heavy.apiPort}`;
    const heavyOrigin = `http://${heavyHost}`;
    try {
      const setupPromise = customRequest(
        heavy.apiPort,
        'POST',
        '/api/auth/setup',
        { Host: heavyHost, Origin: heavyOrigin, 'Content-Type': 'application/json' },
        JSON.stringify({ code: heavy.setupCode, password, label: 'Drain test' }),
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      await heavy.close();
      const setupRes = await setupPromise;
      expect(setupRes.status).toBe(200);
      expect(readFileSync(join(heavyData, 'access.json'), 'utf8')).toContain('"hash"');

      const sat = await startServer({
        dataDir: heavyData,
        pluginsDir,
        dashboardDir,
        apiPort: 0,
        apiHost: '127.0.0.1',
        wallPort: 0,
        wallHost: '127.0.0.1',
        passwordCost: 32768,
      });
      try {
        const satHost = `127.0.0.1:${sat.apiPort}`;
        const satOrigin = `http://${satHost}`;
        const attempts = await Promise.all(
          Array.from({ length: 8 }, () =>
            customRequest(
              sat.apiPort,
              'POST',
              '/api/auth/login',
              { Host: satHost, Origin: satOrigin, 'Content-Type': 'application/json' },
              JSON.stringify({ password }),
            ),
          ),
        );
        const busy = attempts.filter((response) => response.status === 503);
        expect(busy.length).toBeGreaterThan(0);
        expect(busy.every((response) => response.headers['retry-after'] !== undefined)).toBe(true);
        expect(attempts.some((response) => response.status === 500)).toBe(false);
      } finally {
        await sat.close();
      }
    } finally {
      rmSync(heavyRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it('unblocks shutdown during a hanging HTTP reload and an incomplete HTTP request body', async () => {
    const partialSocket = tcpConnect(running.apiPort, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      partialSocket.once('connect', resolve);
      partialSocket.once('error', reject);
    });
    partialSocket.write(
      `POST /api/display HTTP/1.1\r\nHost: ${hostHeader}\r\nOrigin: ${baseUrl}\r\nCookie: ${cookieHeader}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"partial":`,
    );

    writeFileSync(
      join(pluginsDir, 'demo', 'index.ts'),
      `${testPluginSource}\nawait new Promise(() => undefined);\n`,
    );
    const reloadPromise = customRequest(
      running.apiPort,
      'POST',
      '/api/plugins/reload',
      sameOriginHeaders(),
      '{}',
    ).catch(() => ({ status: 0 }));

    await new Promise((resolve) => setTimeout(resolve, 150));
    const began = Date.now();
    await running.close();
    expect(Date.now() - began).toBeLessThan(3000);
    partialSocket.destroy();
    await reloadPromise;
  }, 15_000);

  it('includes epoch, version, and revision on initial and ongoing WebSocket state messages', async () => {
    const states: Record<string, unknown>[] = [];
    const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (parsed['type'] === 'state') states.push(parsed);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    try {
      await vi.waitFor(() => expect(states.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
      expect(states[0]).toMatchObject({
        epoch: running.deck.vault.epoch,
        version: running.deck.vault.version,
        revision: running.deck.vault.revision,
      });
      const before = states.length;
      running.deck.emit('state', running.deck.state());
      await vi.waitFor(() => expect(states.length).toBeGreaterThan(before), { timeout: 5_000 });
      expect(states.at(-1)).toMatchObject({
        epoch: running.deck.vault.epoch,
        version: running.deck.vault.version,
        revision: running.deck.vault.revision,
      });
    } finally {
      ws.terminate();
    }
  });

  it('includes post-mutation wallsOrder, pairByNumber, and matching waiting counts on approve, rename, place, update, dismiss, and remove', async () => {
    const strictOrder = z
      .object({
        start: z.number().int().positive().refine(Number.isSafeInteger),
        n: z.number().int().positive().refine(Number.isSafeInteger),
      })
      .strict();
    const strictWaiting = z.object({ total: z.number().int(), numbered: z.number().int() }).strict();
    const strictMutation = z
      .object({
        ok: z.literal(true),
        walls: z.array(z.unknown()),
        pairByNumber: z.boolean(),
        waiting: strictWaiting,
        wallsOrder: strictOrder,
      })
      .strict();
    const strictLiveWalls = z
      .object({
        type: z.literal('walls'),
        walls: z.array(z.unknown()),
        pairByNumber: z.boolean(),
        waiting: strictWaiting,
        wallsOrder: strictOrder,
      })
      .strict();

    const fwImage = Buffer.alloc(minFirmwareOfferBytes, 0x42);
    fwImage[0] = 0xe9;
    writeFileSync(join(running.deck.folder.firmware, 'VERSION'), '0.6.1\n');
    writeFileSync(join(running.deck.folder.firmware, 'firmware.bin'), fwImage);

    const firstStream = openStream(running.wallPort, '/wall?id=0a1b2c&v=0.3.0&caps=state,card');
    const secondStream = openStream(running.wallPort, '/wall?id=0a1b2d&v=0.3.0&caps=state,card');

    const ws = new WebSocket(`ws://${hostHeader}/api/live`, {
      headers: { Host: hostHeader, Origin: baseUrl, Cookie: cookieHeader },
    });
    const wsWalls: z.infer<typeof strictLiveWalls>[] = [];
    let initialStart = 0;
    let lastN = 0;
    ws.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      if (parsed['type'] === 'state' && parsed['wallsOrder']) {
        const order = strictOrder.parse(parsed['wallsOrder']);
        initialStart = order.start;
        lastN = order.n;
      } else if (parsed['type'] === 'walls') {
        wsWalls.push(strictLiveWalls.parse(parsed));
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    try {
      await vi.waitFor(
        () => {
          expect(initialStart).toBe(running.deck.startNumber);
          expect(initialStart).toBeGreaterThan(0);
          expect(running.deck.hub.list()).toHaveLength(2);
        },
        { timeout: 5_000 },
      );
      if (wsWalls.length > 0) {
        lastN = Math.max(lastN, wsWalls.at(-1)!.wallsOrder.n);
      }

      const checkMutation = async (
        method: string,
        path: string,
        body?: Record<string, unknown>,
      ): Promise<z.infer<typeof strictMutation>> => {
        const wsCountBefore = wsWalls.length;
        const res = await customRequest(
          running.apiPort,
          method,
          path,
          sameOriginHeaders(),
          body ? JSON.stringify(body) : undefined,
        );
        expect(res.status).toBe(200);
        const json = strictMutation.parse(JSON.parse(res.body.toString('utf8')));
        expect(json.pairByNumber).toBe(false);
        expect(json.wallsOrder.start).toBe(initialStart);
        expect(json.wallsOrder.n).toBeGreaterThan(lastN);
        await vi.waitFor(() => expect(wsWalls.length).toBeGreaterThan(wsCountBefore), { timeout: 5_000 });
        const broadcast = wsWalls.at(-1)!;
        expect(broadcast.pairByNumber).toBe(false);
        expect(broadcast.wallsOrder.start).toBe(initialStart);
        expect(json.wallsOrder.n).toBeGreaterThan(broadcast.wallsOrder.n);

        const afterRes = await customRequest(running.apiPort, 'GET', '/api/walls', sameOriginHeaders());
        expect(afterRes.status).toBe(200);
        const afterJson = JSON.parse(afterRes.body.toString('utf8')) as {
          readonly pairByNumber: boolean;
          readonly waiting: unknown;
          readonly wallsOrder: { readonly start: number; readonly n: number };
        };
        expect(json.waiting).toEqual(afterJson.waiting);
        expect(afterJson.pairByNumber).toBe(false);
        expect(afterJson.wallsOrder.start).toBe(initialStart);
        expect(afterJson.wallsOrder.n).toBeGreaterThan(json.wallsOrder.n);
        lastN = afterJson.wallsOrder.n;
        return json;
      };

      await checkMutation('POST', '/api/walls/0a1b2c/approve', {
        name: 'Hall',
        address: '127.0.0.1',
      });
      await checkMutation('PATCH', '/api/walls/0a1b2c', { name: 'Front Hall' });

      await running.deck.savePluginConfig('demo', { on: true, config: {} });
      const configuring = Promise.withResolvers<void>();
      const resumeConfigure = Promise.withResolvers<void>();
      const realConfigure = running.deck.host.configure.bind(running.deck.host);
      vi.spyOn(running.deck.host, 'configure').mockImplementationOnce(async (configuration) => {
        configuring.resolve();
        await resumeConfigure.promise;
        await realConfigure(configuration);
      });

      const placePromise = customRequest(
        running.apiPort,
        'PATCH',
        '/api/walls/0a1b2c',
        sameOriginHeaders(),
        JSON.stringify({ location: { latitude: 30.27, longitude: -97.74 } }),
      );
      await configuring.promise;
      const midWallsRes = await customRequest(running.apiPort, 'GET', '/api/walls', sameOriginHeaders());
      const midWallsJson = JSON.parse(midWallsRes.body.toString('utf8')) as {
        readonly wallsOrder: { readonly start: number; readonly n: number };
      };
      expect(midWallsJson.wallsOrder.start).toBe(initialStart);
      expect(midWallsJson.wallsOrder.n).toBeGreaterThan(lastN);
      resumeConfigure.resolve();

      const placeRes = await placePromise;
      expect(placeRes.status).toBe(200);
      const placeJson = strictMutation.parse(JSON.parse(placeRes.body.toString('utf8')));
      expect(placeJson.pairByNumber).toBe(false);
      expect(placeJson.wallsOrder.start).toBe(initialStart);
      expect(placeJson.wallsOrder.n).toBeGreaterThan(midWallsJson.wallsOrder.n);
      const afterPlaceJson = JSON.parse(
        (await customRequest(running.apiPort, 'GET', '/api/walls', sameOriginHeaders())).body.toString(
          'utf8',
        ),
      ) as {
        readonly waiting: unknown;
        readonly wallsOrder: { readonly start: number; readonly n: number };
      };
      expect(placeJson.waiting).toEqual(afterPlaceJson.waiting);
      lastN = afterPlaceJson.wallsOrder.n;

      await checkMutation('PATCH', '/api/walls/0a1b2c', { update: '0.6.1' });

      secondStream.close();
      await vi.waitFor(
        () => expect(running.deck.hub.list().find((wall) => wall.id === '0a1b2d')?.connected).toBe(false),
        { timeout: 5_000 },
      );
      lastN = Math.max(lastN, wsWalls.at(-1)!.wallsOrder.n);

      await checkMutation('POST', '/api/walls/0a1b2d/dismiss');
      await checkMutation('DELETE', '/api/walls/0a1b2c');
    } finally {
      firstStream.close();
      secondStream.close();
      ws.terminate();
    }
  });
});
