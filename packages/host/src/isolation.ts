import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { isIP, Socket } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockFolder, parseHttpsOrigin, ticketKeyFrom } from '@flightdeck/server';
import { isName } from './names.ts';
import { destroySocket, toCloseError } from './sockets.ts';
import { canonicalizePath, pathsOverlap } from './supervisor.ts';
import type { Launch, Launched, Launcher } from './types.ts';

export type HomeCtlSandbox = 'auto' | 'systemd' | 'uid';

export interface HomeCtlConfig {
  readonly hostUid: number;
  readonly hostGid: number;
  readonly uidFirst: number;
  readonly uidCount: number;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly nodeBin: string;
  readonly serverCli: string;
  readonly domain: string;
  readonly frontDoor: string;
  readonly sandbox: HomeCtlSandbox;
  readonly memoryMax: string;
  readonly tasksMax: number;
  readonly denyPrivateNet: boolean;
  readonly allowDnsIps: readonly string[];
}

export interface HostIsolationOptions {
  readonly configPath: string;
  readonly homeCtlPath?: string;
  readonly useSudo?: boolean;
  readonly verifyRootOwned?: boolean;
  readonly enforceHostIdentity?: boolean;
}

export interface HomeCtlRemoveResult {
  readonly folderRemoved: boolean;
  readonly socketRemoved: boolean;
  readonly note?: string;
}

export interface LoadHomeCtlConfigOptions {
  readonly requireRootOwner?: boolean;
  readonly verifyBinaries?: boolean;
}

export interface HomeCtlInvocationOptions {
  readonly configPath: string;
  readonly homeCtlPath?: string;
  readonly nodeBin: string;
  readonly useSudo?: boolean;
}

export interface HomeCtlClient {
  prepareRoots(): Promise<void>;
  stop(name: string, uid: number): Promise<void>;
  kill(name: string, uid: number): Promise<void>;
  checkStopped(name: string, uid: number): Promise<void>;
  remove(name: string, uid: number): Promise<HomeCtlRemoveResult>;
  checkStoppedSync(name: string, uid: number): void;
  removeSync(name: string, uid: number): HomeCtlRemoveResult;
}

export interface HomeCtlClientOptions {
  readonly config: HomeCtlConfig;
  readonly configPath: string;
  readonly homeCtlPath?: string;
  readonly useSudo?: boolean;
}

export interface IsolatedLauncherOptions {
  readonly client: HomeCtlClient;
  readonly config: HomeCtlConfig;
  readonly configPath: string;
  readonly homeCtlPath?: string;
  readonly useSudo?: boolean;
  readonly log?: (home: string, line: string) => void;
  readonly graceMs?: number;
  readonly postKillTimeoutMs?: number;
}

const allowedEnvKeys = ['PATH', 'TZ', 'LANG', 'LC_ALL'] as const;
const minUnprivilegedId = 1_000;
const maxUid = 2_147_483_647;
const maxUidRangeCount = 65_535;
const maxDomainLength = 242;
const maxUnixSocketPathBytes = 103;
const sampleSocketHomeName = 'a'.repeat(10);
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const memoryMaxPattern = /^\d+[KMG]?$/;
const lineBreakPattern = /[\r\n\v\f\u0085\u2028\u2029]+/g;
const readyLine = 'Flightdeck is running.';
const longestLine = 16_384;
const defaultCtlGraceMs = 10_000;
const defaultCtlPostKillTimeoutMs = 2_000;
const controlTimeoutMs = 15_000;
const removeTimeoutMs = 30_000;
const maxConfigBytes = 64 * 1024;
const maxOutputBytes = 64 * 1024;

const reservedSystemDirs = new Set([
  '/',
  '/tmp',
  '/var',
  '/var/tmp',
  '/private/tmp',
  '/private/var',
  '/private/var/tmp',
  '/private/etc',
  '/run',
  '/etc',
  '/usr',
  '/home',
  '/root',
]);

function isUnderPrivateTmpPath(targetPath: string): boolean {
  return (
    targetPath === '/tmp' ||
    targetPath.startsWith('/tmp/') ||
    targetPath === '/var/tmp' ||
    targetPath.startsWith('/var/tmp/') ||
    targetPath === '/private/tmp' ||
    targetPath.startsWith('/private/tmp/') ||
    targetPath === '/private/var/tmp' ||
    targetPath.startsWith('/private/var/tmp/')
  );
}

