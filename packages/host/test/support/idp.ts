import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { type CryptoKey, exportJWK, exportSPKI, generateKeyPair, type JWK, SignJWT } from 'jose';

export interface IdpAccount {
  readonly sub: string;
  readonly email: string;
  readonly emailVerified?: unknown;
}

export interface TokenMintContext {
  readonly issuer: string;
  readonly clientId: string;
  readonly nonce: string;
  readonly account: IdpAccount;
  readonly nowSeconds: number;
  readonly activeKid: string;
  readonly publicSpkiPem: string;
  readonly publicJwk: JWK;
}

export interface IdpMisbehavior {
  readonly authorizeError?: string;
  readonly authorizeState?: string;
  readonly discoveryStatus?: number;
  readonly discoveryIssuer?: string;
  readonly discoveryAuthorizationEndpoint?: string;
  readonly discoveryTokenEndpoint?: string;
  readonly discoveryJwksUri?: string;
  readonly discoveryTargetBytes?: number;
  readonly discoveryChunked?: boolean;
  readonly discoveryRedirectTo?: string;
  readonly jwksStatus?: number;
  readonly jwksTargetBytes?: number;
  readonly jwksChunked?: boolean;
  readonly jwksRedirectTo?: string;
  readonly jwksExtraKeys?: readonly Record<string, unknown>[];
  readonly tokenStatus?: number;
  readonly tokenHang?: boolean;
  readonly tokenTargetBytes?: number;
  readonly tokenChunked?: boolean;
  readonly tokenRedirectTo?: string;
  readonly tokenReuseCodes?: boolean;
  readonly tokenSignWithUnpublishedKey?: boolean;
  readonly tokenAlgNone?: boolean;
  readonly tokenHs256WithPublicKey?: 'spki' | 'jwk';
  readonly tokenClaimsOverride?: Readonly<Record<string, unknown>>;
  readonly tokenOmitClaims?: readonly string[];
  readonly tokenCustomHeader?: Readonly<Record<string, unknown>>;
  readonly tokenCustomIdToken?: (context: TokenMintContext) => Promise<string> | string;
}

export interface RecordedTokenRequest {
  readonly grantType: string | undefined;
  readonly code: string | undefined;
  readonly redirectUri: string | undefined;
  readonly clientId: string | undefined;
  readonly clientSecret: string | undefined;
  readonly codeVerifier: string | undefined;
}

export interface RecordedAuthorizeRequest {
  readonly responseType: string | undefined;
  readonly clientId: string | undefined;
  readonly redirectUri: string | undefined;
  readonly scope: string | undefined;
  readonly state: string | undefined;
  readonly nonce: string | undefined;
  readonly codeChallenge: string | undefined;
  readonly codeChallengeMethod: string | undefined;
  readonly prompt?: string | undefined;
}

export interface HeldDiscoveryResponse {
  release(): void;
  readonly aborted: Promise<void>;
  readonly settled: Promise<void>;
  wasAborted(): boolean;
}

export interface HeldJwksResponse {
  readonly requestUrl: string;
  release(): void;
  readonly aborted: Promise<void>;
  readonly settled: Promise<void>;
  wasAborted(): boolean;
}

export interface HeldTokenResponse {
  readonly code: string | undefined;
  release(): void;
  readonly aborted: Promise<void>;
  readonly settled: Promise<void>;
  wasAborted(): boolean;
}

interface SigningKeyEntry {
  readonly kid: string;
  readonly alg: 'ES256' | 'RS256';
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly publicJwk: JWK;
  readonly publicSpkiPem: string;
}

interface StoredAuthorizationCode {
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly nonce: string;
  readonly account: IdpAccount;
}

export interface StandInIdpOptions {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly now?: () => number;
  readonly initialAlg?: 'ES256' | 'RS256';
  readonly issuerPath?: string;
  readonly issuerTargetLength?: number;
}

