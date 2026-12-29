import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { type AddressInfo, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Access } from '../src/access.ts';
import { FirmwareStore } from '../src/firmware.ts';
import { WallHub } from '../src/hub.ts';
import { NumberBook } from '../src/numbers.ts';
import { Vault } from '../src/vault.ts';
import { createWallServer } from '../src/wall-server.ts';
import { CrashDisk } from './support/crash-disk.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const configuredName = 'k7m2q9xw4d.example.com';

function splitShellWords(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? '';
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"' && index + 1 < command.length) {
        index += 1;
        current += command[index] ?? '';
      } else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (quote !== undefined) throw new Error('Unclosed quote in Dockerfile HEALTHCHECK.');
  if (current.length > 0) words.push(current);
  return words;
}

function readHealthcheckFromDockerfile(): { readonly args: string[]; readonly runtimeStage: string } {
  const raw = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8');
  const runtimeIndex = raw.indexOf('AS runtime');
  const runtimeStage = runtimeIndex >= 0 ? raw.slice(runtimeIndex) : raw;
  const unfolded = raw.replace(/\\\r?\n\s*/g, ' ');
  const match = /^HEALTHCHECK\b.*?\bCMD\s+(.+)$/m.exec(unfolded);
  const command = match?.[1]?.trim();
  if (!command) throw new Error('No HEALTHCHECK CMD found in Dockerfile.');
  const tokens = command.startsWith('[') ? (JSON.parse(command) as string[]) : splitShellWords(command);
  if (tokens[0] !== 'node' || tokens.length < 2) {
    throw new Error(`Expected HEALTHCHECK CMD to invoke node, got: ${command}`);
  }
  return { args: tokens.slice(1), runtimeStage };
}

function runHealthcheck(extraEnv: Readonly<Record<string, string>>): Promise<number | null> {
  const { args } = readHealthcheckFromDockerfile();
  const baseEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('FLIGHTDECK_')) baseEnv[key] = value;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...baseEnv, ...extraEnv },
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code));
  });
}

