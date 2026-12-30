import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import {
  type AddressInfo,
  connect as tcpConnect,
  createServer as createNetServer,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import {
  bindOf,
  type HostedOptions,
  lastWordMs,
  parseHttpsOrigin,
  realDisk,
  removeStaleUnixSocket,
  type RunningServer,
  sealLeave,
  sealTicket,
  startServer,
  type TicketClaims,
  ticketKeyText,
  type UnixSocketFs,
  unlinkOwnedUnixSocket,
} from '../src/index.ts';
import type { PictureLink } from '../src/link.ts';
import { NumberBook } from '../src/numbers.ts';
import { newWallKey, signTarget } from '../src/wall-auth.ts';
import { pictureBytes } from '../src/wire.ts';
import { rawGet, SimWall } from './support/sim-wall.ts';

const homeHost = 'k7m2q9xw4d.example.com';
const homeOrigin = `https://${homeHost}`;
const frontDoorOrigin = 'https://app.example.com';
const cliPath = resolve(process.cwd(), 'packages', 'server', 'src', 'cli.ts');

const networkProbePluginSource = `import { definePlugin, z } from '@flightdeck/sdk';

export default definePlugin({
  sdk: 1,
  id: 'netprobe',
  name: 'Net Probe',
  summary: 'Tests outbound requests from a plugin.',
  icon: 'globe',
  category: 'tools',
  network: ['*', 'home', '127.0.0.1', '192.168.1.5', 'nas.local', 'localhost'],
  credits: [{ name: 'Example', url: 'https://example.com' }],
  config: z.object({}),
  setup: (wall) => {
    wall.screen('card', {
      name: 'Card',
      samples: [{ name: 'Default', data: 'hi' }],
      items: () => [{ id: '1', data: 'hi' }],
      render: (canvas) => {
        canvas.text('hi', 4, 20, { color: 'white' });
      },
    });
    wall.action('reach', {
      name: 'Reach',
      input: z.object({ url: z.string() }),
      hook: { guide: 'Fetch a URL.', example: { url: 'https://example.com' } },
      run: async ({ url }) => ({ text: await wall.fetch.text(url) }),
    });
    wall.action('picture', {
      name: 'Picture',
      input: z.object({ url: z.string() }),
      run: async ({ url }) => {
        const loaded = await wall.pictures.load(url, { width: 8, height: 8 });
        return { loaded: loaded !== null };
      },
    });
    wall.options('probe', async (url) => {
      const text = await wall.fetch.text(url);
      return [{ value: text, label: text }];
    });
  },
});
`;

const userPluginSource = `import { definePlugin, z } from '@flightdeck/sdk';

export default definePlugin({
  sdk: 1,
  id: 'customuser',
  name: 'Custom User Plugin',
  summary: 'Lives in the data folder plugin directory.',
  icon: 'star',
  category: 'tools',
  network: [],
  config: z.object({}),
  setup: (wall) => {
    wall.screen('hello', {
      name: 'Hello',
      samples: [{ name: 'Default', data: 'custom' }],
      items: () => [{ id: '1', data: 'custom' }],
      render: (canvas) => {
        canvas.text('custom', 4, 20, { color: 'white' });
      },
    });
  },
});
`;

function sendHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', rejectReq);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function setCookiesOf(headers: Record<string, string | string[] | undefined>): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function parseCookieLine(line: string): {
  readonly name: string;
  readonly value: string;
  readonly attrs: ReadonlyMap<string, string | true>;
} {
  const parts = line.split(';').map((part) => part.trim());
  const first = parts[0] ?? '';
  const eq = first.indexOf('=');
  const name = eq >= 0 ? first.slice(0, eq) : first;
  const value = eq >= 0 ? first.slice(eq + 1) : '';
  const attrs = new Map<string, string | true>();
  for (const attr of parts.slice(1)) {
    const idx = attr.indexOf('=');
    if (idx < 0) attrs.set(attr.toLowerCase(), true);
    else attrs.set(attr.slice(0, idx).toLowerCase(), attr.slice(idx + 1));
  }
  return { name, value, attrs };
}

function runCli(args: readonly string[], env: Record<string, string | undefined> = {}) {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('FLIGHTDECK_') && v !== undefined) cleanEnv[k] = v;
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: cleanEnv,
    timeout: 15_000,
  });
}

function openWs(
  port: number,
  headers: Record<string, string>,
): Promise<
  | { readonly ok: true; readonly firstMessage: string; readonly hsts: string | undefined }
  | { readonly ok: false; readonly status: number }
> {
  return new Promise((resolveWs, rejectWs) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers });
    let settled = false;
    let hsts: string | undefined;
    ws.on('upgrade', (res) => {
      const value = res.headers['strict-transport-security'];
      hsts = typeof value === 'string' ? value : undefined;
    });
    ws.on('unexpected-response', (_req, res) => {
      settled = true;
      res.resume();
      resolveWs({ ok: false, status: res.statusCode ?? 0 });
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary || settled) return;
      settled = true;
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : JSON.stringify(data);
      ws.close();
      resolveWs({ ok: true, firstMessage: text, hsts });
    });
    ws.on('error', (cause) => {
      if (!settled) rejectWs(cause);
    });
  });
}

let rootDir: string;
let dataDir: string;
let pluginsDir: string;
let dashboardDir: string;
let running: RunningServer | undefined;
let keyPair: { publicKey: KeyObject; privateKey: KeyObject };
let hostedOptions: HostedOptions;
let currentNow: number;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-hosted-'));
  dataDir = join(rootDir, 'data');
  pluginsDir = join(rootDir, 'plugins');
  dashboardDir = join(rootDir, 'dist');
  mkdirSync(join(pluginsDir, 'clock'), { recursive: true });
  mkdirSync(join(pluginsDir, 'netprobe'), { recursive: true });
  mkdirSync(dashboardDir, { recursive: true });
  writeFileSync(
    join(pluginsDir, 'clock', 'index.ts'),
    readFileSync(join(process.cwd(), 'plugins', 'clock', 'index.ts')),
  );
  writeFileSync(join(pluginsDir, 'netprobe', 'index.ts'), networkProbePluginSource);
  writeFileSync(join(dashboardDir, 'index.html'), '<!doctype html><title>Flightdeck</title>');

  keyPair = generateKeyPairSync('ed25519');
  hostedOptions = {
    origin: homeOrigin,
    frontDoor: frontDoorOrigin,
    ticketKey: ticketKeyText(keyPair.publicKey),
  };
  currentNow = Date.parse('2026-12-28T15:00:00Z');
});

afterEach(async () => {
  if (running) {
    await running.close();
    running = undefined;
  }
  rmSync(rootDir, { recursive: true, force: true });
});

async function startHosted(extra: Partial<Parameters<typeof startServer>[0]> = {}): Promise<RunningServer> {
  running = await startServer({
    dataDir,
    pluginsDir,
    dashboardDir,
    apiPort: 0,
    apiHost: '127.0.0.1',
    wallPort: 0,
    wallHost: '127.0.0.1',
    passwordCost: 1024,
    now: () => currentNow,
    hosted: hostedOptions,
    ...extra,
  });
  return running;
}

function makeTicket(
  cookieValue: string,
  overrides: Partial<TicketClaims> = {},
  signer: KeyObject = keyPair.privateKey,
): string {
  return sealTicket(
    {
      v: 1,
      home: homeHost,
      iss: 'https://accounts.google.com',
      sub: 'user-sub-42',
      email: 'someone@example.com',
      bind: bindOf(cookieValue),
      id: randomBytes(16).toString('base64url'),
      at: currentNow,
      ...overrides,
    },
    signer,
  );
}

async function signInWithTicket(server: RunningServer): Promise<string> {
  const start = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
  expect(start.status).toBe(302);
  const signInCookie = setCookiesOf(start.headers)
    .map(parseCookieLine)
    .find((item) => item.name === '__Host-fd-signin');
  if (!signInCookie) throw new Error('Expected __Host-fd-signin cookie');
  const ticket = makeTicket(signInCookie.value);
  const finish = await sendHttp(server.apiPort, 'GET', `/auth/ticket?t=${encodeURIComponent(ticket)}`, {
    Host: homeHost,
    Cookie: `__Host-fd-signin=${signInCookie.value}`,
  });
  expect(finish.status).toBe(200);
  const sessionCookie = setCookiesOf(finish.headers)
    .map(parseCookieLine)
    .find((item) => item.name === '__Host-fd-session');
  if (!sessionCookie) throw new Error('Expected __Host-fd-session cookie');
  return sessionCookie.value;
}

