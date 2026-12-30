#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Access } from './access.ts';
import { openDataFolder, realDisk } from './disk.ts';
import { type HostedOptions, startServer, validateHostedOptions } from './index.ts';
import { lockFolder } from './lock.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const defaultPluginsDir = join(repoRoot, 'plugins');
const defaultDashboardDir = join(repoRoot, 'packages', 'dashboard', 'dist');

const usage = `Usage: flightdeck [start|reset-password] [options]

Commands:
  start            Start the Flightdeck dashboard and wall servers (default)
  reset-password   Clear the password and active sessions so setup can run again

Options:
  --data <dir>         Data folder (default: ~/.flightdeck, env: FLIGHTDECK_DATA)
  --port <num>         Dashboard/API port (default: 8771, env: FLIGHTDECK_PORT)
  --host <addr>        Dashboard/API bind address (default: 0.0.0.0, env: FLIGHTDECK_HOST)
  --socket <path>      Dashboard/API Unix domain socket path (--hosted only)
  --wall-port <num>    Wall stream port (default: 8770, env: FLIGHTDECK_WALL_PORT)
  --wall-host <addr>   Wall stream bind address (default: 0.0.0.0, env: FLIGHTDECK_WALL_HOST)
  --wall-socket <path> Wall stream Unix domain socket path (--hosted only)
  --no-mdns            Do not announce the wall port on the network (env: FLIGHTDECK_MDNS=0)
  --allow-host <name>  Extra allowed Host header (repeatable, env: FLIGHTDECK_ALLOW_HOSTS)
  --dashboard <dir>    Built dashboard folder (env: FLIGHTDECK_DASHBOARD)
  --plugins <dir>      Built-in plugins folder (env: FLIGHTDECK_PLUGINS)
  --stream-only               Stream every page as pictures, even to walls that can draw some
                              pages themselves (env: FLIGHTDECK_STREAM_ONLY=1)
  --pair-by-number            For a server behind a TLS front end: a wall gets its key only
                              when you type the number on its panel, and nothing is trusted
                              by its address. Needs --allow-host
                              (env: FLIGHTDECK_PAIR_BY_NUMBER=1)
  --hosted                    Run as a hosted home behind a front door; pairs walls by number
                              (env: FLIGHTDECK_HOSTED=1)
  --origin <https://name>     Public origin of this hosted home (env: FLIGHTDECK_ORIGIN)
  --front-door <https://name> Public address of the front door (env: FLIGHTDECK_FRONT_DOOR)
  --ticket-key <text>         Public key for sign-in tickets (env: FLIGHTDECK_TICKET_KEY)
  --stop-with-stdin           Stop when standard input closes (the host uses it, so that a home never outlives its host)
  -h, --help                  Show this help
`;

