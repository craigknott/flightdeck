import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { parseHostHeader } from '@flightdeck/server';
import { isName } from './names.ts';
import { createOidcClient, pkceChallenge, safeEqualText } from './oidc.ts';
import {
  busyPage,
  deleteConfirmPage,
  deleteFailedPage,
  deleteHomePage,
  deleteStartAgainPage,
  homeDeletedPage,
  homeStartingPage,
  methodNotAllowedPage,
  noHomeForAccountPage,
  noInvitationPage,
  noRoomPage,
  notFoundPage,
  signInPage,
  startAgainPage,
  tooManyRequestsPage,
} from './pages.ts';
import { createIpRateLimiter } from './rate-limit.ts';
import {
  bindAbortableServer,
  closeServerWithDeadline,
  destroySocket,
  endSocket,
  hasSocketDestroyFailed,
  socketCloseFailure,
} from './sockets.ts';
import type { Account, Directory, Sealer, UidRange } from './types.ts';

export interface FrontDoorRequestContext {
  readonly clientIp?: string;
}

export interface FrontDoorRateLimitOptions {
  readonly signInPerMinute?: number;
  readonly callbackPerMinute?: number;
  readonly deletePerMinute?: number;
  readonly maxTrackedIps?: number;
}

export interface FrontDoorOptions {
  readonly origin: string;
  readonly domain: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly directory: Directory;
  readonly seal: Sealer;
  readonly remove?: (home: string, account: Account) => Promise<boolean>;
  readonly ready?: (home: string) => Promise<boolean>;
  readonly readyTimeoutMs?: number;
  readonly maxHomes?: number;
  readonly uidRange?: UidRange;
  readonly cookieKey?: Uint8Array;
  readonly maxExchanges?: number;
  readonly maxExchangesPerIp?: number;
  readonly maxRememberedStates?: number;
  readonly rateLimit?: FrontDoorRateLimitOptions;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly random?: (bytes: number) => Buffer;
  readonly allowLoopbackHttp?: boolean;
}

export const defaultFrontDoorCloseTimeoutMs = 2_000;

export interface CloseFrontDoorOptions {
  readonly timeoutMs?: number;
}

export interface StopFrontDoorOptions extends CloseFrontDoorOptions {
  readonly signal?: AbortSignal;
}

export interface FrontDoor {
  readonly handle: (request: Request, context?: FrontDoorRequestContext) => Promise<Response>;
  readonly stop?: (options?: StopFrontDoorOptions) => Promise<void>;
}

export interface RunningFrontDoor extends FrontDoor {
  readonly stop: (options?: StopFrontDoorOptions) => Promise<void>;
}

export interface FrontDoorServer {
  readonly server: Server;
  readonly port: number;
  readonly close: (options?: CloseFrontDoorOptions) => Promise<void>;
}

type OidcPurpose = 'sign-in' | 'delete';

interface SealedDoorCookie {
  readonly v: 1;
  readonly purpose?: OidcPurpose;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly home?: string;
  readonly bind?: string;
  readonly at: number;
}

interface SealedDeletePermit {
  readonly v: 1;
  readonly purpose: 'delete-permit';
  readonly subject: string;
  readonly home: string;
  readonly at: number;
  readonly csrf: string;
  readonly id: string;
}

export const doorCookieAad = 'flightdeck-door-1';
const doorCookieAadBytes = Buffer.from(doorCookieAad, 'utf8');
const doorCookieName = '__Host-fd-door';
const signInLifetimeSeconds = 600;
const signInLifetimeMs = signInLifetimeSeconds * 1000;
const permitLifetimeSeconds = 300;
const permitLifetimeMs = permitLifetimeSeconds * 1000;
const maxDeleteFormBytes = 1024;
const maxWrongDeleteNames = 5;
const maxSubjectLength = 255;
const cookieKeyLength = 32;
const cookieIvLength = 12;
const cookieTagLength = 16;
const minSealedCookieBytes = cookieIvLength + cookieTagLength + 2;
const minSealedCookieLength = 40;
const maxSealedCookieLength = 1024;
const maxPermitPlaintextBytes = Buffer.byteLength(
  JSON.stringify({
    v: 1,
    purpose: 'delete-permit',
    subject: '\u0000'.repeat(maxSubjectLength),
    home: 'a'.repeat(10),
    at: -1.7976931348623157e308,
    csrf: 'a'.repeat(43),
    id: 'a'.repeat(43),
  } satisfies SealedDeletePermit),
  'utf8',
);
const maxSealedPermitLength = Math.ceil(
  ((cookieIvLength + maxPermitPlaintextBytes + cookieTagLength) * 4) / 3,
);
const maxCookieHeaderLength = 8192;
const maxCodeLength = 4096;
const defaultMaxExchanges = 16;
const defaultReadyTimeoutMs = 20_000;
const longestTimerMs = 2_147_483_647;
const defaultMaxRememberedStates = 10_000;
const busyRetryAfterSeconds = '5';
const owsTrimPattern = /^[ \t]+|[ \t]+$/g;
const digitsPattern = /^\d+$/;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const bindPattern = /^[A-Za-z0-9_-]{43}$/;
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

const frontDoorCsp =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const deleteFormCsp =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const deleteFormHeaders: Readonly<Record<string, string>> = {
  'Content-Security-Policy': deleteFormCsp,
  'Referrer-Policy': 'same-origin',
};

const baseSecurityHeaders: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': frontDoorCsp,
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
};

