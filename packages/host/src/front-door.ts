import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { parseHostHeader } from '@flightdeck/server';
import { isName } from './names.ts';
import { createOidcClient, pkceChallenge, safeEqualText } from './oidc.ts';
import {
  busyPage,
  homeStartingPage,
  methodNotAllowedPage,
  noInvitationPage,
  noRoomPage,
  notFoundPage,
  signInPage,
  startAgainPage,
} from './pages.ts';
import {
  destroySocket,
  endSocket,
  flattenCloseErrors,
  hasSocketDestroyFailed,
  socketCloseFailure,
} from './sockets.ts';
import type { Directory, Sealer } from './types.ts';

export interface FrontDoorOptions {
  readonly origin: string;
  readonly domain: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly directory: Directory;
  readonly seal: Sealer;
  readonly ready?: (home: string) => Promise<boolean>;
  readonly readyTimeoutMs?: number;
  readonly maxHomes?: number;
  readonly cookieKey?: Uint8Array;
  readonly maxExchanges?: number;
  readonly maxRememberedStates?: number;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly random?: (bytes: number) => Buffer;
  readonly allowLoopbackHttp?: boolean;
}

export const defaultFrontDoorCloseTimeoutMs = 2_000;

export interface CloseFrontDoorOptions {
  readonly timeoutMs?: number;
}

export interface FrontDoor {
  readonly handle: (request: Request) => Promise<Response>;
  readonly stop?: (options?: CloseFrontDoorOptions) => Promise<void>;
}

export interface RunningFrontDoor extends FrontDoor {
  readonly stop: (options?: CloseFrontDoorOptions) => Promise<void>;
}

export interface FrontDoorServer {
  readonly server: Server;
  readonly port: number;
  readonly close: (options?: CloseFrontDoorOptions) => Promise<void>;
}

interface SealedDoorCookie {
  readonly v: 1;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly home?: string;
  readonly bind?: string;
  readonly at: number;
}

export const doorCookieAad = 'flightdeck-door-1';
const doorCookieAadBytes = Buffer.from(doorCookieAad, 'utf8');
const doorCookieName = '__Host-fd-door';
const signInLifetimeSeconds = 600;
const signInLifetimeMs = signInLifetimeSeconds * 1000;
const cookieKeyLength = 32;
const cookieIvLength = 12;
const cookieTagLength = 16;
const minSealedCookieBytes = cookieIvLength + cookieTagLength + 2;
const minSealedCookieLength = 40;
const maxSealedCookieLength = 1024;
const maxCookieHeaderLength = 8192;
const maxCodeLength = 4096;
const defaultMaxExchanges = 16;
const defaultReadyTimeoutMs = 20_000;
const longestTimerMs = 2_147_483_647;
const defaultMaxRememberedStates = 10_000;
const busyRetryAfterSeconds = '5';
const owsTrimPattern = /^[ \t]+|[ \t]+$/g;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const bindPattern = /^[A-Za-z0-9_-]{43}$/;
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const frontDoorCsp =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const baseSecurityHeaders: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': frontDoorCsp,
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
};

