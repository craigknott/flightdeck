import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseHostHeader } from '@flightdeck/server';
import { isName } from './names.ts';
import { createOidcClient, pkceChallenge, safeEqualText } from './oidc.ts';
import { methodNotAllowedPage, noInvitationPage, notFoundPage, signInPage, startAgainPage } from './pages.ts';
import type { Directory, Sealer } from './types.ts';

export interface FrontDoorOptions {
  readonly origin: string;
  readonly domain: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly directory: Directory;
  readonly seal: Sealer;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly random?: (bytes: number) => Buffer;
  readonly allowLoopbackHttp?: boolean;
}

export interface FrontDoor {
  readonly handle: (request: Request) => Promise<Response>;
}

export interface FrontDoorServer {
  readonly server: Server;
  readonly port: number;
  readonly close: () => Promise<void>;
}

interface PendingEntry {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly home: string | undefined;
  readonly bind: string | undefined;
  readonly purpose: 'sign-in';
  readonly createdAt: number;
}

const doorCookieName = '__Host-fd-door';
const doorCookieMaxAgeSeconds = 600;
const pendingLifetimeMs = 600_000;
const maxPendingEntries = 10_000;
const maxCookieHeaderLength = 8192;
const maxCodeLength = 4096;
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
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function buildSetDoorCookie(value: string): string {
  return `${doorCookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${doorCookieMaxAgeSeconds}`;
}