describe('hosted start-up options and CLI validation', () => {
  it('refuses --hosted when missing any of the three settings or given http://, path, port, user, or a bad key', async () => {
    const validKey = hostedOptions.ticketKey;

    await expect(
      startHosted({ hosted: { origin: '', frontDoor: frontDoorOrigin, ticketKey: validKey } }),
    ).rejects.toThrow(/origin/i);
    await expect(
      startHosted({ hosted: { origin: homeOrigin, frontDoor: '', ticketKey: validKey } }),
    ).rejects.toThrow(/frontDoor/i);
    await expect(
      startHosted({ hosted: { origin: homeOrigin, frontDoor: frontDoorOrigin, ticketKey: '' } }),
    ).rejects.toThrow(/ticketKey/i);
    await expect(
      startHosted({
        hosted: { origin: `http://${homeHost}`, frontDoor: frontDoorOrigin, ticketKey: validKey },
      }),
    ).rejects.toThrow(/https:\/\//i);
    await expect(
      startHosted({
        hosted: { origin: homeOrigin, frontDoor: 'http://app.example.com', ticketKey: validKey },
      }),
    ).rejects.toThrow(/https:\/\//i);
    await expect(
      startHosted({
        hosted: { origin: `${homeOrigin}/sub`, frontDoor: frontDoorOrigin, ticketKey: validKey },
      }),
    ).rejects.toThrow(/path|port|user/i);
    await expect(
      startHosted({
        hosted: { origin: `${homeOrigin}/`, frontDoor: frontDoorOrigin, ticketKey: validKey },
      }),
    ).rejects.toThrow(/path|port|user/i);
    await expect(
      startHosted({
        hosted: { origin: `${homeOrigin}:8443`, frontDoor: frontDoorOrigin, ticketKey: validKey },
      }),
    ).rejects.toThrow(/path|port|user/i);
    await expect(
      startHosted({
        hosted: { origin: `${homeOrigin}:443`, frontDoor: frontDoorOrigin, ticketKey: validKey },
      }),
    ).rejects.toThrow(/path|port|user/i);
    await expect(
      startHosted({
        hosted: {
          origin: `https://someone@${homeHost}`,
          frontDoor: frontDoorOrigin,
          ticketKey: validKey,
        },
      }),
    ).rejects.toThrow(/path|port|user/i);
    await expect(
      startHosted({
        hosted: { origin: homeOrigin, frontDoor: frontDoorOrigin, ticketKey: 'not-a-valid-key' },
      }),
    ).rejects.toThrow(/key/i);

    const missingOriginCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--front-door',
      frontDoorOrigin,
      `--ticket-key=${validKey}`,
    ]);
    expect(missingOriginCli.status).toBe(1);
    expect(missingOriginCli.stderr).toMatch(/--origin/);

    const missingFrontDoorCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      homeOrigin,
      `--ticket-key=${validKey}`,
    ]);
    expect(missingFrontDoorCli.status).toBe(1);
    expect(missingFrontDoorCli.stderr).toMatch(/--front-door/);

    const missingKeyCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      homeOrigin,
      '--front-door',
      frontDoorOrigin,
    ]);
    expect(missingKeyCli.status).toBe(1);
    expect(missingKeyCli.stderr).toMatch(/--ticket-key/);

    const badSchemeCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      `http://${homeHost}`,
      '--front-door',
      frontDoorOrigin,
      `--ticket-key=${validKey}`,
    ]);
    expect(badSchemeCli.status).toBe(1);
    expect(badSchemeCli.stderr).toMatch(/https:\/\//);

    const badPathCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      `${homeOrigin}/extra`,
      '--front-door',
      frontDoorOrigin,
      `--ticket-key=${validKey}`,
    ]);
    expect(badPathCli.status).toBe(1);
    expect(badPathCli.stderr).toMatch(/path/);

    const badPortCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      `${homeOrigin}:9443`,
      '--front-door',
      frontDoorOrigin,
      `--ticket-key=${validKey}`,
    ]);
    expect(badPortCli.status).toBe(1);
    expect(badPortCli.stderr).toMatch(/port/);

    const badKeyCli = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      homeOrigin,
      '--front-door',
      frontDoorOrigin,
      '--ticket-key',
      'bad-key',
    ]);
    expect(badKeyCli.status).toBe(1);
    expect(badKeyCli.stderr).toMatch(/key/i);
  });

  it('refuses --origin, --front-door, and --ticket-key without --hosted, and documents them in --help', () => {
    const validKey = hostedOptions.ticketKey;

    for (const flag of [
      ['--origin', homeOrigin],
      ['--front-door', frontDoorOrigin],
      [`--ticket-key=${validKey}`],
    ] as const) {
      const res = runCli(['start', '--data', dataDir, ...flag]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/--hosted/);
    }

    for (const env of [
      { FLIGHTDECK_ORIGIN: homeOrigin },
      { FLIGHTDECK_FRONT_DOOR: frontDoorOrigin },
      { FLIGHTDECK_TICKET_KEY: validKey },
    ]) {
      const res = runCli(['start', '--data', dataDir], env);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/--hosted/);
    }

    const help = runCli(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--hosted');
    expect(help.stdout).toContain('--origin <https://name>');
    expect(help.stdout).toContain('--front-door <https://name>');
    expect(help.stdout).toContain('--ticket-key <text>');
    expect(help.stdout).toContain('--stop-with-stdin');
    expect(help.stdout).toContain(
      'Stop when standard input closes (the host uses it, so that a home never outlives its host)',
    );
  });

  it('stops cleanly and releases the folder lock when standard input closes under --stop-with-stdin, ignores stdin without the switch, and refuses the switch without --hosted', async () => {
    const unhostedData = join(rootDir, 'stdin-without-hosted');
    const withoutHosted = runCli([
      'start',
      '--data',
      unhostedData,
      '--plugins',
      pluginsDir,
      '--dashboard',
      dashboardDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--wall-host',
      '127.0.0.1',
      '--wall-port',
      '0',
      '--no-mdns',
      '--stop-with-stdin',
    ]);
    expect(withoutHosted.status).toBe(1);
    expect(withoutHosted.stderr).toBe('--stop-with-stdin requires --hosted.\n');
    expect(withoutHosted.stdout).toBe('');
    expect(existsSync(unhostedData)).toBe(false);

    const spawnHostedCli = async (
      targetDataDir: string,
      withStopFlag: boolean,
    ): Promise<{
      readonly child: ReturnType<typeof spawn>;
      readonly wallPort: number;
    }> => {
      const child = spawn(
        process.execPath,
        [
          cliPath,
          'start',
          '--data',
          targetDataDir,
          '--plugins',
          pluginsDir,
          '--dashboard',
          dashboardDir,
          '--host',
          '127.0.0.1',
          '--port',
          '0',
          '--wall-host',
          '127.0.0.1',
          '--wall-port',
          '0',
          '--no-mdns',
          '--hosted',
          `--origin=${homeOrigin}`,
          `--front-door=${frontDoorOrigin}`,
          `--ticket-key=${hostedOptions.ticketKey}`,
          ...(withStopFlag ? ['--stop-with-stdin'] : []),
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: rootDir },
          stdio: ['pipe', 'pipe', 'pipe'],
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
      const wallPort = await new Promise<number>((resolveReady, rejectReady) => {
        const timer = setTimeout(
          () => rejectReady(new Error(`CLI timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
          15_000,
        );
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const match = /Wall feed:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
          if (match?.[1] && stdout.includes('Data dir:')) {
            clearTimeout(timer);
            resolveReady(Number(match[1]));
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`CLI exited early (${String(code)}):\nstderr:\n${stderr}`));
        });
      });

      return { child, wallPort };
    };

    const waitExitWithin = (
      child: ReturnType<typeof spawn>,
      timeoutMs: number,
    ): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> =>
      new Promise((resolveExit, rejectExit) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveExit({ code: child.exitCode, signal: child.signalCode });
          return;
        }
        const timer = setTimeout(() => {
          rejectExit(new Error(`Child ${String(child.pid)} did not exit within ${timeoutMs}ms`));
        }, timeoutMs);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolveExit({ code, signal });
        });
      });

    const sharedDataDir = join(rootDir, 'stdin-stop-home');
    const first = await spawnHostedCli(sharedDataDir, true);
    const firstHealth = await sendHttp(first.wallPort, 'GET', '/healthz', { Host: homeHost });
    expect(firstHealth.status).toBe(200);
    expect(firstHealth.body.toString('utf8')).toBe('ok');

    first.child.stdin?.write('discarded-bytes\n');
    first.child.stdin?.end();
    const firstExit = await waitExitWithin(first.child, 5_000);
    expect(firstExit).toEqual({ code: 0, signal: null });

    const second = await spawnHostedCli(sharedDataDir, true);
    const secondHealth = await sendHttp(second.wallPort, 'GET', '/healthz', { Host: homeHost });
    expect(secondHealth.status).toBe(200);
    expect(secondHealth.body.toString('utf8')).toBe('ok');
    second.child.stdin?.end();
    const secondExit = await waitExitWithin(second.child, 5_000);
    expect(secondExit).toEqual({ code: 0, signal: null });

    const keepRunningDir = join(rootDir, 'stdin-ignored-home');
    const third = await spawnHostedCli(keepRunningDir, false);
    await new Promise<void>((resolveEnd) => {
      if (!third.child.stdin) {
        resolveEnd();
        return;
      }
      third.child.stdin.end(() => resolveEnd());
    });

    const healthAfterEndOne = await sendHttp(third.wallPort, 'GET', '/healthz', { Host: homeHost });
    expect(healthAfterEndOne.status).toBe(200);
    expect(healthAfterEndOne.body.toString('utf8')).toBe('ok');
    const healthAfterEndTwo = await sendHttp(third.wallPort, 'GET', '/healthz', { Host: homeHost });
    expect(healthAfterEndTwo.status).toBe(200);
    expect(healthAfterEndTwo.body.toString('utf8')).toBe('ok');
    expect(third.child.exitCode).toBeNull();

    third.child.kill('SIGTERM');
    const thirdExit = await waitExitWithin(third.child, 5_000);
    expect(thirdExit).toEqual({ code: 0, signal: null });
  });

  it('starts from the CLI with a valid Ed25519 public key beginning with "-" in both flag forms and rejects missing values', async () => {
    const dashPrefixedPublicKey = '-dpp1f_5nKomET8jC9E6GToh-4MllCk1LoABHiCTlSw';

    const missingTrailingValue = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      homeOrigin,
      '--front-door',
      frontDoorOrigin,
      '--ticket-key',
    ]);
    expect(missingTrailingValue.status).toBe(1);
    expect(missingTrailingValue.stderr).toMatch(/--ticket-key/);

    const missingBeforeNextFlag = runCli([
      'start',
      '--data',
      dataDir,
      '--hosted',
      '--origin',
      homeOrigin,
      '--front-door',
      frontDoorOrigin,
      '--ticket-key',
      '--no-mdns',
    ]);
    expect(missingBeforeNextFlag.status).toBe(1);
    expect(missingBeforeNextFlag.stderr).toMatch(/--ticket-key/);

    const forms: readonly (readonly string[])[] = [
      ['--origin', homeOrigin, '--front-door', frontDoorOrigin, '--ticket-key', dashPrefixedPublicKey],
      [`--origin=${homeOrigin}`, `--front-door=${frontDoorOrigin}`, `--ticket-key=${dashPrefixedPublicKey}`],
    ];

    for (const [idx, hostedFlags] of forms.entries()) {
      const cliData = join(rootDir, `dash-key-cli-${idx}`);
      const child = spawn(
        process.execPath,
        [
          cliPath,
          'start',
          '--data',
          cliData,
          '--plugins',
          pluginsDir,
          '--dashboard',
          dashboardDir,
          '--host',
          '127.0.0.1',
          '--port',
          '0',
          '--wall-host',
          '127.0.0.1',
          '--wall-port',
          '0',
          '--hosted',
          ...hostedFlags,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: rootDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      const port = await new Promise<number>((resolveReady, rejectReady) => {
        const timer = setTimeout(
          () => rejectReady(new Error(`CLI timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
          15_000,
        );
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          const match = /Dashboard:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
          if (match?.[1] && stdout.includes('Data dir:')) {
            clearTimeout(timer);
            resolveReady(Number(match[1]));
          }
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`CLI exited early (${code}):\nstderr:\n${stderr}`));
        });
      });

      try {
        const statusRes = await sendHttp(port, 'GET', '/api/auth/status', { Host: homeHost });
        expect(statusRes.status).toBe(200);
        expect(JSON.parse(statusRes.body.toString('utf8'))).toMatchObject({ hosted: true });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolveExit) => {
            child.once('exit', () => resolveExit());
            child.kill('SIGTERM');
          });
        }
      }
    }
  });

  it('never repeats rejected --origin or --front-door values in error messages or CLI output', () => {
    const validKey = hostedOptions.ticketKey;
    const userMarker = 'USER_SECRET_MARKER_11';
    const passMarker = 'PASS_SECRET_MARKER_22';
    const pathMarker = 'PATH_SECRET_MARKER_33';

    const invalidInputs = [
      `https://${userMarker}:${passMarker}@${homeHost}/${pathMarker}`,
      `https://${userMarker}@${homeHost}`,
      `https://${homeHost}/${pathMarker}`,
      `http://${userMarker}.${homeHost}`,
      ` https://${pathMarker}.${homeHost} `,
      `https://bad..${userMarker}.example.com`,
    ];

    for (const raw of invalidInputs) {
      let caught: unknown;
      try {
        parseHttpsOrigin(raw, 'origin');
      } catch (cause) {
        caught = cause;
      }
      expect(caught).toBeInstanceOf(Error);
      const msg = (caught as Error).message;
      expect(msg).toMatch(/origin/i);
      expect(msg).not.toContain(userMarker);
      expect(msg).not.toContain(passMarker);
      expect(msg).not.toContain(pathMarker);
    }

    for (const badOrigin of [
      `https://${userMarker}:${passMarker}@${homeHost}/${pathMarker}`,
      `https://${homeHost}/${pathMarker}`,
    ]) {
      const res = runCli([
        'start',
        '--data',
        dataDir,
        '--hosted',
        `--origin=${badOrigin}`,
        `--front-door=${frontDoorOrigin}`,
        `--ticket-key=${validKey}`,
      ]);
      expect(res.status).toBe(1);
      const combined = `${res.stdout}${res.stderr}`;
      expect(combined).toMatch(/origin/i);
      expect(combined).toContain('https://<hostname>');
      expect(combined).not.toContain(userMarker);
      expect(combined).not.toContain(passMarker);
      expect(combined).not.toContain(pathMarker);
    }

    for (const badFrontDoor of [
      `https://${userMarker}:${passMarker}@app.example.com/${pathMarker}`,
      `https://app.example.com/${pathMarker}`,
    ]) {
      const res = runCli([
        'start',
        '--data',
        dataDir,
        '--hosted',
        `--origin=${homeOrigin}`,
        `--front-door=${badFrontDoor}`,
        `--ticket-key=${validKey}`,
      ]);
      expect(res.status).toBe(1);
      const combined = `${res.stdout}${res.stderr}`;
      expect(combined).toMatch(/front door/i);
      expect(combined).toContain('https://<hostname>');
      expect(combined).not.toContain(userMarker);
      expect(combined).not.toContain(passMarker);
      expect(combined).not.toContain(pathMarker);
    }
  });
});