export interface StandInIdp {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly counts: {
    discovery: number;
    jwks: number;
    authorize: number;
    token: number;
  };
  readonly authorizeRequests: RecordedAuthorizeRequest[];
  readonly tokenRequests: RecordedTokenRequest[];
  readonly jwksRequests: string[];
  readonly issuedTokens: string[];
  requestsTo(pathname: string): number;
  holdNextDiscovery(): Promise<HeldDiscoveryResponse>;
  holdNextJwks(): Promise<HeldJwksResponse>;
  holdNextToken(): Promise<HeldTokenResponse>;
  waitForTokenRequest(expectedCount: number): Promise<void>;
  setAccount(account: IdpAccount): void;
  enqueueAccount(account: IdpAccount): void;
  setMisbehavior(behavior: IdpMisbehavior): void;
  clearMisbehavior(): void;
  rotateKey(options?: {
    readonly alg?: 'ES256' | 'RS256';
    readonly kid?: string;
    readonly keepPrevious?: boolean;
  }): Promise<string>;
  mintCustomToken(
    claims: Record<string, unknown>,
    options?: {
      readonly kid?: string;
      readonly useUnpublishedKey?: boolean;
      readonly alg?: 'ES256' | 'RS256';
    },
  ): Promise<string>;
  close(): Promise<void>;
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input, 'ascii').digest('base64url');
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function buildHs256Token(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  secretBytes: Uint8Array,
): string {
  const encodedHeader = encodeBase64UrlJson(header);
  const encodedPayload = encodeBase64UrlJson(claims);
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = createHmac('sha256', secretBytes).update(signingInput, 'ascii').digest('base64url');
  return `${signingInput}.${signature}`;
}

async function makeSigningKey(alg: 'ES256' | 'RS256', kid: string): Promise<SigningKeyEntry> {
  const pair = await generateKeyPair(alg);
  const jwk = await exportJWK(pair.publicKey);
  jwk.kid = kid;
  jwk.use = 'sig';
  jwk.alg = alg;
  const spki = await exportSPKI(pair.publicKey);
  return {
    kid,
    alg,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicJwk: jwk,
    publicSpkiPem: spki,
  };
}