function buildSetDoorCookie(value: string, maxAgeSeconds = signInLifetimeSeconds): string {
  return `${doorCookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

const clearDoorCookieHeader = `${doorCookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

function trimOws(value: string): string {
  return value.replace(owsTrimPattern, '');
}

function readDoorCookies(cookieHeader: string | null): readonly string[] | 'oversize' {
  if (!cookieHeader) return [];
  if (cookieHeader.length > maxCookieHeaderLength) return 'oversize';
  const matches: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const name = trimOws(part.slice(0, equals));
    if (name !== doorCookieName) continue;
    const value = trimOws(part.slice(equals + 1));
    matches.push(value);
  }
  return matches;
}

function htmlResponse(
  status: number,
  body: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers(baseSecurityHeaders);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(body, { status, headers });
}

function redirectResponse(location: string, setCookieValue?: string, status = 302): Response {
  const headers = new Headers(baseSecurityHeaders);
  headers.set('Location', location);
  if (setCookieValue !== undefined) {
    headers.set('Set-Cookie', setCookieValue);
  }
  return new Response(null, { status, headers });
}

function isFormUrlEncoded(contentType: string | null): boolean {
  if (!contentType) return false;
  const parts = contentType.split(';');
  const mediaType = trimOws(parts[0] ?? '').toLowerCase();
  if (mediaType !== 'application/x-www-form-urlencoded') return false;
  for (const param of parts.slice(1)) {
    const cleaned = trimOws(param).toLowerCase();
    if (cleaned.length === 0) return false;
    if (cleaned !== 'charset=utf-8' && cleaned !== 'charset="utf-8"') return false;
  }
  return true;
}

function detachCancel(target: { cancel(): Promise<void> } | null | undefined): void {
  if (!target) return;
  try {
    void Promise.resolve(target.cancel()).catch(() => undefined);
  } catch {
    void 0;
  }
}

async function readDeleteConfirmForm(
  request: Request,
  signal: AbortSignal,
): Promise<{ readonly name: string; readonly csrf: string } | undefined> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const trimmedLength = trimOws(declaredLength);
    if (!digitsPattern.test(trimmedLength) || Number(trimmedLength) > maxDeleteFormBytes) {
      detachCancel(request.body);
      return undefined;
    }
  }
  if (signal.aborted) {
    detachCancel(request.body);
    return undefined;
  }
  const stream = request.body as ReadableStream<Uint8Array> | null;
  if (!stream) return undefined;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let resolveAborted!: (value: undefined) => void;
  const abortPromise = new Promise<undefined>((resolve) => {
    resolveAborted = resolve;
  });
  const onAbort = () => {
    detachCancel(reader);
    resolveAborted(undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }
  try {
    while (!signal.aborted) {
      const readPromise = reader.read();
      void readPromise.catch(() => undefined);
      const next = await Promise.race([readPromise, abortPromise]);
      if (next === undefined || signal.aborted) {
        detachCancel(reader);
        return undefined;
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxDeleteFormBytes) {
        detachCancel(reader);
        return undefined;
      }
      chunks.push(next.value);
    }
    if (signal.aborted) {
      detachCancel(reader);
      return undefined;
    }
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      void 0;
    }
  }
  if (total === 0) return undefined;
  let text: string;
  try {
    text = utf8FatalDecoder.decode(Buffer.concat(chunks, total));
  } catch {
    return undefined;
  }
  const segments = text.split('&');
  if (segments.length !== 2) return undefined;
  for (const segment of segments) {
    if (!segment.includes('=')) return undefined;
  }
  const params = new URLSearchParams(text);
  const names = params.getAll('name');
  const csrfs = params.getAll('csrf');
  if (names.length !== 1 || csrfs.length !== 1 || names[0] === undefined || csrfs[0] === undefined) {
    return undefined;
  }
  return { name: names[0], csrf: csrfs[0] };
}

function parseOriginSetting(raw: string, allowLoopbackHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new Error('Invalid front door origin', { cause });
  }
  const allowedProtocol =
    parsed.protocol === 'https:' ||
    (allowLoopbackHttp && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1');
  if (
    !allowedProtocol ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    raw.endsWith('/')
  ) {
    throw new Error('Invalid front door origin');
  }
  return parsed;
}

function parseSignInQuery(
  url: URL,
): { readonly ok: true; readonly home?: string; readonly bind?: string } | { readonly ok: false } {
  for (const key of url.searchParams.keys()) {
    if (key !== 'home' && key !== 'bind') {
      return { ok: false };
    }
  }
  const homes = url.searchParams.getAll('home');
  const binds = url.searchParams.getAll('bind');
  if (homes.length > 1 || binds.length > 1) {
    return { ok: false };
  }
  if ((homes.length === 1) !== (binds.length === 1)) {
    return { ok: false };
  }
  if (homes.length === 0) {
    return { ok: true };
  }
  const home = homes[0];
  const bind = binds[0];
  if (home === undefined || bind === undefined || !isName(home) || !bindPattern.test(bind)) {
    return { ok: false };
  }
  return { ok: true, home, bind };
}

