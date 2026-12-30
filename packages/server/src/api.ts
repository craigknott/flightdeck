import { type KeyObject, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { extname, join, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import {
  automation as automationSchema,
  InputError,
  locationSource,
  placeSettings as placeSettingsSchema,
  playlistEntry as playlistEntrySchema,
  pluginId as pluginIdSchema,
  RestartError,
  themeChoice,
  thingKey as thingKeySchema,
} from '@flightdeck/engine';
import { getRequestListener, type HttpBindings } from '@hono/node-server';
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { type WebSocket, WebSocketServer } from 'ws';
import { z, ZodError } from 'zod';
import {
  AccessError,
  type Caller,
  scope as scopeSchema,
  ThrottledError,
  type Token,
  wallId,
  wallLocation,
} from './access.ts';
import { ConfigValidationError, type Deck, maxMediaBytes, rgb565ToPng, type SettingsPatch } from './deck.ts';
import { type Disk, realDisk } from './disk.ts';
import {
  isAllowedDashboardHost,
  isHostedDashboardHost,
  isSameOrigin,
  normalizeAddress,
  parseHttpsOrigin,
} from './hosts.ts';
import type { WallInfo } from './hub.ts';
import { BusyError } from './password.ts';
import { bindOf, type TicketClaims, TicketGate, ticketKeyFrom } from './ticket.ts';
import { ConflictError, SecretUseError } from './vault.ts';

export interface HostedOptions {
  readonly origin: string;
  readonly frontDoor: string;
  readonly ticketKey: string;
}

export interface ValidatedHosted {
  readonly origin: string;
  readonly host: string;
  readonly homeLabel: string;
  readonly frontDoor: string;
  readonly key: KeyObject;
}

export function validateHostedOptions(hosted: HostedOptions): ValidatedHosted {
  if (!hosted.origin) {
    throw new Error('Hosted mode requires an origin (https://<hostname>).');
  }
  if (!hosted.frontDoor) {
    throw new Error('Hosted mode requires a frontDoor address (https://<hostname>).');
  }
  if (!hosted.ticketKey) {
    throw new Error('Hosted mode requires a ticketKey.');
  }
  const origin = parseHttpsOrigin(hosted.origin, 'origin');
  const frontDoor = parseHttpsOrigin(hosted.frontDoor, 'front door');
  const key = ticketKeyFrom(hosted.ticketKey);
  const homeLabel = origin.host.split('.')[0] ?? origin.host;
  return {
    origin: origin.origin,
    host: origin.host,
    homeLabel,
    frontDoor: frontDoor.origin,
    key,
  };
}

export interface ApiOptions {
  readonly deck: Deck;
  readonly allowedHosts?: readonly string[];
  readonly dashboardDir?: string;
  readonly hosted?: HostedOptions;
  readonly startedAt?: number;
  readonly now?: () => number;
  readonly disk?: Disk;
}

export interface ApiHandle {
  readonly app: Hono<{ Bindings: HttpBindings }>;
  readonly server: Server;
  readonly wss: WebSocketServer;
  readonly close: () => Promise<void>;
}

const defaultSessionCookieName = 'fd_session';
const hostedSessionCookieName = '__Host-fd-session';
const hostedSignInCookieName = '__Host-fd-signin';
const signInValuePattern = /^[A-Za-z0-9_-]{43}$/;
const signInMaxAge = 600;
const sessionMaxAge = 90 * 86_400;
const maxJsonBytes = 1024 * 1024;
const maxLeaveBytes = 2048;
const leaveDecoder = new TextDecoder('utf-8', { fatal: true });
const maxWsClients = 20;
const backpressureBytes = 32_768;
const terminateBytes = 512 * 1024;
const heartbeatMs = 30_000;
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
const idPattern = /^[a-z0-9][a-z0-9-]*$/;
const sessionIdPattern = /^[0-9a-f]{64}$/;
const tokenIdPattern = /^[0-9a-f]{12}$/;

const staticTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const dashboardCsp =
  "default-src 'self'; img-src 'self' data: blob: https://tile.openstreetmap.org; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

const ticketPageCsp =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

const hostedHsts = 'max-age=31536000; includeSubDomains';

const ticketAcceptedHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="refresh" content="0;url=/" />
    <title>Flightdeck</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #090a0d; color: #edf0f6; font-family: system-ui, sans-serif; }
      a { color: #f5a623; }
    </style>
  </head>
  <body>
    <p><a href="/">Continue to Flightdeck</a></p>
  </body>
</html>
`;

const ticketRefusedHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign-in failed — Flightdeck</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #090a0d; color: #edf0f6; font-family: system-ui, sans-serif; padding: 24px; }
      main { max-width: 360px; background: #111319; border: 1px solid rgba(255, 255, 255, 0.16); border-radius: 10px; padding: 24px; }
      h1 { margin: 0 0 8px; font-size: 20px; }
      p { margin: 0 0 18px; color: #9aa3b2; font-size: 14px; }
      a { display: inline-block; padding: 8px 14px; border-radius: 6px; background: #f5a623; color: #111317; font-weight: 600; text-decoration: none; font-size: 13px; }
    </style>
  </head>
  <body>
    <main>
      <h1>Sign-in did not work</h1>
      <p>That sign-in link could not be used. Start a new sign-in to continue.</p>
      <a href="/auth/sign-in">Sign in again</a>
    </main>
  </body>
</html>
`;

class HttpError extends Error {
  override readonly name = 'HttpError';
  readonly status: 400 | 401 | 403 | 404 | 413;

  constructor(status: 400 | 401 | 403 | 404 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

class PayloadTooLargeError extends Error {
  override readonly name = 'PayloadTooLargeError';
}

const setupBody = z.object({
  code: z.string().min(1).max(32),
  password: z.string().min(1).max(2000),
  label: z.string().max(120).optional(),
});

const loginBody = z.object({
  password: z.string().min(1).max(2000),
  label: z.string().max(120).optional(),
});

const passwordBody = z.object({
  before: z.string().min(1).max(2000),
  after: z.string().min(1).max(2000),
});

const tokenBody = z.object({
  name: z.string().trim().min(1).max(80),
  scope: scopeSchema,
  input: z.record(z.string(), z.json()).default({}),
  inUrl: z.boolean().default(false),
  expires: z.number().int().positive().nullable().default(null),
});

const showBody = z.object({
  screen: thingKeySchema,
  sample: z.number().int().min(0).max(50).optional(),
  item: z.string().min(1).max(200).optional(),
  seconds: z.number().int().min(3).max(3600).default(20),
});

const pluginSaveBody = z.object({
  on: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  revision: z.string().min(1).max(64).optional(),
});

const refreshBody = z.object({
  job: z.string().min(1).max(60).optional(),
});

const approveWallBody = z.object({
  name: z.string().trim().min(1).max(60),
  address: z.string().trim().min(1).max(80).nullable().optional(),
});

const pairWallBody = z.object({
  number: z
    .string()
    .max(256, 'Enter the six-digit number shown on the wall.')
    .transform((value) => value.replaceAll(/\s/g, ''))
    .refine((value) => /^\d{6}$/.test(value), 'Enter the six-digit number shown on the wall.'),
  name: z.string().trim().min(1).max(60),
  again: z.boolean().default(false),
});

const updateWallBody = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  update: z.string().trim().min(1).max(32).nullable().optional(),
  location: wallLocation.nullable().optional(),
});

function wallsFor(caller: Caller, walls: readonly WallInfo[]): readonly WallInfo[] {
  return caller.kind === 'owner' ? walls : walls.map((wall) => ({ ...wall, location: null }));
}

function isValidLocale(locale: string): boolean {
  try {
    if (Intl.getCanonicalLocales(locale).length !== 1) return false;
    new Intl.DateTimeFormat(locale);
    return true;
  } catch {
    return false;
  }
}

const fullDisplayBody = z
  .object({
    on: z.boolean(),
    brightness: z.int().min(0).max(100),
    theme: themeChoice,
    themeStrength: z.number().min(0).max(1),
    transition: z.union([z.enum(['auto', 'none']), thingKeySchema]),
    clock: z.boolean(),
    seconds: z.int().min(3).max(300),
    frameRate: z.int().min(4).max(20),
  })
  .strict();

const settingsPatchBody = z
  .object({
    revision: z.string().min(1).max(64).optional(),
    place: placeSettingsSchema
      .refine((value) => isValidLocale(value.locale), {
        path: ['locale'],
        message: 'Use a valid locale such as en-US.',
      })
      .optional(),
    locationSource: locationSource.optional(),
    display: fullDisplayBody.optional(),
    panel: z
      .object({ width: z.literal(128), height: z.literal(64) })
      .strict()
      .optional(),
    playlist: z.array(playlistEntrySchema).max(200).optional(),
    automations: z.array(automationSchema).max(100).optional(),
  })
  .strict();

const displayPatchBody = z
  .object({
    on: z.boolean().optional(),
    brightness: z.int().min(0).max(100).optional(),
    theme: themeChoice.optional(),
    themeStrength: z.number().min(0).max(1).optional(),
    transition: z.union([z.enum(['auto', 'none']), thingKeySchema]).optional(),
    clock: z.boolean().optional(),
    seconds: z.int().min(3).max(300).optional(),
    frameRate: z.int().min(4).max(20).optional(),
    revision: z.string().min(1).max(64).optional(),
  })
  .strict();

const cookieAuthRoutes = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/logout']);
const disabledHostedAuthPaths = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/password']);

function accessErrorStatus(message: string): 400 | 401 | 409 {
  if (/already has a password/i.test(message)) return 409;
  if (/at least|at most|keys already|not approved/i.test(message)) return 400;
  return 401;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripUnsafeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUnsafeKeys);
  if (!isPlainObject(value)) return value;
  const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    if (unsafeKeys.has(key)) continue;
    clean[key] = stripUnsafeKeys(item);
  }
  return clean;
}

function copySafeEntries(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (unsafeKeys.has(key)) continue;
    target[key] = stripUnsafeKeys(value);
  }
}