function buildSetDoorCookie(value: string): string {
  return `${doorCookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${signInLifetimeSeconds}`;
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

function redirectResponse(location: string, setCookieValue?: string): Response {
  const headers = new Headers(baseSecurityHeaders);
  headers.set('Location', location);
  if (setCookieValue !== undefined) {
    headers.set('Set-Cookie', setCookieValue);
  }
  return new Response(null, { status: 302, headers });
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

  const readyTimeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0 || readyTimeoutMs > longestTimerMs) {
    throw new Error('Invalid front door readyTimeoutMs');
  }

  const maxHomes = options.maxHomes;
  if (maxHomes !== undefined && (!Number.isSafeInteger(maxHomes) || maxHomes < 0)) {
    throw new Error('Invalid front door maxHomes');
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

  let activeExchanges = 0;
  let lastRememberedAt = Number.NEGATIVE_INFINITY;
  const rememberedStates = new Map<string, number>();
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

  const sealDoorCookie = (payload: SealedDoorCookie): string => {
    const iv = randomBuffer(cookieIvLength);
    const cipher = createCipheriv('aes-256-gcm', cookieKey, iv, { authTagLength: cookieTagLength });
    cipher.setAAD(doorCookieAadBytes);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, ciphertext, tag]).toString('base64url');
  };

  const openDoorCookie = (cookieValue: string, currentTime: number): SealedDoorCookie | undefined => {
    if (
      cookieValue.length < minSealedCookieLength ||
      cookieValue.length > maxSealedCookieLength ||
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

    const record = parsed as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (
        key !== 'v' &&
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

    if (home === undefined && bind === undefined) {
      return { v: 1, state, nonce, verifier, at };
    }
    if (typeof home === 'string' && typeof bind === 'string' && isName(home) && bindPattern.test(bind)) {
      return { v: 1, state, nonce, verifier, home, bind, at };
    }
    return undefined;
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

  const handleCallback = async (request: Request, url: URL): Promise<Response> => {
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
    if (rememberedStates.has(entry.state) || inFlightStates.has(entry.state)) {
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

    if (stopped || activeExchanges >= maxExchanges) {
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
        }
        inFlightStates.delete(entry.state);
        activeExchanges -= 1;
      }

      if (stopped) {
        return busyResponse();
      }

      const person = {
        issuer: verified.issuer,
        subject: verified.subject,
        email: verified.email,
      };
      const admission =
        maxHomes === undefined
          ? directory.admit(person, admittedAt)
          : directory.admit(person, admittedAt, { maxHomes });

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

  const handleInner = async (request: Request): Promise<Response> => {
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
    if (pathname !== '/' && pathname !== '/sign-in' && pathname !== '/callback') {
      return htmlResponse(404, notFoundPage());
    }
    if (request.method !== 'GET') {
      return htmlResponse(405, methodNotAllowedPage(), { Allow: 'GET' });
    }

    try {
      if (pathname === '/') {
        return htmlResponse(200, signInPage());
      }
      if (pathname === '/sign-in') {
        return await handleSignIn(request, url);
      }
      return await handleCallback(request, url);
    } catch {
      return htmlResponse(400, startAgainPage());
    }
  };

  const handle = (request: Request): Promise<Response> => {
    const responsePromise = handleInner(request);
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

  const stop = async (stopOptions?: CloseFrontDoorOptions): Promise<void> => {
    const timeoutMs = stopOptions?.timeoutMs ?? defaultFrontDoorCloseTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > longestTimerMs) {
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
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolveDeadline) => {
      timer = setTimeout(() => {
        timer = undefined;
        timedOut = true;
        resolveDeadline();
      }, timeoutMs);
    });
    try {
      await Promise.race([stopPromise, deadline]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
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
  if (rawPath !== '/' && rawPath !== '/sign-in' && rawPath !== '/callback') {
    return new Request(`https://${authority}/_invalid`, { method, headers });
  }
  try {
    const fullUrl = new URL(rawUrl, `https://${authority}`);
    if (fullUrl.host.toLowerCase() !== authority.toLowerCase() || fullUrl.pathname !== rawPath) {
      return new Request(`https://${authority}/_invalid`, { method, headers });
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

export function createFrontDoorServer(frontDoor: FrontDoor): Server {
  return createServer((req, res) => {
    void (async () => {
      try {
        const request = buildIncomingRequest(req);
        const response = await frontDoor.handle(request);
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

function makeAbortError(): Error {
  const error = new Error('Front door startup was aborted.');
  error.name = 'AbortError';
  return error;
}

export function serveFrontDoor(
  frontDoor: FrontDoor,
  port = 0,
  options?: { readonly signal?: AbortSignal },
): Promise<FrontDoorServer> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  const server = createFrontDoorServer(frontDoor);
  const acceptedSockets = new Set<Socket>();
  const recordedFailures = new Set<Error>();
  server.on('connection', (socket: Socket) => {
    acceptedSockets.add(socket);
    socket.once('close', () => {
      const err = socketCloseFailure(socket);
      if (err !== undefined) {
        recordedFailures.add(err);
      }
      acceptedSockets.delete(socket);
    });
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const closeQuietly = (done?: () => void) => {
      if (!server.listening) {
        done?.();
        return;
      }
      server.close(() => done?.());
      for (const socket of [...acceptedSockets]) {
        destroySocket(socket);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (server.listening) {
        closeQuietly(() => {
          server.off('error', onError);
          server.off('listening', onListening);
        });
      }
      reject(makeAbortError());
    };
    const onError = (cause: Error) => {
      server.off('listening', onListening);
      signal?.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      reject(cause);
    };
    const onListening = () => {
      server.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (settled) {
        closeQuietly();
        return;
      }
      if (signal?.aborted) {
        settled = true;
        closeQuietly(() => reject(makeAbortError()));
        return;
      }
      settled = true;
      const address = server.address() as AddressInfo | null;
      const boundPort = address?.port ?? port;
      const close = async (closeOptions?: CloseFrontDoorOptions): Promise<void> => {
        const timeoutMs = closeOptions?.timeoutMs ?? defaultFrontDoorCloseTimeoutMs;
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > longestTimerMs) {
          throw new Error('Invalid front door close timeout.');
        }
        const failures: Error[] = [];
        const seenFailures = new Set<Error>();
        const addFailure = (cause: unknown): void => {
          const flat: Error[] = [];
          flattenCloseErrors(cause, flat);
          for (const item of flat) {
            if (!seenFailures.has(item)) {
              seenFailures.add(item);
              failures.push(item);
            }
          }
        };
        for (const err of recordedFailures) {
          addFailure(err);
        }
        let timedOut = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const deadlinePromise = new Promise<void>((resolveDeadline) => {
          deadlineTimer = setTimeout(() => {
            deadlineTimer = undefined;
            timedOut = true;
            resolveDeadline();
          }, timeoutMs);
        });

        try {
          let serverCloseDone = !server.listening;
          const serverClosed = server.listening
            ? new Promise<void>((resolveClose) => {
                try {
                  server.close((err) => {
                    serverCloseDone = true;
                    if (
                      err !== undefined &&
                      (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
                    ) {
                      addFailure(err);
                    }
                    resolveClose();
                  });
                } catch (cause) {
                  serverCloseDone = true;
                  addFailure(cause);
                  resolveClose();
                }
              })
            : Promise.resolve();

          const socketWaits: Promise<void>[] = [];
          for (const socket of [...acceptedSockets]) {
            const priorErr = socketCloseFailure(socket);
            if (priorErr !== undefined) {
              addFailure(priorErr);
            }
            if (socket.closed) continue;
            if (hasSocketDestroyFailed(socket)) {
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
          if (!timedOut && !serverCloseDone) {
            await Promise.race([serverClosed, deadlinePromise]);
          }
          if (timedOut && (acceptedSockets.size > 0 || !serverCloseDone)) {
            addFailure(new Error(`Front door listener close timed out after ${timeoutMs}ms.`));
          }
        } finally {
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
          }
        }

        if (failures.length === 1) {
          throw failures[0]!;
        }
        if (failures.length > 1) {
          throw new AggregateError(failures, 'Failed to close front door listener cleanly.', {
            cause: failures[0],
          });
        }
      };
      resolve({ server, port: boundPort, close });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}