export function assertValidSandboxPaths(
  config: Pick<HomeCtlConfig, 'dataDir' | 'socketDir'>,
  mode: 'systemd' | 'uid',
): void {
  const lexicalPaths = [resolve(config.dataDir), resolve(config.socketDir)];
  const canonicalPaths = [
    canonicalizePath(config.dataDir),
    canonicalizePath(join(config.dataDir, 'homes')),
    canonicalizePath(config.socketDir),
  ];
  for (const target of [...lexicalPaths, ...canonicalPaths]) {
    if (reservedSystemDirs.has(target)) {
      throw new Error('home-ctl dataDir and socketDir must not be reserved system directories.');
    }
    if (mode === 'systemd' && isUnderPrivateTmpPath(target)) {
      throw new Error(
        'Systemd sandbox with PrivateTmp=yes requires dataDir and socketDir outside /tmp and /var/tmp.',
      );
    }
  }
}

const privateIpDenyRules = [
  '127.0.0.0/8',
  '::1',
  '169.254.0.0/16',
  'fe80::/10',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  'fc00::/7',
] as const;

const allowedConfigKeys = new Set([
  'hostUid',
  'hostGid',
  'uidFirst',
  'uidCount',
  'dataDir',
  'socketDir',
  'nodeBin',
  'serverCli',
  'domain',
  'frontDoor',
  'sandbox',
  'memoryMax',
  'tasksMax',
  'denyPrivateNet',
  'allowDnsIps',
]);

export const defaultHomeCtlPath = fileURLToPath(new URL('./home-ctl.ts', import.meta.url));

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanSingleLine(raw: string): string {
  return raw.replace(lineBreakPattern, ' ').trim();
}

function validateAbsolutePath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || hasControlChars(raw) || !isAbsolute(raw)) {
    throw new Error(`Invalid ${label}: expected an absolute path.`);
  }
  return resolve(raw);
}

function validateStrictIntRange(raw: unknown, label: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new Error(`Invalid ${label}: expected an integer between ${min} and ${max}.`);
  }
  return raw;
}

function validateConfigDomain(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > maxDomainLength ||
    isIP(raw) !== 0 ||
    !domainPattern.test(raw)
  ) {
    throw new Error('Invalid home-ctl config domain.');
  }
  parseHttpsOrigin(`https://app.${raw}`, 'domain');
  return raw;
}