export function createFrontDoor(options: FrontDoorOptions): RunningFrontDoor {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const originUrl = parseOriginSetting(options.origin, allowLoopbackHttp);
  if (!domainPattern.test(options.domain) || options.domain.length > 253) {
    throw new Error('Invalid front door domain');
  }

  const maxExchanges = options.maxExchanges ?? defaultMaxExchanges;
  if (!Number.isSafeInteger(maxExchanges) || maxExchanges < 1) {
    throw new Error('Invalid front door maxExchanges');
  }

  const maxExchangesPerIp = options.maxExchangesPerIp;
  if (
    maxExchangesPerIp !== undefined &&
    (!Number.isSafeInteger(maxExchangesPerIp) || maxExchangesPerIp < 1 || maxExchangesPerIp > maxExchanges)
  ) {
    throw new Error('Invalid front door maxExchangesPerIp');
  }

  const rateLimit = options.rateLimit;
  const maxTrackedIps = rateLimit?.maxTrackedIps;
  if (maxTrackedIps !== undefined && (!Number.isSafeInteger(maxTrackedIps) || maxTrackedIps < 1)) {
    throw new Error('Invalid front door maxTrackedIps');
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0 || readyTimeoutMs > longestTimerMs) {
    throw new Error('Invalid front door readyTimeoutMs');
  }

  const maxHomes = options.maxHomes;
  if (maxHomes !== undefined && (!Number.isSafeInteger(maxHomes) || maxHomes < 0)) {
    throw new Error('Invalid front door maxHomes');
  }

  const uidRange = options.uidRange;
  if (
    uidRange !== undefined &&
    (!Number.isSafeInteger(uidRange.first) ||
      uidRange.first < 1_000 ||
      uidRange.first > 2_147_483_647 ||
      !Number.isSafeInteger(uidRange.count) ||
      uidRange.count < 1 ||
      uidRange.count > 65_535 ||
      uidRange.first + uidRange.count - 1 > 2_147_483_647)
  ) {
    throw new Error('Invalid front door uidRange');
  }

  const maxRememberedStates = options.maxRememberedStates ?? defaultMaxRememberedStates;
  if (!Number.isSafeInteger(maxRememberedStates) || maxRememberedStates < 1) {
    throw new Error('Invalid front door maxRememberedStates');
  }

  const expectedHost = originUrl.host.toLowerCase();
  const redirectUri = `${originUrl.origin}/callback`;
  const now = options.now ?? Date.now;
  const random = options.random ?? randomBytes;
  const { domain, issuer, directory, seal } = options;

  const randomBuffer = (bytes: number): Buffer => {
    const buffer = random(bytes);
    if (!Buffer.isBuffer(buffer) || buffer.byteLength !== bytes) {
      throw new Error('Random generator returned unexpected buffer');
    }
    return buffer;
  };

  const randomToken = (bytes: number): string => randomBuffer(bytes).toString('base64url');

  let cookieKey: Buffer;
  if (options.cookieKey !== undefined) {
    if (!(options.cookieKey instanceof Uint8Array) || options.cookieKey.byteLength !== cookieKeyLength) {
      throw new Error('Invalid front door cookie key');
    }
    cookieKey = Buffer.from(options.cookieKey);
  } else {
    cookieKey = Buffer.from(randomBuffer(cookieKeyLength));
  }

  const stopController = new AbortController();
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  const activeHandlers = new Set<Promise<void>>();
  const readyAbortWaiters = new Set<() => void>();

  const oidc = createOidcClient({
    issuer,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    now,
    fetch: options.fetch,
    allowLoopbackHttp,
    signal: stopController.signal,
  });

  const signInLimiter =
    rateLimit?.signInPerMinute === undefined
      ? undefined
      : createIpRateLimiter({
          limit: rateLimit.signInPerMinute,
          windowMs: 60_000,
          maxKeys: maxTrackedIps,
          now,
        });
  const callbackLimiter =
    rateLimit?.callbackPerMinute === undefined
      ? undefined
      : createIpRateLimiter({
          limit: rateLimit.callbackPerMinute,
          windowMs: 60_000,
          maxKeys: maxTrackedIps,
          now,
        });
  const deleteLimiter =
    rateLimit?.deletePerMinute === undefined
      ? undefined
      : createIpRateLimiter({
          limit: rateLimit.deletePerMinute,
          windowMs: 60_000,
          maxKeys: maxTrackedIps,
          now,
        });

  let activeExchanges = 0;
  const activeExchangesByIp = new Map<string, number>();
  let lastRememberedAt = Number.NEGATIVE_INFINITY;
  const rememberedStates = new Map<string, number>();
  let lastFailedAt = Number.NEGATIVE_INFINITY;
  let failedStatesOrdered = true;
  const failedStates = new Map<string, number>();
  const inFlightStates = new Set<string>();

  const pruneRememberedStates = (currentTime: number, scanAll = false): void => {
    const monotonic = !scanAll && currentTime >= lastRememberedAt;
    for (const [stateKey, recordedAt] of rememberedStates) {
      if (currentTime - recordedAt >= signInLifetimeMs) {
        rememberedStates.delete(stateKey);
      } else if (monotonic) {
        break;
      }
    }
    if (rememberedStates.size === 0) {
      lastRememberedAt = Number.NEGATIVE_INFINITY;
    }
  };

  const rememberState = (stateKey: string, recordedAt: number): void => {
    pruneRememberedStates(recordedAt);
    if (recordedAt > lastRememberedAt) {
      lastRememberedAt = recordedAt;
    }
    rememberedStates.set(stateKey, recordedAt);
  };

  const pruneFailedStates = (currentTime: number, scanAll = false): void => {
    const canBreakEarly = !scanAll && failedStatesOrdered && currentTime >= lastFailedAt;
    let ordered = true;
    let prevAt = Number.NEGATIVE_INFINITY;
    let maxAt = Number.NEGATIVE_INFINITY;
    for (const [stateKey, recordedAt] of failedStates) {
      if (currentTime - recordedAt >= signInLifetimeMs) {
        failedStates.delete(stateKey);
      } else if (canBreakEarly) {
        break;
      } else {
        if (recordedAt < prevAt) {
          ordered = false;
        }
        prevAt = recordedAt;
        if (recordedAt > maxAt) {
          maxAt = recordedAt;
        }
      }
    }
    if (failedStates.size === 0) {
      lastFailedAt = Number.NEGATIVE_INFINITY;
      failedStatesOrdered = true;
    } else if (!canBreakEarly) {
      failedStatesOrdered = ordered;
      lastFailedAt = maxAt;
    }
  };

  const rememberFailedState = (stateKey: string, recordedAt: number): void => {
    pruneFailedStates(recordedAt);
    if (failedStates.size >= maxRememberedStates && !failedStates.has(stateKey)) {
      pruneFailedStates(recordedAt, true);
      while (failedStates.size >= maxRememberedStates) {
        const oldest = failedStates.keys().next();
        if (oldest.done) break;
        failedStates.delete(oldest.value);
      }
    }
    if (failedStates.size > 0 && recordedAt < lastFailedAt) {
      failedStatesOrdered = false;
    }
    if (recordedAt > lastFailedAt) {
      lastFailedAt = recordedAt;
    }
    failedStates.delete(stateKey);
    failedStates.set(stateKey, recordedAt);
  };

  const sealDoorCookie = (payload: SealedDoorCookie | SealedDeletePermit): string => {
    const iv = randomBuffer(cookieIvLength);
    const cipher = createCipheriv('aes-256-gcm', cookieKey, iv, { authTagLength: cookieTagLength });
    cipher.setAAD(doorCookieAadBytes);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, ciphertext, tag]).toString('base64url');
  };

  const decryptCookieRecord = (
    cookieValue: string,
    maxLength: number,
  ): Record<string, unknown> | undefined => {
    if (
      cookieValue.length < minSealedCookieLength ||
      cookieValue.length > maxLength ||
      cookieValue.length % 4 === 1 ||
      !base64UrlPattern.test(cookieValue)
    ) {
      return undefined;
    }
    const raw = Buffer.from(cookieValue, 'base64url');
    if (raw.byteLength < minSealedCookieBytes || raw.toString('base64url') !== cookieValue) {
      return undefined;
    }

    const iv = raw.subarray(0, cookieIvLength);
    const ciphertext = raw.subarray(cookieIvLength, raw.byteLength - cookieTagLength);
    const tag = raw.subarray(raw.byteLength - cookieTagLength);

    let plaintext: string;
    try {
      const decipher = createDecipheriv('aes-256-gcm', cookieKey, iv, { authTagLength: cookieTagLength });
      decipher.setAAD(doorCookieAadBytes);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext) as unknown;
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  };

  const openDoorCookie = (
    cookieValue: string,
    currentTime: number,
  ): (SealedDoorCookie & { readonly purpose: OidcPurpose }) | undefined => {
    const record = decryptCookieRecord(cookieValue, maxSealedCookieLength);
    if (!record) return undefined;

    for (const key of Object.keys(record)) {
      if (
        key !== 'v' &&
        key !== 'purpose' &&
        key !== 'state' &&
        key !== 'nonce' &&
        key !== 'verifier' &&
        key !== 'home' &&
        key !== 'bind' &&
        key !== 'at'
      ) {
        return undefined;
      }
    }

    if (record.v !== 1) {
      return undefined;
    }

    let purpose: OidcPurpose;
    if (record.purpose === undefined || record.purpose === 'sign-in') {
      purpose = 'sign-in';
    } else if (record.purpose === 'delete' && options.remove !== undefined) {
      purpose = 'delete';
    } else {
      return undefined;
    }

    const { state, nonce, verifier, home, bind, at } = record;
    if (
      typeof state !== 'string' ||
      !tokenPattern.test(state) ||
      typeof nonce !== 'string' ||
      !tokenPattern.test(nonce) ||
      typeof verifier !== 'string' ||
      !tokenPattern.test(verifier)
    ) {
      return undefined;
    }

    if (
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at > currentTime ||
      currentTime - at >= signInLifetimeMs
    ) {
      return undefined;
    }

    if (purpose === 'delete') {
      if (home !== undefined || bind !== undefined) {
        return undefined;
      }
      return { v: 1, purpose, state, nonce, verifier, at };
    }

    if (home === undefined && bind === undefined) {
      return { v: 1, purpose, state, nonce, verifier, at };
    }
    if (typeof home === 'string' && typeof bind === 'string' && isName(home) && bindPattern.test(bind)) {
      return { v: 1, purpose, state, nonce, verifier, home, bind, at };
    }
    return undefined;
  };

  const openDeletePermit = (cookieValue: string, currentTime: number): SealedDeletePermit | undefined => {
    const record = decryptCookieRecord(cookieValue, maxSealedPermitLength);
    if (!record) return undefined;
    const keys = Object.keys(record);
    if (keys.length !== 7) return undefined;
    for (const key of keys) {
      if (
        key !== 'v' &&
        key !== 'purpose' &&
        key !== 'subject' &&
        key !== 'home' &&
        key !== 'at' &&
        key !== 'csrf' &&
        key !== 'id'
      ) {
        return undefined;
      }
    }
    if (record.v !== 1 || record.purpose !== 'delete-permit') return undefined;
    const { subject, home, at, csrf, id } = record;
    if (
      typeof subject !== 'string' ||
      subject.length === 0 ||
      subject.length > maxSubjectLength ||
      typeof home !== 'string' ||
      !isName(home) ||
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at > currentTime ||
      currentTime - at >= permitLifetimeMs ||
      typeof csrf !== 'string' ||
      !tokenPattern.test(csrf) ||
      typeof id !== 'string' ||
      !tokenPattern.test(id)
    ) {
      return undefined;
    }
    return { v: 1, purpose: 'delete-permit', subject, home, at, csrf, id };
  };

  let lastPermitAt = Number.NEGATIVE_INFINITY;
  const usedPermits = new Map<string, number>();
  const wrongPermitTries = new Map<string, { readonly count: number; readonly recordedAt: number }>();

  const prunePermits = (currentTime: number): void => {
    const monotonic = currentTime >= lastPermitAt;
    for (const [permitId, recordedAt] of usedPermits) {
      if (currentTime - recordedAt >= permitLifetimeMs) {
        usedPermits.delete(permitId);
      } else if (monotonic) {
        break;
      }
    }
    for (const [permitId, entry] of wrongPermitTries) {
      if (currentTime - entry.recordedAt >= permitLifetimeMs) {
        wrongPermitTries.delete(permitId);
      } else if (monotonic) {
        break;
      }
    }
  };

  const markPermitUsed = (permitId: string, recordedAt: number): boolean => {
    prunePermits(recordedAt);
    if (!usedPermits.has(permitId) && usedPermits.size >= maxRememberedStates) {
      return false;
    }
    if (recordedAt > lastPermitAt) {
      lastPermitAt = recordedAt;
    }
    wrongPermitTries.delete(permitId);
    usedPermits.set(permitId, recordedAt);
    return true;
  };

  const handleSignIn = async (_request: Request, url: URL): Promise<Response> => {
    const parsedQuery = parseSignInQuery(url);
    if (!parsedQuery.ok) {
      return htmlResponse(400, startAgainPage());
    }
    if (stopped) {
      return busyResponse();
    }

    const state = randomToken(32);
    const nonce = randomToken(32);
    const verifier = randomToken(32);
    const codeChallenge = pkceChallenge(verifier);

    let location: string;
    try {
      location = await oidc.authorizationUrl({
        redirectUri,
        state,
        nonce,
        codeChallenge,
        signal: stopController.signal,
      });
    } catch {
      if (stopped) {
        return busyResponse();
      }
      return htmlResponse(400, startAgainPage());
    }
    if (stopped) {
      return busyResponse();
    }

    const cookieValue = sealDoorCookie({
      v: 1,
      state,
      nonce,
      verifier,
      ...(parsedQuery.home !== undefined && parsedQuery.bind !== undefined
        ? { home: parsedQuery.home, bind: parsedQuery.bind }
        : {}),
      at: now(),
    });

    return redirectResponse(location, buildSetDoorCookie(cookieValue));
  };

  const handleDeleteSignIn = async (url: URL): Promise<Response> => {
    if (url.search.length > 0) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    for (const _ of url.searchParams.keys()) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    if (stopped) {
      return busyResponse();
    }

    const state = randomToken(32);
    const nonce = randomToken(32);
    const verifier = randomToken(32);
    const codeChallenge = pkceChallenge(verifier);

    let location: string;
    try {
      location = await oidc.authorizationUrl({
        redirectUri,
        state,
        nonce,
        codeChallenge,
        prompt: 'select_account',
        signal: stopController.signal,
      });
    } catch {
      if (stopped) {
        return busyResponse();
      }
      return htmlResponse(400, deleteStartAgainPage());
    }
    if (stopped) {
      return busyResponse();
    }

    const cookieValue = sealDoorCookie({
      v: 1,
      purpose: 'delete',
      state,
      nonce,
      verifier,
      at: now(),
    });

    return redirectResponse(location, buildSetDoorCookie(cookieValue));
  };

  const finishDeleteCallback = (
    verified: { readonly issuer: string; readonly subject: string },
    completedAt: number,
  ): Response => {
    if (verified.issuer !== issuer) {
      return failAfterStateMatch();
    }
    const account = directory.account(issuer, verified.subject);
    const home = account === undefined ? undefined : directory.homeOf(account.id);
    if (!account || !home) {
      return htmlResponse(403, noHomeForAccountPage(), { 'Set-Cookie': clearDoorCookieHeader });
    }
    if (!isName(home.name)) {
      return failAfterStateMatch();
    }
    const permitCookie = sealDoorCookie({
      v: 1,
      purpose: 'delete-permit',
      subject: verified.subject,
      home: home.name,
      at: completedAt,
      csrf: randomToken(32),
      id: randomToken(32),
    });
    return redirectResponse('/delete/confirm', buildSetDoorCookie(permitCookie, permitLifetimeSeconds), 303);
  };

  const handleDeleteConfirmGet = (request: Request, url: URL): Response => {
    if (stopped) {
      return busyResponse();
    }
    if (url.search.length > 0) {
      return redirectResponse('/delete', undefined, 303);
    }
    const cookies = readDoorCookies(request.headers.get('cookie'));
    if (cookies === 'oversize' || cookies.length !== 1 || cookies[0] === undefined) {
      return redirectResponse('/delete', undefined, 303);
    }
    const currentTime = now();
    const permit = openDeletePermit(cookies[0], currentTime);
    if (!permit) {
      return redirectResponse('/delete', undefined, 303);
    }
    prunePermits(currentTime);
    if (usedPermits.has(permit.id)) {
      return redirectResponse('/delete', undefined, 303);
    }
    const account = directory.account(issuer, permit.subject);
    const currentHome = account === undefined ? undefined : directory.homeOf(account.id);
    if (!account || !currentHome || currentHome.name !== permit.home) {
      return redirectResponse('/delete', undefined, 303);
    }
    return htmlResponse(
      200,
      deleteConfirmPage({
        home: permit.home,
        homeAddress: `${permit.home}.${domain}`,
        csrf: permit.csrf,
      }),
      deleteFormHeaders,
    );
  };

  const handleDeleteConfirmPost = async (request: Request, url: URL): Promise<Response> => {
    const removeHome = options.remove;
    if (!removeHome) {
      detachCancel(request.body);
      return htmlResponse(404, notFoundPage());
    }
    if (stopped) {
      detachCancel(request.body);
      return busyResponse();
    }
    if (url.search.length > 0) {
      detachCancel(request.body);
      return htmlResponse(400, deleteStartAgainPage());
    }
    if (request.headers.get('origin') !== originUrl.origin) {
      detachCancel(request.body);
      return htmlResponse(400, deleteStartAgainPage());
    }
    const secFetchSite = request.headers.get('sec-fetch-site');
    if (secFetchSite !== null && secFetchSite !== 'same-origin') {
      detachCancel(request.body);
      return htmlResponse(400, deleteStartAgainPage());
    }
    if (!isFormUrlEncoded(request.headers.get('content-type'))) {
      detachCancel(request.body);
      return htmlResponse(400, deleteStartAgainPage());
    }
    const cookies = readDoorCookies(request.headers.get('cookie'));
    if (cookies === 'oversize' || cookies.length !== 1 || cookies[0] === undefined) {
      detachCancel(request.body);
      return htmlResponse(400, deleteStartAgainPage());
    }
    const form = await readDeleteConfirmForm(request, stopController.signal);
    if (stopped) {
      return busyResponse();
    }
    if (!form) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    const currentTime = now();
    const permit = openDeletePermit(cookies[0], currentTime);
    if (!permit) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    if (!safeEqualText(form.csrf, permit.csrf)) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    prunePermits(currentTime);
    if (usedPermits.has(permit.id)) {
      return htmlResponse(400, deleteStartAgainPage());
    }
    const account = directory.account(issuer, permit.subject);
    const currentHome = account === undefined ? undefined : directory.homeOf(account.id);
    if (!account || !currentHome || currentHome.name !== permit.home) {
      return htmlResponse(400, deleteStartAgainPage());
    }

    const typed = trimOws(form.name).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    const homeAddress = `${permit.home}.${domain}`;
    if (typed !== permit.home && typed !== homeAddress) {
      const existing = wrongPermitTries.get(permit.id);
      const nextWrong = (existing?.count ?? 0) + 1;
      if (nextWrong > maxWrongDeleteNames) {
        if (!markPermitUsed(permit.id, currentTime)) {
          return busyResponse();
        }
        return htmlResponse(400, deleteStartAgainPage(), { 'Set-Cookie': clearDoorCookieHeader });
      }
      if (!existing && wrongPermitTries.size >= maxRememberedStates) {
        return busyResponse();
      }
      if (currentTime > lastPermitAt) {
        lastPermitAt = currentTime;
      }
      wrongPermitTries.set(permit.id, {
        count: nextWrong,
        recordedAt: existing?.recordedAt ?? currentTime,
      });
      return htmlResponse(
        400,
        deleteConfirmPage({
          home: permit.home,
          homeAddress,
          csrf: permit.csrf,
          error: 'That is not the name of your home',
        }),
        deleteFormHeaders,
      );
    }

    if (!markPermitUsed(permit.id, currentTime)) {
      return busyResponse();
    }

    let removed: boolean;
    try {
      removed = (await removeHome(permit.home, account)) === true;
    } catch {
      removed = false;
    }
    if (removed) {
      return htmlResponse(200, homeDeletedPage(), { 'Set-Cookie': clearDoorCookieHeader });
    }
    return htmlResponse(503, deleteFailedPage(), { 'Set-Cookie': clearDoorCookieHeader });
  };

  const failBeforeStateMatch = (): Response => htmlResponse(400, startAgainPage());

  const failAfterStateMatch = (): Response =>
    htmlResponse(400, startAgainPage(), { 'Set-Cookie': clearDoorCookieHeader });

  const awaitHomeReady = async (homeName: string): Promise<boolean> => {
    const checkReady = options.ready;
    if (!checkReady) return !stopped;
    if (stopped) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStop: (() => void) | undefined;
    const stopWait = new Promise<boolean>((resolve) => {
      onStop = () => resolve(false);
      readyAbortWaiters.add(onStop);
    });
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, readyTimeoutMs);
    });
    try {
      const readyPromise = Promise.resolve()
        .then(() => checkReady(homeName))
        .then(
          (ok) => ok === true,
          () => false,
        );
      return await Promise.race([readyPromise, timeoutPromise, stopWait]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onStop !== undefined) {
        readyAbortWaiters.delete(onStop);
      }
    }
  };

  const busyResponse = (): Response =>
    htmlResponse(503, busyPage(), {
      'Retry-After': busyRetryAfterSeconds,
      Refresh: busyRetryAfterSeconds,
    });

  const tooManyRequestsResponse = (retryAfterSeconds: number): Response =>
    htmlResponse(429, tooManyRequestsPage(), {
      'Retry-After': String(Math.max(1, retryAfterSeconds)),
    });

  const handleCallback = async (
    request: Request,
    url: URL,
    clientIp: string | undefined,
  ): Promise<Response> => {
    const cookies = readDoorCookies(request.headers.get('cookie'));
    if (cookies === 'oversize' || cookies.length !== 1) {
      return failBeforeStateMatch();
    }
    const cookieValue = cookies[0];
    if (cookieValue === undefined) {
      return failBeforeStateMatch();
    }

    const currentTime = now();
    const entry = openDoorCookie(cookieValue, currentTime);
    if (!entry) {
      return failBeforeStateMatch();
    }

    const states = url.searchParams.getAll('state');
    const stateMatches =
      states.length === 1 && states[0] !== undefined && safeEqualText(states[0], entry.state);
    if (!stateMatches) {
      return failBeforeStateMatch();
    }

    pruneRememberedStates(currentTime);
    pruneFailedStates(currentTime);
    if (
      rememberedStates.has(entry.state) ||
      inFlightStates.has(entry.state) ||
      failedStates.has(entry.state)
    ) {
      return failAfterStateMatch();
    }

    const providerErrors = url.searchParams.getAll('error');
    const codes = url.searchParams.getAll('code');
    if (providerErrors.length > 0 || codes.length !== 1) {
      return failAfterStateMatch();
    }
    const code = codes[0];
    if (code === undefined || code.length === 0 || code.length > maxCodeLength) {
      return failAfterStateMatch();
    }

    if (stopped) {
      return busyResponse();
    }
    if (
      maxExchangesPerIp !== undefined &&
      clientIp !== undefined &&
      (activeExchangesByIp.get(clientIp) ?? 0) >= maxExchangesPerIp
    ) {
      return tooManyRequestsResponse(Number(busyRetryAfterSeconds));
    }
    if (activeExchanges >= maxExchanges) {
      return busyResponse();
    }
    if (rememberedStates.size + activeExchanges >= maxRememberedStates) {
      pruneRememberedStates(currentTime, true);
      if (rememberedStates.size + activeExchanges >= maxRememberedStates) {
        return busyResponse();
      }
    }

    try {
      let verified: Awaited<ReturnType<typeof oidc.exchangeCode>>;
      let verifiedToken = false;
      let admittedAt = currentTime;
      activeExchanges += 1;
      if (clientIp !== undefined) {
        activeExchangesByIp.set(clientIp, (activeExchangesByIp.get(clientIp) ?? 0) + 1);
      }
      inFlightStates.add(entry.state);
      try {
        verified = await oidc.exchangeCode({
          code,
          redirectUri,
          codeVerifier: entry.verifier,
          expectedNonce: entry.nonce,
          signal: stopController.signal,
        });
        if (!stopped) {
          verifiedToken = true;
          admittedAt = now();
        }
      } finally {
        if (verifiedToken) {
          rememberState(entry.state, admittedAt);
        } else if (!stopped) {
          rememberFailedState(entry.state, now());
        }
        inFlightStates.delete(entry.state);
        activeExchanges -= 1;
        if (clientIp !== undefined) {
          const nextCount = (activeExchangesByIp.get(clientIp) ?? 1) - 1;
          if (nextCount <= 0) {
            activeExchangesByIp.delete(clientIp);
          } else {
            activeExchangesByIp.set(clientIp, nextCount);
          }
        }
      }

      if (stopped) {
        return busyResponse();
      }
      if (entry.purpose === 'delete') {
        return finishDeleteCallback(verified, admittedAt);
      }

      const person = {
        issuer: verified.issuer,
        subject: verified.subject,
        email: verified.email,
      };
      const admission =
        maxHomes === undefined && uidRange === undefined
          ? directory.admit(person, admittedAt)
          : directory.admit(person, admittedAt, {
              ...(maxHomes !== undefined ? { maxHomes } : {}),
              ...(uidRange !== undefined ? { uidRange } : {}),
            });

      if (admission === 'full') {
        return htmlResponse(503, noRoomPage(), { 'Set-Cookie': clearDoorCookieHeader });
      }

      if (!admission) {
        return htmlResponse(403, noInvitationPage(), { 'Set-Cookie': clearDoorCookieHeader });
      }

      const homeName = admission.home.name;
      if (!isName(homeName)) {
        return failAfterStateMatch();
      }

      if (options.ready !== undefined) {
        const isReady = await awaitHomeReady(homeName);
        if (!isReady || stopped) {
          return htmlResponse(503, homeStartingPage(), {
            'Retry-After': busyRetryAfterSeconds,
            'Set-Cookie': clearDoorCookieHeader,
          });
        }
      } else if (stopped) {
        return htmlResponse(503, homeStartingPage(), {
          'Retry-After': busyRetryAfterSeconds,
          'Set-Cookie': clearDoorCookieHeader,
        });
      }

      const homeHost = `${homeName}.${domain}`;
      if (entry.home !== undefined && entry.bind !== undefined && entry.home === homeName) {
        const ticketAt = options.ready !== undefined ? now() : admittedAt;
        const ticket = seal({
          v: 1,
          home: homeHost,
          iss: issuer,
          sub: verified.subject,
          email: admission.account.email,
          bind: entry.bind,
          id: randomToken(16),
          at: ticketAt,
        });
        return redirectResponse(
          `https://${homeHost}/auth/ticket?t=${encodeURIComponent(ticket)}`,
          clearDoorCookieHeader,
        );
      }

      return redirectResponse(`https://${homeHost}/`, clearDoorCookieHeader);
    } catch {
      if (stopped) {
        return busyResponse();
      }
      return failAfterStateMatch();
    }
  };

  const handleInner = async (request: Request, context?: FrontDoorRequestContext): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return htmlResponse(404, notFoundPage());
    }

    const headerHost = request.headers.get('host');
    if (url.host.toLowerCase() !== expectedHost) {
      return htmlResponse(404, notFoundPage());
    }
    if (headerHost !== null) {
      if (headerHost.toLowerCase() !== expectedHost) {
        return htmlResponse(404, notFoundPage());
      }
    } else if (url.protocol !== originUrl.protocol) {
      return htmlResponse(404, notFoundPage());
    }

    const { pathname } = url;
    const isDeleteRoute =
      options.remove !== undefined &&
      (pathname === '/delete' || pathname === '/delete/sign-in' || pathname === '/delete/confirm');
    if (pathname !== '/' && pathname !== '/sign-in' && pathname !== '/callback' && !isDeleteRoute) {
      return htmlResponse(404, notFoundPage());
    }
    if (pathname === '/delete/confirm') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return htmlResponse(405, methodNotAllowedPage(), { Allow: 'GET, POST' });
      }
    } else if (request.method !== 'GET') {
      return htmlResponse(405, methodNotAllowedPage(), { Allow: 'GET' });
    }

    const rawClientIp = context?.clientIp;
    const clientIp = typeof rawClientIp === 'string' && rawClientIp.length > 0 ? rawClientIp : undefined;

    try {
      if (pathname === '/') {
        return htmlResponse(200, signInPage());
      }
      if (pathname === '/sign-in') {
        if (stopped) {
          return busyResponse();
        }
        if (signInLimiter !== undefined && clientIp !== undefined) {
          const check = signInLimiter.take(clientIp);
          if (!check.allowed) {
            return tooManyRequestsResponse(check.retryAfterSeconds);
          }
        }
        return await handleSignIn(request, url);
      }
      if (pathname === '/delete') {
        if (stopped) {
          return busyResponse();
        }
        return htmlResponse(200, deleteHomePage());
      }
      if (pathname === '/delete/sign-in') {
        if (stopped) {
          return busyResponse();
        }
        if (deleteLimiter !== undefined && clientIp !== undefined) {
          const check = deleteLimiter.take(clientIp);
          if (!check.allowed) {
            return tooManyRequestsResponse(check.retryAfterSeconds);
          }
        }
        return await handleDeleteSignIn(url);
      }
      if (pathname === '/delete/confirm') {
        if (stopped) {
          if (request.method === 'POST') {
            detachCancel(request.body);
          }
          return busyResponse();
        }
        if (deleteLimiter !== undefined && clientIp !== undefined) {
          const check = deleteLimiter.take(clientIp);
          if (!check.allowed) {
            if (request.method === 'POST') {
              detachCancel(request.body);
            }
            return tooManyRequestsResponse(check.retryAfterSeconds);
          }
        }
        if (request.method === 'POST') {
          return await handleDeleteConfirmPost(request, url);
        }
        return handleDeleteConfirmGet(request, url);
      }
      if (stopped) {
        return busyResponse();
      }
      if (callbackLimiter !== undefined && clientIp !== undefined) {
        const check = callbackLimiter.take(clientIp);
        if (!check.allowed) {
          return tooManyRequestsResponse(check.retryAfterSeconds);
        }
      }
      return await handleCallback(request, url, clientIp);
    } catch {
      return htmlResponse(400, startAgainPage());
    }
  };

  const handle = (request: Request, context?: FrontDoorRequestContext): Promise<Response> => {
    const responsePromise = handleInner(request, context);
    const tracked = responsePromise.then(
      () => undefined,
      () => undefined,
    );
    activeHandlers.add(tracked);
    void tracked.finally(() => {
      activeHandlers.delete(tracked);
    });
    return responsePromise;
  };

  const stop = async (stopOptions?: StopFrontDoorOptions): Promise<void> => {
    const cancelSignal = stopOptions?.signal;
    const hasTimeout = stopOptions?.timeoutMs !== undefined || cancelSignal === undefined;
    const timeoutMs = stopOptions?.timeoutMs ?? defaultFrontDoorCloseTimeoutMs;
    if (hasTimeout && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > longestTimerMs)) {
      throw new Error('Invalid front door close timeout.');
    }
    if (stopPromise === undefined) {
      stopped = true;
      stopController.abort();
      for (const wake of [...readyAbortWaiters]) {
        wake();
      }
      stopPromise = (async () => {
        while (activeHandlers.size > 0) {
          await Promise.allSettled([...activeHandlers]);
        }
        await Promise.resolve();
      })();
    }
    if (activeHandlers.size === 0) {
      await stopPromise;
      return;
    }
    if (cancelSignal?.aborted) {
      throw makeStopAbortError();
    }
    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waiters: Promise<void>[] = [stopPromise];
    if (hasTimeout) {
      waiters.push(
        new Promise<void>((resolveDeadline) => {
          timer = setTimeout(() => {
            timer = undefined;
            timedOut = true;
            resolveDeadline();
          }, timeoutMs);
        }),
      );
    }
    if (cancelSignal !== undefined) {
      waiters.push(
        new Promise<void>((resolveAbort) => {
          onAbort = () => {
            aborted = true;
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            resolveAbort();
          };
          cancelSignal.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }
    try {
      await Promise.race(waiters);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined && cancelSignal !== undefined) {
        cancelSignal.removeEventListener('abort', onAbort);
      }
    }
    if (aborted && activeHandlers.size > 0) {
      throw makeStopAbortError();
    }
    if (timedOut && activeHandlers.size > 0) {
      throw new Error(`Front door stop timed out after ${timeoutMs}ms.`);
    }
  };

  return { handle, stop };
}

