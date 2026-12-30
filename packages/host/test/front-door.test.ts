import { createCipheriv, createHash } from 'node:crypto';
import { type OutgoingHttpHeaders, request as httpRequest } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFrontDoor,
  doorCookieAad,
  type FrontDoor,
  type RunningFrontDoor,
  serveFrontDoor,
} from '../src/front-door.ts';
import { openDirectory } from '../src/directory.ts';
import { isName } from '../src/names.ts';
import { escapeHtml, renderPage } from '../src/pages.ts';
import type { Directory, Sealer, TicketClaims } from '../src/types.ts';
import { type StandInIdp, startStandInIdp } from './support/idp.ts';
import { MemoryDirectory } from './support/memory-directory.ts';
import { sendRawRequest } from './support/stand-in.ts';

const origin = 'https://app.example.com';
const domain = 'example.com';
const sampleBind = 'b'.repeat(43);
const secondBind = 'c'.repeat(43);

const fixtureHomes = {
  primary: 'k7m2q9xw4d',
  first: 'h2m5q8xw3d',
  second: 'p3n8r5tv6y',
  own: 'w4x7z2bc8f',
  other: 't5v9y3df6g',
} as const;

const requiredSecurityHeaders: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
};

function sealDoorCookieForTest(payload: unknown, key: Uint8Array, ivSeed = 1): string {
  const iv = Buffer.alloc(12, ivSeed);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(doorCookieAad, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString('base64url');
}

function makeTestSealer(): {
  readonly seal: Sealer;
  readonly sealed: TicketClaims[];
  readonly decode: (ticket: string) => TicketClaims;
} {
  const sealed: TicketClaims[] = [];
  const seal: Sealer = (claims) => {
    sealed.push(claims);
    return Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  };
  const decode = (ticket: string): TicketClaims =>
    JSON.parse(Buffer.from(ticket, 'base64url').toString('utf8')) as TicketClaims;
  return { seal, sealed, decode };
}

class BrowserSession {
  private doorCookie: string | undefined;

  get cookieValue(): string | undefined {
    return this.doorCookie;
  }

  recordResponse(response: Response): void {
    const setCookies = response.headers.getSetCookie();
    for (const raw of setCookies) {
      const parts = raw.split(';').map((item) => item.trim());
      const first = parts[0] ?? '';
      const eq = first.indexOf('=');
      if (eq < 0) continue;
      const name = first.slice(0, eq);
      const value = first.slice(eq + 1);
      if (name !== '__Host-fd-door') continue;
      if (parts.includes('Max-Age=0') || value.length === 0) {
        this.doorCookie = undefined;
      } else {
        this.doorCookie = value;
      }
    }
  }

  async get(door: FrontDoor, pathAndQuery: string, extraHeaders?: Record<string, string>): Promise<Response> {
    const headers = new Headers(extraHeaders);
    if (this.doorCookie !== undefined && !headers.has('cookie')) {
      headers.set('cookie', `__Host-fd-door=${this.doorCookie}`);
    }
    const response = await door.handle(new Request(`${origin}${pathAndQuery}`, { method: 'GET', headers }));
    this.recordResponse(response);
    return response;
  }
}

async function authorizeAtIdp(authorizeUrl: string): Promise<string> {
  const response = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(response.status).toBe(302);
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  return location ?? '';
}

function callbackPathFromUrl(fullCallbackUrl: string): string {
  const parsed = new URL(fullCallbackUrl);
  expect(parsed.origin).toBe(origin);
  return `${parsed.pathname}${parsed.search}`;
}

function expectSecurityHeaders(headers: Headers): void {
  for (const [name, expected] of Object.entries(requiredSecurityHeaders)) {
    expect(headers.get(name)).toBe(expected);
  }
  const csp = headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("style-src 'unsafe-inline'");
  expect(csp).not.toContain('script-src');
  expect(csp).not.toContain("'unsafe-eval'");
}

function rawHttpGet(options: {
  readonly port: number;
  readonly path: string;
  readonly hostHeader?: string;
  readonly rawHeaders?: readonly string[];
  readonly method?: string;
  readonly cookie?: string;
}): Promise<{
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const outgoingHeaders: OutgoingHttpHeaders = {};
    if (options.hostHeader !== undefined) {
      outgoingHeaders.host = options.hostHeader;
    }
    if (options.cookie !== undefined) {
      outgoingHeaders.cookie = options.cookie;
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.rawHeaders ?? outgoingHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) headers.append(key, item);
            } else if (value !== undefined) {
              headers.set(key, value);
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('front door', () => {
  let clock = 1_700_000_000_000;
  let idp: StandInIdp;

  beforeEach(async () => {
    clock = 1_700_000_000_000;
    idp = await startStandInIdp({ now: () => clock });
  });

  afterEach(async () => {
    await idp.close();
  });

  function makeDoor(directory: MemoryDirectory, seal: Sealer): RunningFrontDoor {
    return createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      now: () => clock,
      allowLoopbackHttp: true,
    });
  }

  it('completes sign-in with an invitation, creates the account and home, and redirects with an exact ticket', async () => {
    const plannedHome = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('  SOMEONE@example.com ', clock);
    const { seal, sealed, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const landing = await browser.get(door, '/');
    expect(landing.status).toBe(200);
    expectSecurityHeaders(landing.headers);
    const landingHtml = await landing.text();
    const links = [...landingHtml.matchAll(/<a\s+href="([^"]+)">([^<]+)<\/a>/g)];
    expect(links).toHaveLength(1);
    expect(links[0]?.[1]).toBe('/sign-in');
    expect(links[0]?.[2]).toBe('Sign in');

    const start = await browser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    expect(start.status).toBe(302);
    expectSecurityHeaders(start.headers);
    expect(browser.cookieValue).toMatch(/^[A-Za-z0-9_-]{40,1024}$/);

    const authorizeUrl = start.headers.get('location') ?? '';
    const parsedAuthorize = new URL(authorizeUrl);
    expect(`${parsedAuthorize.origin}${parsedAuthorize.pathname}`).toBe(`${idp.issuer}/authorize`);
    expect(parsedAuthorize.searchParams.get('response_type')).toBe('code');
    expect(parsedAuthorize.searchParams.get('client_id')).toBe(idp.clientId);
    expect(parsedAuthorize.searchParams.get('redirect_uri')).toBe(`${origin}/callback`);
    expect(parsedAuthorize.searchParams.get('scope')).toBe('openid email');
    expect(parsedAuthorize.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parsedAuthorize.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parsedAuthorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parsedAuthorize.searchParams.get('code_challenge_method')).toBe('S256');

    const callbackLocation = await authorizeAtIdp(authorizeUrl);
    clock += 2_500;
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));
    expect(finish.status).toBe(302);
    expectSecurityHeaders(finish.headers);
    expect(browser.cookieValue).toBeUndefined();

    expect(directory.invitations()).toEqual([]);
    const account = directory.account(idp.issuer, 'subject-1');
    expect(account).toBeDefined();
    expect(account?.email).toBe('someone@example.com');
    const createdHome = directory.home(plannedHome);
    expect(createdHome?.name).toBe(plannedHome);

    const finalUrl = new URL(finish.headers.get('location') ?? '');
    expect(finalUrl.origin).toBe(`https://${plannedHome}.${domain}`);
    expect(finalUrl.pathname).toBe('/auth/ticket');
    const ticketText = finalUrl.searchParams.get('t') ?? '';
    expect(ticketText.length).toBeGreaterThan(0);

    expect(sealed).toHaveLength(1);
    const claims = decode(ticketText);
    expect(claims.v).toBe(1);
    expect(claims.home).toBe(`${plannedHome}.${domain}`);
    expect(claims.iss).toBe(idp.issuer);
    expect(claims.sub).toBe('subject-1');
    expect(claims.email).toBe('someone@example.com');
    expect(claims.bind).toBe(sampleBind);
    expect(claims.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(claims.at).toBe(clock);
  });

  it('admits a returning account to the same home on a second sign-in without a new invitation', async () => {
    const plannedHome = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const firstBrowser = new BrowserSession();
    const firstStart = await firstBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    const firstCallback = await authorizeAtIdp(firstStart.headers.get('location') ?? '');
    const firstFinish = await firstBrowser.get(door, callbackPathFromUrl(firstCallback));
    const firstClaims = decode(
      new URL(firstFinish.headers.get('location') ?? '').searchParams.get('t') ?? '',
    );

    expect(directory.invitations()).toEqual([]);
    idp.setAccount({ sub: 'subject-1', email: 'updated@example.com', emailVerified: true });
    clock += 30_000;

    const secondBrowser = new BrowserSession();
    const secondStart = await secondBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${secondBind}`);
    const secondCallback = await authorizeAtIdp(secondStart.headers.get('location') ?? '');
    const secondFinish = await secondBrowser.get(door, callbackPathFromUrl(secondCallback));

    expect(secondFinish.status).toBe(302);
    const secondUrl = new URL(secondFinish.headers.get('location') ?? '');
    expect(secondUrl.origin).toBe(`https://${plannedHome}.${domain}`);
    expect(secondUrl.pathname).toBe('/auth/ticket');

    const secondClaims = decode(secondUrl.searchParams.get('t') ?? '');
    expect(secondClaims.home).toBe(`${plannedHome}.${domain}`);
    expect(secondClaims.email).toBe('updated@example.com');
    expect(secondClaims.bind).toBe(secondBind);
    expect(secondClaims.id).not.toBe(firstClaims.id);
    expect(directory.homes()).toHaveLength(1);
    expect(directory.account(idp.issuer, 'subject-1')?.email).toBe('updated@example.com');
  });

  it('returns 403 with the no-invitation page and creates no account when uninvited', async () => {
    const directory = new MemoryDirectory();
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, '/sign-in');
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(403);
    expectSecurityHeaders(finish.headers);
    expect(browser.cookieValue).toBeUndefined();
    const html = await finish.text();
    expect(html).toContain('You have no invitation');
    expect(html).not.toContain('someone@example.com');
    expect(directory.homes()).toEqual([]);
    expect(directory.account(idp.issuer, 'subject-1')).toBeUndefined();
    expect(sealed).toEqual([]);
  });

  async function expectRejectedToken(): Promise<void> {
    const directory = new MemoryDirectory({ homeNames: ['k7m2q9xw4d'] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, `/sign-in?home=k7m2q9xw4d&bind=${sampleBind}`);
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(400);
    expectSecurityHeaders(finish.headers);
    expect(browser.cookieValue).toBeUndefined();
    const html = await finish.text();
    expect(html).toContain('That did not work. Start again.');
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  }

  it('refuses an ID token signed by another key without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenSignWithUnpublishedKey: true });
    await expectRejectedToken();
  });

  it('refuses an ID token with alg none without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenAlgNone: true });
    await expectRejectedToken();
  });

  it('refuses an ID token signed with HS256 using the public key as the secret without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenHs256WithPublicKey: 'spki' });
    await expectRejectedToken();
    idp.setMisbehavior({ tokenHs256WithPublicKey: 'jwk' });
    await expectRejectedToken();
  });

  it('refuses an ID token with a wrong iss without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenClaimsOverride: { iss: 'https://other-issuer.example.com' } });
    await expectRejectedToken();
  });

  it('refuses an ID token with a wrong aud without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenClaimsOverride: { aud: 'wrong-client-id' } });
    await expectRejectedToken();
  });

  it('refuses an ID token with a list aud without the right azp without sealing or admitting', async () => {
    idp.setMisbehavior({
      tokenClaimsOverride: {
        aud: [idp.clientId, 'other-client'],
        azp: 'other-client',
      },
    });
    await expectRejectedToken();

    idp.setMisbehavior({
      tokenClaimsOverride: {
        aud: [idp.clientId, 'other-client'],
      },
    });
    await expectRejectedToken();
  });

  it('refuses an expired ID token without sealing or admitting', async () => {
    const nowSeconds = Math.floor(clock / 1000);
    idp.setMisbehavior({
      tokenClaimsOverride: {
        iat: nowSeconds - 300,
        exp: nowSeconds - 120,
      },
    });
    await expectRejectedToken();
  });

  it('refuses an ID token with a wrong nonce without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenClaimsOverride: { nonce: 'wrong-nonce-value' } });
    await expectRejectedToken();
  });

  it('refuses an ID token with no nonce without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenOmitClaims: ['nonce'] });
    await expectRejectedToken();
  });

  it('refuses an ID token with email_verified false without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenClaimsOverride: { email_verified: false } });
    await expectRejectedToken();
  });

  it('refuses an ID token with email_verified missing without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenOmitClaims: ['email_verified'] });
    await expectRejectedToken();
  });

  it('refuses an ID token with email_verified set to text "true" without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenClaimsOverride: { email_verified: 'true' } });
    await expectRejectedToken();
  });

  it('refuses an ID token with no sub without sealing or admitting', async () => {
    idp.setMisbehavior({ tokenOmitClaims: ['sub'] });
    await expectRejectedToken();
  });

  it('refuses ID tokens missing exp, iat, aud, or iss, with future nbf, or naming an incompatible key type without sealing or admitting', async () => {
    for (const omitted of ['exp', 'iat', 'aud', 'iss'] as const) {
      idp.setMisbehavior({ tokenOmitClaims: [omitted] });
      await expectRejectedToken();
    }

    const nowSeconds = Math.floor(clock / 1000);
    idp.setMisbehavior({
      tokenClaimsOverride: {
        nbf: nowSeconds + 120,
      },
    });
    await expectRejectedToken();

    const encPair = await generateKeyPair('ES256');
    const encJwk = await exportJWK(encPair.publicKey);
    encJwk.kid = 'enc-only-key';
    encJwk.use = 'enc';
    idp.setMisbehavior({
      jwksExtraKeys: [encJwk],
      tokenCustomIdToken: async (ctx) =>
        await new SignJWT({
          iss: ctx.issuer,
          aud: ctx.clientId,
          sub: ctx.account.sub,
          email: ctx.account.email,
          email_verified: true,
          nonce: ctx.nonce,
          iat: ctx.nowSeconds,
          exp: ctx.nowSeconds + 300,
        })
          .setProtectedHeader({ alg: 'ES256', kid: 'enc-only-key', typ: 'JWT' })
          .sign(encPair.privateKey),
    });
    await expectRejectedToken();
  });

  it('refuses duplicate query parameters on /sign-in and /callback without sealing or admitting', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const dupHome = await door.handle(
      new Request(
        `${origin}/sign-in?home=${fixtureHomes.primary}&home=${fixtureHomes.other}&bind=${sampleBind}`,
      ),
    );
    expect(dupHome.status).toBe(400);

    const dupBind = await door.handle(
      new Request(`${origin}/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}&bind=${secondBind}`),
    );
    expect(dupBind.status).toBe(400);

    for (const [mutateCallback, expectsClearedCookie] of [
      [(cb: URL) => cb.searchParams.append('code', 'second-code'), true],
      [(cb: URL) => cb.searchParams.append('state', cb.searchParams.get('state') ?? ''), false],
      [(cb: URL) => cb.searchParams.append('error', 'access_denied'), true],
    ] as const) {
      const browser = new BrowserSession();
      const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
      const cbUrl = new URL(await authorizeAtIdp(start.headers.get('location') ?? ''));
      mutateCallback(cbUrl);
      const finish = await browser.get(door, `${cbUrl.pathname}${cbUrl.search}`);
      expect(finish.status).toBe(400);
      if (expectsClearedCookie) {
        expect(browser.cookieValue).toBeUndefined();
      } else {
        expect(finish.headers.get('set-cookie')).toBeNull();
        expect(browser.cookieValue).toBeDefined();
      }
    }

    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  });

  it('builds every redirect Location solely from the fixed origin and home names passing isName', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browser = new BrowserSession();
    const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`, {
      referer: 'https://evil.example.com/phish',
      origin: 'https://evil.example.com',
    });
    expect(start.status).toBe(302);
    const authLocation = new URL(start.headers.get('location') ?? '');
    expect(authLocation.origin).toBe(idp.issuer);
    expect(authLocation.searchParams.get('redirect_uri')).toBe(`${origin}/callback`);

    const callbackLocation = await authorizeAtIdp(authLocation.toString());
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));
    expect(finish.status).toBe(302);
    const ticketLocation = new URL(finish.headers.get('location') ?? '');
    expect(ticketLocation.protocol).toBe('https:');
    const hostParts = ticketLocation.hostname.split('.');
    expect(hostParts[0]).toBe(fixtureHomes.primary);
    expect(isName(hostParts[0] ?? '')).toBe(true);
    expect(hostParts.slice(1).join('.')).toBe(domain);
    expect(sealed).toHaveLength(1);

    const corruptDirectory: Directory = {
      invite: () => true,
      uninvite: () => false,
      invitations: () => [],
      admit: (person, now) => ({
        account: {
          id: 1,
          issuer: person.issuer,
          subject: person.subject,
          email: person.email,
          createdAt: now,
          lastUsedAt: now,
        },
        home: { name: 'home111111', createdAt: now },
        created: false,
      }),
      account: () => undefined,
      homeOf: () => undefined,
      membersOf: () => [],
      homes: () => [],
      home: () => undefined,
      retired: () => false,
      removeHome: () => false,
      close: () => undefined,
    };

    const { seal: corruptSeal, sealed: corruptSealed } = makeTestSealer();
    const guardedDoor = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory: corruptDirectory,
      seal: corruptSeal,
      now: () => clock,
      allowLoopbackHttp: true,
    });
    const browser2 = new BrowserSession();
    const start2 = await browser2.get(guardedDoor, '/sign-in');
    const cb2 = await authorizeAtIdp(start2.headers.get('location') ?? '');
    const finish2 = await browser2.get(guardedDoor, callbackPathFromUrl(cb2));
    expect(finish2.status).toBe(400);
    expect(finish2.headers.get('location')).toBeNull();
    expect(corruptSealed).toEqual([]);
  });

  it('refuses callback with a wrong state', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    idp.setMisbehavior({ authorizeState: 'z'.repeat(43) });
    const start = await browser.get(door, '/sign-in');
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(400);
    expect(await finish.text()).toContain('That did not work. Start again.');
    expect(finish.headers.get('set-cookie')).toBeNull();
    expect(browser.cookieValue).toBeDefined();
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  });

  it('refuses callback with no cookie', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const starter = new BrowserSession();

    const start = await starter.get(door, '/sign-in');
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const cookielessBrowser = new BrowserSession();
    const finish = await cookielessBrowser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(400);
    expect(await finish.text()).toContain('That did not work. Start again.');
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  });

  it('refuses callback using the cookie of another browser sign-in', async () => {
    const directory = new MemoryDirectory();
    directory.invite('first@example.com', clock);
    directory.invite('second@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browserA = new BrowserSession();
    const browserB = new BrowserSession();

    idp.enqueueAccount({ sub: 'sub-a', email: 'first@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-b', email: 'second@example.com', emailVerified: true });

    const startA = await browserA.get(door, '/sign-in');
    const startB = await browserB.get(door, '/sign-in');
    const callbackA = await authorizeAtIdp(startA.headers.get('location') ?? '');
    const callbackB = await authorizeAtIdp(startB.headers.get('location') ?? '');

    const swapped = await browserB.get(door, callbackPathFromUrl(callbackA));
    expect(swapped.status).toBe(400);
    expect(await swapped.text()).toContain('That did not work. Start again.');
    expect(swapped.headers.get('set-cookie')).toBeNull();
    expect(browserB.cookieValue).toBeDefined();
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);

    const validB = await browserB.get(door, callbackPathFromUrl(callbackB));
    expect(validB.status).toBe(302);

    const validA = await browserA.get(door, callbackPathFromUrl(callbackA));
    expect(validA.status).toBe(302);
    expect(directory.admitCalls).toHaveLength(2);
    expect(directory.admitCalls[0]?.person.subject).toBe('sub-b');
    expect(directory.admitCalls[1]?.person.subject).toBe('sub-a');
  });

  it('refuses the same callback answer a second time', async () => {
    const plannedHome = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    const savedCookie = browser.cookieValue ?? '';
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const path = callbackPathFromUrl(callbackLocation);

    const first = await browser.get(door, path);
    expect(first.status).toBe(302);
    expect(sealed).toHaveLength(1);

    const replay = await door.handle(
      new Request(`${origin}${path}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie}` },
      }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('That did not work. Start again.');
    expect(sealed).toHaveLength(1);
  });

  it('refuses callback arriving after ten minutes when the clock moves forward', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, '/sign-in');
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    clock += 10 * 60_000;

    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));
    expect(finish.status).toBe(400);
    expect(await finish.text()).toContain('That did not work. Start again.');
    expect(finish.headers.get('set-cookie')).toBeNull();
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  });

  it('refuses callback when the sign-in service returns error=access_denied', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    idp.setMisbehavior({ authorizeError: 'access_denied' });
    const start = await browser.get(door, '/sign-in');
    const savedCookie = browser.cookieValue ?? '';
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const path = callbackPathFromUrl(callbackLocation);

    const finish = await browser.get(door, path);
    expect(finish.status).toBe(400);
    expect(await finish.text()).toContain('That did not work. Start again.');
    expect(browser.cookieValue).toBeUndefined();
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);

    const secondTry = await door.handle(
      new Request(`${origin}${path}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie}` },
      }),
    );
    expect(secondTry.status).toBe(400);
  });

  it('completes two concurrent sign-ins in two browsers, each receiving a ticket for its own home and bind', async () => {
    const homeOne = fixtureHomes.first;
    const homeTwo = fixtureHomes.second;
    const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo] });
    directory.invite('one@example.com', clock);
    directory.invite('two@example.com', clock);
    directory.admit({ issuer: idp.issuer, subject: 'sub-one', email: 'one@example.com' }, clock);
    directory.admit({ issuer: idp.issuer, subject: 'sub-two', email: 'two@example.com' }, clock);
    const { seal, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browserOne = new BrowserSession();
    const browserTwo = new BrowserSession();

    const [startOne, startTwo] = await Promise.all([
      browserOne.get(door, `/sign-in?home=${homeOne}&bind=${sampleBind}`),
      browserTwo.get(door, `/sign-in?home=${homeTwo}&bind=${secondBind}`),
    ]);

    idp.enqueueAccount({ sub: 'sub-one', email: 'one@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-two', email: 'two@example.com', emailVerified: true });

    const callbackOne = await authorizeAtIdp(startOne.headers.get('location') ?? '');
    const callbackTwo = await authorizeAtIdp(startTwo.headers.get('location') ?? '');

    const [finishTwo, finishOne] = await Promise.all([
      browserTwo.get(door, callbackPathFromUrl(callbackTwo)),
      browserOne.get(door, callbackPathFromUrl(callbackOne)),
    ]);

    expect(finishOne.status).toBe(302);
    expect(finishTwo.status).toBe(302);

    const urlOne = new URL(finishOne.headers.get('location') ?? '');
    const urlTwo = new URL(finishTwo.headers.get('location') ?? '');
    expect(urlOne.origin).toBe(`https://${homeOne}.${domain}`);
    expect(urlTwo.origin).toBe(`https://${homeTwo}.${domain}`);

    const claimsOne = decode(urlOne.searchParams.get('t') ?? '');
    const claimsTwo = decode(urlTwo.searchParams.get('t') ?? '');
    expect(claimsOne.home).toBe(`${homeOne}.${domain}`);
    expect(claimsOne.sub).toBe('sub-one');
    expect(claimsOne.bind).toBe(sampleBind);
    expect(claimsTwo.home).toBe(`${homeTwo}.${domain}`);
    expect(claimsTwo.sub).toBe('sub-two');
    expect(claimsTwo.bind).toBe(secondBind);
    expect(claimsOne.id).not.toBe(claimsTwo.id);
  });

  it('refuses an in-flight callback after a front-door restart and succeeds on a fresh sign-in', async () => {
    const homeName = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [homeName] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const firstDoor = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const startBeforeRestart = await browser.get(firstDoor, `/sign-in?home=${homeName}&bind=${sampleBind}`);
    const callbackBeforeRestart = await authorizeAtIdp(startBeforeRestart.headers.get('location') ?? '');

    const restartedDoor = makeDoor(directory, seal);
    const refused = await browser.get(restartedDoor, callbackPathFromUrl(callbackBeforeRestart));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('That did not work. Start again.');
    expect(sealed).toEqual([]);

    const freshStart = await browser.get(restartedDoor, `/sign-in?home=${homeName}&bind=${sampleBind}`);
    const freshCallback = await authorizeAtIdp(freshStart.headers.get('location') ?? '');
    const freshFinish = await browser.get(restartedDoor, callbackPathFromUrl(freshCallback));
    expect(freshFinish.status).toBe(302);
    expect(freshFinish.headers.get('location')).toContain(`https://${homeName}.${domain}/auth/ticket?t=`);
    expect(sealed).toHaveLength(1);
  });

  it('sends a PKCE verifier matching the S256 challenge and the stand-in refuses a wrong verifier', async () => {
    const homeName = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [homeName] });
    directory.invite('someone@example.com', clock);
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, `/sign-in?home=${homeName}&bind=${sampleBind}`);
    const authorizeUrl = start.headers.get('location') ?? '';
    const challenge = new URL(authorizeUrl).searchParams.get('code_challenge') ?? '';
    const callbackLocation = await authorizeAtIdp(authorizeUrl);
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));
    expect(finish.status).toBe(302);

    const tokenReq = idp.tokenRequests.at(-1);
    expect(tokenReq?.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const derivedChallenge = createHash('sha256')
      .update(tokenReq?.codeVerifier ?? '', 'ascii')
      .digest('base64url');
    expect(derivedChallenge).toBe(challenge);

    const secondStart = await browser.get(door, `/sign-in?home=${homeName}&bind=${sampleBind}`);
    const secondCallback = await authorizeAtIdp(secondStart.headers.get('location') ?? '');
    const secondCode = new URL(secondCallback).searchParams.get('code') ?? '';

    const wrongVerifierAttempt = await fetch(`${idp.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: secondCode,
        redirect_uri: `${origin}/callback`,
        client_id: idp.clientId,
        client_secret: idp.clientSecret,
        code_verifier: 'w'.repeat(43),
      }).toString(),
    });
    expect(wrongVerifierAttempt.status).toBe(400);
  });

  it('returns the 400 retry page without crashing when the token endpoint fails or hangs', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);

    idp.setMisbehavior({ tokenStatus: 500 });
    const failingBrowser = new BrowserSession();
    const failStart = await failingBrowser.get(door, '/sign-in');
    const failCallback = await authorizeAtIdp(failStart.headers.get('location') ?? '');
    const failFinish = await failingBrowser.get(door, callbackPathFromUrl(failCallback));
    expect(failFinish.status).toBe(400);
    expect(await failFinish.text()).toContain('That did not work. Start again.');

    idp.setMisbehavior({ tokenHang: true });
    const hangingBrowser = new BrowserSession();
    const hangStart = await hangingBrowser.get(door, '/sign-in');
    const hangCallback = await authorizeAtIdp(hangStart.headers.get('location') ?? '');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const hangPromise = hangingBrowser.get(door, callbackPathFromUrl(hangCallback));
      void hangPromise.then(() => {
        settled = true;
      });
      await idp.waitForTokenRequest(2);
      expect(idp.counts).toEqual({ discovery: 1, jwks: 0, authorize: 2, token: 2 });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const hangFinish = await hangPromise;
      expect(hangFinish.status).toBe(400);
      expect(await hangFinish.text()).toContain('That did not work. Start again.');
      expect(idp.counts).toEqual({ discovery: 1, jwks: 0, authorize: 2, token: 2 });
    } finally {
      vi.useRealTimers();
    }

    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);
  });

  it('redirects to the account own home without a ticket when another home was requested', async () => {
    const ownHome = fixtureHomes.own;
    const otherHome = fixtureHomes.other;
    const directory = new MemoryDirectory({ homeNames: [ownHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, `/sign-in?home=${otherHome}&bind=${sampleBind}`);
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(302);
    expect(finish.headers.get('location')).toBe(`https://${ownHome}.${domain}/`);
    expect(sealed).toEqual([]);
  });

  it('returns 400 on sign-in with home without bind, bind without home, bad home, or bad bind', async () => {
    const directory = new MemoryDirectory();
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const invalidQueries = [
      '/sign-in?home=k7m2q9xw4d',
      `/sign-in?bind=${sampleBind}`,
      `/sign-in?home=SHORT&bind=${sampleBind}`,
      `/sign-in?home=UPPERCASE1&bind=${sampleBind}`,
      `/sign-in?home=k7m2q9xw4d9&bind=${sampleBind}`,
      '/sign-in?home=k7m2q9xw4d&bind=too-short',
      `/sign-in?home=k7m2q9xw4d&bind=${'a'.repeat(42)}+`,
      `/sign-in?home=k7m2q9xw4d&home=k7m2q9xw4d&bind=${sampleBind}`,
      `/sign-in?home=k7m2q9xw4d&bind=${sampleBind}&extra=1`,
    ];

    for (const query of invalidQueries) {
      const response = await door.handle(new Request(`${origin}${query}`));
      expect(response.status).toBe(400);
      expectSecurityHeaders(response.headers);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it('uses and draws only home names that satisfy isName and rejects 10-character labels outside isName', async () => {
    for (const name of Object.values(fixtureHomes)) {
      expect(isName(name)).toBe(true);
    }

    const directory = new MemoryDirectory();
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const disallowedTenCharNames = [
      'home111111',
      'home222222',
      'ownhome123',
      'other45678',
      '27m2q9xw4d',
      'k0m2q9xw4d',
      'k1m2q9xw4d',
      'kim2q9xw4d',
      'klm2q9xw4d',
      'kom2q9xw4d',
    ];
    for (const invalidHome of disallowedTenCharNames) {
      expect(isName(invalidHome)).toBe(false);
      expect(() => new MemoryDirectory({ homeNames: [invalidHome] })).toThrow();
      const response = await door.handle(
        new Request(`${origin}/sign-in?home=${invalidHome}&bind=${sampleBind}`),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('set-cookie')).toBeNull();
    }

    for (let index = 0; index < 100; index += 1) {
      const email = `person-${index}@example.com`;
      directory.invite(email, clock);
      const admitted = directory.admit({ issuer: idp.issuer, subject: `sub-${index}`, email }, clock);
      expect(admitted).toBeDefined();
      expect(isName(admitted?.home.name ?? '')).toBe(true);
    }

    expect(MemoryDirectory.allocatedNames.length).toBeGreaterThanOrEqual(100);
    for (const allocated of MemoryDirectory.allocatedNames) {
      expect(isName(allocated)).toBe(true);
    }
  });

  it('redirects to the account home without a ticket when sign-in starts without home', async () => {
    const ownHome = 'k7m2q9xw4d';
    const directory = new MemoryDirectory({ homeNames: [ownHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const start = await browser.get(door, '/sign-in');
    const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));

    expect(finish.status).toBe(302);
    expect(finish.headers.get('location')).toBe(`https://${ownHome}.${domain}/`);
    expect(sealed).toEqual([]);
  });

  it('sets exact __Host-fd-door cookie attributes and required security headers on every response', async () => {
    const directory = new MemoryDirectory();
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const running = await serveFrontDoor(door, 0);

    try {
      const rootRes = await rawHttpGet({ port: running.port, path: '/', hostHeader: 'app.example.com' });
      expect(rootRes.status).toBe(200);
      expectSecurityHeaders(rootRes.headers);

      const signInRes = await rawHttpGet({
        port: running.port,
        path: '/sign-in',
        hostHeader: 'app.example.com',
      });
      expect(signInRes.status).toBe(302);
      expectSecurityHeaders(signInRes.headers);

      const setCookie = signInRes.headers.get('set-cookie') ?? '';
      const segments = setCookie.split(';').map((part) => part.trim());
      expect(segments[0]).toMatch(/^__Host-fd-door=[A-Za-z0-9_-]{40,1024}$/);
      expect(segments.slice(1)).toEqual(['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']);
      expect(setCookie.toLowerCase()).not.toContain('domain=');

      const badCallback = await rawHttpGet({
        port: running.port,
        path: '/callback?code=abc&state=def',
        hostHeader: 'app.example.com',
      });
      expect(badCallback.status).toBe(400);
      expectSecurityHeaders(badCallback.headers);
      expect(badCallback.headers.get('set-cookie')).toBeNull();

      const signInState = new URL(signInRes.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const matchedFailedCallback = await rawHttpGet({
        port: running.port,
        path: `/callback?error=access_denied&state=${encodeURIComponent(signInState)}`,
        hostHeader: 'app.example.com',
        cookie: segments[0],
      });
      expect(matchedFailedCallback.status).toBe(400);
      expectSecurityHeaders(matchedFailedCallback.headers);
      expect(matchedFailedCallback.headers.get('set-cookie')).toBe(
        '__Host-fd-door=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
      );

      const notFound = await rawHttpGet({
        port: running.port,
        path: '/unknown',
        hostHeader: 'app.example.com',
      });
      expect(notFound.status).toBe(404);
      expectSecurityHeaders(notFound.headers);

      const methodNotAllowed = await rawHttpGet({
        port: running.port,
        path: '/sign-in',
        method: 'POST',
        hostHeader: 'app.example.com',
      });
      expect(methodNotAllowed.status).toBe(405);
      expect(methodNotAllowed.headers.get('allow')).toBe('GET');
      expectSecurityHeaders(methodNotAllowed.headers);
    } finally {
      await running.close();
    }
  });

  it('returns 404 when the Host header does not match origin', async () => {
    const directory = new MemoryDirectory();
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const directWrongHost = await door.handle(
      new Request(`${origin}/sign-in`, { headers: { host: 'other.example.com' } }),
    );
    expect(directWrongHost.status).toBe(404);
    expectSecurityHeaders(directWrongHost.headers);

    const directWrongUrlHost = await door.handle(new Request('https://other.example.com/'));
    expect(directWrongUrlHost.status).toBe(404);
    expectSecurityHeaders(directWrongUrlHost.headers);

    const running = await serveFrontDoor(door, 0);
    try {
      const overHttpWrong = await rawHttpGet({
        port: running.port,
        path: '/',
        hostHeader: 'wrong.example.com',
      });
      expect(overHttpWrong.status).toBe(404);
      expectSecurityHeaders(overHttpWrong.headers);

      const overHttpPortMismatch = await rawHttpGet({
        port: running.port,
        path: '/',
        hostHeader: 'app.example.com:8443',
      });
      expect(overHttpPortMismatch.status).toBe(404);
      expectSecurityHeaders(overHttpPortMismatch.headers);

      const overHttpDuplicateHost = await rawHttpGet({
        port: running.port,
        path: '/',
        rawHeaders: ['Host', 'app.example.com', 'Host', 'other.example.com'],
      });
      expect(overHttpDuplicateHost.status).toBe(404);
      expectSecurityHeaders(overHttpDuplicateHost.headers);

      const backslashAuthority = await rawHttpGet({
        port: running.port,
        path: '/\\evil.example.com/sign-in',
        hostHeader: 'app.example.com',
      });
      expect(backslashAuthority.status).toBe(404);
      expectSecurityHeaders(backslashAuthority.headers);

      const dotSegmentAlias = await rawHttpGet({
        port: running.port,
        path: '/other/../sign-in',
        hostHeader: 'app.example.com',
      });
      expect(dotSegmentAlias.status).toBe(404);
      expectSecurityHeaders(dotSegmentAlias.headers);
    } finally {
      await running.close();
    }

    const mismatchedUrlAndHeaderHost = await door.handle(
      new Request('https://evil.example.com/sign-in', {
        headers: { host: 'app.example.com' },
      }),
    );
    expect(mismatchedUrlAndHeaderHost.status).toBe(404);
    expectSecurityHeaders(mismatchedUrlAndHeaderHost.headers);
  });

  it('escapes values containing < in HTML pages and never exposes raw < from an email address', async () => {
    const dangerousEmail = 'person+<script>alert(1)</script>@example.com';
    expect(escapeHtml(dangerousEmail)).toBe('person+&lt;script&gt;alert(1)&lt;/script&gt;@example.com');
    const rendered = renderPage({
      title: dangerousEmail,
      heading: dangerousEmail,
      message: dangerousEmail,
      action: { href: '/sign-in?x="<y>"', label: dangerousEmail },
    });
    expect(rendered).not.toContain('<script>');
    expect(rendered).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered).toContain('&quot;&lt;y&gt;&quot;');

    idp.setAccount({ sub: 'sub-danger', email: dangerousEmail, emailVerified: true });
    const directory = new MemoryDirectory({ homeNames: ['k7m2q9xw4d'] });
    const { seal, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const uninvitedBrowser = new BrowserSession();
    const startUninvited = await uninvitedBrowser.get(door, '/sign-in');
    const cbUninvited = await authorizeAtIdp(startUninvited.headers.get('location') ?? '');
    const resUninvited = await uninvitedBrowser.get(door, callbackPathFromUrl(cbUninvited));
    expect(resUninvited.status).toBe(403);
    const uninvitedHtml = await resUninvited.text();
    expect(uninvitedHtml).not.toContain('<script>');
    expect(uninvitedHtml).not.toContain(dangerousEmail);

    directory.invite(dangerousEmail, clock);
    const invitedBrowser = new BrowserSession();
    const startInvited = await invitedBrowser.get(door, `/sign-in?home=k7m2q9xw4d&bind=${sampleBind}`);
    const cbInvited = await authorizeAtIdp(startInvited.headers.get('location') ?? '');
    const resInvited = await invitedBrowser.get(door, callbackPathFromUrl(cbInvited));
    expect(resInvited.status).toBe(302);
    expect(await resInvited.text()).not.toContain('<script>');
    const claims = decode(new URL(resInvited.headers.get('location') ?? '').searchParams.get('t') ?? '');
    expect(claims.email).toBe(dangerousEmail);
  });

  it('accepts a token signed with a newly published key after one JWKS fetch and rate-limits unknown key id refreshes to once per minute', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browser1 = new BrowserSession();
    const start1 = await browser1.get(door, '/sign-in');
    const cb1 = await authorizeAtIdp(start1.headers.get('location') ?? '');
    const finish1 = await browser1.get(door, callbackPathFromUrl(cb1));
    expect(finish1.status).toBe(302);
    expect(idp.counts.jwks).toBe(1);

    await idp.rotateKey({ kid: 'rotated-key-2', keepPrevious: false });
    const browser2 = new BrowserSession();
    const start2 = await browser2.get(door, '/sign-in');
    const cb2 = await authorizeAtIdp(start2.headers.get('location') ?? '');
    const finish2 = await browser2.get(door, callbackPathFromUrl(cb2));
    expect(finish2.status).toBe(302);
    expect(idp.counts.jwks).toBe(2);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      clock += 5_000;
      idp.setMisbehavior({
        tokenSignWithUnpublishedKey: true,
        tokenCustomHeader: { kid: `unknown-kid-${attempt}` },
      });
      const bogusBrowser = new BrowserSession();
      const bogusStart = await bogusBrowser.get(door, '/sign-in');
      const bogusCb = await authorizeAtIdp(bogusStart.headers.get('location') ?? '');
      const bogusFinish = await bogusBrowser.get(door, callbackPathFromUrl(bogusCb));
      expect(bogusFinish.status).toBe(400);
    }
    expect(idp.counts.jwks).toBe(2);

    idp.clearMisbehavior();
    clock += 60_000;
    await idp.rotateKey({ kid: 'rotated-key-3', keepPrevious: false });
    const browser3 = new BrowserSession();
    const start3 = await browser3.get(door, '/sign-in');
    const cb3 = await authorizeAtIdp(start3.headers.get('location') ?? '');
    const finish3 = await browser3.get(door, callbackPathFromUrl(cb3));
    expect(finish3.status).toBe(302);
    expect(idp.counts.jwks).toBe(3);
  });

  it('emits no log output or thrown error message containing codes, tokens, client secret, cookie key, cookies, tickets, or email addresses', async () => {
    const collected: string[] = [];
    const recordArgs = (...args: unknown[]) => {
      collected.push(args.map((arg) => String(arg)).join(' '));
    };

    const spies = [
      vi.spyOn(console, 'log').mockImplementation(recordArgs),
      vi.spyOn(console, 'info').mockImplementation(recordArgs),
      vi.spyOn(console, 'warn').mockImplementation(recordArgs),
      vi.spyOn(console, 'error').mockImplementation(recordArgs),
      vi.spyOn(console, 'debug').mockImplementation(recordArgs),
    ];

    const secretMarker = 'client-secret-marker-9f4e2a';
    const emailMarker = 'private-person@example.com';
    const cookieKeyMarker = Buffer.from(
      '7a4e1c9b3d8f2a6e0c5b1d7f9a3e5c8b2d4f6a8c0e2a4c6e8f0a2b4c6d8e0f1a',
      'hex',
    );
    const customIdp = await startStandInIdp({
      clientSecret: secretMarker,
      now: () => clock,
    });

    try {
      customIdp.setAccount({ sub: 'sub-secret-check', email: emailMarker, emailVerified: true });
      const homeName = 'k7m2q9xw4d';
      const directory = new MemoryDirectory({ homeNames: [homeName] });
      directory.invite(emailMarker, clock);
      let capturedTicket = '';
      const seal: Sealer = (claims) => {
        capturedTicket = `ticket_${Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')}`;
        return capturedTicket;
      };

      const door = createFrontDoor({
        origin,
        domain,
        issuer: customIdp.issuer,
        clientId: customIdp.clientId,
        clientSecret: secretMarker,
        directory,
        seal,
        cookieKey: cookieKeyMarker,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const browser = new BrowserSession();
      const start = await browser.get(door, `/sign-in?home=${homeName}&bind=${sampleBind}`);
      const capturedCookie = browser.cookieValue ?? '';
      const callbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
      const capturedCode = new URL(callbackLocation).searchParams.get('code') ?? '';
      const finish = await browser.get(door, callbackPathFromUrl(callbackLocation));
      expect(finish.status).toBe(302);

      customIdp.setAccount({
        sub: 'uninvited-sub',
        email: 'uninvited-check@example.com',
        emailVerified: true,
      });
      const browser2 = new BrowserSession();
      const start2 = await browser2.get(door, '/sign-in');
      const cb2 = await authorizeAtIdp(start2.headers.get('location') ?? '');
      const finish2 = await browser2.get(door, callbackPathFromUrl(cb2));
      expect(finish2.status).toBe(403);
      const page403 = await finish2.text();

      customIdp.setMisbehavior({ tokenClaimsOverride: { iss: 'https://wrong.example.com' } });
      const browser3 = new BrowserSession();
      const start3 = await browser3.get(door, '/sign-in');
      const cb3 = await authorizeAtIdp(start3.headers.get('location') ?? '');
      const code3 = new URL(cb3).searchParams.get('code') ?? '';
      const finish3 = await browser3.get(door, callbackPathFromUrl(cb3));
      expect(finish3.status).toBe(400);
      const page400 = await finish3.text();

      const allOutput = [collected.join('\n'), page403, page400].join('\n');
      const forbiddenValues = [
        secretMarker,
        emailMarker,
        'uninvited-check@example.com',
        cookieKeyMarker.toString('hex'),
        cookieKeyMarker.toString('base64url'),
        cookieKeyMarker.toString('base64'),
        capturedCookie,
        capturedCode,
        code3,
        capturedTicket,
        ...customIdp.issuedTokens,
      ];
      for (const sensitive of forbiddenValues) {
        expect(sensitive.length).toBeGreaterThan(0);
        expect(allOutput).not.toContain(sensitive);
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
      await customIdp.close();
    }
  });

  it('completes an honest sign-in with a ticket after 20,000 anonymous /sign-in requests without per-sign-in server memory', async () => {
    const plannedHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const honestBrowser = new BrowserSession();

    const honestStart = await honestBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    expect(honestStart.status).toBe(302);

    for (let index = 0; index < 20_000; index += 1) {
      const flood = await door.handle(new Request(`${origin}/sign-in`));
      expect(flood.status).toBe(302);
    }

    const callbackLocation = await authorizeAtIdp(honestStart.headers.get('location') ?? '');
    const honestFinish = await honestBrowser.get(door, callbackPathFromUrl(callbackLocation));
    expect(honestFinish.status).toBe(302);
    expect(sealed).toHaveLength(1);
    const ticketUrl = new URL(honestFinish.headers.get('location') ?? '');
    const claims = decode(ticketUrl.searchParams.get('t') ?? '');
    expect(claims.home).toBe(`${plannedHome}.${domain}`);
    expect(claims.bind).toBe(sampleBind);
    expect(Object.keys(door)).toEqual(['handle', 'stop']);
  });

  it('answers 400 without clearing the cookie on a forged callback with a wrong state and completes the honest callback afterward', async () => {
    const plannedHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const victimBrowser = new BrowserSession();

    const start = await victimBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    expect(start.status).toBe(302);
    const cookieBeforeForged = victimBrowser.cookieValue;
    expect(cookieBeforeForged).toBeDefined();

    const realCallbackLocation = await authorizeAtIdp(start.headers.get('location') ?? '');
    const forged = await victimBrowser.get(door, `/callback?state=${'x'.repeat(43)}&code=forged-code`);
    expect(forged.status).toBe(400);
    expect(forged.headers.get('set-cookie')).toBeNull();
    expect(victimBrowser.cookieValue).toBe(cookieBeforeForged);
    expect(idp.counts.token).toBe(0);

    const honestFinish = await victimBrowser.get(door, callbackPathFromUrl(realCallbackLocation));
    expect(honestFinish.status).toBe(302);
    expect(victimBrowser.cookieValue).toBeUndefined();
    expect(sealed).toHaveLength(1);
  });

  it('caps concurrent token exchanges, answers 503 with Retry-After without clearing the cookie when full, and serves the next callback after one finishes', async () => {
    const homeOne = fixtureHomes.first;
    const homeTwo = fixtureHomes.second;
    const homeThree = fixtureHomes.primary;

    for (const reverseArrivalOrder of [false, true]) {
      const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo, homeThree] });
      directory.invite('one@example.com', clock);
      directory.invite('two@example.com', clock);
      directory.invite('three@example.com', clock);
      const { seal } = makeTestSealer();

      let delayedCode = '';
      let firstTokenHeld: Promise<unknown> = Promise.resolve();

      const orderedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/token')) {
          const requestCode = new URLSearchParams(typeof init?.body === 'string' ? init.body : '').get(
            'code',
          );
          if (requestCode !== null && requestCode === delayedCode) {
            await firstTokenHeld;
          }
        }
        return await fetch(input, init);
      };

      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        maxExchanges: 2,
        now: () => clock,
        fetch: orderedFetch,
        allowLoopbackHttp: true,
      });

      idp.enqueueAccount({ sub: 'sub-1', email: 'one@example.com', emailVerified: true });
      idp.enqueueAccount({ sub: 'sub-2', email: 'two@example.com', emailVerified: true });
      idp.enqueueAccount({ sub: 'sub-3', email: 'three@example.com', emailVerified: true });

      const browser1 = new BrowserSession();
      const browser2 = new BrowserSession();
      const browser3 = new BrowserSession();

      const start1 = await browser1.get(door, `/sign-in?home=${homeOne}&bind=${sampleBind}`);
      const start2 = await browser2.get(door, `/sign-in?home=${homeTwo}&bind=${secondBind}`);
      const start3 = await browser3.get(door, `/sign-in?home=${homeThree}&bind=${sampleBind}`);

      const cb1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));
      const cb2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));
      const cb3 = callbackPathFromUrl(await authorizeAtIdp(start3.headers.get('location') ?? ''));
      const code1 = new URL(cb1, origin).searchParams.get('code') ?? '';
      const code2 = new URL(cb2, origin).searchParams.get('code') ?? '';

      const tokenCountBefore = idp.counts.token;
      const held1Promise = idp.holdNextToken();
      const held2Promise = idp.holdNextToken();
      delayedCode = reverseArrivalOrder ? code1 : code2;
      firstTokenHeld = held1Promise;

      const pending1 = browser1.get(door, cb1);
      const pending2 = browser2.get(door, cb2);

      await idp.waitForTokenRequest(tokenCountBefore + 2);
      const [heldFirst, heldSecond] = await Promise.all([held1Promise, held2Promise]);
      expect(heldFirst.code).toBe(reverseArrivalOrder ? code2 : code1);
      expect(heldSecond.code).toBe(reverseArrivalOrder ? code1 : code2);

      const cookie3Before = browser3.cookieValue;
      const busy3 = await browser3.get(door, cb3);
      expect(busy3.status).toBe(503);
      expectSecurityHeaders(busy3.headers);
      expect(busy3.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
      expect(busy3.headers.get('set-cookie')).toBeNull();
      expect(browser3.cookieValue).toBe(cookie3Before);
      expect(idp.counts.token).toBe(tokenCountBefore + 2);

      const invalidWhileFull = await door.handle(
        new Request(`${origin}/callback?state=${'z'.repeat(43)}&code=junk`, {
          method: 'GET',
          headers: { cookie: `__Host-fd-door=${cookie3Before ?? ''}` },
        }),
      );
      expect(invalidWhileFull.status).toBe(400);
      expect(idp.counts.token).toBe(tokenCountBefore + 2);

      heldFirst.release();
      const firstCompleted = await (heldFirst.code === code1 ? pending1 : pending2);
      expect(firstCompleted.status).toBe(302);

      const finish3 = await browser3.get(door, cb3);
      expect(finish3.status).toBe(302);
      expect(idp.counts.token).toBe(tokenCountBefore + 3);

      heldSecond.release();
      const secondCompleted = await (heldFirst.code === code1 ? pending2 : pending1);
      expect(secondCompleted.status).toBe(302);
    }

    const directory = new MemoryDirectory();
    const { seal } = makeTestSealer();
    for (const badCap of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createFrontDoor({
          origin,
          domain,
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          directory,
          seal,
          maxExchanges: badCap,
          allowLoopbackHttp: true,
        }),
      ).toThrow();
    }
  });

  it('validates the AES-256-GCM cookie seal against bit flips, wrong keys, lifetime bounds, malformed contents, and produces unique cookies', async () => {
    const testKey = Buffer.alloc(32, 0x33);
    const otherKey = Buffer.alloc(32, 0x44);
    const plannedHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();

    const makeKeyedDoor = (cookieKey: Uint8Array) =>
      createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        cookieKey,
        now: () => clock,
        allowLoopbackHttp: true,
      });

    const door = makeKeyedDoor(testKey);
    const otherDoor = makeKeyedDoor(otherKey);

    for (const badKeyLength of [0, 16, 31, 33]) {
      expect(() => makeKeyedDoor(Buffer.alloc(badKeyLength, 1))).toThrow();
    }

    const seenCookies = new Set<string>();
    for (let index = 0; index < 32; index += 1) {
      const browser = new BrowserSession();
      const res = await browser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
      expect(res.status).toBe(302);
      expect(browser.cookieValue).toBeDefined();
      seenCookies.add(browser.cookieValue ?? '');
    }
    expect(seenCookies.size).toBe(32);

    const tamperBrowser = new BrowserSession();
    const tamperStart = await tamperBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    const tamperCookie = tamperBrowser.cookieValue ?? '';
    const tamperCbPath = callbackPathFromUrl(await authorizeAtIdp(tamperStart.headers.get('location') ?? ''));
    const rawCookie = Buffer.from(tamperCookie, 'base64url');
    const flipPositions = [
      0,
      6,
      11,
      12,
      Math.floor(rawCookie.byteLength / 2),
      rawCookie.byteLength - 17,
      rawCookie.byteLength - 16,
      rawCookie.byteLength - 8,
      rawCookie.byteLength - 1,
    ];
    for (const byteIndex of flipPositions) {
      const mutated = Buffer.from(rawCookie);
      mutated[byteIndex] = (mutated[byteIndex] ?? 0) ^ 0x01;
      const flippedCookie = mutated.toString('base64url');
      const res = await door.handle(
        new Request(`${origin}${tamperCbPath}`, {
          method: 'GET',
          headers: { cookie: `__Host-fd-door=${flippedCookie}` },
        }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('set-cookie')).toBeNull();
    }

    for (const malformedRaw of ['not+base64/url=', 'a'.repeat(39), 'a'.repeat(1025), 'a'.repeat(41)]) {
      const res = await door.handle(
        new Request(`${origin}${tamperCbPath}`, {
          method: 'GET',
          headers: { cookie: `__Host-fd-door=${malformedRaw}` },
        }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('set-cookie')).toBeNull();
    }

    const wrongKeyBrowser = new BrowserSession();
    const wrongKeyStart = await wrongKeyBrowser.get(otherDoor, '/sign-in');
    const wrongKeyCbPath = callbackPathFromUrl(
      await authorizeAtIdp(wrongKeyStart.headers.get('location') ?? ''),
    );
    const wrongKeyRes = await door.handle(
      new Request(`${origin}${wrongKeyCbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${wrongKeyBrowser.cookieValue ?? ''}` },
      }),
    );
    expect(wrongKeyRes.status).toBe(400);
    expect(wrongKeyRes.headers.get('set-cookie')).toBeNull();

    const wrongAadIv = Buffer.alloc(12, 9);
    const wrongAadCipher = createCipheriv('aes-256-gcm', testKey, wrongAadIv, { authTagLength: 16 });
    wrongAadCipher.setAAD(Buffer.from('flightdeck-door-wrong', 'utf8'));
    const wrongAadState = 'a'.repeat(43);
    const wrongAadPlaintext = Buffer.from(
      JSON.stringify({
        v: 1,
        state: wrongAadState,
        nonce: 'n'.repeat(43),
        verifier: 'v'.repeat(43),
        at: clock,
      }),
      'utf8',
    );
    const wrongAadCookie = Buffer.concat([
      wrongAadIv,
      wrongAadCipher.update(wrongAadPlaintext),
      wrongAadCipher.final(),
      wrongAadCipher.getAuthTag(),
    ]).toString('base64url');
    const wrongAadRes = await door.handle(
      new Request(`${origin}/callback?state=${wrongAadState}&code=test-code`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${wrongAadCookie}` },
      }),
    );
    expect(wrongAadRes.status).toBe(400);
    expect(wrongAadRes.headers.get('set-cookie')).toBeNull();

    const sampleState = 's'.repeat(43);
    const sampleNonce = 'n'.repeat(43);
    const sampleVerifier = 'v'.repeat(43);
    const invalidPayloads: readonly unknown[] = [
      {
        v: 2,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        home: plannedHome,
        bind: sampleBind,
        at: clock,
      },
      {
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        home: 'home111111',
        bind: sampleBind,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        home: plannedHome,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        bind: sampleBind,
        at: clock,
      },
      {
        v: 1,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        verifier: sampleVerifier,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        at: clock,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        at: clock + 1,
      },
      {
        v: 1,
        state: sampleState,
        nonce: sampleNonce,
        verifier: sampleVerifier,
        at: clock,
        extra: 'unexpected',
      },
    ];

    for (const badPayload of invalidPayloads) {
      const forgedCookie = sealDoorCookieForTest(badPayload, testKey);
      const res = await door.handle(
        new Request(`${origin}/callback?state=${sampleState}&code=test-code`, {
          method: 'GET',
          headers: { cookie: `__Host-fd-door=${forgedCookie}` },
        }),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('set-cookie')).toBeNull();
    }

    expect(idp.counts.token).toBe(0);
    expect(sealed).toEqual([]);

    const olderBrowser = new BrowserSession();
    const olderStart = await olderBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    const olderCookie = olderBrowser.cookieValue ?? '';
    clock += 600_001;
    const olderCbPath = callbackPathFromUrl(await authorizeAtIdp(olderStart.headers.get('location') ?? ''));
    const olderRes = await door.handle(
      new Request(`${origin}${olderCbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${olderCookie}` },
      }),
    );
    expect(olderRes.status).toBe(400);
    expect(olderRes.headers.get('set-cookie')).toBeNull();
    expect(idp.counts.token).toBe(0);

    const youngerBrowser = new BrowserSession();
    const youngerStart = await youngerBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    clock += 599_999;
    const youngerCbPath = callbackPathFromUrl(
      await authorizeAtIdp(youngerStart.headers.get('location') ?? ''),
    );
    const youngerRes = await youngerBrowser.get(door, youngerCbPath);
    expect(youngerRes.status).toBe(302);
    expect(sealed).toHaveLength(1);

    const canonicalBrowser = new BrowserSession();
    const canonicalStart = await canonicalBrowser.get(
      door,
      `/sign-in?home=${plannedHome}&bind=${sampleBind}`,
    );
    const canonicalCookie = canonicalBrowser.cookieValue ?? '';
    const canonicalRaw = Buffer.from(canonicalCookie, 'base64url');
    expect(canonicalRaw.byteLength % 3).not.toBe(0);
    const base64UrlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastCharIndex = base64UrlAlphabet.indexOf(canonicalCookie.at(-1) ?? '');
    expect(lastCharIndex).toBeGreaterThanOrEqual(0);
    const nonCanonicalCookie = `${canonicalCookie.slice(0, -1)}${base64UrlAlphabet[lastCharIndex ^ 1] ?? ''}`;
    expect(nonCanonicalCookie).not.toBe(canonicalCookie);
    expect(Buffer.from(nonCanonicalCookie, 'base64url').equals(canonicalRaw)).toBe(true);

    const canonicalCbPath = callbackPathFromUrl(
      await authorizeAtIdp(canonicalStart.headers.get('location') ?? ''),
    );
    const tokenCountBeforeNonCanonical = idp.counts.token;
    const nonCanonicalRes = await door.handle(
      new Request(`${origin}${canonicalCbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${nonCanonicalCookie}` },
      }),
    );
    expect(nonCanonicalRes.status).toBe(400);
    expect(nonCanonicalRes.headers.get('set-cookie')).toBeNull();
    expect(idp.counts.token).toBe(tokenCountBeforeNonCanonical);

    const canonicalRes = await canonicalBrowser.get(door, canonicalCbPath);
    expect(canonicalRes.status).toBe(302);
    expect(sealed).toHaveLength(2);

    const callerOwnedKey = Buffer.alloc(32, 0x55);
    const isolatedDoor = makeKeyedDoor(callerOwnedKey);
    const isolatedBrowser = new BrowserSession();
    const isolatedStart = await isolatedBrowser.get(isolatedDoor, '/sign-in');
    callerOwnedKey.fill(0);
    const isolatedCb = callbackPathFromUrl(await authorizeAtIdp(isolatedStart.headers.get('location') ?? ''));
    const isolatedFinish = await isolatedBrowser.get(isolatedDoor, isolatedCb);
    expect(isolatedFinish.status).toBe(302);
  });

  it('keeps login CSRF closed and seals the ticket with home and bind from the cookie rather than the callback query', async () => {
    const homeOne = fixtureHomes.first;
    const homeTwo = fixtureHomes.second;
    const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed, decode } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browserA = new BrowserSession();
    const browserB = new BrowserSession();

    const startA = await browserA.get(door, `/sign-in?home=${homeOne}&bind=${sampleBind}`);
    await browserB.get(door, `/sign-in?home=${homeTwo}&bind=${secondBind}`);
    const callbackUrlA = new URL(await authorizeAtIdp(startA.headers.get('location') ?? ''));

    const withoutCookie = await door.handle(
      new Request(`${origin}${callbackUrlA.pathname}${callbackUrlA.search}`, { method: 'GET' }),
    );
    expect(withoutCookie.status).toBe(400);
    expect(withoutCookie.headers.get('set-cookie')).toBeNull();

    const withOtherCookie = await door.handle(
      new Request(`${origin}${callbackUrlA.pathname}${callbackUrlA.search}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${browserB.cookieValue ?? ''}` },
      }),
    );
    expect(withOtherCookie.status).toBe(400);
    expect(withOtherCookie.headers.get('set-cookie')).toBeNull();
    expect(idp.counts.token).toBe(0);
    expect(sealed).toEqual([]);

    callbackUrlA.searchParams.set('home', homeTwo);
    callbackUrlA.searchParams.set('bind', secondBind);
    const finishA = await browserA.get(door, `${callbackUrlA.pathname}${callbackUrlA.search}`);
    expect(finishA.status).toBe(302);
    expect(sealed).toHaveLength(1);

    const ticketText = new URL(finishA.headers.get('location') ?? '').searchParams.get('t') ?? '';
    const claims = decode(ticketText);
    expect(claims.home).toBe(`${homeOne}.${domain}`);
    expect(claims.bind).toBe(sampleBind);
  });

  it('sends Strict-Transport-Security on pages, redirects, and every error status', async () => {
    const expectedHsts = 'max-age=63072000; includeSubDomains';
    const homeName = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [homeName] });
    const { seal } = makeTestSealer();
    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      maxExchanges: 1,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    const page200 = await door.handle(new Request(`${origin}/`));
    expect(page200.status).toBe(200);
    expect(page200.headers.get('strict-transport-security')).toBe(expectedHsts);

    const uninvitedBrowser = new BrowserSession();
    const redirectSignIn = await uninvitedBrowser.get(door, '/sign-in');
    expect(redirectSignIn.status).toBe(302);
    expect(redirectSignIn.headers.get('strict-transport-security')).toBe(expectedHsts);

    const cbUninvited = callbackPathFromUrl(
      await authorizeAtIdp(redirectSignIn.headers.get('location') ?? ''),
    );
    const error403 = await uninvitedBrowser.get(door, cbUninvited);
    expect(error403.status).toBe(403);
    expect(error403.headers.get('strict-transport-security')).toBe(expectedHsts);

    directory.invite('someone@example.com', clock);
    directory.invite('second@example.com', clock);
    idp.enqueueAccount({ sub: 'sub-1', email: 'someone@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-2', email: 'second@example.com', emailVerified: true });

    const browser1 = new BrowserSession();
    const browser2 = new BrowserSession();
    const start1 = await browser1.get(door, `/sign-in?home=${homeName}&bind=${sampleBind}`);
    const start2 = await browser2.get(door, '/sign-in');
    const cb1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));
    const cb2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));

    const held = idp.holdNextToken();
    const pending1 = browser1.get(door, cb1);
    const heldToken = await held;

    const error503 = await browser2.get(door, cb2);
    expect(error503.status).toBe(503);
    expect(error503.headers.get('strict-transport-security')).toBe(expectedHsts);

    heldToken.release();
    const redirectCallback = await pending1;
    expect(redirectCallback.status).toBe(302);
    expect(redirectCallback.headers.get('strict-transport-security')).toBe(expectedHsts);

    const error400 = await door.handle(new Request(`${origin}/sign-in?home=bad`));
    expect(error400.status).toBe(400);
    expect(error400.headers.get('strict-transport-security')).toBe(expectedHsts);

    const error404 = await door.handle(new Request(`${origin}/missing`));
    expect(error404.status).toBe(404);
    expect(error404.headers.get('strict-transport-security')).toBe(expectedHsts);

    const error405 = await door.handle(new Request(`${origin}/sign-in`, { method: 'POST' }));
    expect(error405.status).toBe(405);
    expect(error405.headers.get('strict-transport-security')).toBe(expectedHsts);
  });

  it('seals the stored directory email address into the ticket rather than the raw ID token email claim', async () => {
    const plannedHome = fixtureHomes.primary;
    const directory = openDirectory(':memory:', { draw: () => plannedHome });
    try {
      directory.invite('someone@example.com', clock);
      const { seal, decode } = makeTestSealer();
      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      idp.setAccount({ sub: 'subject-1', email: 'SOMEONE@Example.COM', emailVerified: true });
      const firstBrowser = new BrowserSession();
      const firstStart = await firstBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
      const firstCb = callbackPathFromUrl(await authorizeAtIdp(firstStart.headers.get('location') ?? ''));
      const firstFinish = await firstBrowser.get(door, firstCb);
      expect(firstFinish.status).toBe(302);
      const firstClaims = decode(
        new URL(firstFinish.headers.get('location') ?? '').searchParams.get('t') ?? '',
      );
      expect(firstClaims.email).toBe('someone@example.com');
      expect(firstClaims.email).toBe(directory.account(idp.issuer, 'subject-1')?.email);

      for (const noisyClaim of [' Other@Evil.Example\u0007<b> ', ' \tSOMEONE@Example.COM\u0007 ']) {
        clock += 10_000;
        idp.setAccount({ sub: 'subject-1', email: noisyClaim, emailVerified: true });
        const nextBrowser = new BrowserSession();
        const nextStart = await nextBrowser.get(door, `/sign-in?home=${plannedHome}&bind=${secondBind}`);
        const nextCb = callbackPathFromUrl(await authorizeAtIdp(nextStart.headers.get('location') ?? ''));
        const nextFinish = await nextBrowser.get(door, nextCb);
        expect(nextFinish.status).toBe(302);
        const storedEmail = directory.account(idp.issuer, 'subject-1')?.email;
        expect(storedEmail).toBe('someone@example.com');
        const nextClaims = decode(
          new URL(nextFinish.headers.get('location') ?? '').searchParams.get('t') ?? '',
        );
        expect(nextClaims.email).toBe(storedEmail);
      }
    } finally {
      directory.close();
    }
  });

  it('refuses a replayed callback without making a token request against an IdP that honours a code twice', async () => {
    idp.setMisbehavior({ tokenReuseCodes: true });
    const plannedHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [plannedHome, fixtureHomes.second] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const browser = new BrowserSession();
    const start = await browser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
    const savedCookie = browser.cookieValue ?? '';
    const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

    const firstFinish = await browser.get(door, cbPath);
    expect(firstFinish.status).toBe(302);
    expect(sealed).toHaveLength(1);
    expect(idp.counts.token).toBe(1);

    clock += 5 * 60_000;
    const replayAfterTicket = await door.handle(
      new Request(`${origin}${cbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie}` },
      }),
    );
    expect(replayAfterTicket.status).toBe(400);
    expect(idp.counts.token).toBe(1);
    expect(sealed).toHaveLength(1);

    idp.setAccount({ sub: 'uninvited-sub', email: 'uninvited@example.com', emailVerified: true });
    const uninvitedBrowser = new BrowserSession();
    const uninvitedStart = await uninvitedBrowser.get(
      door,
      `/sign-in?home=${fixtureHomes.second}&bind=${secondBind}`,
    );
    const uninvitedCookie = uninvitedBrowser.cookieValue ?? '';
    const uninvitedCbPath = callbackPathFromUrl(
      await authorizeAtIdp(uninvitedStart.headers.get('location') ?? ''),
    );

    const refused403 = await uninvitedBrowser.get(door, uninvitedCbPath);
    expect(refused403.status).toBe(403);
    expect(idp.counts.token).toBe(2);

    directory.invite('uninvited@example.com', clock);
    clock += 60_000;
    const replayAfterRefusal = await door.handle(
      new Request(`${origin}${uninvitedCbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${uninvitedCookie}` },
      }),
    );
    expect(replayAfterRefusal.status).toBe(400);
    expect(idp.counts.token).toBe(2);
    expect(directory.account(idp.issuer, 'uninvited-sub')).toBeUndefined();
    expect(sealed).toHaveLength(1);
  });

  it('remembers a verified callback state when directory admission throws and refuses replay without a token request', async () => {
    idp.setMisbehavior({ tokenReuseCodes: true });
    let admitCalls = 0;
    const throwingDirectory: Directory = {
      invite: () => true,
      uninvite: () => false,
      invitations: () => [],
      admit: () => {
        admitCalls += 1;
        throw new Error('directory admission failed');
      },
      account: () => undefined,
      homeOf: () => undefined,
      membersOf: () => [],
      homes: () => [],
      home: () => undefined,
      retired: () => false,
      removeHome: () => false,
      close: () => undefined,
    };

    const { seal, sealed } = makeTestSealer();
    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory: throwingDirectory,
      seal,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    const browser = new BrowserSession();
    const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
    const savedCookie = browser.cookieValue ?? '';
    const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

    const first = await browser.get(door, cbPath);
    expect(first.status).toBe(400);
    expect(await first.text()).toContain('That did not work. Start again.');
    expect(browser.cookieValue).toBeUndefined();
    expect(idp.counts.token).toBe(1);
    expect(admitCalls).toBe(1);
    expect(sealed).toEqual([]);

    const replay = await door.handle(
      new Request(`${origin}${cbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie}` },
      }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('That did not work. Start again.');
    expect(idp.counts.token).toBe(1);
    expect(admitCalls).toBe(1);
    expect(sealed).toEqual([]);
  });

  it('remembers a verified callback state when the directory returns an invalid home name and refuses replay without a token request', async () => {
    idp.setMisbehavior({ tokenReuseCodes: true });
    let admitCalls = 0;
    const invalidHomeDirectory: Directory = {
      invite: () => true,
      uninvite: () => false,
      invitations: () => [],
      admit: (person, now) => {
        admitCalls += 1;
        return {
          account: {
            id: 1,
            issuer: person.issuer,
            subject: person.subject,
            email: person.email,
            createdAt: now,
            lastUsedAt: now,
          },
          home: { name: 'home111111', createdAt: now },
          created: false,
        };
      },
      account: () => undefined,
      homeOf: () => undefined,
      membersOf: () => [],
      homes: () => [],
      home: () => undefined,
      retired: () => false,
      removeHome: () => false,
      close: () => undefined,
    };

    const { seal, sealed } = makeTestSealer();
    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory: invalidHomeDirectory,
      seal,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    const browser = new BrowserSession();
    const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
    const savedCookie = browser.cookieValue ?? '';
    const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

    const first = await browser.get(door, cbPath);
    expect(first.status).toBe(400);
    expect(await first.text()).toContain('That did not work. Start again.');
    expect(browser.cookieValue).toBeUndefined();
    expect(idp.counts.token).toBe(1);
    expect(admitCalls).toBe(1);
    expect(sealed).toEqual([]);

    const replay = await door.handle(
      new Request(`${origin}${cbPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie}` },
      }),
    );
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('That did not work. Start again.');
    expect(idp.counts.token).toBe(1);
    expect(admitCalls).toBe(1);
    expect(sealed).toEqual([]);

    const validDirectory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
    validDirectory.invite('someone@example.com', clock);
    let sealCalls = 0;
    const throwingDoor = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory: validDirectory,
      seal: () => {
        sealCalls += 1;
        throw new Error('sealer failure');
      },
      now: () => clock,
      allowLoopbackHttp: true,
    });

    const browser2 = new BrowserSession();
    const start2 = await browser2.get(
      throwingDoor,
      `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`,
    );
    const savedCookie2 = browser2.cookieValue ?? '';
    const cbPath2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));

    const firstSealError = await browser2.get(throwingDoor, cbPath2);
    expect(firstSealError.status).toBe(400);
    expect(idp.counts.token).toBe(2);
    expect(sealCalls).toBe(1);

    const replaySealError = await throwingDoor.handle(
      new Request(`${origin}${cbPath2}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie2}` },
      }),
    );
    expect(replaySealError.status).toBe(400);
    expect(idp.counts.token).toBe(2);
    expect(sealCalls).toBe(1);
  });

  it('adds no remembered state when a callback token request fails or returns an invalid token', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary, fixtureHomes.second] });
    directory.invite('honest@example.com', clock);
    directory.invite('overflow@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      maxRememberedStates: 1,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    idp.setMisbehavior({ tokenStatus: 500 });
    const failedTokenBrowser = new BrowserSession();
    const failedStart = await failedTokenBrowser.get(door, '/sign-in');
    const failedCb = callbackPathFromUrl(await authorizeAtIdp(failedStart.headers.get('location') ?? ''));
    const failedRes = await failedTokenBrowser.get(door, failedCb);
    expect(failedRes.status).toBe(400);
    expect(idp.counts.token).toBe(1);

    idp.setMisbehavior({ tokenSignWithUnpublishedKey: true });
    const invalidTokenBrowser = new BrowserSession();
    const invalidStart = await invalidTokenBrowser.get(door, '/sign-in');
    const invalidCb = callbackPathFromUrl(await authorizeAtIdp(invalidStart.headers.get('location') ?? ''));
    const invalidRes = await invalidTokenBrowser.get(door, invalidCb);
    expect(invalidRes.status).toBe(400);
    expect(idp.counts.token).toBe(2);

    idp.clearMisbehavior();
    idp.enqueueAccount({ sub: 'sub-honest', email: 'honest@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-overflow', email: 'overflow@example.com', emailVerified: true });

    const honestBrowser = new BrowserSession();
    const honestStart = await honestBrowser.get(
      door,
      `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`,
    );
    const honestCb = callbackPathFromUrl(await authorizeAtIdp(honestStart.headers.get('location') ?? ''));
    const honestRes = await honestBrowser.get(door, honestCb);
    expect(honestRes.status).toBe(302);
    expect(idp.counts.token).toBe(3);
    expect(sealed).toHaveLength(1);

    const overflowBrowser = new BrowserSession();
    const overflowStart = await overflowBrowser.get(
      door,
      `/sign-in?home=${fixtureHomes.second}&bind=${secondBind}`,
    );
    const overflowCb = callbackPathFromUrl(await authorizeAtIdp(overflowStart.headers.get('location') ?? ''));
    const overflowRes = await overflowBrowser.get(door, overflowCb);
    expect(overflowRes.status).toBe(503);
    expect(idp.counts.token).toBe(3);
  });

  it('bounds remembered states at 10,000 live entries, refuses excess exchanges with 503 without forgetting live entries, and drops entries after ten minutes', async () => {
    const directory = new MemoryDirectory();
    const { seal, sealed } = makeTestSealer();

    for (const badCap of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        createFrontDoor({
          origin,
          domain,
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          directory,
          seal,
          maxRememberedStates: badCap,
          allowLoopbackHttp: true,
        }),
      ).toThrow();
    }

    const fixedIssuer = 'https://idp.example.test';
    const fixedClientId = 'bound-test-client';
    const fixedSecret = 'bound-test-secret';
    const pair = await generateKeyPair('ES256');
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'bound-kid';
    publicJwk.use = 'sig';
    publicJwk.alg = 'ES256';

    const fixedNonceBytes = Buffer.alloc(32, 0x41);
    const fixedNonce = fixedNonceBytes.toString('base64url');
    const fixedVerifierBytes = Buffer.alloc(32, 0x42);

    let randomStep = 0;
    let stateSeq = 0;
    let ivSeq = 0;
    const deterministicRandom = (bytes: number): Buffer => {
      if (bytes === 32) {
        const mod = randomStep % 3;
        randomStep += 1;
        if (mod === 0) {
          const buf = Buffer.alloc(32, 0);
          buf.writeUInt32BE(stateSeq, 0);
          stateSeq += 1;
          return buf;
        }
        if (mod === 1) {
          return Buffer.from(fixedNonceBytes);
        }
        return Buffer.from(fixedVerifierBytes);
      }
      if (bytes === 12) {
        const buf = Buffer.alloc(12, 0);
        buf.writeUInt32BE(ivSeq, 0);
        ivSeq += 1;
        return buf;
      }
      return Buffer.alloc(bytes, 0x5a);
    };

    const signTokenAt = async (sub: string, email: string, atMs: number): Promise<string> => {
      const nowSec = Math.floor(atMs / 1000);
      return await new SignJWT({
        iss: fixedIssuer,
        aud: fixedClientId,
        sub,
        email,
        email_verified: true,
        nonce: fixedNonce,
        iat: nowSec,
        exp: nowSec + 600,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'bound-kid', typ: 'JWT' })
        .sign(pair.privateKey);
    };

    let activeToken = await signTokenAt('sub-member', 'member@example.com', clock);
    let tokenCalls = 0;
    let failTokenEndpoint = false;

    const fastFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        return new Response(
          JSON.stringify({
            issuer: fixedIssuer,
            authorization_endpoint: `${fixedIssuer}/authorize`,
            token_endpoint: `${fixedIssuer}/token`,
            jwks_uri: `${fixedIssuer}/jwks`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/jwks')) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/token')) {
        tokenCalls += 1;
        if (failTokenEndpoint) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: 'access',
            token_type: 'Bearer',
            expires_in: 300,
            id_token: activeToken,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    directory.invite('member@example.com', clock);
    const created = directory.admit(
      { issuer: fixedIssuer, subject: 'sub-member', email: 'member@example.com' },
      clock,
    );
    const memberHome = created?.home.name ?? '';
    expect(isName(memberHome)).toBe(true);

    const door = createFrontDoor({
      origin,
      domain,
      issuer: fixedIssuer,
      clientId: fixedClientId,
      clientSecret: fixedSecret,
      directory,
      seal,
      cookieKey: Buffer.alloc(32, 0x77),
      now: () => clock,
      fetch: fastFetch,
      random: deterministicRandom,
    });

    const startSignIn = async (withHome: boolean): Promise<{ cookie: string; state: string }> => {
      const browser = new BrowserSession();
      const query = withHome ? `/sign-in?home=${memberHome}&bind=${sampleBind}` : '/sign-in';
      const res = await browser.get(door, query);
      expect(res.status).toBe(302);
      const state = new URL(res.headers.get('location') ?? '').searchParams.get('state') ?? '';
      return { cookie: browser.cookieValue ?? '', state };
    };

    failTokenEndpoint = true;
    for (let i = 0; i < 25; i += 1) {
      const failed = await startSignIn(true);
      const res = await door.handle(
        new Request(`${origin}/callback?code=bad_${i}&state=${encodeURIComponent(failed.state)}`, {
          headers: { cookie: `__Host-fd-door=${failed.cookie}` },
        }),
      );
      expect(res.status).toBe(400);
    }
    failTokenEndpoint = false;

    const baseTime = clock;
    let firstEntry = { cookie: '', state: '' };
    for (let i = 0; i < 5_000; i += 1) {
      const started = await startSignIn(true);
      if (i === 0) {
        firstEntry = started;
      }
      const res = await door.handle(
        new Request(`${origin}/callback?code=ok_${i}&state=${encodeURIComponent(started.state)}`, {
          headers: { cookie: `__Host-fd-door=${started.cookie}` },
        }),
      );
      expect(res.status).toBe(302);
    }
    expect(sealed).toHaveLength(5_000);

    clock = baseTime + 1_000;
    const uninvitedToken = await signTokenAt('sub-outsider', 'outsider@example.com', clock);
    activeToken = uninvitedToken;
    let secondBatchFirst = { cookie: '', state: '' };
    for (let i = 0; i < 5_000; i += 1) {
      const started = await startSignIn(false);
      if (i === 0) {
        secondBatchFirst = started;
      }
      const res = await door.handle(
        new Request(`${origin}/callback?code=no_${i}&state=${encodeURIComponent(started.state)}`, {
          headers: { cookie: `__Host-fd-door=${started.cookie}` },
        }),
      );
      expect(res.status).toBe(403);
    }

    clock = baseTime + 599_999;
    activeToken = await signTokenAt('sub-member', 'member@example.com', clock);
    const overflow = await startSignIn(true);
    const callsBeforeOverflow = tokenCalls;
    const busyOverflow = await door.handle(
      new Request(`${origin}/callback?code=overflow&state=${encodeURIComponent(overflow.state)}`, {
        headers: { cookie: `__Host-fd-door=${overflow.cookie}` },
      }),
    );
    expect(busyOverflow.status).toBe(503);
    expect(busyOverflow.headers.get('set-cookie')).toBeNull();
    expect(tokenCalls).toBe(callsBeforeOverflow);

    const replayFirstWhileFull = await door.handle(
      new Request(`${origin}/callback?code=ok_0&state=${encodeURIComponent(firstEntry.state)}`, {
        headers: { cookie: `__Host-fd-door=${firstEntry.cookie}` },
      }),
    );
    expect(replayFirstWhileFull.status).toBe(400);
    expect(tokenCalls).toBe(callsBeforeOverflow);

    clock = baseTime + 600_000;
    const afterExpiry = await door.handle(
      new Request(`${origin}/callback?code=overflow&state=${encodeURIComponent(overflow.state)}`, {
        headers: { cookie: `__Host-fd-door=${overflow.cookie}` },
      }),
    );
    expect(afterExpiry.status).toBe(302);
    expect(tokenCalls).toBe(callsBeforeOverflow + 1);
    expect(sealed).toHaveLength(5_001);

    const callsBeforeSecondReplay = tokenCalls;
    const replaySecondBatchStillLive = await door.handle(
      new Request(`${origin}/callback?code=no_0&state=${encodeURIComponent(secondBatchFirst.state)}`, {
        headers: { cookie: `__Host-fd-door=${secondBatchFirst.cookie}` },
      }),
    );
    expect(replaySecondBatchStillLive.status).toBe(400);
    expect(tokenCalls).toBe(callsBeforeSecondReplay);
  });

  it('scans all remembered states before answering 503 after the clock went back while keeping live entries', async () => {
    idp.setMisbehavior({ tokenReuseCodes: true });

    const runOffsets = async (
      baseTime: number,
      thirdOffsetMs: number,
    ): Promise<{
      readonly statuses: readonly [number, number, number];
      readonly door: FrontDoor;
      readonly firstCallbackPath: string;
      readonly firstCookie: string;
      readonly thirdBrowser: BrowserSession;
      readonly thirdCallbackPath: string;
    }> => {
      const directory = new MemoryDirectory({
        homeNames: [fixtureHomes.first, fixtureHomes.second, fixtureHomes.primary],
      });
      directory.invite('first@example.com', baseTime);
      directory.invite('second@example.com', baseTime);
      directory.invite('third@example.com', baseTime);
      const { seal } = makeTestSealer();
      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        maxRememberedStates: 2,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      idp.enqueueAccount({ sub: 'sub-rb-1', email: 'first@example.com', emailVerified: true });
      idp.enqueueAccount({ sub: 'sub-rb-2', email: 'second@example.com', emailVerified: true });
      idp.enqueueAccount({ sub: 'sub-rb-3', email: 'third@example.com', emailVerified: true });

      clock = baseTime;
      const browser1 = new BrowserSession();
      const start1 = await browser1.get(door, `/sign-in?home=${fixtureHomes.first}&bind=${sampleBind}`);
      const firstCookie = browser1.cookieValue ?? '';
      const firstCallbackPath = callbackPathFromUrl(
        await authorizeAtIdp(start1.headers.get('location') ?? ''),
      );
      const finish1 = await browser1.get(door, firstCallbackPath);

      clock = baseTime - 60_000;
      const browser2 = new BrowserSession();
      const start2 = await browser2.get(door, `/sign-in?home=${fixtureHomes.second}&bind=${secondBind}`);
      const secondCallbackPath = callbackPathFromUrl(
        await authorizeAtIdp(start2.headers.get('location') ?? ''),
      );
      const finish2 = await browser2.get(door, secondCallbackPath);

      clock = baseTime + thirdOffsetMs;
      const thirdBrowser = new BrowserSession();
      const start3 = await thirdBrowser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
      const thirdCallbackPath = callbackPathFromUrl(
        await authorizeAtIdp(start3.headers.get('location') ?? ''),
      );
      const finish3 = await thirdBrowser.get(door, thirdCallbackPath);

      return {
        statuses: [finish1.status, finish2.status, finish3.status],
        door,
        firstCallbackPath,
        firstCookie,
        thirdBrowser,
        thirdCallbackPath,
      };
    };

    const baseOne = clock;
    const expiredBehindLive = await runOffsets(baseOne, 540_000);
    expect(expiredBehindLive.statuses).toEqual([302, 302, 302]);

    const tokensBeforeReplay = idp.counts.token;
    const replayLiveFirst = await expiredBehindLive.door.handle(
      new Request(`${origin}${expiredBehindLive.firstCallbackPath}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${expiredBehindLive.firstCookie}` },
      }),
    );
    expect(replayLiveFirst.status).toBe(400);
    expect(idp.counts.token).toBe(tokensBeforeReplay);

    const baseTwo = baseOne + 10_000_000;
    const stillLiveControl = await runOffsets(baseTwo, 539_999);
    expect(stillLiveControl.statuses).toEqual([302, 302, 503]);

    clock = baseTwo + 540_000;
    const retryAfterExpiry = await stillLiveControl.thirdBrowser.get(
      stillLiveControl.door,
      stillLiveControl.thirdCallbackPath,
    );
    expect(retryAfterExpiry.status).toBe(302);
  });

  it('ignores a Cookie header with a leading 0xA0 latin1 byte while accepting spaces and tabs over a raw socket', async () => {
    const plannedHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [plannedHome] });
    directory.invite('someone@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const running = await serveFrontDoor(door, 0);

    try {
      const browser = new BrowserSession();
      const start = await browser.get(door, `/sign-in?home=${plannedHome}&bind=${sampleBind}`);
      const cookieValue = browser.cookieValue ?? '';
      const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

      for (const badCookieHeader of [
        `\xa0__Host-fd-door=${cookieValue}`,
        `other=1;\xa0__Host-fd-door=${cookieValue}`,
        `__Host-fd-door\xa0=${cookieValue}`,
        `__Host-fd-door=\xa0${cookieValue}`,
      ]) {
        const rawReq = Buffer.from(
          `GET ${cbPath} HTTP/1.1\r\nHost: app.example.com\r\nCookie: ${badCookieHeader}\r\nConnection: close\r\n\r\n`,
          'latin1',
        );
        const rawRes = (await sendRawRequest(running.port, rawReq)).toString('latin1');
        expect(rawRes.startsWith('HTTP/1.1 400 ')).toBe(true);
      }
      expect(idp.counts.token).toBe(0);
      expect(sealed).toEqual([]);

      const goodReq = Buffer.from(
        `GET ${cbPath} HTTP/1.1\r\nHost: app.example.com\r\nCookie: \t other=1 \t ; \t __Host-fd-door \t = \t ${cookieValue} \t \r\nConnection: close\r\n\r\n`,
        'latin1',
      );
      const goodRes = (await sendRawRequest(running.port, goodReq)).toString('latin1');
      expect(goodRes.startsWith('HTTP/1.1 302 ')).toBe(true);
      expect(goodRes).toContain(`https://${plannedHome}.${domain}/auth/ticket?t=`);
      expect(idp.counts.token).toBe(1);
      expect(sealed).toHaveLength(1);
    } finally {
      await running.close();
    }
  });

  it('sends Refresh: 5 and self-retry text without clearing the door cookie on a busy 503, then finishes into a ticket redirect', async () => {
    const homeOne = fixtureHomes.first;
    const homeTwo = fixtureHomes.second;
    const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo] });
    directory.invite('one@example.com', clock);
    directory.invite('two@example.com', clock);
    const { seal, decode } = makeTestSealer();
    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      maxExchanges: 1,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    idp.enqueueAccount({ sub: 'sub-1', email: 'one@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-2', email: 'two@example.com', emailVerified: true });

    const browser1 = new BrowserSession();
    const browser2 = new BrowserSession();
    const start1 = await browser1.get(door, `/sign-in?home=${homeOne}&bind=${sampleBind}`);
    const start2 = await browser2.get(door, `/sign-in?home=${homeTwo}&bind=${secondBind}`);
    const cb1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));
    const cb2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));

    const heldPromise = idp.holdNextToken();
    const pending1 = browser1.get(door, cb1);
    const held1 = await heldPromise;

    const savedCookie2 = browser2.cookieValue;
    const busy2 = await browser2.get(door, cb2);
    expect(busy2.status).toBe(503);
    expectSecurityHeaders(busy2.headers);
    expect(busy2.headers.get('retry-after')).toBe('5');
    expect(busy2.headers.get('refresh')).toBe('5');
    expect(busy2.headers.get('set-cookie')).toBeNull();
    expect(busy2.headers.getSetCookie()).toEqual([]);
    expect(browser2.cookieValue).toBe(savedCookie2);
    const busyHtml = await busy2.text();
    expect(busyHtml).toContain('tries again by itself');
    expect(busyHtml).not.toContain('Start again');

    held1.release();
    expect((await pending1).status).toBe(302);

    const retried2 = await browser2.get(door, cb2);
    expect(retried2.status).toBe(302);
    const finalUrl2 = new URL(retried2.headers.get('location') ?? '');
    expect(finalUrl2.origin).toBe(`https://${homeTwo}.${domain}`);
    expect(finalUrl2.pathname).toBe('/auth/ticket');
    const claims2 = decode(finalUrl2.searchParams.get('t') ?? '');
    expect(claims2.home).toBe(`${homeTwo}.${domain}`);
    expect(claims2.sub).toBe('sub-2');
    expect(claims2.bind).toBe(secondBind);
  });

  it('waits for ready after admit before sealing a ticket, and answers 503 keeping the home when ready times out or returns false', async () => {
    const firstHome = fixtureHomes.first;
    const secondHome = fixtureHomes.second;
    const thirdHome = fixtureHomes.primary;
    const directory = new MemoryDirectory({ homeNames: [firstHome, secondHome, thirdHome] });
    directory.invite('one@example.test', clock);
    directory.invite('two@example.test', clock);
    directory.invite('three@example.test', clock);
    const { seal, sealed, decode } = makeTestSealer();

    const readyCalls: string[] = [];
    let releaseFirst: ((ok: boolean) => void) | undefined;
    let notifyHangEntered: (() => void) | undefined;
    let mode: 'hold' | 'false' | 'hang' = 'hold';

    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      readyTimeoutMs: 5_000,
      ready: (home) => {
        readyCalls.push(home);
        if (mode === 'false') return Promise.resolve(false);
        if (mode === 'hang') {
          notifyHangEntered?.();
          return new Promise<boolean>(() => undefined);
        }
        return new Promise<boolean>((resolve) => {
          releaseFirst = resolve;
        });
      },
      now: () => clock,
      allowLoopbackHttp: true,
    });

    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() =>
        createFrontDoor({
          origin,
          domain,
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          directory,
          seal,
          readyTimeoutMs: badTimeout,
          allowLoopbackHttp: true,
        }),
      ).toThrow();
    }

    idp.setAccount({ sub: 'sub-ready-1', email: 'one@example.test', emailVerified: true });
    const browser1 = new BrowserSession();
    const start1 = await browser1.get(door, `/sign-in?home=${firstHome}&bind=${sampleBind}`);
    const cb1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));

    let finished1 = false;
    const pending1 = browser1.get(door, cb1).then((res) => {
      finished1 = true;
      return res;
    });

    await vi.waitFor(() => expect(readyCalls).toEqual([firstHome]));
    expect(directory.home(firstHome)?.name).toBe(firstHome);
    expect(sealed).toHaveLength(0);
    expect(finished1).toBe(false);

    clock += 3_000;
    releaseFirst?.(true);
    const res1 = await pending1;
    expect(res1.status).toBe(302);
    expect(sealed).toHaveLength(1);
    const claims1 = decode(new URL(res1.headers.get('location') ?? '').searchParams.get('t') ?? '');
    expect(claims1.at).toBe(clock);

    mode = 'false';
    idp.setAccount({ sub: 'sub-ready-2', email: 'two@example.test', emailVerified: true });
    const browser2 = new BrowserSession();
    const start2 = await browser2.get(door, `/sign-in?home=${secondHome}&bind=${secondBind}`);
    const cb2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));
    const res2 = await browser2.get(door, cb2);
    expect(res2.status).toBe(503);
    expectSecurityHeaders(res2.headers);
    expect(browser2.cookieValue).toBeUndefined();
    expect(await res2.text()).toContain('starting');
    expect(sealed).toHaveLength(1);
    expect(directory.account(idp.issuer, 'sub-ready-2')?.email).toBe('two@example.test');
    expect(directory.home(secondHome)?.name).toBe(secondHome);

    mode = 'hang';
    idp.setAccount({ sub: 'sub-ready-3', email: 'three@example.test', emailVerified: true });
    const browser3 = new BrowserSession();
    const start3 = await browser3.get(door, `/sign-in?home=${thirdHome}&bind=${sampleBind}`);
    const cb3 = callbackPathFromUrl(await authorizeAtIdp(start3.headers.get('location') ?? ''));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const hangEntered = new Promise<void>((resolve) => {
        notifyHangEntered = resolve;
      });
      let settled3 = false;
      const pending3 = browser3.get(door, cb3).then((res) => {
        settled3 = true;
        return res;
      });
      await hangEntered;
      expect(readyCalls).toEqual([firstHome, secondHome, thirdHome]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled3).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const res3 = await pending3;
      expect(res3.status).toBe(503);
      expectSecurityHeaders(res3.headers);
      expect(browser3.cookieValue).toBeUndefined();
      expect(await res3.text()).toContain('starting');
      expect(sealed).toHaveLength(1);
      expect(directory.account(idp.issuer, 'sub-ready-3')?.email).toBe('three@example.test');
      expect(directory.home(thirdHome)?.name).toBe(thirdHome);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 503 with the no-room page, clears the cookie, seals no ticket, and remembers the state when maxHomes is reached', async () => {
    idp.setMisbehavior({ tokenReuseCodes: true });
    const firstHome = fixtureHomes.first;
    const secondHome = fixtureHomes.second;
    const directory = new MemoryDirectory({ homeNames: [firstHome, secondHome] });
    directory.invite('first@example.test', clock);
    directory.invite('second@example.test', clock);
    const { seal, sealed } = makeTestSealer();

    const door = createFrontDoor({
      origin,
      domain,
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      directory,
      seal,
      maxHomes: 1,
      now: () => clock,
      allowLoopbackHttp: true,
    });

    idp.setAccount({ sub: 'sub-first', email: 'first@example.test', emailVerified: true });
    const browser1 = new BrowserSession();
    const start1 = await browser1.get(door, `/sign-in?home=${firstHome}&bind=${sampleBind}`);
    const cb1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));
    const finish1 = await browser1.get(door, cb1);
    expect(finish1.status).toBe(302);
    expect(sealed).toHaveLength(1);
    expect(directory.homes()).toHaveLength(1);

    idp.setAccount({ sub: 'sub-second', email: 'second@example.test', emailVerified: true });
    const browser2 = new BrowserSession();
    const start2 = await browser2.get(door, `/sign-in?home=${secondHome}&bind=${secondBind}`);
    const savedCookie2 = browser2.cookieValue ?? '';
    expect(savedCookie2.length).toBeGreaterThan(0);
    const cb2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));

    const tokensBeforeSecond = idp.counts.token;
    const finish2 = await browser2.get(door, cb2);
    expect(finish2.status).toBe(503);
    expectSecurityHeaders(finish2.headers);
    expect(finish2.headers.get('cache-control')).toBe('no-store');
    expect(finish2.headers.get('set-cookie')).toBe(
      '__Host-fd-door=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
    );
    expect(browser2.cookieValue).toBeUndefined();
    const html2 = await finish2.text();
    expect(html2).toContain(
      'This Flightdeck service has no room for a new home right now. Your invitation is kept. Try again later.',
    );
    expect(sealed).toHaveLength(1);
    expect(directory.homes()).toHaveLength(1);
    expect(directory.invitations()).toEqual(['second@example.test']);
    expect(idp.counts.token).toBe(tokensBeforeSecond + 1);

    const replay2 = await door.handle(
      new Request(`${origin}${cb2}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${savedCookie2}` },
      }),
    );
    expect(replay2.status).toBe(400);
    expect(idp.counts.token).toBe(tokensBeforeSecond + 1);
    expect(sealed).toHaveLength(1);
  });

  it('aborts held discovery, token, and JWKS requests, cancels ready waits without sealing or admitting, and resolves stop only after handlers end with no timers left', async () => {
    const activeHostTimeouts = new Map<ReturnType<typeof setTimeout>, string>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const stack = new Error().stack ?? '';
      const handle: ReturnType<typeof realSetTimeout> = realSetTimeout(
        (...cbArgs: unknown[]) => {
          activeHostTimeouts.delete(handle);
          callback(...cbArgs);
        },
        ms,
        ...args,
      );
      if (!stack.includes('node:internal/deps/undici')) {
        activeHostTimeouts.set(handle, stack);
      }
      return handle;
    }) as typeof setTimeout);

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle?: ReturnType<typeof setTimeout>,
    ) => {
      if (handle !== undefined) {
        activeHostTimeouts.delete(handle);
      }
      realClearTimeout(handle);
    }) as typeof clearTimeout);

    try {
      {
        const directory = new MemoryDirectory({ homeNames: [fixtureHomes.first] });
        directory.invite('alice@example.test', clock);
        const { seal, sealed } = makeTestSealer();
        const door = makeDoor(directory, seal);
        const browser = new BrowserSession();

        const heldDiscPromise = idp.holdNextDiscovery();
        let handlerEnded = false;
        const signInPromise = browser
          .get(door, `/sign-in?home=${fixtureHomes.first}&bind=${sampleBind}`)
          .finally(() => {
            handlerEnded = true;
          });
        const heldDisc = await heldDiscPromise;
        expect(handlerEnded).toBe(false);
        expect(activeHostTimeouts.size).toBe(1);

        await door.stop().then(() => {
          expect(handlerEnded).toBe(true);
        });
        const signInRes = await signInPromise;
        expect(signInRes.status).toBeGreaterThanOrEqual(400);
        await heldDisc.aborted;
        heldDisc.release();
        await heldDisc.settled;
        expect(directory.admitCalls).toEqual([]);
        expect(sealed).toEqual([]);
        expect([...activeHostTimeouts.values()]).toEqual([]);
      }

      {
        const directory = new MemoryDirectory({ homeNames: [fixtureHomes.first] });
        directory.invite('alice@example.test', clock);
        const { seal, sealed } = makeTestSealer();
        const door = makeDoor(directory, seal);
        const browser = new BrowserSession();

        idp.setAccount({ sub: 'sub-stop-token', email: 'alice@example.test', emailVerified: true });
        const start = await browser.get(door, `/sign-in?home=${fixtureHomes.first}&bind=${sampleBind}`);
        const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

        const jwksBefore = idp.counts.jwks;
        const heldTokenPromise = idp.holdNextToken();
        let handlerEnded = false;
        const cbPromise = browser.get(door, cbPath).finally(() => {
          handlerEnded = true;
        });
        const heldToken = await heldTokenPromise;
        expect(handlerEnded).toBe(false);
        expect(activeHostTimeouts.size).toBe(1);

        await door.stop().then(() => {
          expect(handlerEnded).toBe(true);
        });
        await cbPromise;
        await heldToken.aborted;
        heldToken.release();
        await heldToken.settled;

        await fetch(`${idp.issuer}/_flush`);
        expect(idp.counts.jwks).toBe(jwksBefore);
        expect(directory.admitCalls).toEqual([]);
        expect(sealed).toEqual([]);
        expect([...activeHostTimeouts.values()]).toEqual([]);

        const countsAfterStop = { ...idp.counts };
        const afterStopSignIn = await door.handle(new Request(`${origin}/sign-in`));
        expect(afterStopSignIn.status).toBe(503);
        expect(idp.counts).toEqual(countsAfterStop);
        await expect(door.stop()).resolves.toBeUndefined();
      }

      {
        const directory = new MemoryDirectory({ homeNames: [fixtureHomes.second] });
        directory.invite('bob@example.test', clock);
        const { seal, sealed } = makeTestSealer();
        const door = makeDoor(directory, seal);
        const browser = new BrowserSession();

        idp.setAccount({ sub: 'sub-stop-jwks', email: 'bob@example.test', emailVerified: true });
        const start = await browser.get(door, `/sign-in?home=${fixtureHomes.second}&bind=${secondBind}`);
        const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

        const heldJwksPromise = idp.holdNextJwks();
        let handlerEnded = false;
        const cbPromise = browser.get(door, cbPath).finally(() => {
          handlerEnded = true;
        });
        const heldJwks = await heldJwksPromise;
        expect(handlerEnded).toBe(false);
        expect(activeHostTimeouts.size).toBe(1);

        await door.stop().then(() => {
          expect(handlerEnded).toBe(true);
        });
        await cbPromise;
        await heldJwks.aborted;
        heldJwks.release();
        await heldJwks.settled;

        await fetch(`${idp.issuer}/_flush`);
        expect(directory.admitCalls).toEqual([]);
        expect(sealed).toEqual([]);
        expect([...activeHostTimeouts.values()]).toEqual([]);
      }

      {
        const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
        directory.invite('carol@example.test', clock);
        const { seal, sealed } = makeTestSealer();
        let releaseReady: ((ok: boolean) => void) | undefined;
        let markReadyEntered!: () => void;
        const readyEntered = new Promise<void>((resolve) => {
          markReadyEntered = resolve;
        });

        const door = createFrontDoor({
          origin,
          domain,
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          directory,
          seal,
          readyTimeoutMs: 15_000,
          ready: () => {
            markReadyEntered();
            return new Promise<boolean>((resolve) => {
              releaseReady = resolve;
            });
          },
          now: () => clock,
          allowLoopbackHttp: true,
        });

        idp.setAccount({ sub: 'sub-stop-ready', email: 'carol@example.test', emailVerified: true });
        const browser = new BrowserSession();
        const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
        const cbPath = callbackPathFromUrl(await authorizeAtIdp(start.headers.get('location') ?? ''));

        let handlerEnded = false;
        const cbPromise = browser.get(door, cbPath).finally(() => {
          handlerEnded = true;
        });
        await readyEntered;
        expect(handlerEnded).toBe(false);
        expect(sealed).toHaveLength(0);
        expect(activeHostTimeouts.size).toBe(1);

        await door.stop().then(() => {
          expect(handlerEnded).toBe(true);
        });
        const cbRes = await cbPromise;
        expect(cbRes.status).toBe(503);

        releaseReady?.(true);
        await Promise.resolve();
        expect(sealed).toHaveLength(0);
        expect([...activeHostTimeouts.values()]).toEqual([]);
      }
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });
});