export function verifyUnheldHomeLock(homeDir: string, expectedUid: number): void {
  const lockPath = join(homeDir, 'lock.db');
  let lockStat;
  try {
    lockStat = lstatSync(lockPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
  if (!lockStat.isFile() || lockStat.nlink !== 1 || lockStat.uid !== expectedUid) {
    throw new Error('Home lock file is invalid or owned by another user.');
  }
  const unlock = lockFolder(homeDir, lockPath);
  unlock();
}

export function validateHomeUidInRange(
  uid: number,
  config: Pick<HomeCtlConfig, 'uidFirst' | 'uidCount' | 'hostUid' | 'hostGid'>,
): void {
  const end = config.uidFirst + config.uidCount - 1;
  if (
    !Number.isSafeInteger(uid) ||
    uid < minUnprivilegedId ||
    uid < config.uidFirst ||
    uid > end ||
    uid === config.hostUid ||
    uid === config.hostGid
  ) {
    throw new Error(`Invalid home UID ${String(uid)} for configured range.`);
  }
}

export function loadHomeCtlConfig(configPath: string, options?: LoadHomeCtlConfigOptions): HomeCtlConfig {
  const filePath = validateAbsolutePath(configPath, 'home-ctl config path');
  const requireRootOwner = options?.requireRootOwner === true;
  const verifyBinaries = options?.verifyBinaries !== false;

  const parentDir = dirname(filePath);
  let parentStat;
  try {
    parentStat = lstatSync(parentDir);
  } catch (cause) {
    throw new Error('Cannot inspect home-ctl config directory.', { cause });
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error('home-ctl config directory must be a plain folder.');
  }
  if ((parentStat.mode & 0o022) !== 0) {
    throw new Error('home-ctl config directory must not be writable by group or others.');
  }
  if (requireRootOwner && parentStat.uid !== 0) {
    throw new Error('home-ctl config directory must be owned by root.');
  }

  let before;
  try {
    before = lstatSync(filePath);
  } catch (cause) {
    throw new Error('Cannot inspect home-ctl config file.', { cause });
  }
  if (!before.isFile() || before.nlink !== 1) {
    throw new Error('home-ctl config must be a plain file under one name.');
  }
  if ((before.mode & 0o022) !== 0 || (before.mode & 0o7000) !== 0) {
    throw new Error('home-ctl config file must not be writable by group or others or set special bits.');
  }
  if (requireRootOwner && before.uid !== 0) {
    throw new Error('home-ctl config file must be owned by root.');
  }

  const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
  } catch (cause) {
    throw new Error('Cannot open home-ctl config file.', { cause });
  }

  let rawText: string;
  try {
    const after = fstatSync(fd);
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.uid !== before.uid ||
      after.mode !== before.mode
    ) {
      throw new Error('home-ctl config file changed while opening.');
    }
    if (after.size > maxConfigBytes) {
      throw new Error('home-ctl config file is too large.');
    }
    rawText = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new Error('home-ctl config is not valid JSON.', { cause });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('home-ctl config must be a JSON object.');
  }
  const record = parsed as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedConfigKeys.has(key)) {
      throw new Error(`Unknown home-ctl config key "${cleanSingleLine(key)}".`);
    }
  }

  const hostUid = validateStrictIntRange(record['hostUid'], 'hostUid', minUnprivilegedId, maxUid);
  const hostGid = validateStrictIntRange(record['hostGid'], 'hostGid', minUnprivilegedId, maxUid);
  const uidFirst = validateStrictIntRange(record['uidFirst'], 'uidFirst', minUnprivilegedId, maxUid);
  const uidCount = validateStrictIntRange(record['uidCount'], 'uidCount', 1, maxUidRangeCount);
  const uidEnd = uidFirst + uidCount - 1;
  if (uidEnd > maxUid) {
    throw new Error('Invalid uidFirst/uidCount range: exceeds maximum UID.');
  }
  if (hostUid >= uidFirst && hostUid <= uidEnd) {
    throw new Error('hostUid must not fall inside the home UID range.');
  }
  if (hostGid >= uidFirst && hostGid <= uidEnd) {
    throw new Error('hostGid must not fall inside the home UID range.');
  }

  const dataDir = validateAbsolutePath(record['dataDir'], 'dataDir');
  const socketDir = validateAbsolutePath(record['socketDir'], 'socketDir');
  assertValidSandboxPaths({ dataDir, socketDir }, 'uid');
  if (pathsOverlap(dataDir, socketDir)) {
    throw new Error('home-ctl socketDir must not overlap dataDir.');
  }
  if (
    Buffer.byteLength(join(socketDir, sampleSocketHomeName, 'dashboard.sock'), 'utf8') >
    maxUnixSocketPathBytes
  ) {
    throw new Error(`home-ctl socketDir path is too long (exceeds ${maxUnixSocketPathBytes} bytes).`);
  }

  const nodeBin = validateAbsolutePath(record['nodeBin'], 'nodeBin');
  const serverCli = validateAbsolutePath(record['serverCli'], 'serverCli');
  if (verifyBinaries) {
    let nodeStat;
    try {
      nodeStat = statSync(nodeBin);
    } catch (cause) {
      throw new Error('home-ctl nodeBin does not exist.', { cause });
    }
    if (!nodeStat.isFile()) {
      throw new Error('home-ctl nodeBin must be a file.');
    }
    let serverStat;
    try {
      serverStat = statSync(serverCli);
    } catch (cause) {
      throw new Error('home-ctl serverCli does not exist.', { cause });
    }
    if (!serverStat.isFile()) {
      throw new Error('home-ctl serverCli must be a file.');
    }
  }

  const domain = validateConfigDomain(record['domain']);
  const rawFrontDoor = record['frontDoor'];
  if (typeof rawFrontDoor !== 'string') {
    throw new Error('Invalid home-ctl config frontDoor.');
  }
  const frontDoor = parseHttpsOrigin(rawFrontDoor, 'frontDoor').origin;
  const expectedFrontDoor = `https://app.${domain}`;
  if (frontDoor !== expectedFrontDoor) {
    throw new Error('home-ctl config frontDoor must match https://app.<domain>.');
  }

  const rawSandbox = record['sandbox'] ?? 'auto';
  if (rawSandbox !== 'auto' && rawSandbox !== 'systemd' && rawSandbox !== 'uid') {
    throw new Error('Invalid home-ctl config sandbox mode.');
  }
  if (rawSandbox === 'systemd') {
    assertValidSandboxPaths({ dataDir, socketDir }, 'systemd');
  }

  const rawMemoryMax = record['memoryMax'] ?? '512M';
  if (typeof rawMemoryMax !== 'string' || !memoryMaxPattern.test(rawMemoryMax)) {
    throw new Error('Invalid home-ctl config memoryMax.');
  }

  const tasksMax =
    record['tasksMax'] === undefined ? 128 : validateStrictIntRange(record['tasksMax'], 'tasksMax', 16, 4096);

  const rawDenyPrivateNet = record['denyPrivateNet'] ?? true;
  if (typeof rawDenyPrivateNet !== 'boolean') {
    throw new Error('Invalid home-ctl config denyPrivateNet.');
  }

  const rawAllowDnsIps = record['allowDnsIps'] ?? [];
  if (!Array.isArray(rawAllowDnsIps)) {
    throw new Error('Invalid home-ctl config allowDnsIps.');
  }
  const allowDnsIps: string[] = [];
  for (const item of rawAllowDnsIps) {
    if (typeof item !== 'string' || isIP(item) === 0) {
      throw new Error('Invalid IP address in home-ctl config allowDnsIps.');
    }
    allowDnsIps.push(item);
  }

  return {
    hostUid,
    hostGid,
    uidFirst,
    uidCount,
    dataDir,
    socketDir,
    nodeBin,
    serverCli,
    domain,
    frontDoor,
    sandbox: rawSandbox,
    memoryMax: rawMemoryMax,
    tasksMax,
    denyPrivateNet: rawDenyPrivateNet,
    allowDnsIps,
  };
}