function parsePort(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Invalid ${label}: "${raw}". Use a port between 0 and 65535.`);
  }
  return value;
}

function splitHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function formatUrlHost(host: string): string {
  if (host === '0.0.0.0' || host === '::') return 'localhost';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

const cliOptions = {
  data: { type: 'string' },
  port: { type: 'string' },
  host: { type: 'string' },
  socket: { type: 'string' },
  'wall-port': { type: 'string' },
  'wall-host': { type: 'string' },
  'wall-socket': { type: 'string' },
  'no-mdns': { type: 'boolean' },
  'allow-host': { type: 'string', multiple: true },
  dashboard: { type: 'string' },
  plugins: { type: 'string' },
  'stream-only': { type: 'boolean' },
  'pair-by-number': { type: 'boolean' },
  hosted: { type: 'boolean' },
  origin: { type: 'string' },
  'front-door': { type: 'string' },
  'ticket-key': { type: 'string' },
  'stop-with-stdin': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const joinedHostedFlags = new Set(['--origin', '--front-door', '--ticket-key']);
const knownLongFlags = new Set(Object.keys(cliOptions).map((name) => `--${name}`));

function isKnownCliFlag(arg: string): boolean {
  if (arg === '--' || arg === '-h') return true;
  const eq = arg.indexOf('=');
  const head = eq >= 0 ? arg.slice(0, eq) : arg;
  return knownLongFlags.has(head);
}

function normalizeCliArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') {
      out.push(...argv.slice(index));
      break;
    }
    if (joinedHostedFlags.has(arg)) {
      const next = argv[index + 1];
      if (next !== undefined && !isKnownCliFlag(next)) {
        out.push(`${arg}=${next}`);
        index += 1;
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: normalizeCliArgs(process.argv.slice(2)),
    allowPositionals: true,
    options: cliOptions,
  });

  if (values.help) {
    process.stdout.write(usage);
    return;
  }

  const command = positionals[0] ?? 'start';
  const dataDir = resolve(values.data ?? process.env['FLIGHTDECK_DATA'] ?? join(homedir(), '.flightdeck'));

  if (command === 'reset-password') {
    if (values['stop-with-stdin'] === true) {
      throw new Error('--stop-with-stdin is only valid for start.');
    }
    if (values.socket !== undefined || values['wall-socket'] !== undefined) {
      throw new Error('--socket and --wall-socket are only valid for start.');
    }
    const folder = openDataFolder(dataDir);
    const unlock = lockFolder(folder.path, folder.lock);
    try {
      const access = new Access({ file: folder.access, codeFile: folder.setupCode, disk: realDisk });
      access.forgetPassword();
    } finally {
      unlock();
    }
    process.stdout.write(
      `Password and active sessions cleared in ${dataDir}.\nStart Flightdeck to get a new setup code.\n`,
    );
    return;
  }

  if (command !== 'start') {
    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }

  const apiPort = parsePort(values.port ?? process.env['FLIGHTDECK_PORT'] ?? '8771', 'dashboard port');
  const apiHost = values.host ?? process.env['FLIGHTDECK_HOST'] ?? '0.0.0.0';
  const wallPort = parsePort(
    values['wall-port'] ?? process.env['FLIGHTDECK_WALL_PORT'] ?? '8770',
    'wall port',
  );
  const wallHost = values['wall-host'] ?? process.env['FLIGHTDECK_WALL_HOST'] ?? '0.0.0.0';
  const allowedHosts = [
    ...splitHosts(process.env['FLIGHTDECK_ALLOW_HOSTS']),
    ...(values['allow-host'] ?? []),
  ];
  const discovery = values['no-mdns'] !== true && process.env['FLIGHTDECK_MDNS'] !== '0';
  const pluginsDir = resolve(values.plugins ?? process.env['FLIGHTDECK_PLUGINS'] ?? defaultPluginsDir);
  const dashboardCandidate = values.dashboard ?? process.env['FLIGHTDECK_DASHBOARD'] ?? defaultDashboardDir;
  const dashboardDir = existsSync(dashboardCandidate) ? resolve(dashboardCandidate) : undefined;

  const streamOnly = values['stream-only'] ?? process.env['FLIGHTDECK_STREAM_ONLY'] === '1';
  const pairByNumber = values['pair-by-number'] ?? process.env['FLIGHTDECK_PAIR_BY_NUMBER'] === '1';

  const envHosted = process.env['FLIGHTDECK_HOSTED'];
  if (envHosted !== undefined && envHosted !== '' && envHosted !== '0' && envHosted !== '1') {
    throw new Error(`Invalid FLIGHTDECK_HOSTED "${envHosted}". Use 1 to enable hosted mode.`);
  }
  const isHosted = values.hosted === true || envHosted === '1';
  const hasOrigin = values.origin !== undefined || (process.env['FLIGHTDECK_ORIGIN'] ?? '') !== '';
  const hasFrontDoor =
    values['front-door'] !== undefined || (process.env['FLIGHTDECK_FRONT_DOOR'] ?? '') !== '';
  const hasTicketKey =
    values['ticket-key'] !== undefined || (process.env['FLIGHTDECK_TICKET_KEY'] ?? '') !== '';

  const stopWithStdin = values['stop-with-stdin'] === true;
  const rawApiSocket = values.socket;
  const rawWallSocket = values['wall-socket'];

  if (rawApiSocket !== undefined && (values.port !== undefined || values.host !== undefined)) {
    throw new Error('--socket cannot be combined with --port or --host.');
  }
  if (
    rawWallSocket !== undefined &&
    (values['wall-port'] !== undefined || values['wall-host'] !== undefined)
  ) {
    throw new Error('--wall-socket cannot be combined with --wall-port or --wall-host.');
  }
  if (rawApiSocket !== undefined && rawApiSocket.trim().length === 0) {
    throw new Error('Invalid --socket path.');
  }
  if (rawWallSocket !== undefined && rawWallSocket.trim().length === 0) {
    throw new Error('Invalid --wall-socket path.');
  }

  let hosted: HostedOptions | undefined;
  if (!isHosted) {
    if (stopWithStdin) {
      throw new Error('--stop-with-stdin requires --hosted.');
    }
    if (rawApiSocket !== undefined || rawWallSocket !== undefined) {
      throw new Error('--socket and --wall-socket require --hosted.');
    }
    if (hasOrigin || hasFrontDoor || hasTicketKey) {
      throw new Error('--origin, --front-door, and --ticket-key require --hosted.');
    }
  } else {
    const origin = values.origin ?? process.env['FLIGHTDECK_ORIGIN'] ?? '';
    const frontDoor = values['front-door'] ?? process.env['FLIGHTDECK_FRONT_DOOR'] ?? '';
    const ticketKey = values['ticket-key'] ?? process.env['FLIGHTDECK_TICKET_KEY'] ?? '';
    if (origin.length === 0) {
      throw new Error('--hosted requires --origin <https://name> (or FLIGHTDECK_ORIGIN).');
    }
    if (frontDoor.length === 0) {
      throw new Error('--hosted requires --front-door <https://name> (or FLIGHTDECK_FRONT_DOOR).');
    }
    if (ticketKey.length === 0) {
      throw new Error('--hosted requires --ticket-key <text> (or FLIGHTDECK_TICKET_KEY).');
    }
    validateHostedOptions({ origin, frontDoor, ticketKey });
    hosted = { origin, frontDoor, ticketKey };
  }

  const apiSocket = rawApiSocket !== undefined ? resolve(rawApiSocket) : undefined;
  const wallSocket = rawWallSocket !== undefined ? resolve(rawWallSocket) : undefined;

  const running = await startServer({
    dataDir,
    pluginsDir,
    dashboardDir,
    apiPort,
    apiHost,
    ...(apiSocket !== undefined ? { apiSocket } : {}),
    wallPort,
    wallHost,
    ...(wallSocket !== undefined ? { wallSocket } : {}),
    allowedHosts,
    discovery,
    streamOnly,
    pairByNumber,
    hosted,
  });

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void running.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (stopWithStdin) {
    process.stdin.on('data', () => undefined);
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.on('error', shutdown);
    process.stdin.resume();
  }

  const displayHost = formatUrlHost(apiHost);
  const wallDisplayHost = formatUrlHost(wallHost);
  process.stdout.write(`Flightdeck is running.\n`);
  process.stdout.write(
    running.apiSocket !== undefined
      ? `Dashboard: unix://${running.apiSocket}\n`
      : `Dashboard: http://${displayHost}:${running.apiPort}\n`,
  );
  process.stdout.write(
    running.wallSocket !== undefined
      ? `Wall feed: unix://${running.wallSocket}\n`
      : `Wall feed: http://${wallDisplayHost}:${running.wallPort}\n`,
  );
  const found = {
    on: 'walls find this server by themselves',
    waiting: 'waiting for a private network to announce on',
    off: 'off',
  }[running.announcing];
  process.stdout.write(`Discovery: ${found}\n`);
  process.stdout.write(`Data dir:  ${dataDir}\n`);
  if (running.setupCode !== undefined) {
    process.stdout.write(`\nOne-time setup code: ${running.setupCode}\n`);
  }
}

main().catch((cause: unknown) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