async function readFormBody(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function padJsonToBytes(payload: Record<string, unknown>, targetBytes: number): Buffer {
  const emptyPadded = JSON.stringify({ ...payload, padding: '' });
  const overhead = Buffer.byteLength(emptyPadded, 'utf8');
  if (targetBytes < overhead) {
    throw new RangeError(`Target byte size ${targetBytes} is smaller than payload overhead ${overhead}`);
  }
  const padded = JSON.stringify({ ...payload, padding: 'x'.repeat(targetBytes - overhead) });
  return Buffer.from(padded, 'utf8');
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  options: { readonly targetBytes?: number; readonly chunked?: boolean } = {},
): void {
  const body =
    options.targetBytes === undefined
      ? Buffer.from(JSON.stringify(payload), 'utf8')
      : padJsonToBytes(payload, options.targetBytes);

  if (options.chunked) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'transfer-encoding': 'chunked',
      'cache-control': 'no-store',
    });
    const step = 65_536;
    for (let offset = 0; offset < body.byteLength; offset += step) {
      res.write(body.subarray(offset, Math.min(body.byteLength, offset + step)));
    }
    res.end();
    return;
  }

  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export async function startStandInIdp(options: StandInIdpOptions = {}): Promise<StandInIdp> {
  const clientId = options.clientId ?? 'front-door-client';
  const clientSecret = options.clientSecret ?? 'front-door-secret-value';
  const now = options.now ?? Date.now;
  const initialAlg = options.initialAlg ?? 'ES256';
  let issuerPath = (options.issuerPath ?? '').replace(/\/$/, '');

  let keySequence = 1;
  const firstKey = await makeSigningKey(initialAlg, `key-${keySequence}`);
  const rogueEsKey = await makeSigningKey('ES256', 'rogue-key');
  const publishedKeys: SigningKeyEntry[] = [firstKey];
  let activeKey: SigningKeyEntry = firstKey;

  let currentAccount: IdpAccount = {
    sub: 'subject-1',
    email: 'someone@example.com',
    emailVerified: true,
  };
  const queuedAccounts: IdpAccount[] = [];
  let misbehavior: IdpMisbehavior = {};

  const codes = new Map<string, StoredAuthorizationCode>();
  const counts = {
    discovery: 0,
    jwks: 0,
    authorize: 0,
    token: 0,
  };
  const authorizeRequests: RecordedAuthorizeRequest[] = [];
  const tokenRequests: RecordedTokenRequest[] = [];
  const jwksRequests: string[] = [];
  const issuedTokens: string[] = [];
  const pathCounts = new Map<string, number>();
  const discoveryHoldWaiters: Array<(held: HeldDiscoveryResponse) => void> = [];
  const activeDiscoveryReleases = new Set<() => void>();
  const jwksHoldWaiters: Array<(held: HeldJwksResponse) => void> = [];
  const activeJwksReleases = new Set<() => void>();
  const tokenHoldWaiters: Array<(held: HeldTokenResponse) => void> = [];
  const activeTokenReleases = new Set<() => void>();
  const tokenWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  const sockets = new Set<Socket>();

  let issuer = '';

  const buildStandardClaims = (
    account: IdpAccount,
    nonce: string,
    nowSeconds: number,
  ): Record<string, unknown> => {
    const claims: Record<string, unknown> = {
      iss: issuer,
      aud: clientId,
      sub: account.sub,
      email: account.email,
      email_verified: account.emailVerified === undefined ? true : account.emailVerified,
      nonce,
      iat: nowSeconds,
      exp: nowSeconds + 300,
    };
    if (misbehavior.tokenClaimsOverride) {
      for (const [key, value] of Object.entries(misbehavior.tokenClaimsOverride)) {
        claims[key] = value;
      }
    }
    if (misbehavior.tokenOmitClaims) {
      for (const omitted of misbehavior.tokenOmitClaims) {
        delete claims[omitted];
      }
    }
    return claims;
  };

  const mintIdToken = async (stored: StoredAuthorizationCode): Promise<string> => {
    const nowSeconds = Math.floor(now() / 1000);
    if (misbehavior.tokenCustomIdToken) {
      return await misbehavior.tokenCustomIdToken({
        issuer,
        clientId,
        nonce: stored.nonce,
        account: stored.account,
        nowSeconds,
        activeKid: activeKey.kid,
        publicSpkiPem: activeKey.publicSpkiPem,
        publicJwk: activeKey.publicJwk,
      });
    }

    const claims = buildStandardClaims(stored.account, stored.nonce, nowSeconds);

    if (misbehavior.tokenAlgNone) {
      const header = { alg: 'none', typ: 'JWT', ...(misbehavior.tokenCustomHeader ?? {}) };
      return `${encodeBase64UrlJson(header)}.${encodeBase64UrlJson(claims)}.`;
    }

    if (misbehavior.tokenHs256WithPublicKey !== undefined) {
      const secretSource =
        misbehavior.tokenHs256WithPublicKey === 'spki'
          ? Buffer.from(activeKey.publicSpkiPem, 'utf8')
          : Buffer.from(JSON.stringify(activeKey.publicJwk), 'utf8');
      return buildHs256Token(
        {
          alg: 'HS256',
          typ: 'JWT',
          kid: activeKey.kid,
          ...(misbehavior.tokenCustomHeader ?? {}),
        },
        claims,
        secretSource,
      );
    }

    const signingEntry = misbehavior.tokenSignWithUnpublishedKey ? rogueEsKey : activeKey;
    return await new SignJWT(claims)
      .setProtectedHeader({
        alg: signingEntry.alg,
        kid: misbehavior.tokenSignWithUnpublishedKey ? activeKey.kid : signingEntry.kid,
        typ: 'JWT',
        ...(misbehavior.tokenCustomHeader ?? {}),
      })
      .sign(signingEntry.privateKey);
  };

  const trackRequestGate = (
    req: IncomingMessage,
    res: ServerResponse,
  ): {
    readonly aborted: Promise<void>;
    readonly settled: Promise<void>;
    readonly markSettled: () => void;
    readonly wasAborted: () => boolean;
  } => {
    let clientAborted = Boolean(!req.socket || req.socket.destroyed || res.destroyed);
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const aborted = new Promise<void>((resolveAborted) => {
      if (clientAborted) {
        resolveAborted();
        return;
      }
      const onClose = () => {
        if (!res.writableEnded) {
          clientAborted = true;
          resolveAborted();
        }
        resolveSettled();
      };
      res.on('close', onClose);
    });
    return {
      aborted,
      settled,
      markSettled: () => resolveSettled(),
      wasAborted: () => clientAborted,
    };
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', issuer || 'http://127.0.0.1');
      pathCounts.set(url.pathname, (pathCounts.get(url.pathname) ?? 0) + 1);
      const subPath =
        issuerPath.length === 0
          ? url.pathname
          : url.pathname.startsWith(`${issuerPath}/`)
            ? url.pathname.slice(issuerPath.length)
            : '';

      if (req.method === 'GET' && subPath === '/.well-known/openid-configuration') {
        counts.discovery += 1;
        const holdDiscoveryWaiter = discoveryHoldWaiters.shift();
        if (holdDiscoveryWaiter !== undefined) {
          const gate = trackRequestGate(req, res);
          await new Promise<void>((resolveRelease) => {
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              activeDiscoveryReleases.delete(release);
              resolveRelease();
            };
            activeDiscoveryReleases.add(release);
            holdDiscoveryWaiter({
              release,
              aborted: gate.aborted,
              settled: gate.settled,
              wasAborted: gate.wasAborted,
            });
          });
          if (res.destroyed || gate.wasAborted()) {
            gate.markSettled();
            return;
          }
        }
        if (misbehavior.discoveryRedirectTo !== undefined) {
          res.writeHead(302, { location: misbehavior.discoveryRedirectTo });
          res.end();
          return;
        }
        if (misbehavior.discoveryStatus !== undefined && misbehavior.discoveryStatus !== 200) {
          sendJson(res, misbehavior.discoveryStatus, { error: 'discovery_failed' });
          return;
        }
        sendJson(
          res,
          200,
          {
            issuer: misbehavior.discoveryIssuer ?? issuer,
            authorization_endpoint: misbehavior.discoveryAuthorizationEndpoint ?? `${issuer}/authorize`,
            token_endpoint: misbehavior.discoveryTokenEndpoint ?? `${issuer}/token`,
            jwks_uri: misbehavior.discoveryJwksUri ?? `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256', 'ES256'],
          },
          {
            targetBytes: misbehavior.discoveryTargetBytes,
            chunked: misbehavior.discoveryChunked,
          },
        );
        return;
      }

      if (req.method === 'GET' && subPath === '/jwks') {
        counts.jwks += 1;
        const requestUrl = `${url.pathname}${url.search}`;
        jwksRequests.push(requestUrl);
        const holdWaiter = jwksHoldWaiters.shift();
        if (holdWaiter !== undefined) {
          const gate = trackRequestGate(req, res);
          const snapshotRedirect = misbehavior.jwksRedirectTo;
          const snapshotStatus = misbehavior.jwksStatus;
          const snapshotPayload = {
            keys: [...publishedKeys.map((entry) => entry.publicJwk), ...(misbehavior.jwksExtraKeys ?? [])],
          };
          const snapshotOptions = {
            targetBytes: misbehavior.jwksTargetBytes,
            chunked: misbehavior.jwksChunked,
          };
          await new Promise<void>((resolveRelease) => {
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              activeJwksReleases.delete(release);
              resolveRelease();
            };
            activeJwksReleases.add(release);
            holdWaiter({
              requestUrl,
              release,
              aborted: gate.aborted,
              settled: gate.settled,
              wasAborted: gate.wasAborted,
            });
          });
          if (res.destroyed || gate.wasAborted()) {
            gate.markSettled();
            return;
          }
          if (snapshotRedirect !== undefined) {
            res.writeHead(302, { location: snapshotRedirect });
            res.end(() => gate.markSettled());
            return;
          }
          if (snapshotStatus !== undefined && snapshotStatus !== 200) {
            sendJson(res, snapshotStatus, { error: 'jwks_failed' });
            res.once('finish', gate.markSettled);
            return;
          }
          sendJson(res, 200, snapshotPayload, snapshotOptions);
          res.once('finish', gate.markSettled);
          return;
        }
        if (misbehavior.jwksRedirectTo !== undefined) {
          res.writeHead(302, { location: misbehavior.jwksRedirectTo });
          res.end();
          return;
        }
        if (misbehavior.jwksStatus !== undefined && misbehavior.jwksStatus !== 200) {
          sendJson(res, misbehavior.jwksStatus, { error: 'jwks_failed' });
          return;
        }
        sendJson(
          res,
          200,
          {
            keys: [...publishedKeys.map((entry) => entry.publicJwk), ...(misbehavior.jwksExtraKeys ?? [])],
          },
          {
            targetBytes: misbehavior.jwksTargetBytes,
            chunked: misbehavior.jwksChunked,
          },
        );
        return;
      }

      if (req.method === 'GET' && subPath === '/authorize') {
        counts.authorize += 1;
        const responseType = url.searchParams.get('response_type') ?? undefined;
        const reqClientId = url.searchParams.get('client_id') ?? undefined;
        const redirectUri = url.searchParams.get('redirect_uri') ?? undefined;
        const scope = url.searchParams.get('scope') ?? undefined;
        const state = url.searchParams.get('state') ?? undefined;
        const nonce = url.searchParams.get('nonce') ?? undefined;
        const codeChallenge = url.searchParams.get('code_challenge') ?? undefined;
        const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? undefined;
        const prompt = url.searchParams.get('prompt') ?? undefined;

        authorizeRequests.push({
          responseType,
          clientId: reqClientId,
          redirectUri,
          scope,
          state,
          nonce,
          codeChallenge,
          codeChallengeMethod,
          prompt,
        });

        if (
          responseType !== 'code' ||
          reqClientId !== clientId ||
          !redirectUri ||
          !state ||
          !nonce ||
          !codeChallenge ||
          codeChallengeMethod !== 'S256'
        ) {
          sendJson(res, 400, { error: 'invalid_request' });
          return;
        }

        const returnUrl = new URL(redirectUri);
        const stateToReturn = misbehavior.authorizeState ?? state;
        if (misbehavior.authorizeError !== undefined) {
          returnUrl.searchParams.set('error', misbehavior.authorizeError);
          returnUrl.searchParams.set('state', stateToReturn);
          res.writeHead(302, { location: returnUrl.toString() });
          res.end();
          return;
        }

        const code = `code_${randomBytes(24).toString('base64url')}`;
        const chosenAccount = queuedAccounts.shift() ?? currentAccount;
        codes.set(code, {
          redirectUri,
          codeChallenge,
          nonce,
          account: chosenAccount,
        });

        returnUrl.searchParams.set('code', code);
        returnUrl.searchParams.set('state', stateToReturn);
        res.writeHead(302, { location: returnUrl.toString() });
        res.end();
        return;
      }

      if (req.method === 'POST' && subPath === '/token') {
        counts.token += 1;
        const form = await readFormBody(req);
        const recorded: RecordedTokenRequest = {
          grantType: form.get('grant_type') ?? undefined,
          code: form.get('code') ?? undefined,
          redirectUri: form.get('redirect_uri') ?? undefined,
          clientId: form.get('client_id') ?? undefined,
          clientSecret: form.get('client_secret') ?? undefined,
          codeVerifier: form.get('code_verifier') ?? undefined,
        };
        tokenRequests.push(recorded);
        for (let index = tokenWaiters.length - 1; index >= 0; index -= 1) {
          const waiter = tokenWaiters[index];
          if (waiter !== undefined && counts.token >= waiter.count) {
            tokenWaiters.splice(index, 1);
            waiter.resolve();
          }
        }

        if (misbehavior.tokenHang) {
          return;
        }
        const tokenHoldWaiter = tokenHoldWaiters.shift();
        let tokenGate: ReturnType<typeof trackRequestGate> | undefined;
        if (tokenHoldWaiter !== undefined) {
          tokenGate = trackRequestGate(req, res);
          await new Promise<void>((resolveRelease) => {
            let released = false;
            const release = () => {
              if (released) return;
              released = true;
              activeTokenReleases.delete(release);
              resolveRelease();
            };
            activeTokenReleases.add(release);
            tokenHoldWaiter({
              code: recorded.code,
              release,
              aborted: tokenGate!.aborted,
              settled: tokenGate!.settled,
              wasAborted: tokenGate!.wasAborted,
            });
          });
          if (res.destroyed || tokenGate.wasAborted()) {
            tokenGate.markSettled();
            return;
          }
          res.once('finish', tokenGate.markSettled);
        }
        if (misbehavior.tokenRedirectTo !== undefined) {
          res.writeHead(302, { location: misbehavior.tokenRedirectTo });
          res.end();
          return;
        }
        if (misbehavior.tokenStatus !== undefined && misbehavior.tokenStatus !== 200) {
          sendJson(res, misbehavior.tokenStatus, { error: 'server_error' });
          return;
        }

        if (
          recorded.grantType !== 'authorization_code' ||
          recorded.clientId !== clientId ||
          recorded.clientSecret !== clientSecret ||
          !recorded.code ||
          !recorded.redirectUri ||
          !recorded.codeVerifier
        ) {
          sendJson(res, 400, { error: 'invalid_client_or_request' });
          return;
        }

        const stored = codes.get(recorded.code);
        if (!misbehavior.tokenReuseCodes) {
          codes.delete(recorded.code);
        }
        if (!stored || stored.redirectUri !== recorded.redirectUri) {
          sendJson(res, 400, { error: 'invalid_grant' });
          return;
        }

        if (sha256Base64Url(recorded.codeVerifier) !== stored.codeChallenge) {
          sendJson(res, 400, { error: 'invalid_grant' });
          return;
        }

        const idToken = await mintIdToken(stored);
        const accessToken = `access_${randomBytes(18).toString('base64url')}`;
        issuedTokens.push(idToken, accessToken);
        sendJson(
          res,
          200,
          {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: 300,
            id_token: idToken,
          },
          {
            targetBytes: misbehavior.tokenTargetBytes,
            chunked: misbehavior.tokenChunked,
          },
        );
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    })();
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const baseOrigin = `http://127.0.0.1:${address.port}`;
  if (options.issuerTargetLength !== undefined) {
    const prefixHead = '/realms/';
    const padLength = Math.max(1, options.issuerTargetLength - baseOrigin.length - prefixHead.length);
    issuerPath = `${prefixHead}${'r'.repeat(padLength)}`;
  }
  issuer = `${baseOrigin}${issuerPath}`;

  return {
    issuer,
    clientId,
    clientSecret,
    counts,
    authorizeRequests,
    tokenRequests,
    jwksRequests,
    issuedTokens,
    requestsTo(pathname) {
      return pathCounts.get(pathname) ?? 0;
    },
    holdNextDiscovery() {
      return new Promise((resolve) => {
        discoveryHoldWaiters.push(resolve);
      });
    },
    holdNextJwks() {
      return new Promise((resolve) => {
        jwksHoldWaiters.push(resolve);
      });
    },
    holdNextToken() {
      return new Promise((resolve) => {
        tokenHoldWaiters.push(resolve);
      });
    },
    waitForTokenRequest(expectedCount) {
      if (counts.token >= expectedCount) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        tokenWaiters.push({ count: expectedCount, resolve });
      });
    },
    setAccount(account) {
      currentAccount = account;
    },
    enqueueAccount(account) {
      queuedAccounts.push(account);
    },
    setMisbehavior(behavior) {
      misbehavior = behavior;
    },
    clearMisbehavior() {
      misbehavior = {};
    },
    async rotateKey(rotateOptions = {}) {
      keySequence += 1;
      const nextAlg = rotateOptions.alg ?? initialAlg;
      const nextKid = rotateOptions.kid ?? `key-${keySequence}`;
      const nextEntry = await makeSigningKey(nextAlg, nextKid);
      if (rotateOptions.keepPrevious === false) {
        publishedKeys.length = 0;
      }
      publishedKeys.push(nextEntry);
      activeKey = nextEntry;
      return nextKid;
    },
    async mintCustomToken(claims, mintOptions = {}) {
      const alg = mintOptions.alg ?? activeKey.alg;
      const entry = mintOptions.useUnpublishedKey
        ? await makeSigningKey(alg, mintOptions.kid ?? 'unpublished-key')
        : activeKey;
      const header: { alg: 'ES256' | 'RS256'; typ: string; kid?: string } = {
        alg: entry.alg,
        typ: 'JWT',
      };
      const kidToUse = mintOptions.kid ?? entry.kid;
      if (kidToUse.length > 0) {
        header.kid = kidToUse;
      }
      return await new SignJWT(claims).setProtectedHeader(header).sign(entry.privateKey);
    },
    async close() {
      for (const release of [...activeDiscoveryReleases]) {
        release();
      }
      for (const release of [...activeJwksReleases]) {
        release();
      }
      for (const release of [...activeTokenReleases]) {
        release();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}