function parseProcStatusQuad(statusText: string, label: 'Uid:' | 'Gid:'): readonly number[] {
  for (const line of statusText.split(/\r?\n/)) {
    if (!line.startsWith(label)) continue;
    const parts = line
      .slice(label.length)
      .trim()
      .split(/\s+/)
      .filter((item) => item.length > 0);
    if (parts.length !== 4) return [];
    const values: number[] = [];
    for (const part of parts) {
      if (!/^\d+$/.test(part)) return [];
      values.push(Number(part));
    }
    return values;
  }
  return [];
}

export function parseProcStatusUids(statusText: string): readonly number[] {
  return parseProcStatusQuad(statusText, 'Uid:');
}

export function parseProcStatusGids(statusText: string): readonly number[] {
  return parseProcStatusQuad(statusText, 'Gid:');
}

export function parseProcStatusGroups(statusText: string): readonly number[] | null {
  for (const line of statusText.split(/\r?\n/)) {
    if (!line.startsWith('Groups:')) continue;
    const rest = line.slice(7).trim();
    if (rest.length === 0) return [];
    const parts = rest.split(/\s+/);
    const groups: number[] = [];
    for (const part of parts) {
      if (!/^\d+$/.test(part)) return null;
      groups.push(Number(part));
    }
    return groups;
  }
  return null;
}

export function buildSystemdIdentityGuard(uid: number, serverCli: string): string {
  if (!Number.isInteger(uid) || uid < 1000 || uid > 0x7fff_fffe) {
    throw new Error(`Invalid home UID ${String(uid)}.`);
  }
  const resolvedCli = validateAbsolutePath(serverCli, 'server CLI path');
  const uidText = String(uid);
  const cliJson = JSON.stringify(resolvedCli);
  const expectedLine = [uidText, uidText, uidText, uidText].join(' ');
  return [
    `import { readFileSync } from 'node:fs';`,
    `import { pathToFileURL } from 'node:url';`,
    `const expected = ${uidText};`,
    `const fail = () => { process.stderr.write('Refusing to start home server: process identity mismatch.\\n'); process.exit(1); };`,
    `let status = '';`,
    `try { status = readFileSync('/proc/self/status', 'utf8'); } catch { fail(); }`,
    `const lines = status.split(/\\r?\\n/);`,
    `const field = (name) => { const line = lines.find((item) => item.startsWith(name + ':')); if (line === undefined) return null; const rest = line.slice(name.length + 1).trim(); return rest === '' ? [] : rest.split(/\\s+/); };`,
    `const uidFields = field('Uid');`,
    `const gidFields = field('Gid');`,
    `const groupFields = field('Groups');`,
    `const nnpFields = field('NoNewPrivs');`,
    `const capNames = ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'];`,
    `const capsZero = capNames.every((name) => { const parts = field(name); return parts !== null && parts.length === 1 && /^0+$/.test(parts[0]); });`,
    `const runtimeOk = typeof process.getuid === 'function' && process.getuid() === expected && typeof process.geteuid === 'function' && process.geteuid() === expected && typeof process.getgid === 'function' && process.getgid() === expected && typeof process.getegid === 'function' && process.getegid() === expected && typeof process.getgroups === 'function' && process.getgroups().length === 0;`,
    `const statusOk = uidFields !== null && uidFields.join(' ') === ${JSON.stringify(expectedLine)} && gidFields !== null && gidFields.join(' ') === ${JSON.stringify(expectedLine)} && groupFields !== null && groupFields.length === 0 && nnpFields !== null && nnpFields.length === 1 && nnpFields[0] === '1' && capsZero;`,
    `if (!runtimeOk || !statusOk) fail();`,
    `await import(pathToFileURL(${cliJson}).href);`,
  ].join(' ');
}

function allowedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedEnvKeys) {
    const value = source[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function isUnderHomeOrRoot(targetPath: string): boolean {
  return (
    targetPath === '/home' ||
    targetPath.startsWith('/home/') ||
    targetPath === '/root' ||
    targetPath.startsWith('/root/')
  );
}

export function buildHomeServerArgs(config: HomeCtlConfig, name: string, ticketKey: string): string[] {
  if (!isName(name)) {
    throw new Error(`Invalid home name "${cleanSingleLine(name)}".`);
  }
  ticketKeyFrom(ticketKey);
  const homeDir = join(config.dataDir, 'homes', name);
  const homeSocketDir = join(config.socketDir, name);
  return [
    config.serverCli,
    'start',
    `--data=${homeDir}`,
    `--socket=${join(homeSocketDir, 'dashboard.sock')}`,
    `--wall-socket=${join(homeSocketDir, 'wall.sock')}`,
    '--no-mdns',
    '--hosted',
    '--stop-with-stdin',
    `--origin=https://${name}.${config.domain}`,
    `--front-door=${config.frontDoor}`,
    `--ticket-key=${ticketKey}`,
  ];
}

export function buildSystemdRunArgs(
  config: HomeCtlConfig,
  name: string,
  uid: number,
  ticketKey: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!isName(name)) {
    throw new Error(`Invalid home name "${cleanSingleLine(name)}".`);
  }
  validateHomeUidInRange(uid, config);
  const homeDir = join(config.dataDir, 'homes', name);
  const homeSocketDir = join(config.socketDir, name);
  const protectHome = ![config.nodeBin, config.serverCli, config.dataDir, config.socketDir].some(
    isUnderHomeOrRoot,
  );
  const args: string[] = [
    '--pipe',
    '--wait',
    '--collect',
    '--quiet',
    `--unit=flightdeck-home-${name}.service`,
    '-p',
    'Type=exec',
    '-p',
    `WorkingDirectory=${homeDir}`,
    '-p',
    'NoNewPrivileges=yes',
    '-p',
    'PrivateTmp=yes',
    '-p',
    'ProtectSystem=strict',
  ];
  if (protectHome) {
    args.push('-p', 'ProtectHome=yes');
  }
  args.push(
    '-p',
    `ReadWritePaths=${homeDir}`,
    '-p',
    `ReadWritePaths=${homeSocketDir}`,
    '-p',
    'ProtectKernelTunables=yes',
    '-p',
    'ProtectKernelModules=yes',
    '-p',
    'ProtectControlGroups=yes',
    '-p',
    'ProtectProc=invisible',
    '-p',
    'ProcSubset=pid',
    '-p',
    'RestrictNamespaces=yes',
    '-p',
    'RestrictSUIDSGID=yes',
    '-p',
    'LockPersonality=yes',
    '-p',
    `MemoryMax=${config.memoryMax}`,
    '-p',
    `TasksMax=${String(config.tasksMax)}`,
  );
  if (config.denyPrivateNet) {
    for (const cidr of privateIpDenyRules) {
      args.push('-p', `IPAddressDeny=${cidr}`);
    }
    for (const ip of config.allowDnsIps) {
      args.push('-p', `IPAddressAllow=${ip}`);
    }
  }
  args.push('-E', `HOME=${homeDir}`);
  const cleanEnv = allowedEnv(env);
  for (const key of allowedEnvKeys) {
    const value = cleanEnv[key];
    if (value !== undefined) {
      args.push('-E', `${key}=${value}`);
    }
  }
  args.push(
    '--',
    '/usr/bin/setpriv',
    `--reuid=${String(uid)}`,
    `--regid=${String(uid)}`,
    '--clear-groups',
    '--inh-caps=-all',
    '--no-new-privs',
    '--',
    config.nodeBin,
    '--input-type=module',
    '-e',
    buildSystemdIdentityGuard(uid, config.serverCli),
    '--',
    ...buildHomeServerArgs(config, name, ticketKey),
  );
  return args;
}

export function buildHomeCtlInvocation(
  options: HomeCtlInvocationOptions,
  subcommandArgs: readonly string[],
): { readonly file: string; readonly args: string[] } {
  const configPath = validateAbsolutePath(options.configPath, 'home-ctl config path');
  const resolvedHomeCtl =
    options.homeCtlPath !== undefined
      ? validateAbsolutePath(options.homeCtlPath, 'home-ctl path')
      : defaultHomeCtlPath;
  const isScript =
    resolvedHomeCtl.endsWith('.ts') || resolvedHomeCtl.endsWith('.js') || resolvedHomeCtl.endsWith('.mjs');
  const inner = isScript
    ? [options.nodeBin, resolvedHomeCtl, '--config', configPath, ...subcommandArgs]
    : [resolvedHomeCtl, '--config', configPath, ...subcommandArgs];
  if (options.useSudo === true) {
    return { file: 'sudo', args: ['-n', ...inner] };
  }
  return { file: inner[0]!, args: inner.slice(1) };
}

function parseRemoveResult(stdout: string): HomeCtlRemoveResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch (cause) {
    throw new Error('home-ctl remove returned invalid JSON.', { cause });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('home-ctl remove returned an invalid result object.');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record['folderRemoved'] !== 'boolean' || typeof record['socketRemoved'] !== 'boolean') {
    throw new Error('home-ctl remove result is missing boolean fields.');
  }
  const note = record['note'];
  if (note !== undefined && typeof note !== 'string') {
    throw new Error('home-ctl remove result note must be a string.');
  }
  return {
    folderRemoved: record['folderRemoved'],
    socketRemoved: record['socketRemoved'],
    ...(note !== undefined ? { note: cleanSingleLine(note) } : {}),
  };
}