const clearDoorCookieHeader = `${doorCookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

function readDoorCookies(cookieHeader: string | null): readonly string[] | 'oversize' {
  if (!cookieHeader) return [];
  if (cookieHeader.length > maxCookieHeaderLength) return 'oversize';
  const matches: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const name = part.slice(0, equals).trim();
    if (name !== doorCookieName) continue;
    const value = part.slice(equals + 1).trim();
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

export function createFrontDoor(options: FrontDoorOptions): FrontDoor {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  const originUrl = parseOriginSetting(options.origin, allowLoopbackHttp);
  if (!domainPattern.test(options.domain) || options.domain.length > 253) {
    throw new Error('Invalid front door domain');
  }

  const expectedHost = originUrl.host.toLowerCase();
  const redirectUri = `${originUrl.origin}/callback`;
  const now = options.now ?? Date.now;
  const random = options.random ?? randomBytes;
  const { domain, issuer, directory, seal } = options;

  const oidc = createOidcClient({
    issuer,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    now,
    fetch: options.fetch,
    allowLoopbackHttp,
  });

  const pending = new Map<string, PendingEntry>();

  const randomToken = (bytes: number): string => {
    const buffer = random(bytes);
    if (!Buffer.isBuffer(buffer) || buffer.byteLength !== bytes) {
      throw new Error('Random generator returned unexpected buffer');
    }
    return buffer.toString('base64url');
  };

  const rememberPending = (cookieHash: string, entry: PendingEntry, currentTime: number): void => {
    pending.delete(cookieHash);
    for (const [key, existing] of pending) {
      if (currentTime - existing.createdAt >= pendingLifetimeMs) {
        pending.delete(key);
      } else {
        break;
      }
    }
    while (pending.size >= maxPendingEntries) {
      const oldest = pending.keys().next();
      if (oldest.done) break;
      pending.delete(oldest.value);
    }
    pending.set(cookieHash, entry);
  };

  const handleSignIn = async (request: Request, url: URL): Promise<Response> => {
    const parsedQuery = parseSignInQuery(url);
    if (!parsedQuery.ok) {
      return htmlResponse(400, startAgainPage());
    }

    const cookieValue = randomToken(32);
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
      });
    } catch {
      return htmlResponse(400, startAgainPage());
    }

    const previousCookies = readDoorCookies(request.headers.get('cookie'));
    if (previousCookies !== 'oversize') {
      for (const previousCookie of previousCookies) {
        if (bindPattern.test(previousCookie)) {
          pending.delete(sha256Hex(previousCookie));
        }
      }
    }

    const currentTime = now();
    rememberPending(
      sha256Hex(cookieValue),
      {
        state,
        nonce,
        verifier,
        home: parsedQuery.home,
        bind: parsedQuery.bind,
        purpose: 'sign-in',
        createdAt: currentTime,
      },
      currentTime,
    );

    return redirectResponse(location, buildSetDoorCookie(cookieValue));
  };

  const failCallback = (): Response =>
    htmlResponse(400, startAgainPage(), { 'Set-Cookie': clearDoorCookieHeader });

  const handleCallback = async (request: Request, url: URL): Promise<Response> => {
    const cookies = readDoorCookies(request.headers.get('cookie'));
    if (cookies === 'oversize') {
      return failCallback();
    }
    if (cookies.length !== 1) {
      for (const value of cookies) {
        if (bindPattern.test(value)) {
          pending.delete(sha256Hex(value));
        }
      }
      return failCallback();
    }
    const cookieValue = cookies[0];
    if (cookieValue === undefined || !bindPattern.test(cookieValue)) {
      return failCallback();
    }

    const cookieHash = sha256Hex(cookieValue);
    const entry = pending.get(cookieHash);
    pending.delete(cookieHash);

    if (!entry || entry.purpose !== 'sign-in' || now() - entry.createdAt >= pendingLifetimeMs) {
      return failCallback();
    }

    const providerErrors = url.searchParams.getAll('error');
    const states = url.searchParams.getAll('state');
    const codes = url.searchParams.getAll('code');
    const stateMatches =
      states.length === 1 && states[0] !== undefined && safeEqualText(states[0], entry.state);

    if (providerErrors.length > 0 || !stateMatches || codes.length !== 1) {
      return failCallback();
    }
    const code = codes[0];
    if (code === undefined || code.length === 0 || code.length > maxCodeLength) {
      return failCallback();
    }

    let verified: Awaited<ReturnType<typeof oidc.exchangeCode>>;
    try {
      verified = await oidc.exchangeCode({
        code,
        redirectUri,
        codeVerifier: entry.verifier,
        expectedNonce: entry.nonce,
      });
    } catch {
      return failCallback();
    }

    const admittedAt = now();
    const admission = directory.admit(
      {
        issuer: verified.issuer,
        subject: verified.subject,
        email: verified.email,
      },
      admittedAt,
    );

    if (!admission) {
      return htmlResponse(403, noInvitationPage(), { 'Set-Cookie': clearDoorCookieHeader });
    }

    const homeName = admission.home.name;
    if (!isName(homeName)) {
      return failCallback();
    }

    const homeHost = `${homeName}.${domain}`;
    if (entry.home !== undefined && entry.bind !== undefined && entry.home === homeName) {
      const ticket = seal({
        v: 1,
        home: homeHost,
        iss: issuer,
        sub: verified.subject,
        email: verified.email,
        bind: entry.bind,
        id: randomToken(16),
        at: admittedAt,
      });
      return redirectResponse(
        `https://${homeHost}/auth/ticket?t=${encodeURIComponent(ticket)}`,
        clearDoorCookieHeader,
      );
    }

    return redirectResponse(`https://${homeHost}/`, clearDoorCookieHeader);
  };

  const handle = async (request: Request): Promise<Response> => {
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
      if (pathname === '/callback') {
        return failCallback();
      }
      return htmlResponse(400, startAgainPage());
    }
  };

  return { handle };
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
  res.end(body);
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
          res.destroy();
        }
      }
    })();
  });
}

export function serveFrontDoor(frontDoor: FrontDoor, port = 0): Promise<FrontDoorServer> {
  const server = createFrontDoorServer(frontDoor);
  return new Promise((resolve, reject) => {
    const onError = (cause: Error) => {
      server.off('listening', onListening);
      reject(cause);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address() as AddressInfo | null;
      const boundPort = address?.port ?? port;
      const close = (): Promise<void> =>
        new Promise((resolveClose) => {
          if (!server.listening) {
            resolveClose();
            return;
          }
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
      resolve({ server, port: boundPort, close });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}