async function readBodyBytes(request: Request, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (signal?.aborted) throw new HttpError(400, 'Server is shutting down.');
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    throw new PayloadTooLargeError('The request body is too large.');
  }
  const stream = request.body as ReadableStream<Uint8Array> | null;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (signal?.aborted) throw new HttpError(400, 'Server is shutting down.');
      if (chunk.done) break;
      const value = chunk.value;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new PayloadTooLargeError('The request body is too large.');
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function readJson(
  c: Context<{ Bindings: HttpBindings }>,
  {
    maxBytes = maxJsonBytes,
    allowEmpty = false,
    signal,
  }: { maxBytes?: number; allowEmpty?: boolean; signal?: AbortSignal } = {},
): Promise<unknown> {
  const bytes = await readBodyBytes(c.req.raw, maxBytes, signal);
  if (bytes.byteLength === 0) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Send a JSON body.');
  }
  const text = Buffer.from(bytes).toString('utf8').trim();
  if (text.length === 0) {
    if (allowEmpty) return {};
    throw new HttpError(400, 'Send a JSON body.');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

const malformedBearer = Symbol('malformed');

function bearerSecret(header: string | undefined): string | typeof malformedBearer | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? malformedBearer;
}

function clientAddress(c: Context<{ Bindings: HttpBindings }>): string {
  return normalizeAddress(c.env?.incoming?.socket?.remoteAddress) || 'local';
}