function formatCtlFailure(command: string, status: number | null, stderr: string): string {
  const detail = cleanSingleLine(stderr);
  if (detail.length > 0) return detail;
  return `home-ctl ${command} failed with status ${String(status ?? 'unknown')}.`;
}

const activeIsolatedControlChildren = new Set<ChildProcess>();
const isolatedControlWaiters = new Set<() => void>();

function notifyIsolatedControlWaiters(): void {
  if (activeIsolatedControlChildren.size > 0 || isolatedControlWaiters.size === 0) return;
  const waiters = [...isolatedControlWaiters];
  isolatedControlWaiters.clear();
  for (const notify of waiters) {
    notify();
  }
}

export function hasActiveIsolatedControls(): boolean {
  return activeIsolatedControlChildren.size > 0;
}

export async function waitForActiveIsolatedControls(): Promise<void> {
  while (activeIsolatedControlChildren.size > 0) {
    await new Promise<void>((resolveWait) => {
      isolatedControlWaiters.add(resolveWait);
    });
  }
}

function runCtlAsync(
  invocationOptions: HomeCtlInvocationOptions,
  command: string,
  args: readonly string[],
  timeoutMs?: number,
): Promise<string> {
  const { file, args: fullArgs } = buildHomeCtlInvocation(invocationOptions, [command, ...args]);
  const trackControl = command === 'stop' || command === 'kill';
  return new Promise<string>((resolveOut, rejectOut) => {
    let child;
    try {
      child = spawn(file, fullArgs, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: allowedEnv(),
      });
    } catch (cause) {
      rejectOut(toCloseError(cause));
      return;
    }
    if (trackControl) {
      activeIsolatedControlChildren.add(child);
    }
    let settled = false;
    let timedOut = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (trackControl) {
        activeIsolatedControlChildren.delete(child);
        notifyIsolatedControlWaiters();
      }
      fn();
    };
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            finish(() => rejectOut(new Error(`home-ctl ${command} timed out after ${timeoutMs}ms.`)));
          }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= maxOutputBytes) return;
      const keep = chunk.subarray(0, maxOutputBytes - outBytes);
      outBytes += keep.length;
      outChunks.push(Buffer.from(keep));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= maxOutputBytes) return;
      const keep = chunk.subarray(0, maxOutputBytes - errBytes);
      errBytes += keep.length;
      errChunks.push(Buffer.from(keep));
    });
    child.on('error', (cause) => {
      if (child.pid === undefined) {
        finish(() => rejectOut(new Error(`Failed to run home-ctl ${command}: ${cause.message}`, { cause })));
      }
    });
    child.on('close', (code) => {
      if (timedOut) return;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        finish(() => resolveOut(stdout));
      } else {
        finish(() => rejectOut(new Error(formatCtlFailure(command, code, stderr))));
      }
    });
  });
}

