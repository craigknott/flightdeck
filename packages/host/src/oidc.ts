import { createHash, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, decodeProtectedHeader, errors, type JWK, type JWTPayload, jwtVerify } from 'jose';

export class OidcError extends Error {
  override readonly name = 'OidcError';
}

export interface OidcDiscovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

export interface VerifiedIdToken {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string;
}

export interface OidcClientOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly allowLoopbackHttp?: boolean;
  readonly signal?: AbortSignal;
}

export interface AuthorizationUrlInput {
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly prompt?: string;
  readonly signal?: AbortSignal;
}

export interface ExchangeCodeInput {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly expectedNonce: string;
  readonly signal?: AbortSignal;
}

export interface OidcClient {
  discover(options?: { readonly signal?: AbortSignal }): Promise<OidcDiscovery>;
  authorizationUrl(input: AuthorizationUrlInput): Promise<string>;
  exchangeCode(input: ExchangeCodeInput): Promise<VerifiedIdToken>;
  verifyIdToken(
    idToken: string,
    expectedNonce: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VerifiedIdToken>;
}

const discoveryTtlMs = 3_600_000;
const jwksTtlMs = 3_600_000;
const jwksRefreshCooldownMs = 60_000;
const defaultTimeoutMs = 10_000;
const defaultMaxResponseBytes = 1_048_576;
const clockSkewSeconds = 60;
const maxTokenAgeSeconds = 600;
const maxSubjectLength = 255;
const allowedAlgorithms = ['RS256', 'ES256'] as const;

type LocalJwkSet = ReturnType<typeof createLocalJWKSet>;

type VerifyOutcome =
  | { readonly status: 'ok'; readonly payload: JWTPayload }
  | { readonly status: 'no_key' }
  | { readonly status: 'bad_signature' }
  | { readonly status: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeEqualText(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest) && left === right;
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function hasDisallowedUrlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isAllowedOidcUrl(
  raw: string,
  allowLoopbackHttp: boolean,
  options: { readonly allowQuery: boolean },
): boolean {
  if (raw.length === 0 || hasDisallowedUrlChars(raw)) {
    return false;
  }
  if (raw.includes('#')) {
    return false;
  }
  if (!options.allowQuery && raw.includes('?')) {
    return false;
  }
  let schemePrefix: 'https://' | 'http://';
  if (raw.startsWith('https://')) {
    schemePrefix = 'https://';
  } else if (allowLoopbackHttp && raw.startsWith('http://')) {
    schemePrefix = 'http://';
  } else {
    return false;
  }

  const afterScheme = raw.slice(schemePrefix.length);
  let authorityEnd = afterScheme.length;
  const slashIndex = afterScheme.indexOf('/');
  if (slashIndex >= 0 && slashIndex < authorityEnd) {
    authorityEnd = slashIndex;
  }
  const queryIndex = afterScheme.indexOf('?');
  if (queryIndex >= 0 && queryIndex < authorityEnd) {
    authorityEnd = queryIndex;
  }
  const rawAuthority = afterScheme.slice(0, authorityEnd);
  if (rawAuthority.length === 0 || rawAuthority.includes('@')) {
    return false;
  }
  const rawOrigin = `${schemePrefix}${rawAuthority}`;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    parsed.hostname.length === 0 ||
    parsed.origin !== rawOrigin
  ) {
    return false;
  }
  if (!options.allowQuery && parsed.search !== '') {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  return allowLoopbackHttp && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function readProtectedHeader(idToken: string): { readonly alg: string; readonly kid?: string } | undefined {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(idToken);
  } catch {
    return undefined;
  }
  if (header.alg !== 'RS256' && header.alg !== 'ES256') {
    return undefined;
  }
  if (header.crit !== undefined) {
    return undefined;
  }
  const kid = typeof header.kid === 'string' && header.kid.length > 0 ? header.kid : undefined;
  return { alg: header.alg, kid };
}

function buildLocalJwkSet(raw: unknown): LocalJwkSet | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.keys)) {
    return undefined;
  }
  const keys: JWK[] = [];
  for (const item of raw.keys) {
    if (!isRecord(item)) {
      return undefined;
    }
    if (item.kty === 'RSA' || item.kty === 'EC') {
      keys.push(item);
    }
  }
  try {
    return createLocalJWKSet({ keys });
  } catch {
    return undefined;
  }
}