function extractSingleHostHeader(req: IncomingMessage): string | undefined {
  let found: string | undefined;
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index];
    const value = req.rawHeaders[index + 1];
    if (name !== undefined && name.toLowerCase() === 'host') {
      if (found !== undefined || value === undefined) {
        return undefined;
      }
      found = value;
    }
  }
  return found;
}

function buildIncomingRequest(req: IncomingMessage): Request {
  const method = req.method ?? 'GET';
  const singleHost = extractSingleHostHeader(req);
  const parsedHost = singleHost === undefined ? undefined : parseHostHeader(singleHost);
  const headers = new Headers();

  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index];
    const value = req.rawHeaders[index + 1];
    if (name === undefined || value === undefined) continue;
    if (name.toLowerCase() === 'host') continue;
    try {
      headers.append(name, value);
    } catch {
      continue;
    }
  }

  if (!parsedHost || singleHost === undefined) {
    headers.set('host', '');
    return new Request('https://invalid.local/', { method, headers });
  }

  headers.set('host', singleHost);
  const authorityHost = parsedHost.host.includes(':') ? `[${parsedHost.host}]` : parsedHost.host;
  const authority = parsedHost.port === null ? authorityHost : `${authorityHost}:${parsedHost.port}`;
  const rawUrl = req.url ?? '';
  if (rawUrl.includes('#')) {
    return new Request(`https://${authority}/_invalid`, { method, headers });
  }
  const queryStart = rawUrl.indexOf('?');
  const rawPath = queryStart >= 0 ? rawUrl.slice(0, queryStart) : rawUrl;
  if (
    rawPath !== '/' &&
    rawPath !== '/sign-in' &&
    rawPath !== '/callback' &&
    rawPath !== '/delete' &&
    rawPath !== '/delete/sign-in' &&
    rawPath !== '/delete/confirm'
  ) {
    return new Request(`https://${authority}/_invalid`, { method, headers });
  }
  try {
    const fullUrl = new URL(rawUrl, `https://${authority}`);
    if (fullUrl.host.toLowerCase() !== authority.toLowerCase() || fullUrl.pathname !== rawPath) {
      return new Request(`https://${authority}/_invalid`, { method, headers });
    }
    if (rawPath === '/delete/confirm' && method === 'POST') {
      const webBody = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
      const init: RequestInit & { readonly duplex: 'half' } = {
        method,
        headers,
        body: webBody,
        duplex: 'half',
      };
      return new Request(fullUrl, init);
    }
    return new Request(fullUrl, { method, headers });
  } catch {
    return new Request(`https://${authority}/_invalid`, { method, headers });
  }
}