function runCtlSync(
  invocationOptions: HomeCtlInvocationOptions,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): string {
  const { file, args: fullArgs } = buildHomeCtlInvocation(invocationOptions, [command, ...args]);
  const result = spawnSync(file, fullArgs, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: allowedEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: maxOutputBytes,
  });
  if (result.error) {
    throw new Error(`Failed to run home-ctl ${command}: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(formatCtlFailure(command, result.status, result.stderr ?? ''));
  }
  return result.stdout ?? '';
}

export function createHomeCtlClient(options: HomeCtlClientOptions): HomeCtlClient {
  const invocationOptions: HomeCtlInvocationOptions = {
    configPath: options.configPath,
    homeCtlPath: options.homeCtlPath,
    nodeBin: options.config.nodeBin,
    useSudo: options.useSudo,
  };
  const assertHomeAndUid = (name: string, uid: number) => {
    if (!isName(name)) {
      throw new Error(`Invalid home name "${cleanSingleLine(name)}".`);
    }
    validateHomeUidInRange(uid, options.config);
  };
  return {
    prepareRoots: async () => {
      await runCtlAsync(invocationOptions, 'prepare-roots', [], controlTimeoutMs);
    },
    stop: async (name, uid) => {
      assertHomeAndUid(name, uid);
      await runCtlAsync(invocationOptions, 'stop', [name, String(uid)]);
    },
    kill: async (name, uid) => {
      assertHomeAndUid(name, uid);
      await runCtlAsync(invocationOptions, 'kill', [name, String(uid)]);
    },
    checkStopped: async (name, uid) => {
      assertHomeAndUid(name, uid);
      await runCtlAsync(invocationOptions, 'check-stopped', [name, String(uid)], controlTimeoutMs);
    },
    remove: async (name, uid) => {
      assertHomeAndUid(name, uid);
      const out = await runCtlAsync(invocationOptions, 'remove', [name, String(uid)], removeTimeoutMs);
      return parseRemoveResult(out);
    },
    checkStoppedSync: (name, uid) => {
      assertHomeAndUid(name, uid);
      runCtlSync(invocationOptions, 'check-stopped', [name, String(uid)], controlTimeoutMs);
    },
    removeSync: (name, uid) => {
      assertHomeAndUid(name, uid);
      const out = runCtlSync(invocationOptions, 'remove', [name, String(uid)], removeTimeoutMs);
      return parseRemoveResult(out);
    },
  };
}

function writeLog(log: ((home: string, line: string) => void) | undefined, home: string, line: string): void {
  if (!log) return;
  try {
    const out: unknown = log(home, line);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && 'then' in out) {
      const then = (out as { then?: unknown }).then;
      if (typeof then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    }
  } catch {
    void 0;
  }
}

function pipeLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string, whole: boolean) => void,
  active?: () => boolean,
): void {
  if (!stream) return;
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let rest = '';
  let continued = false;
  const emit = (raw: string, whole: boolean) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    try {
      onLine(line, whole);
    } catch {
      void 0;
    }
  };
  stream.on('data', (chunk: Buffer | string) => {
    if (active && !active()) {
      rest = '';
      continued = false;
      return;
    }
    rest += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let newline = rest.indexOf('\n');
    while (newline >= 0) {
      const whole = !continued;
      continued = false;
      emit(rest.slice(0, newline), whole);
      rest = rest.slice(newline + 1);
      newline = rest.indexOf('\n');
    }
    while (rest.length > longestLine) {
      continued = true;
      emit(rest.slice(0, longestLine), false);
      rest = rest.slice(longestLine);
    }
  });
  stream.on('end', () => {
    if (active && !active()) {
      rest = '';
      continued = false;
      return;
    }
    rest += decoder.decode();
    while (rest.length > longestLine) {
      continued = true;
      emit(rest.slice(0, longestLine), false);
      rest = rest.slice(longestLine);
    }
    if (rest.length > 0) {
      emit(rest, false);
      rest = '';
    }
    continued = false;
  });
  stream.on('error', () => undefined);
}

export function isolatedLauncher(options: IsolatedLauncherOptions): Launcher {
  const { client, config, log } = options;
  const graceMs = Math.max(0, options.graceMs ?? defaultCtlGraceMs);
  const postKillTimeoutMs = Math.max(0, options.postKillTimeoutMs ?? defaultCtlPostKillTimeoutMs);
  const invocationOptions: HomeCtlInvocationOptions = {
    configPath: options.configPath,
    homeCtlPath: options.homeCtlPath,
    nodeBin: config.nodeBin,
    useSudo: options.useSudo,
  };

  return (launch: Launch): Launched => {
    if (launch.uid === undefined || launch.sockets === undefined) {
      throw new Error(`Isolated launch for home "${launch.name}" requires uid and Unix sockets.`);
    }
    if (!isName(launch.name)) {
      throw new Error(`Invalid home name "${cleanSingleLine(launch.name)}".`);
    }
    const uid = launch.uid;
    validateHomeUidInRange(uid, config);
    const { file, args } = buildHomeCtlInvocation(invocationOptions, [
      'run',
      launch.name,
      String(uid),
      `--ticket-key=${launch.ticketKey}`,
    ]);
    let child;
    try {
      child = spawn(file, args, {
        detached: false,
        shell: false,
        stdio: ['pipe', 'pipe', log ? 'pipe' : 'ignore'],
        env: allowedEnv(),
      });
    } catch {
      const done = Promise.resolve();
      const never = new Promise<void>(() => undefined);
      return { ready: never, exited: done, stop: () => done };
    }

    if (child.stdin) {
      child.stdin.on('error', () => undefined);
      if (child.stdin instanceof Socket) child.stdin.unref();
    }

    let ended = false;
    let childEnded = false;
    let pendingControlCount = 0;
    let closeObserved = false;
    let exitObserved = child.exitCode !== null || child.signalCode !== null;
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;
    let controlDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let stopError: Error | undefined;
    let rejectStopFn: ((cause: Error) => void) | undefined;
    let stopOutcomePromise: Promise<void> | undefined;
    let resolveReady: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const markReady = () => {
      if (ended || childEnded || stopping || !resolveReady) return;
      const settle = resolveReady;
      resolveReady = undefined;
      settle();
    };

    pipeLines(
      child.stdout,
      (line, whole) => {
        if (whole && line === readyLine) {
          markReady();
        }
        writeLog(log, launch.name, line);
      },
      log ? undefined : () => resolveReady !== undefined,
    );
    if (log) {
      pipeLines(child.stderr, (line) => {
        writeLog(log, launch.name, line);
      });
    }

    const clearAllTimers = () => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (postKillTimer !== undefined) {
        clearTimeout(postKillTimer);
        postKillTimer = undefined;
      }
      if (controlDeadlineTimer !== undefined) {
        clearTimeout(controlDeadlineTimer);
        controlDeadlineTimer = undefined;
      }
    };

    const forceFinish = () => {
      if (ended) return;
      ended = true;
      resolveReady = undefined;
      clearAllTimers();
      if (child.stdin) {
        destroySocket(child.stdin);
      }
      resolveExited();
    };

    const maybeCompleteExit = () => {
      if (ended || !childEnded || pendingControlCount > 0) return;
      forceFinish();
    };

    const failStop = (message: string) => {
      if (stopError !== undefined) return;
      stopError = new Error(message);
      rejectStopFn?.(stopError);
    };

    const startControlDeadline = () => {
      if (ended || postKillTimer !== undefined || controlDeadlineTimer !== undefined) return;
      controlDeadlineTimer = setTimeout(() => {
        controlDeadlineTimer = undefined;
        if (ended || pendingControlCount === 0) return;
        resolveReady = undefined;
        if (child.stdin) {
          destroySocket(child.stdin);
        }
        failStop(
          `Isolated stop for home "${launch.name}" timed out ${postKillTimeoutMs}ms waiting for control command.`,
        );
      }, postKillTimeoutMs);
    };

    const trackControlOp = (op: () => Promise<void>) => {
      pendingControlCount += 1;
      void Promise.resolve()
        .then(op)
        .catch(() => undefined)
        .finally(() => {
          pendingControlCount -= 1;
          maybeCompleteExit();
        });
    };

    const markChildEnded = () => {
      if (childEnded) return;
      childEnded = true;
      resolveReady = undefined;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (child.stdin) {
        destroySocket(child.stdin);
      }
      if (pendingControlCount === 0) {
        maybeCompleteExit();
      } else {
        startControlDeadline();
      }
    };

    child.on('error', () => {
      if (child.pid === undefined) {
        markChildEnded();
      }
    });
    child.once('exit', () => {
      exitObserved = true;
      if (child.stdin) {
        destroySocket(child.stdin);
      }
      if (closeObserved) {
        markChildEnded();
      }
    });
    child.on('close', () => {
      closeObserved = true;
      if (child.pid === undefined || exitObserved) {
        markChildEnded();
      }
    });

    return {
      ready,
      exited,
      stop(): Promise<void> {
        if (ended) {
          return exited;
        }
        if (stopOutcomePromise !== undefined) {
          return stopOutcomePromise;
        }
        stopping = true;
        resolveReady = undefined;
        stopOutcomePromise = new Promise<void>((resolveStop, rejStop) => {
          rejectStopFn = rejStop;
          void exited.then(() => {
            if (stopError !== undefined) {
              return;
            }
            resolveStop();
          });
        });
        stopOutcomePromise.catch(() => undefined);

        if (child.stdin) {
          destroySocket(child.stdin);
        }
        trackControlOp(() => client.stop(launch.name, uid));

        const startPostKillTimer = () => {
          postKillTimer = setTimeout(() => {
            postKillTimer = undefined;
            if (ended) return;
            resolveReady = undefined;
            if (child.stdin) {
              destroySocket(child.stdin);
            }
            failStop(`Isolated stop for home "${launch.name}" timed out ${postKillTimeoutMs}ms after kill.`);
          }, postKillTimeoutMs);
        };

        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (ended || childEnded) return;
          trackControlOp(() => client.kill(launch.name, uid));
          startPostKillTimer();
        }, graceMs);

        return stopOutcomePromise;
      },
    };
  };
}