function validAudience(payload: JWTPayload, clientId: string): boolean {
  const { aud } = payload;
  const azp = payload.azp;
  if (typeof aud === 'string') {
    if (aud !== clientId) return false;
    return azp === undefined || azp === clientId;
  }
  if (Array.isArray(aud)) {
    if (aud.some((entry) => typeof entry !== 'string')) return false;
    if (!aud.includes(clientId)) return false;
    return azp === clientId;
  }
  return false;
}

export function createOidcClient(options: OidcClientOptions): OidcClient {
  const allowLoopbackHttp = options.allowLoopbackHttp === true;
  if (
    options.issuer.length === 0 ||
    !isAllowedOidcUrl(options.issuer, allowLoopbackHttp, { allowQuery: false })
  ) {
    throw new OidcError('Invalid OIDC issuer configuration');
  }
  if (options.clientId.length === 0 || options.clientSecret.length === 0) {
    throw new OidcError('Invalid OIDC client credentials configuration');
  }
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const maxResponseBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new OidcError('Invalid OIDC timeout configuration');
  }
  if (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new OidcError('Invalid OIDC size limit configuration');
  }

  const { issuer, clientId, clientSecret } = options;
  const clientSignal = options.signal;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const discoveryEndpoint = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;

  const isAborted = (signal?: AbortSignal): boolean => Boolean(clientSignal?.aborted || signal?.aborted);

  const raceCallSignal = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal || signal === clientSignal) {
      return work;
    }
    if (signal.aborted) {
      return Promise.reject(new OidcError('OIDC request aborted'));
    }
    return new Promise<T>((resolveWork, rejectWork) => {
      const onAbort = () => {
        rejectWork(new OidcError('OIDC request aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolveWork(value);
        },
        (cause: unknown) => {
          signal.removeEventListener('abort', onAbort);
          rejectWork(cause instanceof Error ? cause : new OidcError('OIDC request failed'));
        },
      );
    });
  };

  let cachedDiscovery: { readonly value: OidcDiscovery; readonly fetchedAt: number } | undefined;
  let pendingDiscovery: Promise<OidcDiscovery> | undefined;
  let activeJwksUri: string | undefined;
  let jwksUriEpoch = 0;
  let cachedJwks: { readonly uri: string; readonly set: LocalJwkSet; readonly fetchedAt: number } | undefined;
  const pendingJwks = new Map<string, Promise<LocalJwkSet>>();
  const lastJwksRefreshAt = new Map<string, number>();
  const failedJwksFetchAt = new Map<string, number>();

  const pruneCooldowns = (entries: Map<string, number>, currentTime: number): void => {
    for (const [uri, recordedAt] of entries) {
      if (currentTime - recordedAt >= jwksRefreshCooldownMs) {
        entries.delete(uri);
      }
    }
  };

  const fetchJson = async (url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> => {
    if (isAborted(signal)) {
      return undefined;
    }
    const controller = new AbortController();
    let timedOut = false;
    let aborted = false;
    let resolveAborted!: (value: undefined) => void;
    const abortPromise = new Promise<undefined>((resolve) => {
      resolveAborted = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearRequestTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const onExternalAbort = () => {
      if (aborted) return;
      aborted = true;
      clearRequestTimer();
      controller.abort();
      resolveAborted(undefined);
    };
    clientSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (signal && signal !== clientSignal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timeoutPromise = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timer = undefined;
        timedOut = true;
        controller.abort();
        resolve(undefined);
      }, timeoutMs);
      timer.unref?.();
    });

    const cancelStream = async (target: { cancel(): Promise<unknown> } | null | undefined): Promise<void> => {
      if (!target) return;
      let cancelPromise: Promise<unknown>;
      try {
        cancelPromise = target.cancel();
      } catch {
        return;
      }
      const safeCancel = Promise.resolve(cancelPromise).then(
        () => undefined,
        () => undefined,
      );
      if (aborted || timedOut || isAborted(signal)) {
        return;
      }
      await Promise.race([safeCancel, timeoutPromise, abortPromise]);
    };

    try {
      const responsePromise = fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      }).catch(() => undefined);

      const response = await Promise.race([responsePromise, timeoutPromise, abortPromise]);
      if (!response || timedOut || aborted || isAborted(signal)) {
        if (response?.body) {
          void cancelStream(response.body);
        }
        return undefined;
      }
      if (response.status !== 200) {
        await cancelStream(response.body);
        return undefined;
      }
      const rawLength = response.headers.get('content-length');
      if (rawLength !== null) {
        const declared = Number(rawLength);
        if (!Number.isFinite(declared) || declared < 0 || declared > maxResponseBytes) {
          await cancelStream(response.body);
          return undefined;
        }
      }
      if (!response.body) {
        return undefined;
      }
      const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const next = await Promise.race([reader.read().catch(() => undefined), timeoutPromise, abortPromise]);
        if (!next || timedOut || aborted || isAborted(signal)) {
          await cancelStream(reader);
          return undefined;
        }
        if (next.done) {
          break;
        }
        total += next.value.byteLength;
        if (total > maxResponseBytes) {
          await cancelStream(reader);
          return undefined;
        }
        chunks.push(next.value);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      return parseJsonText(text);
    } finally {
      clearRequestTimer();
      clientSignal?.removeEventListener('abort', onExternalAbort);
      if (signal && signal !== clientSignal) {
        signal.removeEventListener('abort', onExternalAbort);
      }
    }
  };

  const loadDiscovery = async (signal?: AbortSignal): Promise<OidcDiscovery> => {
    const raw = await fetchJson(
      discoveryEndpoint,
      {
        method: 'GET',
        headers: { accept: 'application/json' },
      },
      signal,
    );
    if (isAborted(signal)) {
      throw new OidcError('OIDC request aborted');
    }
    if (!isRecord(raw) || raw.issuer !== issuer) {
      throw new OidcError('OIDC discovery failed');
    }
    const authUrl = raw.authorization_endpoint;
    const tokenUrl = raw.token_endpoint;
    const jwksUrl = raw.jwks_uri;
    if (
      typeof authUrl !== 'string' ||
      typeof tokenUrl !== 'string' ||
      typeof jwksUrl !== 'string' ||
      !isAllowedOidcUrl(authUrl, allowLoopbackHttp, { allowQuery: true }) ||
      !isAllowedOidcUrl(tokenUrl, allowLoopbackHttp, { allowQuery: true }) ||
      !isAllowedOidcUrl(jwksUrl, allowLoopbackHttp, { allowQuery: true })
    ) {
      throw new OidcError('OIDC discovery endpoints invalid');
    }
    const discovery: OidcDiscovery = {
      issuer,
      authorizationEndpoint: authUrl,
      tokenEndpoint: tokenUrl,
      jwksUri: jwksUrl,
    };
    if (activeJwksUri !== jwksUrl) {
      if (activeJwksUri !== undefined) {
        pendingJwks.delete(activeJwksUri);
        lastJwksRefreshAt.delete(activeJwksUri);
      }
      activeJwksUri = jwksUrl;
      jwksUriEpoch += 1;
    }
    if (cachedJwks && cachedJwks.uri !== jwksUrl) {
      cachedJwks = undefined;
    }
    cachedDiscovery = { value: discovery, fetchedAt: now() };
    return discovery;
  };

  const discover = async (discoverOptions?: { readonly signal?: AbortSignal }): Promise<OidcDiscovery> => {
    const signal = discoverOptions?.signal;
    if (isAborted(signal)) {
      throw new OidcError('OIDC request aborted');
    }
    if (cachedDiscovery && now() - cachedDiscovery.fetchedAt < discoveryTtlMs) {
      return cachedDiscovery.value;
    }
    if (!pendingDiscovery) {
      const current = loadDiscovery(clientSignal).finally(() => {
        if (pendingDiscovery === current) {
          pendingDiscovery = undefined;
        }
      });
      void current.catch(() => undefined);
      pendingDiscovery = current;
    }
    return raceCallSignal(pendingDiscovery, signal);
  };

  const loadJwks = async (jwksUri: string, signal?: AbortSignal): Promise<LocalJwkSet> => {
    if (isAborted(signal)) {
      throw new OidcError('OIDC request aborted');
    }
    const existing = pendingJwks.get(jwksUri);
    if (existing) {
      return raceCallSignal(existing, signal);
    }
    const checkTime = now();
    const lastFailedAt = failedJwksFetchAt.get(jwksUri);
    if (lastFailedAt !== undefined && checkTime - lastFailedAt < jwksRefreshCooldownMs) {
      throw new OidcError('OIDC JWKS refresh cooldown active');
    }
    const startEpoch = jwksUriEpoch;
    const current = (async () => {
      const raw = await fetchJson(
        jwksUri,
        {
          method: 'GET',
          headers: { accept: 'application/json, application/jwk-set+json' },
        },
        clientSignal,
      );
      if (isAborted(clientSignal)) {
        throw new OidcError('OIDC request aborted');
      }
      const localSet = buildLocalJwkSet(raw);
      if (!localSet) {
        const failedAt = now();
        pruneCooldowns(failedJwksFetchAt, failedAt);
        failedJwksFetchAt.set(jwksUri, failedAt);
        throw new OidcError('OIDC JWKS invalid');
      }
      failedJwksFetchAt.delete(jwksUri);
      if (jwksUriEpoch === startEpoch && activeJwksUri === jwksUri) {
        cachedJwks = { uri: jwksUri, set: localSet, fetchedAt: now() };
      }
      return localSet;
    })().finally(() => {
      if (pendingJwks.get(jwksUri) === current) {
        pendingJwks.delete(jwksUri);
      }
    });
    void current.catch(() => undefined);
    if (activeJwksUri === jwksUri) {
      pendingJwks.set(jwksUri, current);
    }
    return raceCallSignal(current, signal);
  };

  const tryVerifyJwt = async (
    idToken: string,
    jwkSet: LocalJwkSet,
    currentTimeMs: number,
  ): Promise<VerifyOutcome> => {
    try {
      const verified = await jwtVerify(idToken, jwkSet, {
        algorithms: [...allowedAlgorithms],
        issuer,
        audience: clientId,
        clockTolerance: clockSkewSeconds,
        maxTokenAge: maxTokenAgeSeconds,
        currentDate: new Date(currentTimeMs),
        requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce', 'email', 'email_verified'],
      });
      return { status: 'ok', payload: verified.payload };
    } catch (cause) {
      if (cause instanceof errors.JWKSNoMatchingKey) {
        return { status: 'no_key' };
      }
      if (cause instanceof errors.JWSSignatureVerificationFailed) {
        return { status: 'bad_signature' };
      }
      return { status: 'invalid' };
    }
  };

  const verifyIdToken = async (
    idToken: string,
    expectedNonce: string,
    verifyOptions?: { readonly signal?: AbortSignal },
  ): Promise<VerifiedIdToken> => {
    const signal = verifyOptions?.signal;
    if (isAborted(signal)) {
      throw new OidcError('OIDC request aborted');
    }
    if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > maxResponseBytes) {
      throw new OidcError('Invalid ID token');
    }
    if (expectedNonce.length === 0) {
      throw new OidcError('Invalid expected nonce');
    }
    const header = readProtectedHeader(idToken);
    if (!header) {
      throw new OidcError('Unsupported ID token header');
    }
    const discovery = await discover(verifyOptions);
    const targetJwksUri = discovery.jwksUri;
    let fetchedInThisCall = false;
    let activeSet: LocalJwkSet;
    if (!cachedJwks || cachedJwks.uri !== targetJwksUri || now() - cachedJwks.fetchedAt >= jwksTtlMs) {
      fetchedInThisCall = true;
      activeSet = await loadJwks(targetJwksUri, signal);
    } else {
      activeSet = cachedJwks.set;
    }

    let currentTimeMs = now();
    let outcome = await tryVerifyJwt(idToken, activeSet, currentTimeMs);
    if (outcome.status === 'no_key' || outcome.status === 'bad_signature') {
      if (fetchedInThisCall) {
        if (header.kid !== undefined) {
          const recordedAt = now();
          pruneCooldowns(lastJwksRefreshAt, recordedAt);
          lastJwksRefreshAt.set(targetJwksUri, recordedAt);
        }
        throw new OidcError('ID token verification failed');
      }
      if (header.kid !== undefined) {
        let triedSet = activeSet;
        if (
          cachedJwks &&
          cachedJwks.uri === targetJwksUri &&
          cachedJwks.set !== triedSet &&
          now() - cachedJwks.fetchedAt < jwksTtlMs
        ) {
          triedSet = cachedJwks.set;
          currentTimeMs = now();
          outcome = await tryVerifyJwt(idToken, triedSet, currentTimeMs);
        }
        if (outcome.status === 'no_key' || outcome.status === 'bad_signature') {
          const pendingForUri = pendingJwks.get(targetJwksUri);
          const checkTime = now();
          const lastRefreshAt = lastJwksRefreshAt.get(targetJwksUri);
          const lastFailedAt = failedJwksFetchAt.get(targetJwksUri);
          if (pendingForUri) {
            const refreshedSet = await raceCallSignal(pendingForUri, signal);
            currentTimeMs = now();
            outcome = await tryVerifyJwt(idToken, refreshedSet, currentTimeMs);
          } else if (
            (lastRefreshAt === undefined || checkTime - lastRefreshAt >= jwksRefreshCooldownMs) &&
            (lastFailedAt === undefined || checkTime - lastFailedAt >= jwksRefreshCooldownMs)
          ) {
            pruneCooldowns(lastJwksRefreshAt, checkTime);
            lastJwksRefreshAt.set(targetJwksUri, checkTime);
            const refreshedSet = await loadJwks(targetJwksUri, signal);
            currentTimeMs = now();
            outcome = await tryVerifyJwt(idToken, refreshedSet, currentTimeMs);
          } else if (
            cachedJwks &&
            cachedJwks.uri === targetJwksUri &&
            cachedJwks.set !== triedSet &&
            now() - cachedJwks.fetchedAt < jwksTtlMs
          ) {
            currentTimeMs = now();
            outcome = await tryVerifyJwt(idToken, cachedJwks.set, currentTimeMs);
          }
        }
      }
    }

    if (isAborted(signal) || outcome.status !== 'ok' || activeJwksUri !== targetJwksUri) {
      throw new OidcError('ID token verification failed');
    }

    const { payload } = outcome;
    const nowSeconds = Math.floor(currentTimeMs / 1000);
    if (payload.iss !== issuer) {
      throw new OidcError('ID token issuer mismatch');
    }
    if (!validAudience(payload, clientId)) {
      throw new OidcError('ID token audience mismatch');
    }
    if (
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      payload.exp <= nowSeconds - clockSkewSeconds
    ) {
      throw new OidcError('ID token expired');
    }
    if (
      typeof payload.iat !== 'number' ||
      !Number.isFinite(payload.iat) ||
      payload.iat > nowSeconds + clockSkewSeconds ||
      nowSeconds - payload.iat > maxTokenAgeSeconds + clockSkewSeconds
    ) {
      throw new OidcError('ID token issue time invalid');
    }
    if (
      payload.nbf !== undefined &&
      (typeof payload.nbf !== 'number' ||
        !Number.isFinite(payload.nbf) ||
        payload.nbf > nowSeconds + clockSkewSeconds)
    ) {
      throw new OidcError('ID token not yet valid');
    }
    if (
      typeof payload.nonce !== 'string' ||
      payload.nonce.length === 0 ||
      !safeEqualText(payload.nonce, expectedNonce)
    ) {
      throw new OidcError('ID token nonce mismatch');
    }
    if (
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      payload.sub.length > maxSubjectLength
    ) {
      throw new OidcError('ID token subject invalid');
    }
    if (typeof payload.email !== 'string' || payload.email.trim().length === 0) {
      throw new OidcError('ID token email invalid');
    }
    if (payload.email_verified !== true) {
      throw new OidcError('ID token email not verified');
    }

    return {
      issuer,
      subject: payload.sub,
      email: payload.email,
    };
  };

  const authorizationUrl = async (input: AuthorizationUrlInput): Promise<string> => {
    const discovery = await discover({ signal: input.signal });
    const url = new URL(discovery.authorizationEndpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('scope', 'openid email');
    url.searchParams.set('state', input.state);
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (input.prompt !== undefined) {
      url.searchParams.set('prompt', input.prompt);
    }
    return url.toString();
  };

  const exchangeCode = async (input: ExchangeCodeInput): Promise<VerifiedIdToken> => {
    if (isAborted(input.signal)) {
      throw new OidcError('OIDC request aborted');
    }
    if (input.code.length === 0 || input.codeVerifier.length === 0) {
      throw new OidcError('Invalid authorization code exchange input');
    }
    const discovery = await discover({ signal: input.signal });
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: input.codeVerifier,
    }).toString();

    const raw = await fetchJson(
      discovery.tokenEndpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
      },
      input.signal,
    );

    if (isAborted(input.signal)) {
      throw new OidcError('OIDC request aborted');
    }
    if (!isRecord(raw) || raw.error !== undefined || typeof raw.id_token !== 'string') {
      throw new OidcError('Token endpoint exchange failed');
    }
    return verifyIdToken(raw.id_token, input.expectedNonce, { signal: input.signal });
  };

  return {
    discover,
    authorizationUrl,
    exchangeCode,
    verifyIdToken,
  };
}