function isSecureRequest(c: Context<{ Bindings: HttpBindings }>): boolean {
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

function publicToken(token: Deck['access']['tokens'][number]) {
  return {
    id: token.id,
    name: token.name,
    scope: token.scope,
    input: token.input,
    inUrl: token.inUrl,
    created: token.created,
    used: token.used,
    expires: token.expires,
  };
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function parseBoundedNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function readCookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    if (part.slice(0, equals).trim() !== name) continue;
    const raw = part.slice(equals + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function resolveDashboardFile(rootReal: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return undefined;
  const relative = decoded.replace(/^\/+/, '');
  const segments = relative.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) return undefined;
  const target = segments.length === 0 ? join(rootReal, 'index.html') : join(rootReal, ...segments);
  if (!existsSync(target)) {
    if (extname(segments.at(-1) ?? '') === '') {
      const index = join(rootReal, 'index.html');
      return existsSync(index) ? index : undefined;
    }
    return undefined;
  }
  const info = lstatSync(target);
  if (info.isSymbolicLink() || !info.isFile()) return undefined;
  const resolved = realpathSync(target);
  if (!resolved.startsWith(rootReal + sep)) return undefined;
  return resolved;
}

function writeUpgradeError(socket: Duplex, status: number, text: string, hsts = false): void {
  const extra = hsts ? `Strict-Transport-Security: ${hostedHsts}\r\n` : '';
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\n${extra}Connection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
  );
  socket.destroy();
}

export function createApi({
  deck,
  allowedHosts,
  dashboardDir,
  hosted,
  startedAt,
  now,
  disk = realDisk,
}: ApiOptions): ApiHandle {
  const parsedHosted = hosted ? validateHostedOptions(hosted) : undefined;
  const clock = now ?? Date.now;
  const activeSessionCookieName = parsedHosted ? hostedSessionCookieName : defaultSessionCookieName;
  const ticketGate = parsedHosted
    ? new TicketGate({
        key: parsedHosted.key,
        home: parsedHosted.host,
        startedAt: startedAt ?? clock(),
        now: clock,
        file: join(deck.folder.path, 'tickets.json'),
        disk,
        onClockBehind: () => {
          deck.note(
            'The clock of this machine went back by more than 5 seconds. Sign-in may fail until the clock passes the time it had before.',
          );
        },
      })
    : undefined;
  const checkDashboardHost = (rawHost: string | undefined): boolean =>
    parsedHosted
      ? isHostedDashboardHost(rawHost, parsedHosted.host)
      : isAllowedDashboardHost(rawHost, allowedHosts);

  const setSessionCookie = (c: Context<{ Bindings: HttpBindings }>, secret: string): void => {
    setCookie(c, activeSessionCookieName, secret, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: sessionMaxAge,
      secure: parsedHosted !== undefined || isSecureRequest(c),
    });
  };

  const clearSessionCookie = (c: Context<{ Bindings: HttpBindings }>): void => {
    deleteCookie(c, activeSessionCookieName, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      secure: parsedHosted !== undefined || isSecureRequest(c),
    });
  };

  const app = new Hono<{ Bindings: HttpBindings }>();
  const start = deck.startNumber;
  let wallsSeq = 0;
  const nextWallsOrder = () => {
    wallsSeq += 1;
    return { start, n: wallsSeq };
  };
  const orderedWalls = (caller?: Caller) => {
    const raw = deck.hub.list();
    const wallsOrder = nextWallsOrder();
    return {
      walls: caller ? wallsFor(caller, raw) : raw,
      pairByNumber: deck.hub.pairsByNumber,
      waiting: deck.hub.waiting,
      wallsOrder,
    };
  };
  const wallChanges = new WeakSet<Request>();
  const shutdownController = new AbortController();
  const readRequestJson = (
    c: Context<{ Bindings: HttpBindings }>,
    options: { maxBytes?: number; allowEmpty?: boolean } = {},
  ) => readJson(c, { ...options, signal: shutdownController.signal });
  const dashboardReal =
    dashboardDir && existsSync(join(dashboardDir, 'index.html')) ? realpathSync(dashboardDir) : undefined;

  const authenticate = (c: Context<{ Bindings: HttpBindings }>): Caller | 'invalid' | undefined => {
    const secret = bearerSecret(c.req.header('authorization'));
    if (secret !== undefined) {
      if (secret === malformedBearer) return 'invalid';
      const token = deck.access.token(secret);
      return token ? { kind: 'token', token } : 'invalid';
    }
    const cookie = getCookie(c, activeSessionCookieName);
    if (!cookie) return undefined;
    const session = deck.access.session(cookie);
    return session ? { kind: 'owner', session } : undefined;
  };

  const requireCaller = (
    c: Context<{ Bindings: HttpBindings }>,
    level: 'owner' | 'control' | 'read',
  ): Caller => {
    const caller = authenticate(c);
    if (caller === undefined || caller === 'invalid') {
      throw new HttpError(401, 'Sign in to continue.');
    }
    if (level === 'owner' && caller.kind !== 'owner') {
      throw new HttpError(403, 'Only a signed-in owner can do this.');
    }
    if (level === 'control' && caller.kind === 'token' && caller.token.scope !== 'control') {
      throw new HttpError(403, 'This key does not allow changing Flightdeck.');
    }
    if (
      level === 'read' &&
      caller.kind === 'token' &&
      caller.token.scope !== 'read' &&
      caller.token.scope !== 'control'
    ) {
      throw new HttpError(403, 'This key cannot read the dashboard.');
    }
    return caller;
  };

  const requireWallOwner = (c: Context<{ Bindings: HttpBindings }>): void => {
    requireCaller(c, 'owner');
    wallChanges.add(c.req.raw);
  };

  app.use('*', async (c, next) => {
    if (parsedHosted) {
      c.header('Strict-Transport-Security', hostedHsts);
    }
    if (!checkDashboardHost(c.req.header('host'))) {
      return c.json({ error: 'This host name is not allowed.' }, 403);
    }
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    const path = c.req.path;
    if (path.startsWith('/api/') || path.startsWith('/hooks/')) {
      c.header('Cache-Control', 'no-store');
      c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    }
    await next();
    if (parsedHosted) {
      c.res.headers.set('Strict-Transport-Security', hostedHsts);
    }
  });

  app.use('/api/*', async (c, next) => {
    if (parsedHosted && disabledHostedAuthPaths.has(c.req.path)) {
      return c.json({ error: 'Not found.' }, 404);
    }
    const method = c.req.method;
    if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      const secret = bearerSecret(c.req.header('authorization'));
      const validBearer =
        !cookieAuthRoutes.has(c.req.path) &&
        secret !== undefined &&
        secret !== malformedBearer &&
        deck.access.token(secret) !== undefined;
      if (!validBearer) {
        const same = isSameOrigin({
          host: c.req.header('host'),
          origin: c.req.header('origin'),
          referer: c.req.header('referer'),
          secFetchSite: c.req.header('sec-fetch-site'),
          expectedOrigin: parsedHosted?.origin,
        });
        if (!same) {
          return c.json({ error: 'Requests that make changes must come from Flightdeck itself.' }, 403);
        }
      }
    }
    await next();
  });

  app.onError((cause, c) => {
    if (parsedHosted) {
      c.header('Strict-Transport-Security', hostedHsts);
    }
    const withWalls = <T extends object>(body: T): T =>
      wallChanges.has(c.req.raw) ? { ...body, ...orderedWalls() } : body;
    if (cause instanceof ThrottledError) {
      c.header('Retry-After', String(cause.seconds));
      return c.json(withWalls({ error: cause.message }), 429);
    }
    if (cause instanceof BusyError) {
      c.header('Retry-After', '2');
      return c.json(withWalls({ error: cause.message }), 503);
    }
    if (cause instanceof HttpError) {
      return c.json(withWalls({ error: cause.message }), cause.status);
    }
    if (cause instanceof PayloadTooLargeError) {
      return c.json(withWalls({ error: cause.message }), 413);
    }
    if (cause instanceof AccessError) {
      return c.json(withWalls({ error: cause.message }), accessErrorStatus(cause.message));
    }
    if (cause instanceof ConflictError) {
      return c.json(withWalls({ error: cause.message }), 409);
    }
    if (cause instanceof ConfigValidationError) {
      return c.json(withWalls({ error: cause.message, issues: cause.issues }), 400);
    }
    if (cause instanceof SecretUseError) {
      return c.json(withWalls({ error: cause.message, path: cause.path }), 400);
    }
    if (cause instanceof InputError) {
      return c.json(withWalls({ error: cause.message }), 400);
    }
    if (cause instanceof ZodError) {
      const issue = cause.issues[0];
      const place = issue?.path.join('.');
      return c.json(
        withWalls({ error: `${place ? `${place}: ` : ''}${issue?.message ?? 'Invalid input.'}` }),
        400,
      );
    }
    if (cause instanceof RestartError) {
      return c.json(withWalls({ error: cause.message }), 503);
    }
    return c.json(withWalls({ error: 'Something went wrong.' }), 500);
  });

  if (parsedHosted && ticketGate) {
    app.get('/auth/sign-in', (c) => {
      const kept = getCookie(c, hostedSignInCookieName);
      const nonce =
        kept !== undefined && signInValuePattern.test(kept) ? kept : randomBytes(32).toString('base64url');
      setCookie(c, hostedSignInCookieName, nonce, {
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        maxAge: signInMaxAge,
      });
      c.header('Cache-Control', 'no-store');
      const target = `${parsedHosted.frontDoor}/sign-in?home=${encodeURIComponent(parsedHosted.homeLabel)}&bind=${encodeURIComponent(bindOf(nonce))}`;
      return c.redirect(target, 302);
    });

    app.get('/auth/ticket', (c) => {
      const signInValue = getCookie(c, hostedSignInCookieName);
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      c.header('Content-Security-Policy', ticketPageCsp);
      const tickets = c.req.queries('t') ?? [];
      const bind = signInValue !== undefined && signInValue.length > 0 ? bindOf(signInValue) : undefined;
      let claims: TicketClaims | undefined;
      for (const rawTicket of tickets) {
        const accepted = rawTicket.length > 0 ? ticketGate.accept(rawTicket, bind) : undefined;
        if (tickets.length === 1) claims = accepted;
      }
      if (!claims) {
        return c.html(ticketRefusedHtml, 403);
      }
      deleteCookie(c, hostedSignInCookieName, {
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      });
      const secret = deck.access.createSession(c.req.header('user-agent') ?? 'Browser');
      setSessionCookie(c, secret);
      return c.html(ticketAcceptedHtml, 200);
    });

    app.post('/auth/leave', async (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (mediaType !== 'text/plain') {
        throw new HttpError(400, 'Send the leave word as text/plain.');
      }
      const bytes = await readBodyBytes(c.req.raw, maxLeaveBytes, shutdownController.signal);
      let word: string;
      try {
        word = leaveDecoder.decode(bytes);
      } catch {
        return c.json({ error: 'Leave word refused.' }, 403);
      }
      if (!ticketGate.acceptLeave(word)) {
        return c.json({ error: 'Leave word refused.' }, 403);
      }
      const wallIds = deck.access.walls.map((wall) => wall.id);
      for (const id of wallIds) {
        await deck.removeWall(id);
      }
      await deck.hub.flush();
      deck.access.signOutAll();
      deck.note(
        `Home leaving: removed ${wallIds.length} wall${wallIds.length === 1 ? '' : 's'} and ended all sessions.`,
      );
      return c.json({ walls: wallIds.length }, 200);
    });

    app.all('/auth/*', (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Referrer-Policy', 'no-referrer');
      return c.text('Not found.', 404);
    });
  }

  app.get('/api/auth/status', (c) => {
    const caller = authenticate(c);
    const active = caller !== undefined && caller !== 'invalid' ? caller : undefined;
    return c.json({
      hosted: parsedHosted !== undefined,
      setupRequired: parsedHosted === undefined && deck.access.setupCode !== undefined,
      authenticated: active !== undefined,
      role: active?.kind === 'owner' ? 'owner' : active?.kind === 'token' ? active.token.scope : null,
      sessionId: active?.kind === 'owner' ? active.session.id : null,
    });
  });

  app.post('/api/auth/setup', async (c) => {
    const parsed = setupBody.parse(await readRequestJson(c));
    const secret = await deck.access.setUp(
      parsed.code,
      parsed.password,
      parsed.label ?? c.req.header('user-agent') ?? 'Browser',
      clientAddress(c),
    );
    setSessionCookie(c, secret);
    return c.json({ ok: true });
  });

  app.post('/api/auth/login', async (c) => {
    const parsed = loginBody.parse(await readRequestJson(c));
    const secret = await deck.access.signIn(
      parsed.password,
      parsed.label ?? c.req.header('user-agent') ?? 'Browser',
      clientAddress(c),
    );
    setSessionCookie(c, secret);
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    const caller = authenticate(c);
    if (caller !== undefined && caller !== 'invalid' && caller.kind === 'owner') {
      deck.access.signOut(caller.session.id);
    }
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  app.post('/api/auth/password', async (c) => {
    const caller = requireCaller(c, 'owner');
    if (caller.kind !== 'owner') throw new HttpError(403, 'Owner access required.');
    const parsed = passwordBody.parse(await readRequestJson(c));
    await deck.access.changePassword(parsed.before, parsed.after, caller.session.id, clientAddress(c));
    return c.json({ ok: true });
  });

  app.get('/api/auth/sessions', (c) => {
    const caller = requireCaller(c, 'owner');
    const currentId = caller.kind === 'owner' ? caller.session.id : null;
    return c.json({
      sessions: deck.access.sessions.map((session) => ({
        ...session,
        current: session.id === currentId,
      })),
    });
  });

  app.delete('/api/auth/sessions/:id', (c) => {
    requireCaller(c, 'owner');
    const id = c.req.param('id');
    if (!sessionIdPattern.test(id)) throw new HttpError(400, 'Invalid session id.');
    deck.access.signOut(id);
    return c.json({ ok: true });
  });

  app.post('/api/auth/sessions/others/revoke', (c) => {
    const caller = requireCaller(c, 'owner');
    if (caller.kind !== 'owner') throw new HttpError(403, 'Owner access required.');
    deck.access.signOutOthers(caller.session.id);
    return c.json({ ok: true });
  });

  app.get('/api/auth/tokens', (c) => {
    requireCaller(c, 'owner');
    return c.json({ tokens: deck.access.tokens.map(publicToken) });
  });

  app.post('/api/auth/tokens', async (c) => {
    requireCaller(c, 'owner');
    const parsed = tokenBody.parse(await readRequestJson(c));
    const safeInput = stripUnsafeKeys(parsed.input) as Token['input'];
    const { secret, token } = deck.access.createToken({ ...parsed, input: safeInput });
    return c.json({ secret, token: publicToken(token) }, 201);
  });

  app.delete('/api/auth/tokens/:id', (c) => {
    requireCaller(c, 'owner');
    const id = c.req.param('id');
    if (!tokenIdPattern.test(id)) throw new HttpError(400, 'Invalid key id.');
    deck.access.revokeToken(id);
    return c.json({ ok: true });
  });

  app.get('/api/state', (c) => {
    const caller = requireCaller(c, 'read');
    return c.json({
      ...deck.state(),
      revision: deck.vault.revision,
      panel: deck.vault.settings.panel,
      firmware: deck.firmware.status(),
      ...orderedWalls(caller),
    });
  });

  app.get('/api/frame.png', async (c) => {
    requireCaller(c, 'read');
    const { width, height } = deck.vault.settings.panel;
    const scale = parseBoundedInt(c.req.query('scale'), 4, 1, 12);
    const led = c.req.query('led') !== '0' && c.req.query('led') !== 'false';
    const png = await rgb565ToPng(await deck.picture(), { width, height, scale, led });
    return new Response(new Uint8Array(png), {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/api/logs', (c) => {
    requireCaller(c, 'read');
    const limit = parseBoundedInt(c.req.query('limit'), 200, 1, 500);
    return c.json({ logs: deck.logs(limit) });
  });

  app.post('/api/display', async (c) => {
    requireCaller(c, 'control');
    const { revision, on, brightness, theme, themeStrength, transition, clock, seconds, frameRate } =
      displayPatchBody.parse(await readRequestJson(c));
    const patch = {
      ...(on !== undefined ? { on } : {}),
      ...(brightness !== undefined ? { brightness } : {}),
      ...(theme !== undefined ? { theme } : {}),
      ...(themeStrength !== undefined ? { themeStrength } : {}),
      ...(transition !== undefined ? { transition } : {}),
      ...(clock !== undefined ? { clock } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
      ...(frameRate !== undefined ? { frameRate } : {}),
    };
    const change = await deck.updateDisplay(patch, revision);
    return c.json({ ok: true, ...change });
  });

  app.post('/api/show', async (c) => {
    requireCaller(c, 'control');
    const parsed = showBody.parse(await readRequestJson(c));
    await deck.showNow(parsed.screen, {
      sample: parsed.sample,
      item: parsed.item,
      seconds: parsed.seconds,
    });
    return c.json({ ok: true });
  });

  app.post('/api/skip', async (c) => {
    requireCaller(c, 'control');
    await deck.skip();
    return c.json({ ok: true });
  });

  app.get('/api/settings', (c) => {
    requireCaller(c, 'owner');
    return c.json(deck.settingsSnapshot());
  });

  app.patch('/api/settings', async (c) => {
    requireCaller(c, 'owner');
    const { revision, ...patch } = settingsPatchBody.parse(await readRequestJson(c));
    const filtered: SettingsPatch = {
      ...(patch.place !== undefined ? { place: patch.place } : {}),
      ...(patch.locationSource !== undefined ? { locationSource: patch.locationSource } : {}),
      ...(patch.display !== undefined ? { display: patch.display } : {}),
      ...(patch.panel !== undefined ? { panel: patch.panel } : {}),
      ...(patch.playlist !== undefined ? { playlist: patch.playlist } : {}),
      ...(patch.automations !== undefined ? { automations: patch.automations } : {}),
    };
    const saved = await deck.saveSettings(filtered, revision);
    return c.json({ ok: true, ...saved });
  });

  app.get('/api/plugins', (c) => {
    const caller = requireCaller(c, 'read');
    if (caller.kind !== 'owner') {
      return c.json({ plugins: deck.catalogue() });
    }
    return c.json({
      revision: deck.vault.revision,
      plugins: deck.catalogue(),
      configs: deck.vault.settings.plugins,
      lostSecrets: deck.lostSecrets(),
    });
  });

  app.put('/api/plugins/:id', async (c) => {
    requireCaller(c, 'owner');
    const id = pluginIdSchema.parse(c.req.param('id'));
    const body = pluginSaveBody.parse(await readRequestJson(c));
    const saved = await deck.savePluginConfig(id, { on: body.on, config: body.config }, body.revision);
    return c.json({ ok: true, ...saved });
  });

  app.post('/api/plugins/:id/refresh', async (c) => {
    requireCaller(c, 'control');
    const id = pluginIdSchema.parse(c.req.param('id'));
    const body = refreshBody.parse(await readRequestJson(c, { allowEmpty: true }));
    await deck.refresh(id, body.job);
    return c.json({ ok: true });
  });

  app.post('/api/plugins/:id/release', async (c) => {
    requireCaller(c, 'owner');
    const id = pluginIdSchema.parse(c.req.param('id'));
    await deck.releasePlugin(id);
    return c.json({ ok: true, plugins: deck.catalogue() });
  });

  app.delete('/api/plugins/:id/data', async (c) => {
    requireCaller(c, 'owner');
    const id = pluginIdSchema.parse(c.req.param('id'));
    await deck.forgetPlugin(id);
    return c.json({ ok: true });
  });

  app.post('/api/plugins/reload', async (c) => {
    requireCaller(c, 'owner');
    await deck.reloadPlugins();
    return c.json({ ok: true, plugins: deck.catalogue() });
  });

  app.get('/api/plugins/:id/options/:list', async (c) => {
    requireCaller(c, 'owner');
    const id = pluginIdSchema.parse(c.req.param('id'));
    const list = c.req.param('list');
    if (!idPattern.test(list)) throw new HttpError(400, 'Invalid list name.');
    const query = c.req.query('q') ?? '';
    const options = await deck.search(id, list, query.slice(0, 120));
    return c.json({ options });
  });

  app.post('/api/actions/:plugin/:action', async (c) => {
    requireCaller(c, 'control');
    const plugin = pluginIdSchema.parse(c.req.param('plugin'));
    const action = c.req.param('action');
    if (!idPattern.test(action)) throw new HttpError(400, 'Invalid action name.');
    const input = await readRequestJson(c, { allowEmpty: true });
    const result = await deck.act(`${plugin}/${action}`, input, 'dashboard');
    return c.json({ ok: true, result: result ?? null });
  });

  app.post('/hooks/:plugin/:action', async (c) => {
    const plugin = pluginIdSchema.parse(c.req.param('plugin'));
    const action = c.req.param('action');
    if (!idPattern.test(action)) throw new HttpError(400, 'Invalid action name.');
    const key = `${plugin}/${action}`;

    const authHeader = c.req.header('authorization');
    const bearer = bearerSecret(authHeader);
    let token: Deck['access']['tokens'][number] | undefined;
    if (authHeader !== undefined) {
      if (!bearer || bearer === malformedBearer) throw new HttpError(401, 'A valid hook key is required.');
      token = deck.access.token(bearer);
      if (!token) throw new HttpError(401, 'A valid hook key is required.');
    } else {
      const queryToken = c.req.query('token');
      if (!queryToken) throw new HttpError(401, 'A valid hook key is required.');
      const candidate = deck.access.token(queryToken);
      if (!candidate || !candidate.inUrl) {
        throw new HttpError(401, 'A valid hook key is required.');
      }
      token = candidate;
    }

    const expectedScope = `hook:${key}`;
    if (token.scope !== 'hooks' && token.scope !== expectedScope) {
      throw new HttpError(403, 'This key is not allowed to run this hook.');
    }

    const pluginInfo = deck.catalogue().find((entry) => entry.id === plugin);
    const actionInfo = pluginInfo?.actions.find((entry) => entry.key === key);
    if (!actionInfo || actionInfo.hook === null) {
      throw new HttpError(404, 'This hook does not exist.');
    }

    const rawBody = await readRequestJson(c, { allowEmpty: true });
    if (!isPlainObject(rawBody)) {
      throw new HttpError(400, 'Send a JSON object.');
    }
    const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    copySafeEntries(merged, rawBody);
    copySafeEntries(merged, token.input);
    const result = await deck.act(key, merged, 'hook');
    return c.json({ ok: true, result: result ?? null });
  });

  app.get('/api/preview/screen/:plugin/:screen', async (c) => {
    requireCaller(c, 'read');
    const plugin = pluginIdSchema.parse(c.req.param('plugin'));
    const screen = c.req.param('screen');
    if (!idPattern.test(screen)) throw new HttpError(400, 'Invalid screen name.');
    const sample = parseBoundedInt(c.req.query('sample'), 0, 0, 50);
    const themeRaw = c.req.query('theme') ?? 'none';
    const themeParsed = themeChoice.safeParse(themeRaw);
    if (!themeParsed.success) throw new HttpError(400, 'Invalid theme name.');
    const theme = themeParsed.data;
    const t = parseBoundedNumber(c.req.query('t'), 3, 0, 3600);
    const scale = parseBoundedInt(c.req.query('scale'), 4, 1, 12);
    const led = c.req.query('led') !== '0' && c.req.query('led') !== 'false';
    const format = c.req.query('format') ?? 'png';
    const frame = await deck.previewScreen({ screen: `${plugin}/${screen}`, sample, theme, t });
    if (format === 'rgb565') {
      return new Response(new Uint8Array(frame), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    const { width, height } = deck.vault.settings.panel;
    const png = await rgb565ToPng(frame, { width, height, scale, led });
    return new Response(new Uint8Array(png), {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/api/preview/theme/:plugin/:theme', async (c) => {
    requireCaller(c, 'read');
    const plugin = pluginIdSchema.parse(c.req.param('plugin'));
    const theme = c.req.param('theme');
    if (!idPattern.test(theme)) throw new HttpError(400, 'Invalid theme name.');
    const t = parseBoundedNumber(c.req.query('t'), 3, 0, 3600);
    const scale = parseBoundedInt(c.req.query('scale'), 4, 1, 12);
    const led = c.req.query('led') !== '0' && c.req.query('led') !== 'false';
    const format = c.req.query('format') ?? 'png';
    const frame = await deck.previewTheme(`${plugin}/${theme}`, { t });
    if (format === 'rgb565') {
      return new Response(new Uint8Array(frame), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    const { width, height } = deck.vault.settings.panel;
    const png = await rgb565ToPng(frame, { width, height, scale, led });
    return new Response(new Uint8Array(png), {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.get('/api/walls', (c) => {
    const caller = requireCaller(c, 'read');
    return c.json({
      ...orderedWalls(caller),
      firmware: deck.firmware.status(),
    });
  });

  app.post('/api/walls/pair', async (c) => {
    requireWallOwner(c);
    if (!deck.hub.pairsByNumber) {
      return c.json({ error: 'This server does not pair walls by number.', ...orderedWalls() }, 409);
    }
    const body = pairWallBody.parse(await readRequestJson(c));
    const result = deck.access.attempt(
      clientAddress(c),
      () => deck.pairWall(body.number, body.name, body.again),
      (pairing) => (pairing.state === 'unknown' ? 'fail' : pairing.state === 'sent' ? 'pass' : 'keep'),
    );
    if (result.state === 'sent') {
      return c.json({ ok: true, state: 'sent', id: result.id, ...orderedWalls() });
    }
    if (result.state === 'confirm') {
      return c.json({ ok: false, state: 'confirm', id: result.id, name: result.name, ...orderedWalls() });
    }
    if (result.state === 'failed') {
      return c.json(
        {
          error: 'The pairing could not be saved. The number on the wall is still good—try again.',
          state: 'failed',
          ...orderedWalls(),
        },
        503,
      );
    }
    return c.json(
      {
        error: 'No waiting wall shows that number. Check the panel and try again.',
        state: 'unknown',
        ...orderedWalls(),
      },
      404,
    );
  });

  app.post('/api/walls/:id/approve', async (c) => {
    requireWallOwner(c);
    const id = wallId.parse(c.req.param('id'));
    const body = approveWallBody.parse(await readRequestJson(c));
    deck.approveWall(id, body.name, body.address);
    return c.json({ ok: true, ...orderedWalls() });
  });

  app.patch('/api/walls/:id', async (c) => {
    requireWallOwner(c);
    const id = wallId.parse(c.req.param('id'));
    const body = updateWallBody.parse(await readRequestJson(c));
    await deck.updateWall(id, body);
    return c.json({ ok: true, ...orderedWalls() });
  });

  app.post('/api/walls/:id/dismiss', (c) => {
    requireWallOwner(c);
    const id = wallId.parse(c.req.param('id'));
    deck.dismissWall(id);
    return c.json({ ok: true, ...orderedWalls() });
  });

  app.delete('/api/walls/:id', async (c) => {
    requireWallOwner(c);
    const id = wallId.parse(c.req.param('id'));
    await deck.removeWall(id);
    return c.json({ ok: true, ...orderedWalls() });
  });

  app.get('/api/media', (c) => {
    requireCaller(c, 'owner');
    return c.json({ media: deck.listMedia() });
  });

  app.post('/api/media', async (c) => {
    requireCaller(c, 'owner');
    const contentType = c.req.header('content-type') ?? '';
    let bytes: Uint8Array;
    if (contentType.toLowerCase().includes('multipart/form-data')) {
      const raw = await readBodyBytes(c.req.raw, maxMediaBytes + 64 * 1024, shutdownController.signal);
      let parsed: FormData;
      try {
        parsed = await new Response(new Uint8Array(raw), {
          headers: { 'Content-Type': contentType },
        }).formData();
      } catch {
        throw new HttpError(400, 'The multipart upload is not valid.');
      }
      const file = parsed.get('file');
      if (!(file instanceof File)) throw new HttpError(400, 'Upload a picture in the "file" field.');
      if (file.size > maxMediaBytes) throw new PayloadTooLargeError('Keep uploaded pictures under 10 MB.');
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      bytes = await readBodyBytes(c.req.raw, maxMediaBytes, shutdownController.signal);
    }
    const saved = await deck.saveMedia(bytes);
    return c.json({ media: saved }, 201);
  });

  app.get('/api/media/:id', (c) => {
    requireCaller(c, 'read');
    const found = deck.readMedia(c.req.param('id'));
    if (!found) return c.json({ error: 'Picture not found.' }, 404);
    return new Response(new Uint8Array(found.bytes), {
      headers: {
        'Content-Type': found.contentType,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  });

  app.delete('/api/media/:id', (c) => {
    requireCaller(c, 'owner');
    const deleted = deck.deleteMedia(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Picture not found.' }, 404);
    return c.json({ ok: true });
  });

  app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404));
  app.all('/hooks/*', (c) => c.json({ error: 'Not found.' }, 404));

  app.get('*', (c) => {
    if (!dashboardReal) return c.text('Flightdeck API is running.', 200);
    const file = resolveDashboardFile(dashboardReal, c.req.path);
    if (!file) return c.text('Not found.', 404);
    const ext = extname(file).toLowerCase();
    const contentType = staticTypes[ext] ?? 'application/octet-stream';
    const bytes = readFileSync(file);
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': contentType,
        'Content-Security-Policy': dashboardCsp,
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      },
    });
  });

  const listener = getRequestListener(app.fetch);
  const inFlight = new Set<Promise<void>>();
  const reading = new Set<IncomingMessage>();
  let closing = false;
  const server = createServer((req, res) => {
    if (closing) {
      res.writeHead(
        503,
        parsedHosted
          ? { Connection: 'close', 'Strict-Transport-Security': hostedHsts }
          : { Connection: 'close' },
      );
      res.end();
      return;
    }
    if (!req.complete) {
      reading.add(req);
      const doneReading = () => reading.delete(req);
      req.once('end', doneReading);
      req.once('close', doneReading);
    }
    const task = Promise.resolve(listener(req, res))
      .catch(() => undefined)
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  if (parsedHosted) {
    wss.on('headers', (headers: string[]) => {
      headers.push(`Strict-Transport-Security: ${hostedHsts}`);
    });
  }
  const clients = new Map<WebSocket, { readonly caller: Caller; alive: boolean }>();

  const sendJson = (ws: WebSocket, message: unknown) => {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > terminateBytes) {
      ws.terminate();
      return;
    }
    try {
      ws.send(JSON.stringify(message));
    } catch {
      ws.terminate();
    }
  };

  const sendFrame = (ws: WebSocket, frame: Uint8Array) => {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > terminateBytes) {
      ws.terminate();
      return;
    }
    if (ws.bufferedAmount > backpressureBytes) return;
    try {
      ws.send(frame, { binary: true });
    } catch {
      ws.terminate();
    }
  };

  const onFrame = (frame: Uint8Array) => {
    for (const ws of clients.keys()) sendFrame(ws, frame);
  };
  const onState = (state: unknown) => {
    for (const ws of clients.keys()) {
      sendJson(ws, {
        type: 'state',
        state,
        revision: deck.vault.revision,
        epoch: deck.vault.epoch,
        version: deck.vault.version,
      });
    }
  };
  const onWalls = (walls: readonly WallInfo[]) => {
    const wallsOrder = nextWallsOrder();
    const pairByNumber = deck.hub.pairsByNumber;
    const waiting = deck.hub.waiting;
    for (const [ws, { caller }] of clients) {
      sendJson(ws, { type: 'walls', walls: wallsFor(caller, walls), pairByNumber, waiting, wallsOrder });
    }
  };
  const onLog = (entry: unknown) => {
    for (const ws of clients.keys()) sendJson(ws, { type: 'log', entry });
  };
  const onDisplay = (change: {
    readonly epoch: string;
    readonly previous: string;
    readonly revision: string;
    readonly version: number;
    readonly display: unknown;
    readonly changed: boolean;
  }) => {
    for (const ws of clients.keys()) sendJson(ws, { type: 'display', ...change });
  };
  const onRevoked = (revoked: { readonly kind: 'session' | 'token' | 'wall'; readonly id: string }) => {
    for (const [ws, entry] of clients) {
      const hit =
        (revoked.kind === 'session' &&
          entry.caller.kind === 'owner' &&
          entry.caller.session.id === revoked.id) ||
        (revoked.kind === 'token' && entry.caller.kind === 'token' && entry.caller.token.id === revoked.id);
      if (!hit) continue;
      clients.delete(ws);
      try {
        ws.close(4001, 'Access revoked');
      } catch {
        ws.terminate();
      }
      setTimeout(() => {
        if (ws.readyState !== 3) ws.terminate();
      }, 250).unref();
    }
  };

  deck.on('frame', onFrame);
  deck.on('state', onState);
  deck.on('walls', onWalls);
  deck.on('log', onLog);
  deck.on('display', onDisplay);
  deck.access.on('revoked', onRevoked);

  const heartbeat = setInterval(() => {
    for (const [ws, entry] of clients) {
      if (!deck.access.isValid(entry.caller)) {
        clients.delete(ws);
        try {
          ws.close(4001, 'Access revoked');
        } catch {
          ws.terminate();
        }
        setTimeout(() => {
          if (ws.readyState !== 3) ws.terminate();
        }, 250).unref();
        continue;
      }
      if (!entry.alive) {
        clients.delete(ws);
        ws.terminate();
        continue;
      }
      entry.alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, heartbeatMs);
  heartbeat.unref();

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const rejectUpgrade = (status: number, text: string) =>
      writeUpgradeError(socket, status, text, parsedHosted !== undefined);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://dashboard.local');
    } catch {
      rejectUpgrade(400, 'Bad Request');
      return;
    }
    if (url.pathname !== '/api/live') {
      rejectUpgrade(404, 'Not Found');
      return;
    }
    if (!checkDashboardHost(req.headers.host)) {
      rejectUpgrade(403, 'Forbidden');
      return;
    }
    if (url.searchParams.has('token')) {
      rejectUpgrade(401, 'Unauthorized');
      return;
    }
    let caller: Caller | undefined;
    const authHeader = req.headers.authorization;
    const bearer = bearerSecret(authHeader);
    if (authHeader !== undefined) {
      if (!bearer || bearer === malformedBearer) {
        rejectUpgrade(401, 'Unauthorized');
        return;
      }
      const token = deck.access.token(bearer);
      if (!token) {
        rejectUpgrade(401, 'Unauthorized');
        return;
      }
      if (token.scope !== 'read' && token.scope !== 'control') {
        rejectUpgrade(403, 'Forbidden');
        return;
      }
      caller = { kind: 'token', token };
    } else {
      const cookie = readCookieValue(req.headers.cookie, activeSessionCookieName);
      if (!cookie) {
        rejectUpgrade(401, 'Unauthorized');
        return;
      }
      const session = deck.access.session(cookie);
      if (!session) {
        rejectUpgrade(401, 'Unauthorized');
        return;
      }
      const same = isSameOrigin({
        host: req.headers.host,
        origin: req.headers.origin,
        secFetchSite:
          typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : undefined,
        expectedOrigin: parsedHosted?.origin,
      });
      if (!same) {
        rejectUpgrade(403, 'Forbidden');
        return;
      }
      caller = { kind: 'owner', session };
    }
    if (clients.size >= maxWsClients) {
      rejectUpgrade(503, 'Busy');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!deck.access.isValid(caller)) {
        ws.close(4001, 'Access revoked');
        return;
      }
      const entry = { caller, alive: true };
      const frame = deck.liveFrame();
      clients.set(ws, entry);
      deck.setViewers(clients.size);
      ws.on('pong', () => {
        entry.alive = true;
      });
      ws.on('close', () => {
        clients.delete(ws);
        deck.setViewers(clients.size);
      });
      ws.on('error', () => {
        clients.delete(ws);
        ws.terminate();
      });
      sendJson(ws, {
        type: 'state',
        state: deck.state(),
        ...orderedWalls(caller),
        panel: deck.vault.settings.panel,
        revision: deck.vault.revision,
        epoch: deck.vault.epoch,
        version: deck.vault.version,
      });
      if (frame) sendFrame(ws, frame);
    });
  });

  const close = async () => {
    closing = true;
    shutdownController.abort();
    for (const req of reading) {
      if (!req.complete) req.destroy();
    }
    reading.clear();
    clearInterval(heartbeat);
    deck.off('frame', onFrame);
    deck.off('state', onState);
    deck.off('walls', onWalls);
    deck.off('log', onLog);
    deck.off('display', onDisplay);
    deck.access.off('revoked', onRevoked);
    for (const ws of wss.clients) ws.terminate();
    clients.clear();
    const closed = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
    server.closeIdleConnections();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await Promise.allSettled([...inFlight]);
    server.closeAllConnections();
    await closed;
  };

  return { app, server, wss, close };
}