describe('the Dockerfile HEALTHCHECK command', () => {
  let folder: string;
  let closers: (() => Promise<void>)[];

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'flightdeck-healthcheck-'));
    closers = [];
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    rmSync(folder, { recursive: true, force: true });
  });

  async function startWall(options: {
    readonly pairByNumber: boolean;
    readonly allowedHosts?: readonly string[];
  }): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
    const disk = new CrashDisk();
    const access = new Access({ file: '/data/access.json', codeFile: '/data/code.txt', disk });
    const vault = new Vault({ settings: '/data/settings.json', secrets: '/data/secrets.json' }, disk);
    const firmware = new FirmwareStore(folder);
    const hub = new WallHub({
      access,
      timezone: () => 'America/Chicago',
      firmware: () => firmware.current(),
      keys: {
        get: (wall) => vault.wallKey(wall),
        set: (wall, key) => vault.setWallKey(wall, key),
        waiting: (wall) => vault.waitingWallKey(wall),
        hold: (wall, key) => vault.setWallKey(wall, key, true),
      },
      pairByNumber: options.pairByNumber,
      ...(options.pairByNumber ? { numbers: new NumberBook({ now: Date.now }) } : {}),
    });
    hub.start();
    const server: Server = createWallServer({
      hub,
      firmware,
      ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      hub.stop();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    };
    closers.push(close);
    return { port, close };
  }

  it('copies any script it runs into the runtime stage of the image', () => {
    const { args, runtimeStage } = readHealthcheckFromDockerfile();
    if (args.includes('-e') || args.includes('--eval')) return;
    const script = args.find((arg) => !arg.startsWith('-'));
    expect(script).toBeDefined();
    expect(runtimeStage).toContain(`COPY ${script ?? ''}`);
  });

  it('exits 0 against a wall server without pair-by-number', async () => {
    const { port } = await startWall({ pairByNumber: false });
    expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: String(port) })).toBe(0);
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_ALLOW_HOSTS: 'other.example.com',
      }),
    ).toBe(0);
  });

  it('exits 0 against a wall server in pair-by-number mode with a configured name', async () => {
    const { port } = await startWall({
      pairByNumber: true,
      allowedHosts: ['127.0.0.1', configuredName],
    });
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_PAIR_BY_NUMBER: '1',
        FLIGHTDECK_ALLOW_HOSTS: `127.0.0.1, ${configuredName}`,
      }),
    ).toBe(0);
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_PAIR_BY_NUMBER: '1',
        FLIGHTDECK_ALLOW_HOSTS: `${configuredName}:443`,
      }),
    ).toBe(0);
    expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: String(port) })).toBe(1);
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_PAIR_BY_NUMBER: '1',
        FLIGHTDECK_ALLOW_HOSTS: 'other.example.com',
      }),
    ).toBe(1);
  });

  it('takes the name from the origin of a hosted home, whatever the other settings say', async () => {
    const { port } = await startWall({ pairByNumber: true, allowedHosts: [configuredName] });
    const hosted = { FLIGHTDECK_WALL_PORT: String(port), FLIGHTDECK_HOSTED: '1' };
    expect(await runHealthcheck({ ...hosted, FLIGHTDECK_ORIGIN: `https://${configuredName}` })).toBe(0);
    expect(
      await runHealthcheck({ ...hosted, FLIGHTDECK_ORIGIN: `HTTPS://${configuredName.toUpperCase()}` }),
    ).toBe(0);
    expect(
      await runHealthcheck({
        ...hosted,
        FLIGHTDECK_ORIGIN: `https://${configuredName}`,
        FLIGHTDECK_ALLOW_HOSTS: 'other.example.com',
      }),
    ).toBe(0);
    for (const origin of [
      '',
      'https://other.example.com',
      `http://${configuredName}`,
      configuredName,
      `https://${configuredName}:443`,
      `https://${configuredName}/`,
      `https://${configuredName}.`,
      ` https://${configuredName}`,
    ]) {
      expect(await runHealthcheck({ ...hosted, FLIGHTDECK_ORIGIN: origin }), origin).toBe(1);
    }
    expect(
      await runHealthcheck({
        ...hosted,
        FLIGHTDECK_PAIR_BY_NUMBER: '1',
        FLIGHTDECK_ALLOW_HOSTS: configuredName,
      }),
    ).toBe(1);
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_HOSTED: '0',
        FLIGHTDECK_ORIGIN: `https://${configuredName}`,
      }),
    ).toBe(1);
  });

  it('reads the wall port the way the server does', async () => {
    const { port } = await startWall({ pairByNumber: false });
    expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: `0${String(port)}` })).toBe(0);
    expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: ` ${String(port)} ` })).toBe(0);
    for (const bad of ['0', '', '65536', '-1', '87.5', 'wall']) {
      expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: bad })).toBe(1);
    }
  });

  it('exits 1 when the answer is cut off, has another status, or has another body', async () => {
    const answers = [
      'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\n',
      'HTTP/1.0 200 OK\r\nContent-Length: 10\r\n\r\nok',
      'HTTP/1.0 403 Forbidden\r\nContent-Length: 9\r\n\r\n',
      'HTTP/1.0 503 Service Unavailable\r\nContent-Length: 4\r\n\r\nbu',
      'HTTP/1.0 200 OK\r\nContent-Le',
      'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nno',
      'HTTP/1.0 503 Service Unavailable\r\nContent-Length: 2\r\n\r\nok',
    ];
    for (const answer of answers) {
      const server = createTcpServer((socket) => {
        socket.once('data', () => {
          socket.end(answer);
        });
        socket.on('error', () => undefined);
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as AddressInfo;
      const code = await runHealthcheck({ FLIGHTDECK_WALL_PORT: String(port) });
      await new Promise<void>((done) => server.close(() => done()));
      expect(code, answer).toBe(1);
    }
    const whole = createTcpServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok');
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((done) => whole.listen(0, '127.0.0.1', done));
    const { port } = whole.address() as AddressInfo;
    const code = await runHealthcheck({ FLIGHTDECK_WALL_PORT: String(port) });
    await new Promise<void>((done) => whole.close(() => done()));
    expect(code).toBe(0);
  });

  it('exits 1 when the wall server is down', async () => {
    const { port, close } = await startWall({
      pairByNumber: true,
      allowedHosts: [configuredName],
    });
    await close();
    expect(await runHealthcheck({ FLIGHTDECK_WALL_PORT: String(port) })).toBe(1);
    expect(
      await runHealthcheck({
        FLIGHTDECK_WALL_PORT: String(port),
        FLIGHTDECK_PAIR_BY_NUMBER: '1',
        FLIGHTDECK_ALLOW_HOSTS: configuredName,
      }),
    ).toBe(1);
  });
});