async function writeOutgoingResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: Response,
): Promise<void> {
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }
  for (const [key, value] of response.headers) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (req.method !== 'GET') {
    res.setHeader('Connection', 'close');
  }
  const body = Buffer.from(await response.arrayBuffer());
  res.setHeader('Content-Length', String(body.byteLength));
  res.statusCode = response.status;
  endSocket(res, body, [req.socket ?? undefined]);
}

export interface FrontDoorServerOptions {
  readonly resolveClientIp?: (socket: Socket) => string | undefined;
}

export function createFrontDoorServer(frontDoor: FrontDoor, options?: FrontDoorServerOptions): Server {
  const resolveClientIp = options?.resolveClientIp;
  return createServer((req, res) => {
    const clientIp = req.socket ? resolveClientIp?.(req.socket) : undefined;
    const context = clientIp !== undefined && clientIp.length > 0 ? { clientIp } : undefined;
    void (async () => {
      try {
        const request = buildIncomingRequest(req);
        const response = await frontDoor.handle(request, context);
        await writeOutgoingResponse(req, res, response);
      } catch {
        if (!res.headersSent) {
          const fallback = htmlResponse(400, startAgainPage());
          await writeOutgoingResponse(req, res, fallback);
        } else {
          destroySocket(res);
        }
      }
    })();
  });
}

