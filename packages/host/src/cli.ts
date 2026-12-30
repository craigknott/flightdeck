#!/usr/bin/env node
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDirectory } from './directory.ts';
import {
  acquireHomeFolderLock,
  acquireHostLock,
  assertPlainHomesFolder,
  deleteHomeFolder,
  hasAbortedHostCleanupFailed,
  hasHostCleanupFailed,
  hasPendingDeferredHostLocks,
  type Host,
  type HostOptions,
  leaveTimeoutMs,
  registerSignalCleanupStart,
  startHost,
  validateHostDomain,
  waitForPendingDeferredHostLocks,
} from './host.ts';
import {
  createHomeCtlClient,
  hasActiveIsolatedControls,
  loadHomeCtlConfig,
  validateHomeUidInRange,
  waitForActiveIsolatedControls,
} from './isolation.ts';
import {
  defaultGraceMs,
  defaultPostKillTimeoutMs,
  hasUnconfirmedChildrenAfterBatch,
  killUnreapedChildren,
} from './launcher.ts';
import { isName } from './names.ts';
import { isAllowedOidcUrl } from './oidc.ts';
import { defaultRouterCloseTimeoutMs } from './router.ts';
import { pathsOverlap } from './supervisor.ts';

export interface CliIo {
  readonly out: (text: string) => void;
  readonly env: Record<string, string | undefined>;
  readonly now: () => number;
}

const usage = `Usage: flightdeck-host <command> [options]

Commands:
  start              Run the hosted Flightdeck front door, router, and homes
  invite <e-mail>    Allow an e-mail address to create a home
  uninvite <e-mail>  Remove an unused invitation
  invitations        List pending invitations
  homes              List homes, their dates, and their members
  remove-home <name> Remove a home, its accounts, and its folder (while stopped)

Options:
  --data <dir>                      Data folder (default: ~/.flightdeck-host, env: FLIGHTDECK_HOST_DATA)
  --domain <name>                   Base domain (homes: <home>.<domain>, front door: app.<domain>)
  --listen <port>                   Router TCP port
  --listen-host <address>           Router bind address (default: 127.0.0.1)
  --proxy-protocol                  Expect and strip HAProxy PROXY protocol v1 on the router port
  --health-listen <port>            Plain HTTP /healthz listener port (no PROXY protocol)
  --health-listen-host <address>    Health listener bind address (default: 127.0.0.1)
  --drain-ms <ms>                   Milliseconds to answer 503 on /healthz before closing on stop (0..60000)
  --port-first <n>                  First port for supervised homes
  --port-count <n>                  Number of ports for supervised homes
  --socket-dir <dir>                Unix socket directory for supervised homes
  --max-homes <n>                   Maximum homes when using --socket-dir (1..65535)
  --home-ctl-config <path>          Root-owned home-ctl JSON config for per-home OS isolation
  --home-ctl <path>                 Path to flightdeck-home-ctl helper (requires --home-ctl-config)
  --home-ctl-sudo                   Invoke flightdeck-home-ctl through sudo (requires --home-ctl-config)
  --oidc-issuer <https url>         OpenID Connect issuer URL
  --oidc-client-id <text>           OpenID Connect client ID
  --oidc-client-secret-file <path>  File owned by this user (mode 0600) with client secret
                                    (or set FLIGHTDECK_HOST_OIDC_CLIENT_SECRET)
  -h, --help                        Show this help
`;

const integerPattern = /^\d+$/;
const maxUnixSocketPathBytes = 103;
const sampleSocketHomeName = 'a'.repeat(10);

interface ParsedCliValues {
  data?: string;
  domain?: string;
  listen?: string;
  'listen-host'?: string;
  'proxy-protocol'?: boolean;
  'health-listen'?: string;
  'health-listen-host'?: string;
  'drain-ms'?: string;
  'port-first'?: string;
  'port-count'?: string;
  'socket-dir'?: string;
  'max-homes'?: string;
  'home-ctl-config'?: string;
  'home-ctl'?: string;
  'home-ctl-sudo'?: boolean;
  'oidc-issuer'?: string;
  'oidc-client-id'?: string;
  'oidc-client-secret-file'?: string;
  help?: boolean;
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const lineBreakPattern = /[\r\n\v\f\u0085\u2028\u2029]+/g;
const outerLineBreakPattern = /^[\r\n\v\f\u0085\u2028\u2029]+|[\r\n\v\f\u0085\u2028\u2029]+$/g;

function formatSingleLineDiagnostic(raw: string): string {
  const withoutOuterBreaks = raw.replace(outerLineBreakPattern, '');
  return `${withoutOuterBreaks.replace(lineBreakPattern, ' ')}\n`;
}

function formatCommandErrorLine(cause: unknown): string {
  try {
    if (cause instanceof Error) {
      const rawMessage: unknown = cause.message;
      if (typeof rawMessage === 'string' && rawMessage.length > 0) {
        return formatSingleLineDiagnostic(rawMessage);
      }
      const rawName: unknown = cause.name;
      if (typeof rawName === 'string' && rawName.length > 0) {
        return formatSingleLineDiagnostic(rawName);
      }
      return 'unknown error\n';
    }
    return formatSingleLineDiagnostic(String(cause));
  } catch {
    return 'unknown error\n';
  }
}

function resolveDataDir(flag: string | undefined, env: Record<string, string | undefined>): string {
  if (flag !== undefined) {
    if (flag.trim().length === 0) throw new Error('Data folder cannot be empty.');
    return resolve(flag);
  }
  const fromEnv = env['FLIGHTDECK_HOST_DATA'];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return resolve(fromEnv);
  }
  const home = env['HOME'] && env['HOME'].trim().length > 0 ? env['HOME'] : homedir();
  return resolve(join(home, '.flightdeck-host'));
}