describe('hosted passwordless authentication and ticket hand-over', () => {
  it('answers 404 on setup, login, and password, writes no setup-code file, and prints no setup code', async () => {
    const server = await startHosted();
    expect(server.setupCode).toBeUndefined();
    expect(existsSync(join(dataDir, 'setup-code.txt'))).toBe(false);

    const statusRes = await sendHttp(server.apiPort, 'GET', '/api/auth/status', { Host: homeHost });
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusRes.body.toString('utf8'))).toEqual({
      hosted: true,
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });

    const sessionSecret = await signInWithTicket(server);
    const authedHeaders = {
      Host: homeHost,
      Origin: homeOrigin,
      Cookie: `__Host-fd-session=${sessionSecret}`,
      'Content-Type': 'application/json',
    };

    for (const [path, payload] of [
      ['/api/auth/setup', { code: 'ABCD-EFGH', password: 'correct horse battery' }],
      ['/api/auth/login', { password: 'correct horse battery' }],
      ['/api/auth/password', { before: 'correct horse battery', after: 'another horse battery' }],
    ] as const) {
      const res = await sendHttp(server.apiPort, 'POST', path, authedHeaders, JSON.stringify(payload));
      expect(res.status).toBe(404);
    }

    const cliData = join(rootDir, 'cli-data');
    const child = spawn(
      process.execPath,
      [
        cliPath,
        'start',
        '--data',
        cliData,
        '--plugins',
        pluginsDir,
        '--dashboard',
        dashboardDir,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--wall-host',
        '127.0.0.1',
        '--wall-port',
        '0',
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: rootDir,
          FLIGHTDECK_HOSTED: '1',
          FLIGHTDECK_ORIGIN: homeOrigin,
          FLIGHTDECK_FRONT_DOOR: frontDoorOrigin,
          FLIGHTDECK_TICKET_KEY: hostedOptions.ticketKey,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let output = '';
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`CLI timed out:\n${output}`)), 15_000);
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.includes('Data dir:')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`CLI exited early (${code}):\n${output}`));
      });
    });

    await new Promise<void>((resolveExit) => {
      child.once('exit', () => resolveExit());
      child.kill('SIGTERM');
    });

    expect(output).not.toMatch(/setup code/i);
    expect(output).not.toMatch(/[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/);
    expect(existsSync(join(cliData, 'setup-code.txt'))).toBe(false);
  });

  it('sets __Host-fd-signin on GET /auth/sign-in and redirects to the front door with home and bind', async () => {
    const server = await startHosted();
    const res = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });

    expect(res.status).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    const cookies = setCookiesOf(res.headers).map(parseCookieLine);
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0];
    if (!cookie) throw new Error('Expected sign-in cookie');

    expect(cookie.name).toBe('__Host-fd-signin');
    expect(Buffer.from(cookie.value, 'base64url')).toHaveLength(32);
    expect(cookie.attrs.get('path')).toBe('/');
    expect(cookie.attrs.get('secure')).toBe(true);
    expect(cookie.attrs.get('httponly')).toBe(true);
    expect(cookie.attrs.get('samesite')).toBe('Lax');
    expect(cookie.attrs.get('max-age')).toBe('600');
    expect(cookie.attrs.has('domain')).toBe(false);

    const location = String(res.headers['location'] ?? '');
    expect(location).toBe(`${frontDoorOrigin}/sign-in?home=k7m2q9xw4d&bind=${bindOf(cookie.value)}`);
  });

  it('completes the full ticket hand-over with __Host-fd-session, cleared sign-in cookie, safe HTML, and working session', async () => {
    const server = await startHosted();
    const signInRes = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signInCookie = setCookiesOf(signInRes.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signInCookie) throw new Error('Missing sign-in cookie');

    const ticket = makeTicket(signInCookie.value);
    const handOver = await sendHttp(server.apiPort, 'GET', `/auth/ticket?t=${encodeURIComponent(ticket)}`, {
      Host: homeHost,
      Cookie: `__Host-fd-signin=${signInCookie.value}`,
      'User-Agent': 'FlightdeckTestBrowser/1.0',
    });

    expect(handOver.status).toBe(200);
    expect(handOver.headers['cache-control']).toBe('no-store');
    expect(handOver.headers['referrer-policy']).toBe('no-referrer');
    expect(handOver.headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );

    const html = handOver.body.toString('utf8');
    expect(html).toContain('<meta http-equiv="refresh" content="0;url=/"');
    expect(html).toContain('href="/"');
    expect(html).not.toContain(ticket);
    expect(html).not.toContain(ticket.split('.')[0] ?? '');
    expect(html).not.toContain('someone@example.com');

    const cookies = setCookiesOf(handOver.headers).map(parseCookieLine);
    const cleared = cookies.find((entry) => entry.name === '__Host-fd-signin');
    const session = cookies.find((entry) => entry.name === '__Host-fd-session');
    if (!cleared || !session) throw new Error('Expected cleared sign-in and new session cookies');

    expect(cleared.value).toBe('');
    expect(cleared.attrs.get('max-age')).toBe('0');
    expect(cleared.attrs.get('path')).toBe('/');
    expect(cleared.attrs.get('secure')).toBe(true);
    expect(cleared.attrs.get('httponly')).toBe(true);
    expect(cleared.attrs.has('domain')).toBe(false);

    expect(session.value.length).toBeGreaterThan(20);
    expect(session.attrs.get('path')).toBe('/');
    expect(session.attrs.get('secure')).toBe(true);
    expect(session.attrs.get('httponly')).toBe(true);
    expect(session.attrs.get('samesite')).toBe('Strict');
    expect(session.attrs.has('domain')).toBe(false);

    expect(server.deck.access.sessions).toHaveLength(1);
    expect(server.deck.access.sessions[0]?.label).toBe('FlightdeckTestBrowser/1.0');
    expect(server.deck.access.sessions[0]?.label).not.toContain('someone@example.com');
    expect(JSON.stringify(server.deck.logs())).not.toContain(ticket);
    expect(JSON.stringify(server.deck.logs())).not.toContain('someone@example.com');

    const statusWithHostedCookie = await sendHttp(server.apiPort, 'GET', '/api/auth/status', {
      Host: homeHost,
      Cookie: `__Host-fd-session=${session.value}`,
    });
    expect(JSON.parse(statusWithHostedCookie.body.toString('utf8'))).toMatchObject({
      hosted: true,
      setupRequired: false,
      authenticated: true,
      role: 'owner',
    });

    const statusWithLegacyCookie = await sendHttp(server.apiPort, 'GET', '/api/auth/status', {
      Host: homeHost,
      Cookie: `fd_session=${session.value}`,
    });
    expect(JSON.parse(statusWithLegacyCookie.body.toString('utf8'))).toMatchObject({
      authenticated: false,
    });

    const logoutRes = await sendHttp(server.apiPort, 'POST', '/api/auth/logout', {
      Host: homeHost,
      Origin: homeOrigin,
      Cookie: `__Host-fd-session=${session.value}`,
    });
    expect(logoutRes.status).toBe(200);
    const clearedSession = setCookiesOf(logoutRes.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-session');
    expect(clearedSession?.attrs.get('max-age')).toBe('0');
    expect(clearedSession?.attrs.get('secure')).toBe(true);
    expect(server.deck.access.sessions).toHaveLength(0);
  });

  it('refuses /auth/ticket without creating a session on missing cookie, wrong cookie, replay, wrong home, expired ticket, and pre-restart ticket', async () => {
    let server = await startHosted();

    const getSignInCookie = async (): Promise<string> => {
      const res = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
      const found = setCookiesOf(res.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-signin');
      if (!found) throw new Error('Expected sign-in cookie');
      return found.value;
    };

    const assertRefused = (
      res: Awaited<ReturnType<typeof sendHttp>>,
      usedTicket: string,
      expectedSessionCount: number,
    ) => {
      expect(res.status).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      );
      const cookies = setCookiesOf(res.headers).map(parseCookieLine);
      expect(cookies.find((entry) => entry.name === '__Host-fd-session')).toBeUndefined();
      expect(cookies.find((entry) => entry.name === '__Host-fd-signin')).toBeUndefined();
      const html = res.body.toString('utf8');
      expect(html).toContain('href="/auth/sign-in"');
      expect(html).not.toContain(usedTicket);
      expect(html).not.toContain('someone@example.com');
      expect(server.deck.access.sessions).toHaveLength(expectedSessionCount);
    };

    const cookie1 = await getSignInCookie();
    const ticket1 = makeTicket(cookie1);
    const noCookieRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticket1)}`,
      { Host: homeHost },
    );
    assertRefused(noCookieRes, ticket1, 0);

    const otherBrowserCookie = await getSignInCookie();
    const wrongCookieRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticket1)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${otherBrowserCookie}`,
      },
    );
    assertRefused(wrongCookieRes, ticket1, 0);

    const cookieForReplay = await getSignInCookie();
    const replayId = randomBytes(16).toString('base64url');
    const firstUseTicket = makeTicket(cookieForReplay, { id: replayId });
    const firstUseRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(firstUseTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${cookieForReplay}`,
      },
    );
    expect(firstUseRes.status).toBe(200);
    expect(server.deck.access.sessions).toHaveLength(1);
    server.deck.access.signOut(server.deck.access.sessions[0]?.id ?? '');
    expect(server.deck.access.sessions).toHaveLength(0);

    const freshCookie = await getSignInCookie();
    const replayedSameTicket = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(firstUseTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${freshCookie}`,
      },
    );
    assertRefused(replayedSameTicket, firstUseTicket, 0);

    const freshCookie2 = await getSignInCookie();
    const replayedSameIdTicket = makeTicket(freshCookie2, { id: replayId });
    const replayedSameIdRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(replayedSameIdTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${freshCookie2}`,
      },
    );
    assertRefused(replayedSameIdRes, replayedSameIdTicket, 0);

    const cookieOtherHome = await getSignInCookie();
    const otherHomeTicket = makeTicket(cookieOtherHome, { home: 'otherhome.example.com' });
    const otherHomeRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(otherHomeTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${cookieOtherHome}`,
      },
    );
    assertRefused(otherHomeRes, otherHomeTicket, 0);

    const cookieOld = await getSignInCookie();
    const oldTicket = makeTicket(cookieOld, { at: currentNow });
    currentNow += 60_001;
    const oldRes = await sendHttp(server.apiPort, 'GET', `/auth/ticket?t=${encodeURIComponent(oldTicket)}`, {
      Host: homeHost,
      Cookie: `__Host-fd-signin=${cookieOld}`,
    });
    assertRefused(oldRes, oldTicket, 0);

    const cookiePreRestart = await getSignInCookie();
    const preRestartTicket = makeTicket(cookiePreRestart, { at: currentNow });
    currentNow += 1000;
    await server.close();
    running = undefined;
    server = await startHosted();

    const preRestartRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(preRestartTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${cookiePreRestart}`,
      },
    );
    assertRefused(preRestartRes, preRestartTicket, 0);
  });

  it('keeps a sign-in in progress when something else opens the sign-in addresses of the home', async () => {
    const server = await startHosted();
    const signInCookieOf = (res: Awaited<ReturnType<typeof sendHttp>>) =>
      setCookiesOf(res.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-signin');

    const start = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const first = signInCookieOf(start);
    if (!first) throw new Error('Expected sign-in cookie');
    expect(first.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cookie = `__Host-fd-signin=${first.value}`;
    const bindInLocation = (res: Awaited<ReturnType<typeof sendHttp>>) =>
      new URL(String(res.headers['location'])).searchParams.get('bind');
    expect(bindInLocation(start)).toBe(bindOf(first.value));

    for (const path of ['/auth/ticket', '/auth/ticket?t=', '/auth/ticket?t=x', '/auth/ticket?t=a.b']) {
      const strayed = await sendHttp(server.apiPort, 'GET', path, { Host: homeHost, Cookie: cookie });
      expect(strayed.status, path).toBe(403);
      expect(signInCookieOf(strayed), path).toBeUndefined();
    }

    const again = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost, Cookie: cookie });
    expect(again.status).toBe(302);
    const kept = signInCookieOf(again);
    expect(kept?.value).toBe(first.value);
    expect(kept?.attrs.get('max-age')).toBe('600');
    expect(kept?.attrs.get('secure')).toBe(true);
    expect(kept?.attrs.get('httponly')).toBe(true);
    expect(kept?.attrs.get('samesite')).toBe('Lax');
    expect(kept?.attrs.get('path')).toBe('/');
    expect(kept?.attrs.has('domain')).toBe(false);
    expect(bindInLocation(again)).toBe(bindOf(first.value));

    for (const odd of ['x', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}.`, '']) {
      const fresh = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${odd}`,
      });
      const made = signInCookieOf(fresh);
      expect(made?.value, odd).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(made?.value, odd).not.toBe(odd);
      expect(bindInLocation(fresh), odd).toBe(bindOf(made?.value ?? ''));
    }

    const finish = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(makeTicket(first.value))}`,
      { Host: homeHost, Cookie: cookie },
    );
    expect(finish.status).toBe(200);
    expect(signInCookieOf(finish)?.attrs.get('max-age')).toBe('0');
    expect(server.deck.access.sessions).toHaveLength(1);
  });

  it('uses up every ticket of an address that carries more than one, and gives no session for it', async () => {
    const server = await startHosted();
    const start = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signIn = setCookiesOf(start.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signIn) throw new Error('Expected sign-in cookie');
    const headers = { Host: homeHost, Cookie: `__Host-fd-signin=${signIn.value}` };
    const show = (query: string) => sendHttp(server.apiPort, 'GET', `/auth/ticket?${query}`, headers);
    const t = (ticket: string) => `t=${encodeURIComponent(ticket)}`;

    const one = makeTicket(signIn.value);
    const two = makeTicket(signIn.value);
    const three = makeTicket(signIn.value);
    const four = makeTicket(signIn.value);
    const control = makeTicket(signIn.value);

    expect((await show(`${t(one)}&${t(two)}`)).status).toBe(403);
    expect((await show(`${t(three)}&t=x`)).status).toBe(403);
    expect((await show(`t=&${t(four)}`)).status).toBe(403);
    expect(server.deck.access.sessions).toHaveLength(0);
    for (const used of [one, two, three, four]) {
      expect((await show(t(used))).status).toBe(403);
    }
    expect(server.deck.access.sessions).toHaveLength(0);

    expect((await show(t(control))).status).toBe(200);
    expect(server.deck.access.sessions).toHaveLength(1);
  });

  it('writes one line to the log when the clock of the machine went back by more than five seconds', async () => {
    const server = await startHosted();
    const clockLines = () =>
      server.deck.logs().filter((entry) => entry.message.includes('clock of this machine went back'));
    const start = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signIn = setCookiesOf(start.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signIn) throw new Error('Expected sign-in cookie');
    const headers = { Host: homeHost, Cookie: `__Host-fd-signin=${signIn.value}` };
    const show = (ticket: string) =>
      sendHttp(server.apiPort, 'GET', `/auth/ticket?t=${encodeURIComponent(ticket)}`, headers);

    expect((await show(makeTicket(signIn.value))).status).toBe(200);
    expect(clockLines()).toHaveLength(0);

    currentNow -= 5001;
    expect((await show('x')).status).toBe(403);
    expect(clockLines()).toHaveLength(0);
    await show(makeTicket(signIn.value));
    await show(makeTicket(signIn.value));
    expect(clockLines()).toHaveLength(1);
    const line = JSON.stringify(clockLines());
    expect(line).not.toContain(signIn.value);
    expect(line).not.toContain('someone@example.com');
  });

  it('burns an eligible ticket presented without a cookie or with a wrong cookie so the right cookie cannot use it afterwards', async () => {
    const server = await startHosted();

    const getSignInCookie = async (): Promise<string> => {
      const res = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
      const found = setCookiesOf(res.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-signin');
      if (!found) throw new Error('Expected sign-in cookie');
      return found.value;
    };

    const rightCookie0 = await getSignInCookie();
    const ticketDirectNoCookieFirst = makeTicket(rightCookie0);
    const directNoCookie = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketDirectNoCookieFirst)}`,
      { Host: homeHost },
    );
    expect(directNoCookie.status).toBe(403);

    const directRightAfterNoCookie = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketDirectNoCookieFirst)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${rightCookie0}` },
    );
    expect(directRightAfterNoCookie.status).toBe(403);
    expect(server.deck.access.sessions).toHaveLength(0);

    const rightCookie1 = await getSignInCookie();
    const wrongCookie1 = await getSignInCookie();
    const ticketNoCookieFirst = makeTicket(rightCookie1);

    const firstNoCookie = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketNoCookieFirst)}`,
      { Host: homeHost },
    );
    expect(firstNoCookie.status).toBe(403);

    const secondWrongCookie = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketNoCookieFirst)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${wrongCookie1}` },
    );
    expect(secondWrongCookie.status).toBe(403);

    const thirdRightCookie = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketNoCookieFirst)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${rightCookie1}` },
    );
    expect(thirdRightCookie.status).toBe(403);
    expect(
      setCookiesOf(thirdRightCookie.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-session'),
    ).toBeUndefined();
    expect(server.deck.access.sessions).toHaveLength(0);

    const rightCookie2 = await getSignInCookie();
    const wrongCookie2 = await getSignInCookie();
    const ticketWrongCookieFirst = makeTicket(rightCookie2);

    const wrongFirst = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketWrongCookieFirst)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${wrongCookie2}` },
    );
    expect(wrongFirst.status).toBe(403);

    const rightAfterWrong = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(ticketWrongCookieFirst)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${rightCookie2}` },
    );
    expect(rightAfterWrong.status).toBe(403);
    expect(server.deck.access.sessions).toHaveLength(0);

    const otherKey = generateKeyPairSync('ed25519');
    const rightCookie3 = await getSignInCookie();
    const sharedId = randomBytes(16).toString('base64url');
    const badSigSameId = makeTicket(rightCookie3, { id: sharedId }, otherKey.privateKey);
    const goodSameId = makeTicket(rightCookie3, { id: sharedId });

    const badSigRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(badSigSameId)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${rightCookie3}` },
    );
    expect(badSigRes.status).toBe(403);

    const goodAfterBadSig = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(goodSameId)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${rightCookie3}` },
    );
    expect(goodAfterBadSig.status).toBe(200);
    expect(server.deck.access.sessions).toHaveLength(1);
  });

  it('persists used ticket ids in tickets.json across hosted server restarts, refuses on write failure or corrupt file, and writes no tickets.json without --hosted', async () => {
    let server = await startHosted();

    const signInRes = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signInCookie = setCookiesOf(signInRes.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signInCookie) throw new Error('Expected sign-in cookie');

    const skewedTicket = makeTicket(signInCookie.value, { at: currentNow + 5000 });
    const firstAccept = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(skewedTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${signInCookie.value}`,
      },
    );
    expect(firstAccept.status).toBe(200);
    expect(existsSync(join(dataDir, 'tickets.json'))).toBe(true);

    const createdSessionId = server.deck.access.sessions[0]?.id ?? '';
    server.deck.access.signOut(createdSessionId);
    expect(server.deck.access.sessions).toHaveLength(0);

    await server.close();
    running = undefined;

    currentNow += 1000;
    server = await startHosted();

    const replayAfterRestart = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(skewedTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${signInCookie.value}`,
      },
    );
    expect(replayAfterRestart.status).toBe(403);
    expect(
      setCookiesOf(replayAfterRestart.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-session'),
    ).toBeUndefined();
    expect(server.deck.access.sessions).toHaveLength(0);

    await server.close();
    running = undefined;

    let failTicketWrites = true;
    const flakyDisk = {
      ...realDisk,
      create: (path: string, text: string) => {
        if (failTicketWrites && path.includes('tickets.json')) {
          throw new Error('Simulated disk full on tickets.json');
        }
        realDisk.create(path, text);
      },
    };
    server = await startHosted({ disk: flakyDisk });

    const signInRes2 = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signInCookie2 = setCookiesOf(signInRes2.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signInCookie2) throw new Error('Expected sign-in cookie');
    const unwritableTicket = makeTicket(signInCookie2.value);

    const failedWriteRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(unwritableTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${signInCookie2.value}`,
      },
    );
    expect(failedWriteRes.status).toBe(403);
    expect(
      setCookiesOf(failedWriteRes.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-session'),
    ).toBeUndefined();
    expect(server.deck.access.sessions).toHaveLength(0);

    failTicketWrites = false;
    const retrySameTicketRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(unwritableTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${signInCookie2.value}`,
      },
    );
    expect(retrySameTicketRes.status).toBe(403);
    expect(server.deck.access.sessions).toHaveLength(0);

    await server.close();
    running = undefined;

    const marker = 'CORRUPT_TICKETS_SECRET_MARKER';
    writeFileSync(join(dataDir, 'tickets.json'), `{not-json:${marker}}`, { mode: 0o600 });
    let startError: unknown;
    try {
      await startHosted();
    } catch (cause) {
      startError = cause;
    }
    expect(startError).toBeInstanceOf(Error);
    expect((startError as Error).message).toContain('tickets.json');
    expect((startError as Error).message).not.toContain(marker);

    const localDataDir = join(rootDir, 'local-no-hosted');
    running = await startServer({
      dataDir: localDataDir,
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });
    const code = running.setupCode ?? '';
    const setupRes = await sendHttp(
      running.apiPort,
      'POST',
      '/api/auth/setup',
      {
        Host: '127.0.0.1',
        Origin: 'http://127.0.0.1',
        'Content-Type': 'application/json',
      },
      JSON.stringify({ code, password: 'correct horse battery' }),
    );
    expect(setupRes.status).toBe(200);
    expect(existsSync(join(localDataDir, 'tickets.json'))).toBe(false);
  });
});

describe('hosted origin, Host header, plugin reach, shipped plugins, and mDNS isolation', () => {
  it('enforces exact hosted.origin on mutating cookie requests and WebSocket, and exact Host on dashboard port', async () => {
    const server = await startHosted({ allowedHosts: ['extra.example.com', 'localhost'] });
    const sessionSecret = await signInWithTicket(server);
    const cookie = `__Host-fd-session=${sessionSecret}`;

    for (const badHost of [
      'other.example.com',
      'app.example.com',
      'extra.example.com',
      'sub.k7m2q9xw4d.example.com',
      '127.0.0.1',
      `127.0.0.1:${server.apiPort}`,
      '[::1]',
      'localhost',
      `localhost:${server.apiPort}`,
      `${homeHost}:${server.apiPort}`,
    ]) {
      const httpRes = await sendHttp(server.apiPort, 'GET', '/api/auth/status', {
        Host: badHost,
        Cookie: cookie,
      });
      expect(httpRes.status).toBe(403);

      const wsRes = await openWs(server.apiPort, {
        Host: badHost,
        Origin: homeOrigin,
        Cookie: cookie,
      });
      expect(wsRes).toEqual({ ok: false, status: 403 });
    }

    for (const badOrigin of [
      'https://other.example.com',
      `http://${homeHost}`,
      `https://sub.${homeHost}`,
      frontDoorOrigin,
      'null',
    ]) {
      const mutateRes = await sendHttp(server.apiPort, 'POST', '/api/skip', {
        Host: homeHost,
        Origin: badOrigin,
        Cookie: cookie,
      });
      expect(mutateRes.status).toBe(403);

      const wsRes = await openWs(server.apiPort, {
        Host: homeHost,
        Origin: badOrigin,
        Cookie: cookie,
      });
      expect(wsRes).toEqual({ ok: false, status: 403 });
    }

    const noOriginMutate = await sendHttp(server.apiPort, 'POST', '/api/skip', {
      Host: homeHost,
      Cookie: cookie,
    });
    expect(noOriginMutate.status).toBe(403);

    const sameSiteMutate = await sendHttp(server.apiPort, 'POST', '/api/skip', {
      Host: homeHost,
      Origin: homeOrigin,
      'Sec-Fetch-Site': 'same-site',
      Cookie: cookie,
    });
    expect(sameSiteMutate.status).toBe(403);

    const validMutate = await sendHttp(server.apiPort, 'POST', '/api/skip', {
      Host: homeHost,
      Origin: homeOrigin,
      Cookie: cookie,
    });
    expect(validMutate.status).toBe(200);

    const validWs = await openWs(server.apiPort, {
      Host: homeHost,
      Origin: homeOrigin,
      Cookie: cookie,
    });
    expect(validWs.ok).toBe(true);
  });

  it('prevents a plugin in a hosted home from reaching 127.0.0.1, private IPs, .local names, and local DNS names while allowing the same plugin without hosted', async () => {
    const pngBytes = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();

    let targetPort = 0;
    const localTarget = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/secret` });
        res.end();
        return;
      }
      if (req.url === '/pic.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('home-network-data');
    });
    localTarget.listen(0, '127.0.0.1');
    await once(localTarget, 'listening');
    onTestFinished(() => void localTarget.close());
    targetPort = (localTarget.address() as AddressInfo).port;

    const hostedServer = await startHosted();
    await hostedServer.deck.savePluginConfig('netprobe', { on: true, config: {} });
    const sessionSecret = await signInWithTicket(hostedServer);
    const hookToken = hostedServer.deck.access.createToken({
      name: 'Hook',
      scope: 'hook:netprobe/reach',
      input: {},
      inUrl: false,
      expires: null,
    });

    for (const url of [
      `http://127.0.0.1:${targetPort}/secret`,
      `http://192.168.1.5:${targetPort}/secret`,
      `http://nas.local:${targetPort}/secret`,
      `http://localhost:${targetPort}/secret`,
      `http://127.0.0.1:${targetPort}/redirect`,
    ]) {
      const actionRes = await sendHttp(
        hostedServer.apiPort,
        'POST',
        '/api/actions/netprobe/reach',
        {
          Host: homeHost,
          Origin: homeOrigin,
          Cookie: `__Host-fd-session=${sessionSecret}`,
          'Content-Type': 'application/json',
        },
        JSON.stringify({ url }),
      );
      expect(actionRes.status).toBe(500);

      const hookRes = await sendHttp(
        hostedServer.apiPort,
        'POST',
        '/hooks/netprobe/reach',
        {
          Host: homeHost,
          Authorization: `Bearer ${hookToken.secret}`,
          'Content-Type': 'application/json',
        },
        JSON.stringify({ url }),
      );
      expect(hookRes.status).toBe(500);

      const optionsRes = await sendHttp(
        hostedServer.apiPort,
        'GET',
        `/api/plugins/netprobe/options/probe?q=${encodeURIComponent(url)}`,
        {
          Host: homeHost,
          Cookie: `__Host-fd-session=${sessionSecret}`,
        },
      );
      expect(optionsRes.status).toBe(500);
    }

    const picRes = await sendHttp(
      hostedServer.apiPort,
      'POST',
      '/api/actions/netprobe/picture',
      {
        Host: homeHost,
        Origin: homeOrigin,
        Cookie: `__Host-fd-session=${sessionSecret}`,
        'Content-Type': 'application/json',
      },
      JSON.stringify({ url: `http://127.0.0.1:${targetPort}/pic.png` }),
    );
    expect(picRes.status).toBe(200);
    expect(JSON.parse(picRes.body.toString('utf8'))).toEqual({
      ok: true,
      result: { loaded: false },
    });

    await hostedServer.close();
    running = undefined;

    const homeDataDir = join(rootDir, 'home-data');
    running = await startServer({
      dataDir: homeDataDir,
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });
    await running.deck.savePluginConfig('netprobe', { on: true, config: {} });
    await expect(
      running.deck.act('netprobe/reach', { url: `http://127.0.0.1:${targetPort}/secret` }, 'dashboard'),
    ).resolves.toEqual({ text: 'home-network-data' });
    await expect(
      running.deck.act('netprobe/reach', { url: `http://127.0.0.1:${targetPort}/redirect` }, 'dashboard'),
    ).resolves.toEqual({ text: 'home-network-data' });
    await expect(
      running.deck.act('netprobe/picture', { url: `http://127.0.0.1:${targetPort}/pic.png` }, 'dashboard'),
    ).resolves.toEqual({ loaded: true });
  });

  it('does not create or load plugins from the data folder in a hosted home, and loads them without hosted', async () => {
    const freshDataDir = join(rootDir, 'fresh-hosted-data');
    const freshHosted = await startHosted({ dataDir: freshDataDir });
    expect(existsSync(join(freshDataDir, 'plugins'))).toBe(false);
    await freshHosted.close();
    running = undefined;

    mkdirSync(join(dataDir, 'plugins', 'customuser'), { recursive: true });
    writeFileSync(join(dataDir, 'plugins', 'customuser', 'index.ts'), userPluginSource);

    const hostedServer = await startHosted();
    expect(hostedServer.deck.catalogue().map((entry) => entry.id)).not.toContain('customuser');
    await hostedServer.deck.reloadPlugins();
    expect(hostedServer.deck.catalogue().map((entry) => entry.id)).not.toContain('customuser');
    await hostedServer.close();
    running = undefined;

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
    expect(running.deck.catalogue().map((entry) => entry.id)).toContain('customuser');
  });

  it('keeps announcing off in a hosted home even when discovery is true', async () => {
    const server = await startHosted({ discovery: true });
    expect(server.announcing).toBe('off');
  });

  it('sends Strict-Transport-Security on every hosted dashboard response and omits it without --hosted', async () => {
    const expectedHsts = 'max-age=31536000; includeSubDomains';
    writeFileSync(join(dashboardDir, 'app.css'), 'body { background: #000; }');

    const server = await startHosted();
    const signInRes = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    expect(signInRes.status).toBe(302);
    expect(signInRes.headers['strict-transport-security']).toBe(expectedHsts);

    const signInCookie = setCookiesOf(signInRes.headers)
      .map(parseCookieLine)
      .find((entry) => entry.name === '__Host-fd-signin');
    if (!signInCookie) throw new Error('Expected sign-in cookie');

    const refusedTicketRes = await sendHttp(server.apiPort, 'GET', '/auth/ticket?t=invalid', {
      Host: homeHost,
    });
    expect(refusedTicketRes.status).toBe(403);
    expect(refusedTicketRes.headers['strict-transport-security']).toBe(expectedHsts);

    const validTicket = makeTicket(signInCookie.value);
    const acceptedTicketRes = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(validTicket)}`,
      {
        Host: homeHost,
        Cookie: `__Host-fd-signin=${signInCookie.value}`,
      },
    );
    expect(acceptedTicketRes.status).toBe(200);
    expect(acceptedTicketRes.headers['strict-transport-security']).toBe(expectedHsts);

    const auth404Res = await sendHttp(server.apiPort, 'GET', '/auth/unknown', { Host: homeHost });
    expect(auth404Res.status).toBe(404);
    expect(auth404Res.headers['strict-transport-security']).toBe(expectedHsts);

    const statusRes = await sendHttp(server.apiPort, 'GET', '/api/auth/status', { Host: homeHost });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers['strict-transport-security']).toBe(expectedHsts);

    const api404Res = await sendHttp(server.apiPort, 'GET', '/api/does-not-exist', { Host: homeHost });
    expect(api404Res.status).toBe(404);
    expect(api404Res.headers['strict-transport-security']).toBe(expectedHsts);

    const static404Res = await sendHttp(server.apiPort, 'GET', '/missing.css', { Host: homeHost });
    expect(static404Res.status).toBe(404);
    expect(static404Res.headers['strict-transport-security']).toBe(expectedHsts);

    const staticCssRes = await sendHttp(server.apiPort, 'GET', '/app.css', { Host: homeHost });
    expect(staticCssRes.status).toBe(200);
    expect(staticCssRes.headers['strict-transport-security']).toBe(expectedHsts);

    const badHostRes = await sendHttp(server.apiPort, 'GET', '/api/auth/status', {
      Host: 'evil.example.com',
    });
    expect(badHostRes.status).toBe(403);
    expect(badHostRes.headers['strict-transport-security']).toBe(expectedHsts);

    const hostedWs = await openWs(server.apiPort, {
      Host: homeHost,
      Origin: homeOrigin,
      Cookie: `__Host-fd-session=${await signInWithTicket(server)}`,
    });
    if (!hostedWs.ok) throw new Error('Expected the hosted live socket to open');
    expect(hostedWs.hsts).toBe(expectedHsts);

    await server.close();
    running = undefined;

    running = await startServer({
      dataDir: join(rootDir, 'local-no-hsts'),
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });

    for (const path of ['/api/auth/status', '/app.css', '/missing.css', '/api/does-not-exist']) {
      const localRes = await sendHttp(running.apiPort, 'GET', path, { Host: '127.0.0.1' });
      expect(localRes.headers['strict-transport-security']).toBeUndefined();
    }

    const localHost = `127.0.0.1:${running.apiPort}`;
    const localWs = await openWs(running.apiPort, {
      Host: localHost,
      Origin: `http://${localHost}`,
      Cookie: `fd_session=${running.deck.access.createSession('Test browser')}`,
    });
    if (!localWs.ok) throw new Error('Expected the local live socket to open');
    expect(localWs.firstMessage.length).toBeGreaterThan(0);
    expect(localWs.hsts).toBeUndefined();
  });

  it('removes every wall, tells connected walls to forget their keys before answering, ends every session on POST /auth/leave, and keeps unhosted servers at 404', async () => {
    const unhostedDir = join(rootDir, 'unhosted-leave');
    const unhosted = await startServer({
      dataDir: unhostedDir,
      pluginsDir,
      dashboardDir,
      apiPort: 0,
      apiHost: '127.0.0.1',
      wallPort: 0,
      wallHost: '127.0.0.1',
      passwordCost: 1024,
    });
    try {
      const unhostedWord = sealLeave(
        {
          v: 1,
          kind: 'leave',
          home: '127.0.0.1',
          id: randomBytes(16).toString('base64url'),
          at: Date.now(),
        },
        keyPair.privateKey,
      );
      const unhostedRes = await sendHttp(
        unhosted.apiPort,
        'POST',
        '/auth/leave',
        { Host: '127.0.0.1', 'Content-Type': 'text/plain' },
        unhostedWord,
      );
      expect(unhostedRes.status).toBe(404);
      expect(unhostedRes.body.toString('utf8')).toBe('404 Not Found');
      expect(unhostedRes.headers['strict-transport-security']).toBeUndefined();
    } finally {
      await unhosted.close();
    }

    const issueSpy = vi.spyOn(NumberBook.prototype, 'issue');
    onTestFinished(() => issueSpy.mockRestore());

    const server = await startHosted();
    const sessionOne = await signInWithTicket(server);
    const sessionTwo = await signInWithTicket(server);
    expect(server.deck.access.sessions).toHaveLength(2);

    const caps = 'rle,state,btn,hmac,card,fade';
    const pairAndConnect = async (id: string, wallName: string) => {
      const waiting = new SimWall(server.wallPort, id, '0.6.0');
      waiting.host = homeHost;
      waiting.single = true;
      const waitingFeed = await waiting.open(caps);
      await waitingFeed.until(() => waitingFeed.of('F').length + waitingFeed.of('R').length >= 1);
      const number = issueSpy.mock.results.map((entry) => String(entry.value)).at(-1) ?? '';
      expect(number).toMatch(/^\d{6}$/);
      expect(server.deck.pairWall(number, wallName, false)).toEqual({ state: 'sent', id });
      await waitingFeed.until(() => waitingFeed.ended);
      const key = waitingFeed.of('K')[0];
      expect(key).toHaveLength(32);

      const connected = new SimWall(server.wallPort, id, '0.6.0');
      connected.host = homeHost;
      connected.single = true;
      connected.key = key;
      let connectedLink: PictureLink | undefined;
      const realConnect = server.deck.hub.connect.bind(server.deck.hub);
      const connectSpy = vi.spyOn(server.deck.hub, 'connect').mockImplementation((...args) => {
        const created = realConnect(...args);
        connectedLink = created;
        return created;
      });
      let signedFeed: Awaited<ReturnType<SimWall['open']>>;
      try {
        signedFeed = await connected.open(caps);
      } finally {
        connectSpy.mockRestore();
      }
      await signedFeed.until(() => signedFeed.heard.length > 0);
      expect(signedFeed.heard[0]?.body.equals(connected.proof ?? Buffer.alloc(0))).toBe(true);
      return { wall: connected, feed: signedFeed, link: connectedLink };
    };

    const idConnected = '0a1b2c';
    const idOffline = '0d1e2f';
    const first = await pairAndConnect(idConnected, 'Living Room');
    const second = await pairAndConnect(idOffline, 'Bedroom');
    onTestFinished(() => {
      first.wall.drop();
      second.wall.drop();
    });
    await second.feed.close();
    await vi.waitUntil(
      () => server.deck.hub.list().find((entry) => entry.id === idOffline)?.connected === false,
    );

    expect(server.deck.access.walls.map((entry) => entry.id)).toEqual([idConnected, idOffline]);
    expect(server.deck.vault.wallKey(idConnected)).toMatch(/^[0-9a-f]{64}$/);
    expect(server.deck.vault.wallKey(idOffline)).toMatch(/^[0-9a-f]{64}$/);

    const validLeaveWord = sealLeave(
      {
        v: 1,
        kind: 'leave',
        home: homeHost,
        id: randomBytes(16).toString('base64url'),
        at: currentNow,
      },
      keyPair.privateKey,
    );

    const signInStart = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    const signInCookie =
      setCookiesOf(signInStart.headers)
        .map(parseCookieLine)
        .find((entry) => entry.name === '__Host-fd-signin')?.value ?? '';
    const leaveAtTicketRoute = await sendHttp(
      server.apiPort,
      'GET',
      `/auth/ticket?t=${encodeURIComponent(validLeaveWord)}`,
      { Host: homeHost, Cookie: `__Host-fd-signin=${signInCookie}` },
    );
    expect(leaveAtTicketRoute.status).toBe(403);

    const ticketAtLeaveRoute = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      makeTicket(signInCookie),
    );
    expect(ticketAtLeaveRoute.status).toBe(403);

    const otherKey = generateKeyPairSync('ed25519');
    const badSignatureLeave = sealLeave(
      {
        v: 1,
        kind: 'leave',
        home: homeHost,
        id: randomBytes(16).toString('base64url'),
        at: currentNow,
      },
      otherKey.privateKey,
    );
    const refusedRes = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      badSignatureLeave,
    );
    expect(refusedRes.status).toBe(403);
    expect(refusedRes.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');

    const wrongHostRes = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: 'other.example.com', 'Content-Type': 'text/plain' },
      validLeaveWord,
    );
    expect(wrongHostRes.status).toBe(403);

    const oversizeRes = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      'x'.repeat(2049),
    );
    expect(oversizeRes.status).toBe(413);

    const wrongTypeRes = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'application/json' },
      validLeaveWord,
    );
    expect(wrongTypeRes.status).toBe(400);

    expect(server.deck.access.walls).toHaveLength(2);
    expect(server.deck.access.sessions).toHaveLength(2);
    expect(server.deck.vault.wallKey(idConnected)).toBeDefined();
    expect(server.deck.vault.wallKey(idOffline)).toBeDefined();
    expect(first.feed.ended).toBe(false);

    const logsBefore = server.deck.logs().length;
    expect(first.link).toBeDefined();
    const realLinkFinish = first.link!.finish.bind(first.link!);
    let markPipeFinished!: () => void;
    const pipeFinished = new Promise<void>((resolvePipe) => {
      markPipeFinished = resolvePipe;
    });
    let releaseFinishGate!: () => void;
    const finishGate = new Promise<void>((resolveGate) => {
      releaseFinishGate = resolveGate;
    });
    const finishSpy = vi.spyOn(first.link!, 'finish').mockImplementation(async () => {
      await realLinkFinish();
      markPipeFinished();
      await finishGate;
    });
    onTestFinished(() => {
      releaseFinishGate();
      finishSpy.mockRestore();
    });

    let leaveAnswered = false;
    const pendingLeave = sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      validLeaveWord,
    ).then((res) => {
      leaveAnswered = true;
      return res;
    });

    await pipeFinished;
    await first.feed.until(() => first.feed.ended);
    expect(first.wall.unsealed(first.feed).at(-1)).toEqual({ kind: 'K', body: Buffer.alloc(0) });
    expect(first.feed.tags?.wrong).toBe(0);

    const probeWhileHeld = await sendHttp(server.apiPort, 'GET', '/api/state', {
      Host: homeHost,
      Cookie: `__Host-fd-session=${sessionOne}`,
    });
    expect(leaveAnswered).toBe(false);
    expect(probeWhileHeld.status).toBe(200);

    releaseFinishGate();
    const acceptedRes = await pendingLeave;
    expect(acceptedRes.status).toBe(200);
    expect(acceptedRes.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(JSON.parse(acceptedRes.body.toString('utf8'))).toEqual({ walls: 2 });

    const accessOnDisk = JSON.parse(readFileSync(join(dataDir, 'access.json'), 'utf8')) as {
      walls: unknown[];
      sessions: unknown[];
    };
    expect(accessOnDisk.walls).toEqual([]);
    expect(accessOnDisk.sessions).toEqual([]);
    expect(server.deck.access.walls).toEqual([]);
    expect(server.deck.access.sessions).toEqual([]);

    const secretsOnDisk = JSON.parse(readFileSync(join(dataDir, 'secrets.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(secretsOnDisk['@walls']).toBeUndefined();
    expect(server.deck.vault.wallKey(idConnected)).toBeUndefined();
    expect(server.deck.vault.wallKey(idOffline)).toBeUndefined();

    for (const session of [sessionOne, sessionTwo]) {
      const checkRes = await sendHttp(server.apiPort, 'GET', '/api/state', {
        Host: homeHost,
        Cookie: `__Host-fd-session=${session}`,
      });
      expect(checkRes.status).toBe(401);
    }

    expect((await rawGet(server.wallPort, `/challenge?id=${idConnected}`, [], homeHost)).status).toBe(404);
    expect((await rawGet(server.wallPort, `/challenge?id=${idOffline}`, [], homeHost)).status).toBe(404);

    const replayRes = await sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      validLeaveWord,
    );
    expect(replayRes.status).toBe(403);

    const newLogs = server.deck.logs().slice(logsBefore);
    expect(newLogs).toHaveLength(1);
    const logsText = JSON.stringify(server.deck.logs());
    expect(logsText).not.toContain(validLeaveWord);
    expect(logsText).not.toContain(validLeaveWord.split('.')[0] ?? '');
  });

  it('bounds POST /auth/leave at lastWordMs when a connected wall never reads', async () => {
    const issueSpy = vi.spyOn(NumberBook.prototype, 'issue');
    onTestFinished(() => issueSpy.mockRestore());

    const server = await startHosted();
    const caps = 'state,btn,hmac';
    const idStuck = '0a1b2c';

    const waiting = new SimWall(server.wallPort, idStuck, '0.6.0');
    waiting.host = homeHost;
    waiting.single = true;
    const waitingFeed = await waiting.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = issueSpy.mock.results.map((entry) => String(entry.value)).at(-1) ?? '';
    expect(server.deck.pairWall(number, 'Stuck Wall', false)).toEqual({ state: 'sent', id: idStuck });
    await waitingFeed.until(() => waitingFeed.ended);
    const key = waitingFeed.of('K')[0];
    expect(key).toHaveLength(32);

    let servedSocket: Socket | undefined;
    server.wallServer.once('upgrade', (req) => {
      servedSocket = req.socket;
    });
    let stuckLink: PictureLink | undefined;
    const realConnect = server.deck.hub.connect.bind(server.deck.hub);
    const connectSpy = vi.spyOn(server.deck.hub, 'connect').mockImplementation((...args) => {
      const created = realConnect(...args);
      stuckLink = created;
      return created;
    });
    const stuckWall = new SimWall(server.wallPort, idStuck, '0.6.0');
    stuckWall.host = homeHost;
    stuckWall.single = true;
    stuckWall.key = key;
    let signedFeed: Awaited<ReturnType<SimWall['open']>>;
    try {
      signedFeed = await stuckWall.open(caps);
    } finally {
      connectSpy.mockRestore();
    }
    onTestFinished(() => stuckWall.drop());
    await signedFeed.until(() => signedFeed.heard.length > 0);
    expect(servedSocket).toBeDefined();
    expect(stuckLink).toBeDefined();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const resume = stuckWall.pause();
    onTestFinished(() => resume());
    while (!servedSocket!.writableNeedDrain) {
      server.deck.hub.show(randomBytes(pictureBytes));
      await vi.advanceTimersByTimeAsync(80);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    expect(servedSocket?.writableNeedDrain).toBe(true);

    const realLinkFinish = stuckLink!.finish.bind(stuckLink!);
    let notifyFinishEntered!: () => void;
    const finishEntered = new Promise<void>((resolveFinish) => {
      notifyFinishEntered = resolveFinish;
    });
    const finishSpy = vi.spyOn(stuckLink!, 'finish').mockImplementation(() => {
      notifyFinishEntered();
      return realLinkFinish();
    });
    onTestFinished(() => finishSpy.mockRestore());

    const validLeaveWord = sealLeave(
      {
        v: 1,
        kind: 'leave',
        home: homeHost,
        id: randomBytes(16).toString('base64url'),
        at: currentNow,
      },
      keyPair.privateKey,
    );

    let leaveAnswered = false;
    const pendingLeave = sendHttp(
      server.apiPort,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      validLeaveWord,
    ).then((res) => {
      leaveAnswered = true;
      return res;
    });

    await finishEntered;
    await vi.advanceTimersByTimeAsync(lastWordMs - 1);
    const probeBeforeDeadline = await sendHttp(server.apiPort, 'GET', '/auth/sign-in', { Host: homeHost });
    expect(probeBeforeDeadline.status).toBe(302);
    expect(leaveAnswered).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const leaveRes = await pendingLeave;
    expect(leaveAnswered).toBe(true);
    expect(leaveRes.status).toBe(200);
    expect(JSON.parse(leaveRes.body.toString('utf8'))).toEqual({ walls: 1 });
    expect(server.deck.access.walls).toEqual([]);
    expect(server.deck.vault.wallKey(idStuck)).toBeUndefined();
  });
});