function makeStopAbortError(): Error {
  const error = new Error('Front door stop was aborted.');
  error.name = 'AbortError';
  return error;
}

function makeAbortError(): Error {
  const error = new Error('Front door startup was aborted.');
  error.name = 'AbortError';
  return error;
}

export interface ServeFrontDoorOptions {
  readonly signal?: AbortSignal;
  readonly closeTimeoutMs?: number;
  readonly resolveClientIp?: (socket: Socket) => string | undefined;
  readonly onSocketClose?: (remotePort: number | undefined, socket: Socket) => void;
  readonly onAbortCleanupFailure?: (cause: unknown) => void;
  readonly onLateBindCleanupFailure?: (cause: unknown) => void;
}

export async function serveFrontDoor(
  frontDoor: FrontDoor,
  port = 0,
  options?: ServeFrontDoorOptions,
): Promise<FrontDoorServer> {
  const defaultCloseMs = options?.closeTimeoutMs ?? defaultFrontDoorCloseTimeoutMs;
  if (!Number.isFinite(defaultCloseMs) || defaultCloseMs < 0 || defaultCloseMs > longestTimerMs) {
    throw new Error('Invalid front door close timeout.');
  }
  const server = createFrontDoorServer(frontDoor, { resolveClientIp: options?.resolveClientIp });
  const acceptedSockets = new Set<Socket>();
  const recordedFailures = new Set<Error>();
  const onSocketClose = options?.onSocketClose;
  server.on('connection', (socket: Socket) => {
    const remotePort = socket.remotePort;
    acceptedSockets.add(socket);
    socket.once('close', () => {
      onSocketClose?.(remotePort, socket);
      const err = socketCloseFailure(socket);
      if (err !== undefined) {
        recordedFailures.add(err);
      }
      acceptedSockets.delete(socket);
    });
  });

  const close = async (closeOptions?: CloseFrontDoorOptions): Promise<void> => {
    const timeoutMs = closeOptions?.timeoutMs ?? defaultCloseMs;
    await closeServerWithDeadline({
      server,
      timeoutMs,
      maxTimeoutMs: longestTimerMs,
      invalidTimeoutMessage: 'Invalid front door close timeout.',
      aggregateMessage: 'Failed to close front door listener cleanly.',
      priorFailures: recordedFailures,
      drainBeforeServerClose: async (_isTimedOut, deadlinePromise, addFailure) => {
        const socketWaits: Promise<void>[] = [];
        for (const socket of [...acceptedSockets]) {
          const priorErr = socketCloseFailure(socket);
          if (priorErr !== undefined) {
            addFailure(priorErr);
          }
          if (socket.closed || hasSocketDestroyFailed(socket)) {
            continue;
          }
          const closed = new Promise<void>((resolveSocket) => {
            socket.once('close', () => resolveSocket());
          });
          if (!socket.destroyed) {
            const err = destroySocket(socket);
            if (err !== undefined) {
              addFailure(err);
              continue;
            }
          }
          socketWaits.push(closed);
        }
        if (socketWaits.length > 0) {
          await Promise.race([Promise.allSettled(socketWaits), deadlinePromise]);
        }
      },
      formatTimeoutError: (serverCloseDone) =>
        acceptedSockets.size > 0 || !serverCloseDone
          ? new Error(`Front door listener close timed out after ${timeoutMs}ms.`)
          : undefined,
    });
  };

  const boundPort = await bindAbortableServer({
    listenerName: 'front door',
    server,
    port,
    host: '127.0.0.1',
    signal: options?.signal,
    closeTimeoutMs: defaultCloseMs,
    makeAbortError,
    closeBoundServer: (budgetMs) => close({ timeoutMs: budgetMs }),
    onAbortCleanupFailure: options?.onAbortCleanupFailure,
    onLateBindCleanupFailure: options?.onLateBindCleanupFailure,
  });

  return { server, port: boundPort, close };
}