function parseStrictInt(raw: string, flag: string, min: number, max: number): number {
  if (!integerPattern.test(raw)) {
    throw new Error(`Invalid ${flag}: expected an integer between ${min} and ${max}.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${flag}: expected an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function readSecretFile(rawPath: string): string {
  if (rawPath.trim().length === 0) {
    throw new Error('The OIDC client secret file path cannot be empty.');
  }
  const user = process.getuid?.();
  if (user === undefined) {
    throw new Error('Reading a secret file needs a system that knows the owner of a file.');
  }
  const filePath = resolve(rawPath);
  let before: Stats;
  try {
    before = lstatSync(filePath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`The OIDC client secret file ${basename(filePath)} does not exist.`, { cause });
    }
    throw new Error(`Could not inspect the OIDC client secret file ${basename(filePath)}.`, { cause });
  }
  if (!before.isFile() || before.uid !== user || before.nlink !== 1) {
    throw new Error(
      `The OIDC client secret file ${basename(filePath)} must be a plain file of this user under one name.`,
    );
  }
  if ((before.mode & 0o7777) !== 0o600) {
    throw new Error(`The OIDC client secret file ${basename(filePath)} must have mode 0600.`);
  }
  const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
  } catch (cause) {
    throw new Error(`Could not open the OIDC client secret file ${basename(filePath)}.`, { cause });
  }
  try {
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.uid !== user ||
      after.nlink !== 1 ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      (after.mode & 0o7777) !== 0o600
    ) {
      throw new Error(
        `The OIDC client secret file ${basename(filePath)} must be a plain file of this user with mode 0600.`,
      );
    }
    const content = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
    if (content.trim().length === 0) {
      throw new Error('The OIDC client secret file is empty.');
    }
    return content;
  } finally {
    closeSync(fd);
  }
}

function hasStartOnlyFlags(values: ParsedCliValues): boolean {
  return (
    values.domain !== undefined ||
    values.listen !== undefined ||
    values['listen-host'] !== undefined ||
    values['proxy-protocol'] !== undefined ||
    values['health-listen'] !== undefined ||
    values['health-listen-host'] !== undefined ||
    values['drain-ms'] !== undefined ||
    values['port-first'] !== undefined ||
    values['port-count'] !== undefined ||
    values['socket-dir'] !== undefined ||
    values['max-homes'] !== undefined ||
    values['oidc-issuer'] !== undefined ||
    values['oidc-client-id'] !== undefined ||
    values['oidc-client-secret-file'] !== undefined
  );
}

function hasIsolationFlags(values: ParsedCliValues): boolean {
  return (
    values['home-ctl-config'] !== undefined ||
    values['home-ctl'] !== undefined ||
    values['home-ctl-sudo'] !== undefined
  );
}

function parseIsolationFlags(values: ParsedCliValues):
  | {
      readonly configPath: string;
      readonly homeCtlPath?: string;
      readonly useSudo?: boolean;
    }
  | undefined {
  const configPath = values['home-ctl-config'];
  const homeCtlPath = values['home-ctl'];
  const useSudo = values['home-ctl-sudo'] === true;
  if (configPath === undefined) {
    if (homeCtlPath !== undefined || values['home-ctl-sudo'] !== undefined) {
      throw new Error('--home-ctl and --home-ctl-sudo require --home-ctl-config <path>.');
    }
    return undefined;
  }
  if (configPath.trim().length === 0 || hasControlChars(configPath)) {
    throw new Error('Invalid --home-ctl-config path.');
  }
  if (homeCtlPath !== undefined && (homeCtlPath.trim().length === 0 || hasControlChars(homeCtlPath))) {
    throw new Error('Invalid --home-ctl path.');
  }
  return {
    configPath: resolve(configPath),
    ...(homeCtlPath !== undefined ? { homeCtlPath: resolve(homeCtlPath) } : {}),
    ...(useSudo ? { useSudo: true } : {}),
  };
}

function parseStartOptions(
  values: ParsedCliValues,
  positionals: readonly string[],
  env: Record<string, string | undefined>,
): HostOptions {
  if (positionals.length !== 1) {
    throw new Error('Usage: flightdeck-host start [options]');
  }

  const domain = values.domain;
  if (domain === undefined || domain.length === 0) {
    throw new Error('flightdeck-host start requires --domain <name>.');
  }
  validateHostDomain(domain);

  const rawListen = values.listen;
  if (rawListen === undefined || rawListen.length === 0) {
    throw new Error('flightdeck-host start requires --listen <port>.');
  }
  const listen = parseStrictInt(rawListen, '--listen', 0, 65535);

  const listenHost = values['listen-host'] ?? '127.0.0.1';
  if (listenHost.trim().length === 0 || listenHost.trim() !== listenHost || hasControlChars(listenHost)) {
    throw new Error('Invalid --listen-host address.');
  }

  const proxyProtocol = values['proxy-protocol'] === true;

  const rawHealthListen = values['health-listen'];
  const healthListen =
    rawHealthListen === undefined ? undefined : parseStrictInt(rawHealthListen, '--health-listen', 0, 65535);

  const rawHealthListenHost = values['health-listen-host'];
  if (rawHealthListenHost !== undefined && healthListen === undefined) {
    throw new Error('--health-listen-host requires --health-listen <port>.');
  }
  const healthListenHost = rawHealthListenHost ?? '127.0.0.1';
  if (
    healthListenHost.trim().length === 0 ||
    healthListenHost.trim() !== healthListenHost ||
    hasControlChars(healthListenHost)
  ) {
    throw new Error('Invalid --health-listen-host address.');
  }

  const rawDrainMs = values['drain-ms'];
  const drainMs = rawDrainMs === undefined ? undefined : parseStrictInt(rawDrainMs, '--drain-ms', 0, 60_000);
  if (drainMs !== undefined && drainMs > 0 && healthListen === undefined) {
    throw new Error('--drain-ms greater than 0 requires --health-listen <port>.');
  }

  const rawFirst = values['port-first'];
  const rawCount = values['port-count'];
  const rawSocketDir = values['socket-dir'];
  const rawMaxHomes = values['max-homes'];
  const hasPortFlags = rawFirst !== undefined || rawCount !== undefined;
  const hasSocketFlags = rawSocketDir !== undefined || rawMaxHomes !== undefined;

  if (hasPortFlags && hasSocketFlags) {
    throw new Error('--socket-dir and --max-homes cannot be combined with --port-first or --port-count.');
  }

  let ports: { readonly first: number; readonly count: number } | undefined;
  let sockets: { readonly dir: string; readonly maxHomes: number } | undefined;
  if (hasSocketFlags) {
    if (rawSocketDir === undefined || rawSocketDir.length === 0) {
      throw new Error('flightdeck-host start with --max-homes requires --socket-dir <dir>.');
    }
    if (rawSocketDir.trim().length === 0 || hasControlChars(rawSocketDir)) {
      throw new Error('Invalid --socket-dir path.');
    }
    if (rawMaxHomes === undefined || rawMaxHomes.length === 0) {
      throw new Error('flightdeck-host start with --socket-dir requires --max-homes <n>.');
    }
    const maxHomes = parseStrictInt(rawMaxHomes, '--max-homes', 1, 65535);
    const resolvedSocketDir = resolve(rawSocketDir);
    if (
      Buffer.byteLength(join(resolvedSocketDir, sampleSocketHomeName, 'dashboard.sock'), 'utf8') >
      maxUnixSocketPathBytes
    ) {
      throw new Error(`--socket-dir path is too long (exceeds ${maxUnixSocketPathBytes} bytes).`);
    }
    sockets = { dir: resolvedSocketDir, maxHomes };
  } else {
    if (rawFirst === undefined || rawFirst.length === 0) {
      throw new Error('flightdeck-host start requires --port-first <n>.');
    }
    const portFirst = parseStrictInt(rawFirst, '--port-first', 1, 65535);
    if (rawCount === undefined || rawCount.length === 0) {
      throw new Error('flightdeck-host start requires --port-count <n>.');
    }
    const portCount = parseStrictInt(rawCount, '--port-count', 2, 65535);
    if (portFirst + portCount - 1 > 65535) {
      throw new Error('Invalid home port range: --port-first plus --port-count exceeds 65535.');
    }
    if (listen > 0 && listen >= portFirst && listen < portFirst + portCount) {
      throw new Error('The --listen port must not fall inside the home port range.');
    }
    if (healthListen !== undefined && healthListen > 0) {
      if (healthListen >= portFirst && healthListen < portFirst + portCount) {
        throw new Error('The --health-listen port must not fall inside the home port range.');
      }
      if (listen > 0 && healthListen === listen) {
        throw new Error('The --health-listen port and the --listen port must not be the same.');
      }
    }
    ports = { first: portFirst, count: portCount };
  }
  if (healthListen !== undefined && healthListen > 0 && listen > 0 && healthListen === listen) {
    throw new Error('The --health-listen port and the --listen port must not be the same.');
  }

  const issuer = values['oidc-issuer'];
  if (issuer === undefined || issuer.length === 0) {
    throw new Error('flightdeck-host start requires --oidc-issuer <https url>.');
  }
  if (!isAllowedOidcUrl(issuer, false, { allowQuery: false })) {
    throw new Error('Invalid --oidc-issuer: expected an https:// URL without query or credentials.');
  }

  const clientId = values['oidc-client-id'];
  if (clientId === undefined || clientId.trim().length === 0 || hasControlChars(clientId)) {
    throw new Error('flightdeck-host start requires --oidc-client-id <text>.');
  }

  const secretFile = values['oidc-client-secret-file'];
  const envSecret = env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'];
  const hasEnvSecret = envSecret !== undefined && envSecret.length > 0;

  if (secretFile !== undefined && hasEnvSecret) {
    throw new Error(
      'Give the OIDC client secret either in FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or with --oidc-client-secret-file, not both.',
    );
  }

  let clientSecret: string;
  if (secretFile !== undefined) {
    clientSecret = readSecretFile(secretFile);
  } else if (envSecret !== undefined) {
    if (envSecret.trim().length === 0) {
      throw new Error('FLIGHTDECK_HOST_OIDC_CLIENT_SECRET cannot be empty.');
    }
    clientSecret = envSecret;
  } else {
    throw new Error(
      'flightdeck-host start requires FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or --oidc-client-secret-file <path>.',
    );
  }

  const dataDir = resolveDataDir(values.data, env);
  if (sockets !== undefined && pathsOverlap(dataDir, sockets.dir)) {
    throw new Error('--socket-dir must not overlap --data.');
  }

  const isolation = parseIsolationFlags(values);
  if (isolation !== undefined && sockets === undefined) {
    throw new Error('--home-ctl-config requires --socket-dir and --max-homes.');
  }

  return {
    dataDir,
    domain,
    listen,
    listenHost,
    ...(proxyProtocol ? { proxyProtocol: true } : {}),
    ...(healthListen !== undefined ? { healthListen, healthListenHost } : {}),
    ...(drainMs !== undefined ? { drainMs } : {}),
    ...(sockets !== undefined ? { sockets } : { ports: ports! }),
    ...(isolation !== undefined ? { isolation } : {}),
    oidc: {
      issuer,
      clientId,
      clientSecret,
    },
  };
}

type PreparedCommand =
  | { readonly kind: 'done'; readonly code: number }
  | { readonly kind: 'start'; readonly options: HostOptions };

function prepareOrRunSync(
  argv: readonly string[],
  io: CliIo,
  writeErr: (text: string) => void = io.out,
): PreparedCommand {
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === '--oidc-client-secret' || arg.startsWith('--oidc-client-secret=')) {
      writeErr(
        'Do not pass the OIDC client secret on the command line. Use FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or --oidc-client-secret-file <path>.\n',
      );
      return { kind: 'done', code: 1 };
    }
  }

  let values: ParsedCliValues;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        data: { type: 'string' },
        domain: { type: 'string' },
        listen: { type: 'string' },
        'listen-host': { type: 'string' },
        'proxy-protocol': { type: 'boolean' },
        'health-listen': { type: 'string' },
        'health-listen-host': { type: 'string' },
        'drain-ms': { type: 'string' },
        'port-first': { type: 'string' },
        'port-count': { type: 'string' },
        'socket-dir': { type: 'string' },
        'max-homes': { type: 'string' },
        'home-ctl-config': { type: 'string' },
        'home-ctl': { type: 'string' },
        'home-ctl-sudo': { type: 'boolean' },
        'oidc-issuer': { type: 'string' },
        'oidc-client-id': { type: 'string' },
        'oidc-client-secret-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (cause) {
    writeErr(formatCommandErrorLine(cause));
    return { kind: 'done', code: 1 };
  }

  if (values.help) {
    io.out(usage);
    return { kind: 'done', code: 0 };
  }

  const command = positionals[0];
  if (command === undefined) {
    writeErr(usage);
    return { kind: 'done', code: 1 };
  }

  if (command === 'start') {
    try {
      const startOptions = parseStartOptions(values, positionals, io.env);
      return { kind: 'start', options: startOptions };
    } catch (cause) {
      writeErr(formatCommandErrorLine(cause));
      return { kind: 'done', code: 1 };
    }
  }

  if (
    command !== 'invite' &&
    command !== 'uninvite' &&
    command !== 'invitations' &&
    command !== 'homes' &&
    command !== 'remove-home'
  ) {
    writeErr(formatSingleLineDiagnostic(`Unknown command "${command}". Run with --help for usage.`));
    return { kind: 'done', code: 1 };
  }

  if (hasStartOnlyFlags(values)) {
    writeErr(`Start options cannot be used with "${command}".\n`);
    return { kind: 'done', code: 1 };
  }

  if (command !== 'remove-home' && hasIsolationFlags(values)) {
    writeErr(`Isolation options can only be used with "start" or "remove-home".\n`);
    return { kind: 'done', code: 1 };
  }

  if (command === 'invite' || command === 'uninvite') {
    if (positionals.length !== 2) {
      writeErr(`Usage: flightdeck-host ${command} <e-mail>\n`);
      return { kind: 'done', code: 1 };
    }
  } else if (command === 'remove-home') {
    if (positionals.length !== 2) {
      writeErr('Usage: flightdeck-host remove-home <name>\n');
      return { kind: 'done', code: 1 };
    }
  } else if (positionals.length !== 1) {
    writeErr(`Usage: flightdeck-host ${command}\n`);
    return { kind: 'done', code: 1 };
  }

  let dataDir: string;
  try {
    dataDir = resolveDataDir(values.data, io.env);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    writeErr(formatCommandErrorLine(cause));
    return { kind: 'done', code: 1 };
  }

  if (command === 'remove-home') {
    let unlock: () => void;
    try {
      unlock = acquireHostLock(dataDir);
    } catch (cause) {
      writeErr(formatCommandErrorLine(cause));
      return { kind: 'done', code: 1 };
    }
    try {
      assertPlainHomesFolder(dataDir);
      const rawName = (positionals[1] ?? '').trim();
      if (!isName(rawName)) {
        const shown = hasControlChars(rawName) ? '' : rawName;
        writeErr(formatSingleLineDiagnostic(`Unknown home "${shown}".`));
        return { kind: 'done', code: 1 };
      }
      const isolation = parseIsolationFlags(values);
      const directory = openDirectory(join(dataDir, 'directory.sqlite'));
      let unlockHome: (() => void) | undefined;
      try {
        const homeRecord = directory.home(rawName);
        if (homeRecord === undefined) {
          writeErr(`Unknown home "${rawName}".\n`);
          return { kind: 'done', code: 1 };
        }
        if (isolation === undefined) {
          if (homeRecord.uid !== undefined) {
            writeErr(
              `Home "${rawName}" is isolated under UID ${String(homeRecord.uid)}; pass --home-ctl-config <path>.\n`,
            );
            return { kind: 'done', code: 1 };
          }
          unlockHome = acquireHomeFolderLock(dataDir, rawName);
          if (!directory.removeHome(rawName, io.now())) {
            writeErr(`Unknown home "${rawName}".\n`);
            return { kind: 'done', code: 1 };
          }
        } else {
          const homeCtlConfig = loadHomeCtlConfig(isolation.configPath, {
            requireRootOwner: isolation.useSudo === true || process.geteuid?.() === 0,
          });
          if (homeCtlConfig.dataDir !== dataDir) {
            writeErr('home-ctl config dataDir does not match --data.\n');
            return { kind: 'done', code: 1 };
          }
          if (homeRecord.uid === undefined) {
            writeErr(`Home "${rawName}" has no assigned UID for isolated removal.\n`);
            return { kind: 'done', code: 1 };
          }
          validateHomeUidInRange(homeRecord.uid, homeCtlConfig);
          const homeCtlClient = createHomeCtlClient({
            config: homeCtlConfig,
            configPath: isolation.configPath,
            homeCtlPath: isolation.homeCtlPath,
            useSudo: isolation.useSudo,
          });
          homeCtlClient.checkStoppedSync(rawName, homeRecord.uid);
          if (!directory.removeHome(rawName, io.now())) {
            writeErr(`Unknown home "${rawName}".\n`);
            return { kind: 'done', code: 1 };
          }
          const removed = homeCtlClient.removeSync(rawName, homeRecord.uid);
          if (removed.folderRemoved && removed.socketRemoved) {
            directory.releaseRetiredUid(rawName);
          }
          io.out(
            removed.note === undefined
              ? `Removed home ${rawName}.\n`
              : `Removed home ${rawName} (${removed.note}).\n`,
          );
          return { kind: 'done', code: 0 };
        }
      } finally {
        try {
          directory.close();
        } finally {
          unlockHome?.();
        }
      }
      let folderNote: string | undefined;
      deleteHomeFolder(dataDir, rawName, (_home, line) => {
        folderNote = line;
      });
      io.out(
        folderNote === undefined
          ? `Removed home ${rawName}.\n`
          : `Removed home ${rawName} (${folderNote}).\n`,
      );
      return { kind: 'done', code: 0 };
    } catch (cause) {
      writeErr(formatCommandErrorLine(cause));
      return { kind: 'done', code: 1 };
    } finally {
      unlock();
    }
  }

  let directory: ReturnType<typeof openDirectory>;
  try {
    directory = openDirectory(join(dataDir, 'directory.sqlite'));
  } catch (cause) {
    writeErr(formatCommandErrorLine(cause));
    return { kind: 'done', code: 1 };
  }

  try {
    if (command === 'invite') {
      const raw = positionals[1] ?? '';
      const email = raw.trim().toLowerCase();
      const added = directory.invite(raw, io.now());
      io.out(added ? `Invited ${email}.\n` : `${email} is already invited.\n`);
      return { kind: 'done', code: 0 };
    }

    if (command === 'uninvite') {
      const raw = positionals[1] ?? '';
      const email = raw.trim().toLowerCase();
      const removed = directory.uninvite(raw);
      io.out(removed ? `Removed invitation for ${email}.\n` : `No invitation for ${email}.\n`);
      return { kind: 'done', code: 0 };
    }

    if (command === 'invitations') {
      const list = directory.invitations();
      if (list.length === 0) {
        io.out('No invitations.\n');
      } else {
        for (const email of list) {
          io.out(`${email}\n`);
        }
      }
      return { kind: 'done', code: 0 };
    }

    const list = directory.homes();
    if (list.length === 0) {
      io.out('No homes.\n');
    } else {
      for (const home of list) {
        const members = directory.membersOf(home.name).map((member) => member.email);
        const date = new Date(home.createdAt).toISOString();
        io.out(`${home.name}\t${date}\t${members.join(', ')}\n`);
      }
    }
    return { kind: 'done', code: 0 };
  } catch (cause) {
    writeErr(formatCommandErrorLine(cause));
    return { kind: 'done', code: 1 };
  } finally {
    directory.close();
  }
}

export function run(argv: readonly string[], io: CliIo): number {
  const prepared = prepareOrRunSync(argv, io);
  if (prepared.kind === 'done') {
    return prepared.code;
  }
  io.out('Run flightdeck-host start as a process or call startHost().\n');
  return 1;
}

function isAbortError(cause: unknown): boolean {
  try {
    return cause instanceof Error && cause.name === 'AbortError';
  } catch {
    return false;
  }
}

const cleanStopFailureLine = 'Failed to stop Flightdeck host cleanly.\n';
export const defaultFlushTimeoutMs = 2_000;

export interface StopWatchdogOptions {
  readonly drainMs?: number;
  readonly childStopGraceMs?: number;
  readonly childPostKillTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly flushTimeoutMs?: number;
}

export function stopWatchdogMs(options?: StopWatchdogOptions): number {
  const drainMs = options?.drainMs ?? 0;
  const graceMs = options?.childStopGraceMs ?? defaultGraceMs;
  const postKillMs = options?.childPostKillTimeoutMs ?? defaultPostKillTimeoutMs;
  const closeMs = options?.closeTimeoutMs ?? defaultRouterCloseTimeoutMs;
  const flushMs = options?.flushTimeoutMs ?? defaultFlushTimeoutMs;
  const removalMs = leaveTimeoutMs + graceMs + postKillMs;
  return drainMs + removalMs + graceMs + postKillMs + 2 * closeMs + flushMs + 1_000;
}

interface RunMainOutcome {
  readonly code: number;
  readonly forceExit: boolean;
}

interface EntryPointHooks {
  readonly externalSignals: boolean;
  readonly isFatalActive: () => boolean;
  readonly onOptionsPrepared: (options: HostOptions) => void;
  readonly onStopBegin: () => void;
  readonly registerStop: (stop: () => void) => void;
}

async function runMainOutcome(
  argv: readonly string[],
  io: CliIo,
  writeErr: (text: string) => void,
  hooks?: EntryPointHooks,
): Promise<RunMainOutcome> {
  const prepared = prepareOrRunSync(argv, io, writeErr);
  if (prepared.kind === 'done') {
    return { code: prepared.code, forceExit: false };
  }
  hooks?.onOptionsPrepared(prepared.options);

  let announced = false;
  const bufferedLines: string[] = [];
  const logHome = (home: string, line: string) => {
    const formatted = `[${home}] ${line}\n`;
    if (!announced) {
      bufferedLines.push(formatted);
    } else {
      io.out(formatted);
    }
  };

  const abortController = new AbortController();
  if (hooks !== undefined) {
    registerSignalCleanupStart(abortController.signal, hooks.onStopBegin);
  }
  let host: Host | undefined;
  let stopping = false;
  let abortCallFailed = false;
  let resolveStopSignal: (() => void) | undefined;
  let closePromise: Promise<void> | undefined;

  const rejectWithValue = async (value: unknown): Promise<void> => {
    throw value;
  };

  const callHostClose = async (activeHost: Host): Promise<void> => {
    await activeHost.close();
  };

  const triggerStop = () => {
    if (stopping) return;
    stopping = true;
    hooks?.onStopBegin();
    try {
      if (host !== undefined) {
        closePromise = callHostClose(host);
        closePromise.catch(() => undefined);
      } else {
        try {
          abortController.abort();
        } catch (cause) {
          abortCallFailed = true;
          closePromise = rejectWithValue(cause);
          closePromise.catch(() => undefined);
        }
      }
    } finally {
      resolveStopSignal?.();
    }
  };
  hooks?.registerStop(triggerStop);

  const onSignal = () => {
    if (hooks?.isFatalActive()) return;
    triggerStop();
  };

  if (!hooks?.externalSignals) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  try {
    try {
      host = await startHost({
        ...prepared.options,
        signal: abortController.signal,
        log: logHome,
      });
    } catch (cause) {
      hooks?.onStopBegin();
      if (stopping && isAbortError(cause)) {
        if (abortCallFailed) {
          writeErr(cleanStopFailureLine);
          return { code: 1, forceExit: true };
        }
        if (hooks?.isFatalActive()) {
          return { code: 1, forceExit: true };
        }
        return { code: 0, forceExit: false };
      }
      if (stopping && (hasAbortedHostCleanupFailed(cause) || abortCallFailed)) {
        writeErr(cleanStopFailureLine);
        return { code: 1, forceExit: true };
      }
      writeErr(formatCommandErrorLine(cause));
      return { code: 1, forceExit: Boolean(hooks?.isFatalActive()) || hasHostCleanupFailed(cause) };
    }

    if (stopping) {
      hooks?.onStopBegin();
      try {
        await (closePromise ?? callHostClose(host));
        if (hooks?.isFatalActive()) {
          return { code: 1, forceExit: true };
        }
        return { code: 0, forceExit: false };
      } catch {
        writeErr(cleanStopFailureLine);
        return { code: 1, forceExit: true };
      }
    }

    announced = true;
    io.out('Flightdeck host is running.\n');
    for (const line of bufferedLines.splice(0)) {
      io.out(line);
    }

    await new Promise<void>((resolveStop) => {
      if (stopping) {
        resolveStop();
        return;
      }
      resolveStopSignal = resolveStop;
    });

    hooks?.onStopBegin();
    try {
      await (closePromise ?? callHostClose(host));
      if (hooks?.isFatalActive()) {
        return { code: 1, forceExit: true };
      }
      return { code: 0, forceExit: false };
    } catch {
      writeErr(cleanStopFailureLine);
      return { code: 1, forceExit: true };
    }
  } finally {
    if (!hooks?.externalSignals) {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }
  }
}

export async function runMain(
  argv: readonly string[],
  io: CliIo,
  writeErr: (text: string) => void = io.out,
): Promise<number> {
  const outcome = await runMainOutcome(argv, io, writeErr);
  return outcome.code;
}

interface OutputStreamTracker {
  write(text: string): void;
  waitFlushed(): Promise<void>;
  isFlushed(): boolean;
  isDead(): boolean;
  markDead(): void;
}

export interface ExitStreamLike {
  readonly writableLength: number;
  write(chunk: string, cb?: (error?: Error | null) => void): boolean;
  on(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown;
  once(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown;
  off(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown;
}

export interface ExitTimerHandle {
  unref?(): void;
}

export interface ExitProcessLike {
  exitCode?: number | string | null;
  on(
    event: 'SIGTERM' | 'SIGINT' | 'uncaughtException' | 'unhandledRejection',
    listener: (...args: unknown[]) => void,
  ): unknown;
  exit(code: number): void;
}

export interface ExitDeps {
  readonly proc?: ExitProcessLike;
  readonly stdout?: ExitStreamLike;
  readonly stderr?: ExitStreamLike;
  readonly setTimer?: (run: () => void, ms: number) => ExitTimerHandle;
  readonly clearTimer?: (handle: ExitTimerHandle) => void;
  readonly now?: () => number;
  readonly flushTimeoutMs?: number;
  readonly killUnreaped?: () => void | Promise<void>;
  readonly hasUnconfirmed?: () => boolean | Promise<boolean>;
  readonly hasIsolatedBarrier?: () => boolean;
  readonly waitIsolatedBarrier?: () => Promise<void>;
}

export interface ExitController {
  readonly writeOut: (text: string) => void;
  readonly writeDiagnostic: (text: string) => void;
  readonly isFatalActive: () => boolean;
  readonly setWatchdogOptions: (options: StopWatchdogOptions) => void;
  readonly markStartCommand: () => void;
  readonly beginStop: () => void;
  readonly registerStop: (stop: () => void) => void;
  readonly run: (execute: () => Promise<RunMainOutcome>) => Promise<void>;
}

function trackOutputStream(stream: ExitStreamLike): OutputStreamTracker {
  let dead = false;
  let pendingWrites = 0;
  const pendingFinishes = new Set<() => void>();
  const waiters = new Set<() => void>();
  const notify = () => {
    if (dead || pendingWrites === 0) {
      for (const wake of [...waiters]) {
        wake();
      }
    }
  };
  const markDead = () => {
    if (dead) return;
    dead = true;
    for (const finishWrite of [...pendingFinishes]) {
      finishWrite();
    }
    notify();
  };
  stream.on('error', markDead);

  return {
    isFlushed: () => dead || (pendingWrites === 0 && stream.writableLength === 0),
    isDead: () => dead,
    markDead,
    write(text: string) {
      if (dead) return;
      pendingWrites += 1;
      let done = false;
      const finishWrite = () => {
        if (done) return;
        done = true;
        pendingFinishes.delete(finishWrite);
        pendingWrites -= 1;
        notify();
      };
      pendingFinishes.add(finishWrite);
      try {
        stream.write(text, () => {
          finishWrite();
        });
      } catch {
        markDead();
        finishWrite();
      }
    },
    waitFlushed(): Promise<void> {
      if (dead || (pendingWrites === 0 && stream.writableLength === 0)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveFlushed) => {
        let settled = false;
        let markerPending = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          waiters.delete(check);
          stream.off('close', finish);
          resolveFlushed();
        };
        const check = () => {
          if (settled) return;
          if (dead) {
            finish();
            return;
          }
          if (pendingWrites > 0) return;
          if (stream.writableLength === 0) {
            finish();
            return;
          }
          if (!markerPending) {
            markerPending = true;
            try {
              stream.write('', () => {
                markerPending = false;
                if (dead || (pendingWrites === 0 && stream.writableLength === 0)) {
                  finish();
                }
              });
            } catch {
              markDead();
              finish();
            }
          }
        };
        waiters.add(check);
        stream.once('close', finish);
        check();
      });
    },
  };
}

const maxFatalTextLength = 500;

function normalizeFatalText(raw: string): string {
  const collapsed = raw.replace(lineBreakPattern, ' ').trim();
  return collapsed.length > maxFatalTextLength ? collapsed.slice(0, maxFatalTextLength) : collapsed;
}

function formatUnexpectedErrorLine(cause: unknown): string {
  try {
    if (cause instanceof Error) {
      let rawMessage: unknown;
      let messageRead = false;
      try {
        rawMessage = cause.message;
        messageRead = true;
      } catch {
        messageRead = false;
      }
      if (!messageRead || typeof rawMessage !== 'string') {
        return 'Flightdeck host stopped after an unexpected error: unknown error\n';
      }
      const cleanMessage = normalizeFatalText(rawMessage);
      if (cleanMessage.length > 0) {
        return `Flightdeck host stopped after an unexpected error: ${cleanMessage}\n`;
      }
      let rawName: unknown;
      let nameRead = false;
      try {
        rawName = cause.name;
        nameRead = true;
      } catch {
        nameRead = false;
      }
      if (nameRead && typeof rawName === 'string') {
        const cleanName = normalizeFatalText(rawName);
        if (cleanName.length > 0) {
          return `Flightdeck host stopped after an unexpected error: ${cleanName}\n`;
        }
      }
      return 'Flightdeck host stopped after an unexpected error: unknown error\n';
    }
    return 'Flightdeck host stopped after an unexpected error: non-error value\n';
  } catch {
    return 'Flightdeck host stopped after an unexpected error: unknown error\n';
  }
}

function defaultHasIsolatedBarrier(): boolean {
  return hasPendingDeferredHostLocks() || hasActiveIsolatedControls();
}

async function defaultWaitIsolatedBarrier(): Promise<void> {
  while (defaultHasIsolatedBarrier()) {
    await Promise.all([waitForPendingDeferredHostLocks(), waitForActiveIsolatedControls()]);
  }
}

export function createExit(deps?: ExitDeps): ExitController {
  const proc: ExitProcessLike = deps?.proc ?? process;
  const stdout: ExitStreamLike = deps?.stdout ?? process.stdout;
  const stderr: ExitStreamLike = deps?.stderr ?? process.stderr;
  const setTimer = deps?.setTimer ?? ((run: () => void, ms: number): ExitTimerHandle => setTimeout(run, ms));
  const clearTimer =
    deps?.clearTimer ??
    ((handle: ExitTimerHandle): void => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  const now = deps?.now ?? Date.now;
  const flushTimeoutMs = deps?.flushTimeoutMs ?? defaultFlushTimeoutMs;
  const killUnreaped = deps?.killUnreaped ?? killUnreapedChildren;
  const hasUnconfirmed = deps?.hasUnconfirmed ?? hasUnconfirmedChildrenAfterBatch;
  const hasIsolatedBarrier = deps?.hasIsolatedBarrier ?? defaultHasIsolatedBarrier;
  const waitIsolatedBarrier = deps?.waitIsolatedBarrier ?? defaultWaitIsolatedBarrier;

  const stdoutTracker = trackOutputStream(stdout);
  const stderrTracker = trackOutputStream(stderr);

  let activeOptions: StopWatchdogOptions | undefined;
  let isStartCommand = false;
  let fatalActive = false;
  let watchdogActive = false;
  let processExited = false;
  let postExitIdle = false;
  let diagnosticClaimed = false;
  let signalReceived = false;
  let stopBegun = false;
  let mainDone = false;
  let stopTrigger: (() => void) | undefined;
  let stopInvoked = false;
  let watchdogTimer: ExitTimerHandle | undefined;
  let watchdogExitPromise: Promise<void> | undefined;
  let remainingFlushMs = flushTimeoutMs;
  let activeDrain: Promise<boolean> | undefined;

  const runKillUnreaped = (): Promise<void> | undefined => {
    try {
      const result = killUnreaped();
      if (result !== undefined && typeof result.then === 'function') {
        return Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      void 0;
    }
    return undefined;
  };

  const resolveUnconfirmed = (): boolean | Promise<boolean> => {
    try {
      const result = hasUnconfirmed();
      if (typeof result === 'boolean') {
        return result;
      }
      return Promise.resolve(result)
        .then((value) => Boolean(value))
        .catch(() => false);
    } catch {
      return false;
    }
  };

  const allStreamsFlushed = (): boolean => stdoutTracker.isFlushed() && stderrTracker.isFlushed();

  const drainStreams = (): Promise<boolean> => {
    if (allStreamsFlushed()) {
      return Promise.resolve(true);
    }
    if (remainingFlushMs <= 0) {
      return Promise.resolve(false);
    }
    if (activeDrain !== undefined) {
      return activeDrain;
    }
    const startedAt = now();
    const budgetMs = remainingFlushMs;
    const currentDrain = (async () => {
      let timedOut = false;
      let timer: ExitTimerHandle | undefined;
      const deadline = new Promise<void>((resolveDeadline) => {
        timer = setTimer(() => {
          timer = undefined;
          timedOut = true;
          remainingFlushMs = 0;
          resolveDeadline();
        }, budgetMs);
      });
      try {
        while (!allStreamsFlushed() && !timedOut) {
          await Promise.race([
            Promise.all([stdoutTracker.waitFlushed(), stderrTracker.waitFlushed()]),
            deadline,
          ]);
        }
      } finally {
        if (timer !== undefined) {
          clearTimer(timer);
        }
        if (!timedOut) {
          const elapsed = Math.max(0, now() - startedAt);
          remainingFlushMs = Math.max(0, budgetMs - elapsed);
        }
        activeDrain = undefined;
      }
      return allStreamsFlushed();
    })();
    activeDrain = currentDrain;
    return currentDrain;
  };

  const exitProcess = (code: number): void => {
    if (processExited) return;
    processExited = true;
    proc.exitCode = code;
    proc.exit(code);
  };

  const claimDiagnostic = (): boolean => {
    if (diagnosticClaimed) return false;
    diagnosticClaimed = true;
    return true;
  };

  const invokeStopTrigger = () => {
    if (stopInvoked || stopTrigger === undefined) return;
    stopInvoked = true;
    try {
      stopTrigger();
    } catch {
      void 0;
    }
  };

  const waitForIsolatedBarrierIfActive = async (): Promise<void> => {
    if (!isStartCommand || !hasIsolatedBarrier()) return;
    if (watchdogTimer !== undefined) {
      clearTimer(watchdogTimer);
      watchdogTimer = undefined;
    }
    try {
      await waitIsolatedBarrier();
    } catch {
      void 0;
    }
  };

  const ensureWatchdog = () => {
    if (watchdogTimer !== undefined) return;
    const limitMs = stopWatchdogMs(activeOptions);
    const timer = setTimer(() => {
      if (watchdogActive || processExited) return;
      watchdogActive = true;
      proc.exitCode = 1;
      const initialSweep = runKillUnreaped();
      if (claimDiagnostic()) {
        stderrTracker.write(`Flightdeck host did not stop within ${limitMs} ms.\n`);
      }
      if (
        initialSweep === undefined &&
        allStreamsFlushed() &&
        activeDrain === undefined &&
        (!isStartCommand || !hasIsolatedBarrier())
      ) {
        exitProcess(1);
        return;
      }
      watchdogExitPromise = (async () => {
        const drainPromise = drainStreams();
        if (initialSweep !== undefined) {
          await initialSweep;
        }
        await drainPromise;
        const finalSweep = runKillUnreaped();
        if (finalSweep !== undefined) {
          await finalSweep;
        }
        await waitForIsolatedBarrierIfActive();
        exitProcess(1);
      })();
    }, limitMs);
    watchdogTimer = timer;
    if (mainDone) {
      timer.unref?.();
    }
  };

  const beginStop = () => {
    if (stopBegun) return;
    stopBegun = true;
    if (!mainDone) {
      proc.exitCode = 1;
    }
    ensureWatchdog();
  };

  const onSignal = () => {
    signalReceived = true;
    if (fatalActive) return;
    if (stopTrigger !== undefined) {
      beginStop();
      invokeStopTrigger();
    }
  };

  proc.on('SIGTERM', onSignal);
  proc.on('SIGINT', onSignal);

  const onFatal = (cause: unknown) => {
    if (fatalActive) return;
    fatalActive = true;
    proc.exitCode = 1;
    beginStop();
    const line = formatUnexpectedErrorLine(cause);
    if (claimDiagnostic()) {
      stderrTracker.write(line);
    }
    invokeStopTrigger();
    if (postExitIdle && !watchdogActive) {
      void (async () => {
        await drainStreams();
        if (watchdogActive) {
          if (watchdogExitPromise !== undefined) {
            await watchdogExitPromise;
          }
          return;
        }
        if (isStartCommand) {
          const sweep = runKillUnreaped();
          if (sweep !== undefined) {
            await sweep;
          }
        }
        if (watchdogActive && watchdogExitPromise !== undefined) {
          await watchdogExitPromise;
          return;
        }
        await waitForIsolatedBarrierIfActive();
        exitProcess(1);
      })();
    }
  };

  proc.on('uncaughtException', onFatal);
  proc.on('unhandledRejection', onFatal);

  return {
    writeOut: (text) => {
      stdoutTracker.write(text);
    },
    writeDiagnostic: (text) => {
      if (claimDiagnostic()) {
        stderrTracker.write(text === usage ? usage : formatSingleLineDiagnostic(text));
      }
    },
    isFatalActive: () => fatalActive,
    setWatchdogOptions: (options) => {
      activeOptions = options;
    },
    markStartCommand: () => {
      isStartCommand = true;
    },
    beginStop,
    registerStop: (stop) => {
      stopTrigger = stop;
      if (signalReceived || fatalActive) {
        beginStop();
        invokeStopTrigger();
      }
    },
    run: async (execute) => {
      let outcome: RunMainOutcome;
      try {
        outcome = await execute();
      } catch (cause) {
        onFatal(cause);
        outcome = { code: 1, forceExit: true };
      }
      const { code, forceExit } = outcome;
      mainDone = true;
      if (watchdogTimer !== undefined) {
        watchdogTimer.unref?.();
      } else {
        ensureWatchdog();
      }
      let unconfirmedFailure = false;
      if (isStartCommand) {
        const check = resolveUnconfirmed();
        unconfirmedFailure = typeof check === 'boolean' ? check : await check;
      }
      if (unconfirmedFailure && claimDiagnostic()) {
        stderrTracker.write(cleanStopFailureLine);
      }
      proc.exitCode = fatalActive || watchdogActive || unconfirmedFailure ? 1 : code;
      let flushed = await drainStreams();
      if (!unconfirmedFailure && isStartCommand) {
        const recheck = resolveUnconfirmed();
        const stillUnconfirmed = typeof recheck === 'boolean' ? recheck : await recheck;
        if (stillUnconfirmed) {
          unconfirmedFailure = true;
          if (claimDiagnostic()) {
            stderrTracker.write(cleanStopFailureLine);
            if (flushed) {
              flushed = await drainStreams();
            }
          }
        }
      }
      const finalStatus = fatalActive || watchdogActive || unconfirmedFailure ? 1 : code;
      proc.exitCode = finalStatus;
      if (watchdogActive) {
        if (watchdogExitPromise !== undefined) {
          await watchdogExitPromise;
          return;
        }
        if (!allStreamsFlushed()) {
          await drainStreams();
        }
        const finalSweep = runKillUnreaped();
        if (finalSweep !== undefined) {
          await finalSweep;
        }
        exitProcess(1);
        return;
      }
      if (forceExit || unconfirmedFailure || !flushed || fatalActive) {
        if (isStartCommand && finalStatus !== 0) {
          const sweep = runKillUnreaped();
          if (sweep !== undefined) {
            await sweep;
          }
        }
        if (watchdogActive && watchdogExitPromise !== undefined) {
          await watchdogExitPromise;
          return;
        }
        await waitForIsolatedBarrierIfActive();
        exitProcess(finalStatus);
        return;
      }
      postExitIdle = true;
    },
  };
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const resolved = resolve(entry);
  if (!existsSync(resolved)) return false;
  return realpathSync(resolved) === realpathSync(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) {
  const exit = createExit();
  if (process.argv[2] === 'start') {
    exit.markStartCommand();
  }
  const io: CliIo = {
    out: exit.writeOut,
    env: process.env,
    now: () => Date.now(),
  };
  const hooks: EntryPointHooks = {
    externalSignals: true,
    isFatalActive: exit.isFatalActive,
    onOptionsPrepared: (options) => {
      exit.markStartCommand();
      exit.setWatchdogOptions(options);
    },
    onStopBegin: exit.beginStop,
    registerStop: exit.registerStop,
  };
  void exit.run(() => runMainOutcome(process.argv.slice(2), io, exit.writeDiagnostic, hooks));
}