describe('hosted Unix domain socket transport', () => {
  const sendUnixHttp = (
    socketPath: string,
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string | Buffer,
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> =>
    new Promise((resolveReq, rejectReq) => {
      const req = httpRequest({ socketPath, method, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      });
      req.on('error', rejectReq);
      if (body !== undefined) req.write(body);
      req.end();
    });

  it('serves wall, dashboard, WebSocket, and leave over mode-0660 Unix sockets, replaces stale sockets, refuses non-sockets, and unlinks on close', async () => {
    const sockDir = mkdtempSync('/tmp/fds-');
    onTestFinished(() => rmSync(sockDir, { recursive: true, force: true }));
    const wallSocket = join(sockDir, 'wall.sock');
    const apiSocket = join(sockDir, 'dashboard.sock');

    const staleChild = spawn(
      process.execPath,
      [
        '-e',
        "const net=require('node:net');const s=net.createServer();s.listen(process.argv[1],()=>process.stdout.write('READY\\n'));setInterval(()=>undefined,60000);",
        wallSocket,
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
    expect(statSync(wallSocket).isSocket()).toBe(true);

    const server = await startServer({
      dataDir,
      pluginsDir,
      dashboardDir,
      wallSocket,
      apiSocket,
      hosted: hostedOptions,
      discovery: false,
      now: () => 1_700_000_000_000,
    });
    expect(server.wallPort).toBe(0);
    expect(server.apiPort).toBe(0);
    expect(server.wallSocket).toBe(wallSocket);
    expect(server.apiSocket).toBe(apiSocket);
    expect(statSync(wallSocket).mode & 0o777).toBe(0o660);
    expect(statSync(apiSocket).mode & 0o777).toBe(0o660);

    const health = await sendUnixHttp(wallSocket, 'GET', '/healthz', { Host: homeHost });
    expect(health.status).toBe(200);
    expect(health.body.toString('utf8')).toBe('ok');

    const challenge = await sendUnixHttp(wallSocket, 'GET', '/challenge?id=aabbcc', { Host: homeHost });
    expect(challenge.status).toBe(404);

    const wallKeyHex = newWallKey();
    server.deck.access.recordWall('112233', 'Unix Wall');
    server.deck.vault.setWallKey('112233', wallKeyHex);
    const signedChallenge = await sendUnixHttp(wallSocket, 'GET', '/challenge?id=112233', { Host: homeHost });
    expect(signedChallenge.status).toBe(200);
    const nonce = signedChallenge.body.toString('utf8');
    const signedAtTarget = signTarget(
      Buffer.from(wallKeyHex, 'hex'),
      `/wall?id=112233&n=${nonce}&wn=0123456789abcdef&at=:undefined`,
    );
    const enterSpy = vi.spyOn(server.deck.hub, 'enter');
    try {
      const atRes = await sendUnixHttp(wallSocket, 'GET', signedAtTarget, { Host: homeHost });
      expect(enterSpy).toHaveBeenCalledTimes(1);
      expect(enterSpy.mock.results[0]?.value).toBeDefined();
      expect(atRes.status).toBe(401);
      expect(atRes.body.toString('utf8')).toBe('unauthorized');
    } finally {
      enterSpy.mockRestore();
    }

    const upgradeHead = await new Promise<string>((resolveHead, rejectHead) => {
      const sock = tcpConnect({ path: wallSocket });
      const parts: Buffer[] = [];
      const timer = setTimeout(() => {
        sock.destroy();
        rejectHead(new Error('Timed out waiting for 101 over Unix socket'));
      }, 5_000);
      sock.once('connect', () => {
        sock.write(
          `GET /wall?id=aabbcc&v=0.6.0&caps=rle,state,hmac HTTP/1.1\r\nHost: ${homeHost}\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\n\r\n`,
        );
      });
      sock.on('data', (chunk: Buffer) => {
        parts.push(Buffer.from(chunk));
        const text = Buffer.concat(parts).toString('utf8');
        const split = text.indexOf('\r\n\r\n');
        if (split >= 0) {
          clearTimeout(timer);
          sock.destroy();
          resolveHead(text.slice(0, split));
        }
      });
      sock.on('error', (cause) => {
        clearTimeout(timer);
        rejectHead(cause);
      });
    });
    expect(upgradeHead).toContain('HTTP/1.1 101 Switching Protocols');
    expect(upgradeHead.toLowerCase()).toContain('upgrade: flightdeck-wall');

    const statusRes = await sendUnixHttp(apiSocket, 'GET', '/api/auth/status', { Host: homeHost });
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusRes.body.toString('utf8'))).toMatchObject({ hosted: true });

    const signInRes = await sendUnixHttp(apiSocket, 'GET', '/auth/sign-in', { Host: homeHost });
    expect(signInRes.status).toBe(302);
    const bindCookie = parseCookieLine(setCookiesOf(signInRes.headers)[0] ?? '');
    const ticket = makeTicket(bindCookie.value, {
      sub: 'acct-unix',
      at: 1_700_000_000_000,
    });
    const handoff = await sendUnixHttp(apiSocket, 'GET', `/auth/ticket?t=${encodeURIComponent(ticket)}`, {
      Host: homeHost,
      Cookie: `__Host-fd-signin=${bindCookie.value}`,
    });
    expect(handoff.status).toBe(200);
    const sessionCookie = setCookiesOf(handoff.headers)
      .map(parseCookieLine)
      .find((item) => item.name === '__Host-fd-session');
    if (!sessionCookie) throw new Error('Expected __Host-fd-session cookie');

    const ws = new WebSocket(`ws+unix://${apiSocket}:/api/live`, {
      headers: {
        Host: homeHost,
        Origin: homeOrigin,
        Cookie: `__Host-fd-session=${sessionCookie.value}`,
      },
    });
    const wsOpen = new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('WS over unix timed out')), 5_000);
      ws.once('open', () => {
        clearTimeout(timer);
        resolveOpen();
      });
      ws.once('error', (cause) => {
        clearTimeout(timer);
        rejectOpen(cause);
      });
    });
    await wsOpen;
    ws.close();
    await once(ws, 'close');

    const leaveWord = sealLeave(
      {
        v: 1,
        kind: 'leave',
        home: homeHost,
        id: randomBytes(16).toString('base64url'),
        at: 1_700_000_000_000,
      },
      keyPair.privateKey,
    );
    const leaveRes = await sendUnixHttp(
      apiSocket,
      'POST',
      '/auth/leave',
      { Host: homeHost, 'Content-Type': 'text/plain' },
      leaveWord,
    );
    expect(leaveRes.status).toBe(200);

    await server.close();
    expect(existsSync(wallSocket)).toBe(false);
    expect(existsSync(apiSocket)).toBe(false);
    expect(readdirSync(sockDir)).toEqual([]);

    const regularFile = join(sockDir, 'not-a-socket.txt');
    writeFileSync(regularFile, 'keep-me');
    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: regularFile,
        apiSocket,
        hosted: hostedOptions,
        discovery: false,
      }),
    ).rejects.toThrow(/not a Unix socket/i);
    expect(readFileSync(regularFile, 'utf8')).toBe('keep-me');
    expect(existsSync(apiSocket)).toBe(false);
  });

  it('rejects Unix sockets without --hosted, duplicate paths, >103-byte paths, and invalid CLI combinations', async () => {
    const sockDir = mkdtempSync('/tmp/fds-');
    onTestFinished(() => rmSync(sockDir, { recursive: true, force: true }));
    const sockA = join(sockDir, 'a.sock');
    const tooLong = `/${'a'.repeat(104)}.sock`;

    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: sockA,
        discovery: false,
      }),
    ).rejects.toThrow(/require --hosted/i);

    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: sockA,
        apiSocket: sockA,
        hosted: hostedOptions,
        discovery: false,
      }),
    ).rejects.toThrow(/different paths/i);

    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: tooLong,
        hosted: hostedOptions,
        discovery: false,
      }),
    ).rejects.toThrow(/103 bytes/i);

    expect(runCli(['start', '--data', dataDir, `--socket=${sockA}`]).stderr).toContain(
      '--socket and --wall-socket require --hosted.',
    );
    expect(
      runCli([
        'start',
        '--data',
        dataDir,
        '--hosted',
        `--origin=${homeOrigin}`,
        `--front-door=${frontDoorOrigin}`,
        `--ticket-key=${hostedOptions.ticketKey}`,
        `--socket=${sockA}`,
        '--port=8771',
      ]).stderr,
    ).toContain('--socket cannot be combined with --port or --host.');
    expect(
      runCli([
        'start',
        '--data',
        dataDir,
        '--hosted',
        `--origin=${homeOrigin}`,
        `--front-door=${frontDoorOrigin}`,
        `--ticket-key=${hostedOptions.ticketKey}`,
        `--wall-socket=${sockA}`,
        '--wall-host=127.0.0.1',
      ]).stderr,
    ).toContain('--wall-socket cannot be combined with --wall-port or --wall-host.');
    expect(runCli(['reset-password', '--data', dataDir, `--socket=${sockA}`]).stderr).toContain(
      '--socket and --wall-socket are only valid for start.',
    );
  });

  it('refuses live listeners, rejects canonical path aliases, and preserves a replacement socket bound during shutdown', async () => {
    const sockDir = mkdtempSync('/tmp/fds-own-');
    const aliasParent = mkdtempSync('/tmp/fds-alias-');
    onTestFinished(() => {
      rmSync(aliasParent, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    });

    const aliasDir = join(aliasParent, 'link');
    symlinkSync(sockDir, aliasDir);
    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: join(sockDir, 'same.sock'),
        apiSocket: join(aliasDir, 'same.sock'),
        hosted: hostedOptions,
        discovery: false,
      }),
    ).rejects.toThrow(/different paths/i);

    const liveSock = join(sockDir, 'live.sock');
    const liveServer = createNetServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('still-alive');
    });
    await new Promise<void>((resolveListen) => liveServer.listen(liveSock, resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!liveServer.listening) {
            resolveClose();
            return;
          }
          liveServer.close(() => resolveClose());
        }),
    );

    await expect(
      startServer({
        dataDir,
        pluginsDir,
        dashboardDir,
        wallSocket: liveSock,
        apiSocket: join(sockDir, 'unused-api.sock'),
        hosted: hostedOptions,
        discovery: false,
      }),
    ).rejects.toThrow(/already in use/i);
    expect(existsSync(join(sockDir, 'unused-api.sock'))).toBe(false);

    const stillAliveReply = await new Promise<string>((resolveReply, rejectReply) => {
      const client = tcpConnect({ path: liveSock });
      let text = '';
      client.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      client.on('end', () => resolveReply(text));
      client.on('error', rejectReply);
    });
    expect(stillAliveReply).toBe('still-alive');

    const wallSocket = join(sockDir, 'wall-rep.sock');
    const apiSocket = join(sockDir, 'api-rep.sock');
    const server1 = await startServer({
      dataDir,
      pluginsDir,
      dashboardDir,
      wallSocket,
      apiSocket,
      hosted: hostedOptions,
      discovery: false,
    });

    const realDeckStop = server1.deck.stop.bind(server1.deck);
    let notifyDeckStop!: () => void;
    const deckStopEntered = new Promise<void>((resolveEntered) => {
      notifyDeckStop = resolveEntered;
    });
    let releaseDeckStop!: () => void;
    const deckStopGate = new Promise<void>((resolveGate) => {
      releaseDeckStop = resolveGate;
    });
    const stopSpy = vi.spyOn(server1.deck, 'stop').mockImplementation(async () => {
      notifyDeckStop();
      await deckStopGate;
      await realDeckStop();
    });
    onTestFinished(() => {
      releaseDeckStop();
      stopSpy.mockRestore();
    });

    const apiClosed = once(server1.apiServer, 'close');
    const closePromise = server1.close();
    await deckStopEntered;
    await apiClosed;

    expect(existsSync(apiSocket)).toBe(true);
    unlinkSync(apiSocket);
    const replacement = createNetServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('replacement-ok');
    });
    await new Promise<void>((resolveListen) => replacement.listen(apiSocket, resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!replacement.listening) {
            resolveClose();
            return;
          }
          replacement.close(() => resolveClose());
        }),
    );

    releaseDeckStop();
    await closePromise;

    expect(statSync(apiSocket).isSocket()).toBe(true);
    const replacementReply = await new Promise<string>((resolveReply, rejectReply) => {
      const client = tcpConnect({ path: apiSocket });
      let text = '';
      client.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
      });
      client.on('end', () => resolveReply(text));
      client.on('error', rejectReply);
    });
    expect(replacementReply).toBe('replacement-ok');
  });

  it('refuses to unlink a socket replaced during the startup probe or replaced before server.close()', async () => {
    const sockDir = mkdtempSync('/tmp/fds-race-');
    onTestFinished(() => rmSync(sockDir, { recursive: true, force: true }));

    const createStale = async (socketPath: string): Promise<void> => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          "const net=require('node:net');const s=net.createServer();s.listen(process.argv[1],()=>process.stdout.write('READY\\n'));setInterval(()=>undefined,60000);",
          socketPath,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const exited = new Promise<void>((resolveDone) => {
        child.once('close', () => resolveDone());
        child.once('error', () => resolveDone());
      });
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('stale socket child timed out')), 5_000);
          child.stdout.on('data', () => {
            clearTimeout(timer);
            resolveReady();
          });
          child.once('error', (cause) => {
            clearTimeout(timer);
            rejectReady(cause);
          });
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        await exited;
      }
    };

    const readSocketReply = (socketPath: string): Promise<string> =>
      new Promise((resolveReply, rejectReply) => {
        const client = tcpConnect({ path: socketPath });
        let text = '';
        client.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8');
        });
        client.on('end', () => resolveReply(text));
        client.on('error', rejectReply);
      });

    const probeRaceSock = join(sockDir, 'probe-race.sock');
    await createStale(probeRaceSock);
    const probeReplacement = createNetServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('probe-replacement-alive');
    });
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!probeReplacement.listening) {
            resolveClose();
            return;
          }
          probeReplacement.close(() => resolveClose());
        }),
    );

    await expect(
      removeStaleUnixSocket(probeRaceSock, async () => {
        unlinkSync(probeRaceSock);
        await new Promise<void>((resolveListen) => probeReplacement.listen(probeRaceSock, resolveListen));
        return false;
      }),
    ).rejects.toThrow(/changed while probing/i);
    expect(statSync(probeRaceSock).isSocket()).toBe(true);
    expect(await readSocketReply(probeRaceSock)).toBe('probe-replacement-alive');

    const wallSocket = join(sockDir, 'wall-bc.sock');
    const apiSocket = join(sockDir, 'api-bc.sock');
    const server = await startServer({
      dataDir,
      pluginsDir,
      dashboardDir,
      wallSocket,
      apiSocket,
      hosted: hostedOptions,
      discovery: false,
    });

    unlinkSync(apiSocket);
    const beforeCloseReplacement = createNetServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('replacement-before-close');
    });
    await new Promise<void>((resolveListen) => beforeCloseReplacement.listen(apiSocket, resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          if (!beforeCloseReplacement.listening) {
            resolveClose();
            return;
          }
          beforeCloseReplacement.close(() => resolveClose());
        }),
    );

    await server.close();

    expect(existsSync(wallSocket)).toBe(false);
    expect(statSync(apiSocket).isSocket()).toBe(true);
    expect(await readSocketReply(apiSocket)).toBe('replacement-before-close');
  });

  it('refuses to unlink a replacement socket that reuses the same device and inode with a different birth time', async () => {
    const makeSocketStat = (birthtimeNs: bigint) =>
      ({
        isSocket: () => true,
        dev: 1n,
        ino: 42n,
        birthtimeNs,
      }) as unknown as ReturnType<UnixSocketFs['lstatSync']>;

    const targetPath = '/tmp/fake-reuse/wall.sock';
    const linkedPins: string[] = [];
    const probeUnlinked: string[] = [];
    let currentBirth = 100n;
    const probeFs: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === targetPath) {
          return makeSocketStat(currentBirth);
        }
        return makeSocketStat(100n);
      }) as UnixSocketFs['lstatSync'],
      linkSync: (_existingPath, newPath) => {
        linkedPins.push(String(newPath));
      },
      unlinkSync: (path) => {
        probeUnlinked.push(String(path));
      },
    };

    await expect(
      removeStaleUnixSocket(
        targetPath,
        async () => {
          currentBirth = 200n;
          return false;
        },
        probeFs,
      ),
    ).rejects.toThrow(/changed while probing/i);
    expect(linkedPins).toHaveLength(1);
    expect(probeUnlinked).toEqual(linkedPins);

    const ownedPath = '/tmp/fake-reuse/api.sock';
    const ownedPin = '/tmp/fake-reuse/.p-12345678';
    const ownedUnlinked: string[] = [];
    const ownedFs: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === ownedPath) {
          return makeSocketStat(200n);
        }
        return makeSocketStat(100n);
      }) as UnixSocketFs['lstatSync'],
      linkSync: () => {
        throw new Error('unexpected linkSync');
      },
      unlinkSync: (path) => {
        ownedUnlinked.push(String(path));
      },
    };

    unlinkOwnedUnixSocket(
      {
        path: ownedPath,
        pinPath: ownedPin,
        dev: 1n,
        ino: 42n,
        birthtimeNs: 100n,
      },
      ownedFs,
    );
    expect(ownedUnlinked).toEqual([ownedPin]);
  });

  it('reclaims stale pin files after repeated abrupt exits and keeps live pins until clean shutdown', async () => {
    const sockDir = mkdtempSync('/tmp/fds-crash-');
    onTestFinished(() => rmSync(sockDir, { recursive: true, force: true }));
    const wallSocket = join(sockDir, 'wall.sock');
    const apiSocket = join(sockDir, 'dashboard.sock');
    const unixSocketUrl = pathToFileURL(
      resolve(process.cwd(), 'packages', 'server', 'src', 'unix-socket.ts'),
    ).href;
    const crashScript = [
      "import { createServer } from 'node:http';",
      `import { listenOwnedUnixSocket } from ${JSON.stringify(unixSocketUrl)};`,
      'const close = (srv) => new Promise((done) => (srv.listening ? srv.close(() => done()) : done()));',
      'const wall = createServer();',
      'const api = createServer();',
      'await listenOwnedUnixSocket(wall, process.argv[1], close);',
      'await listenOwnedUnixSocket(api, process.argv[2], close);',
      "process.stdout.write('READY\\n');",
      'setInterval(() => undefined, 60000);',
    ].join('\n');

    const previousCrashPins: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', crashScript, wallSocket, apiSocket],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const settled = new Promise<void>((resolveDone) => {
        child.once('close', () => resolveDone());
        child.once('error', () => resolveDone());
      });
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('crash fixture child timed out')), 5_000);
          child.stdout.on('data', () => {
            clearTimeout(timer);
            resolveReady();
          });
          child.once('error', (cause) => {
            clearTimeout(timer);
            rejectReady(cause);
          });
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        await settled;
      }
      const crashPins = readdirSync(sockDir).filter((entry) => entry.startsWith('.p-'));
      expect(crashPins).toHaveLength(2);
      if (attempt > 0) {
        for (const oldPin of previousCrashPins) {
          expect(crashPins).not.toContain(oldPin);
        }
      }
      previousCrashPins.length = 0;
      previousCrashPins.push(...crashPins);
    }

    const beforeRestartPins = readdirSync(sockDir).filter((entry) => entry.startsWith('.p-'));
    expect(beforeRestartPins).toHaveLength(2);

    const server = await startServer({
      dataDir,
      pluginsDir,
      dashboardDir,
      wallSocket,
      apiSocket,
      hosted: hostedOptions,
      discovery: false,
    });
    try {
      const runningEntries = readdirSync(sockDir).sort();
      const runningPins = runningEntries.filter((entry) => entry.startsWith('.p-'));
      expect(runningEntries).toContain('wall.sock');
      expect(runningEntries).toContain('dashboard.sock');
      expect(runningPins).toHaveLength(2);
      for (const oldPin of beforeRestartPins) {
        expect(runningPins).not.toContain(oldPin);
      }
    } finally {
      await server.close();
    }

    expect(readdirSync(sockDir)).toEqual([]);
  });

  it('refuses to unlink a temporary probe pin replaced before verification or during the asynchronous probe', async () => {
    const makeSocketStat = (ino: bigint, birthtimeNs: bigint) =>
      ({
        isSocket: () => true,
        dev: 1n,
        ino,
        birthtimeNs,
      }) as unknown as ReturnType<UnixSocketFs['lstatSync']>;

    const targetPath = '/tmp/fake-pin-replace/wall.sock';
    const linkedPinsCase1: string[] = [];
    const unlinkedCase1: string[] = [];
    let pinStatCase1 = makeSocketStat(42n, 100n);
    const fsCase1: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === targetPath) {
          return makeSocketStat(42n, 100n);
        }
        return pinStatCase1;
      }) as UnixSocketFs['lstatSync'],
      linkSync: (_existingPath, newPath) => {
        linkedPinsCase1.push(String(newPath));
      },
      unlinkSync: (path) => {
        unlinkedCase1.push(String(path));
      },
    };

    const result1 = await removeStaleUnixSocket(
      targetPath,
      async () => {
        pinStatCase1 = makeSocketStat(99n, 300n);
        return false;
      },
      fsCase1,
    );
    expect(result1).toBe('removed');
    expect(linkedPinsCase1).toHaveLength(1);
    expect(unlinkedCase1).toEqual([targetPath]);

    const linkedPinsCase2: string[] = [];
    const unlinkedCase2: string[] = [];
    let pinStatCase2 = makeSocketStat(42n, 100n);
    const fsCase2: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === targetPath) {
          return makeSocketStat(42n, 100n);
        }
        return pinStatCase2;
      }) as UnixSocketFs['lstatSync'],
      linkSync: (_existingPath, newPath) => {
        linkedPinsCase2.push(String(newPath));
      },
      unlinkSync: (path) => {
        unlinkedCase2.push(String(path));
      },
    };

    await expect(
      removeStaleUnixSocket(
        targetPath,
        async () => {
          pinStatCase2 = makeSocketStat(42n, 300n);
          return true;
        },
        fsCase2,
      ),
    ).rejects.toThrow(/already in use/i);
    expect(linkedPinsCase2).toHaveLength(1);
    expect(unlinkedCase2).toEqual([]);

    const linkedPinsCase3: string[] = [];
    const unlinkedCase3: string[] = [];
    const fsCase3: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === targetPath) {
          return makeSocketStat(42n, 100n);
        }
        return makeSocketStat(99n, 300n);
      }) as UnixSocketFs['lstatSync'],
      linkSync: (_existingPath, newPath) => {
        linkedPinsCase3.push(String(newPath));
      },
      unlinkSync: (path) => {
        unlinkedCase3.push(String(path));
      },
    };
    await expect(
      removeStaleUnixSocket(
        targetPath,
        async () => {
          throw new Error('unexpected probe');
        },
        fsCase3,
      ),
    ).rejects.toThrow(/changed while probing/i);
    expect(linkedPinsCase3).toHaveLength(1);
    expect(unlinkedCase3).toEqual([]);

    const linkedPinsCase4: string[] = [];
    const unlinkedCase4: string[] = [];
    const fsCase4: UnixSocketFs = {
      lstatSync: ((path: string) => {
        if (path === targetPath) {
          return makeSocketStat(42n, 100n);
        }
        return {
          isSocket: () => false,
          dev: 1n,
          ino: 42n,
          birthtimeNs: 100n,
        } as unknown as ReturnType<UnixSocketFs['lstatSync']>;
      }) as UnixSocketFs['lstatSync'],
      linkSync: (_existingPath, newPath) => {
        linkedPinsCase4.push(String(newPath));
      },
      unlinkSync: (path) => {
        unlinkedCase4.push(String(path));
      },
    };
    await expect(
      removeStaleUnixSocket(
        targetPath,
        async () => {
          throw new Error('unexpected probe');
        },
        fsCase4,
      ),
    ).rejects.toThrow(/changed while probing/i);
    expect(linkedPinsCase4).toHaveLength(1);
    expect(unlinkedCase4).toEqual([]);
  });
});
