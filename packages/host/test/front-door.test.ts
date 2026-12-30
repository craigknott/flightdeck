import { createCipheriv, createHash, generateKeyPairSync } from 'node:crypto';
import { type OutgoingHttpHeaders, request as httpRequest } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { sealTicket, TicketGate } from '@flightdeck/server';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createFrontDoor,
  doorCookieAad,
  type FrontDoor,
  type RunningFrontDoor,
  serveFrontDoor,
} from '../src/front-door.ts';
import { openDirectory } from '../src/directory.ts';
import { isName } from '../src/names.ts';
import { isAllowedOidcUrl } from '../src/oidc.ts';
import { escapeHtml, renderPage } from '../src/pages.ts';
import type { Account, Directory, Sealer, TicketClaims } from '../src/types.ts';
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
      retiredHome: () => undefined,
      unreleasedRetiredHomes: () => [],
      releaseRetiredUid: () => false,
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
      retiredHome: () => undefined,
      unreleasedRetiredHomes: () => [],
      releaseRetiredUid: () => false,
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
      retiredHome: () => undefined,
      unreleasedRetiredHomes: () => [],
      releaseRetiredUid: () => false,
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

  it('rejects replayed callbacks for a failed state without hitting the token endpoint again and evicts failed states without causing 503', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary, fixtureHomes.second] });
    directory.invite('honest1@example.com', clock);
    directory.invite('honest2@example.com', clock);
    const { seal, sealed } = makeTestSealer();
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

    const replayCallback = (cbPath: string, cookieValue: string) =>
      door.handle(
        new Request(`${origin}${cbPath}`, {
          method: 'GET',
          headers: { cookie: `__Host-fd-door=${cookieValue}` },
        }),
      );

    idp.setMisbehavior({ tokenStatus: 500 });
    const fail1Browser = new BrowserSession();
    const fail1Start = await fail1Browser.get(door, '/sign-in');
    const fail1Cookie = fail1Browser.cookieValue ?? '';
    const fail1Cb = callbackPathFromUrl(await authorizeAtIdp(fail1Start.headers.get('location') ?? ''));
    expect((await fail1Browser.get(door, fail1Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(1);
    expect((await replayCallback(fail1Cb, fail1Cookie)).status).toBe(400);
    expect(idp.counts.token).toBe(1);

    idp.setMisbehavior({ tokenSignWithUnpublishedKey: true });
    const fail2Browser = new BrowserSession();
    const fail2Start = await fail2Browser.get(door, '/sign-in');
    const fail2Cookie = fail2Browser.cookieValue ?? '';
    const fail2Cb = callbackPathFromUrl(await authorizeAtIdp(fail2Start.headers.get('location') ?? ''));
    expect((await fail2Browser.get(door, fail2Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(2);
    expect((await replayCallback(fail2Cb, fail2Cookie)).status).toBe(400);
    expect(idp.counts.token).toBe(2);

    idp.setMisbehavior({ tokenStatus: 500 });
    const fail3Browser = new BrowserSession();
    const fail3Start = await fail3Browser.get(door, '/sign-in');
    const fail3Cookie = fail3Browser.cookieValue ?? '';
    const fail3Cb = callbackPathFromUrl(await authorizeAtIdp(fail3Start.headers.get('location') ?? ''));
    expect((await fail3Browser.get(door, fail3Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(3);
    expect((await replayCallback(fail3Cb, fail3Cookie)).status).toBe(400);
    expect(idp.counts.token).toBe(3);
    expect((await replayCallback(fail2Cb, fail2Cookie)).status).toBe(400);
    expect(idp.counts.token).toBe(3);

    idp.clearMisbehavior();
    idp.enqueueAccount({ sub: 'sub-honest-1', email: 'honest1@example.com', emailVerified: true });
    idp.enqueueAccount({ sub: 'sub-honest-2', email: 'honest2@example.com', emailVerified: true });

    const honest1 = new BrowserSession();
    const honest1Start = await honest1.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
    const honest1Cb = callbackPathFromUrl(await authorizeAtIdp(honest1Start.headers.get('location') ?? ''));
    expect((await honest1.get(door, honest1Cb)).status).toBe(302);
    expect(idp.counts.token).toBe(4);
    expect(sealed).toHaveLength(1);

    const honest2 = new BrowserSession();
    const honest2Start = await honest2.get(door, `/sign-in?home=${fixtureHomes.second}&bind=${secondBind}`);
    const honest2Cb = callbackPathFromUrl(await authorizeAtIdp(honest2Start.headers.get('location') ?? ''));
    expect((await honest2.get(door, honest2Cb)).status).toBe(302);
    expect(idp.counts.token).toBe(5);
    expect(sealed).toHaveLength(2);
  });

  it('prunes expired failed states after sign-in lifetime and handles backward clock jumps without causing 503', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
    directory.invite('afterclock@example.com', clock);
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
    const fail1 = new BrowserSession();
    const fail1Start = await fail1.get(door, '/sign-in');
    const fail1Cookie = fail1.cookieValue ?? '';
    const fail1Cb = callbackPathFromUrl(await authorizeAtIdp(fail1Start.headers.get('location') ?? ''));
    expect((await fail1.get(door, fail1Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(1);

    clock += 9 * 60_000;
    const replayEarly = await door.handle(
      new Request(`${origin}${fail1Cb}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${fail1Cookie}` },
      }),
    );
    expect(replayEarly.status).toBe(400);
    expect(idp.counts.token).toBe(1);

    clock -= 12 * 60_000;
    const fail2 = new BrowserSession();
    const fail2Start = await fail2.get(door, '/sign-in');
    const fail2Cookie = fail2.cookieValue ?? '';
    const fail2Cb = callbackPathFromUrl(await authorizeAtIdp(fail2Start.headers.get('location') ?? ''));
    expect((await fail2.get(door, fail2Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(2);
    expect(
      (
        await door.handle(
          new Request(`${origin}${fail2Cb}`, {
            method: 'GET',
            headers: { cookie: `__Host-fd-door=${fail2Cookie}` },
          }),
        )
      ).status,
    ).toBe(400);
    expect(idp.counts.token).toBe(2);

    clock += 11 * 60_000;
    idp.clearMisbehavior();
    idp.enqueueAccount({ sub: 'sub-after-clock', email: 'afterclock@example.com', emailVerified: true });
    const honest = new BrowserSession();
    const honestStart = await honest.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
    const honestCb = callbackPathFromUrl(await authorizeAtIdp(honestStart.headers.get('location') ?? ''));
    expect((await honest.get(door, honestCb)).status).toBe(302);
    expect(idp.counts.token).toBe(3);
    expect(sealed).toHaveLength(1);
  });

  it('prunes out-of-order expired failed states on clock recovery before later eviction', async () => {
    const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
    directory.invite('recovery@example.com', clock);
    const { seal, sealed } = makeTestSealer();
    clock = 10 * 60_000;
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

    idp.setMisbehavior({ tokenStatus: 500 });
    const fail1 = new BrowserSession();
    const fail1Start = await fail1.get(door, '/sign-in');
    const fail1Cookie = fail1.cookieValue ?? '';
    const fail1Cb = callbackPathFromUrl(await authorizeAtIdp(fail1Start.headers.get('location') ?? ''));
    expect((await fail1.get(door, fail1Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(1);

    clock = 5 * 60_000;
    const fail2 = new BrowserSession();
    const fail2Start = await fail2.get(door, '/sign-in');
    const fail2Cb = callbackPathFromUrl(await authorizeAtIdp(fail2Start.headers.get('location') ?? ''));
    expect((await fail2.get(door, fail2Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(2);

    clock = 15 * 60_000;
    idp.clearMisbehavior();
    idp.enqueueAccount({ sub: 'sub-recovery', email: 'recovery@example.com', emailVerified: true });
    const honest = new BrowserSession();
    const honestStart = await honest.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
    const honestCb = callbackPathFromUrl(await authorizeAtIdp(honestStart.headers.get('location') ?? ''));
    expect((await honest.get(door, honestCb)).status).toBe(302);
    expect(idp.counts.token).toBe(3);
    expect(sealed).toHaveLength(1);

    clock = 14 * 60_000;
    idp.setMisbehavior({ tokenStatus: 500 });
    const fail3 = new BrowserSession();
    const fail3Start = await fail3.get(door, '/sign-in');
    const fail3Cb = callbackPathFromUrl(await authorizeAtIdp(fail3Start.headers.get('location') ?? ''));
    expect((await fail3.get(door, fail3Cb)).status).toBe(400);
    expect(idp.counts.token).toBe(4);

    const replayFail1 = await door.handle(
      new Request(`${origin}${fail1Cb}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${fail1Cookie}` },
      }),
    );
    expect(replayFail1.status).toBe(400);
    expect(idp.counts.token).toBe(4);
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

    await vi.waitFor(() => expect(readyCalls).toEqual([firstHome]), { timeout: 5_000 });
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

  describe('delete my home', () => {
    function makeDeleteDoor(
      directory: Directory,
      seal: Sealer,
      remove?: (home: string, account: Account) => Promise<boolean>,
      cookieKey?: Uint8Array,
    ) {
      return createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        ...(remove !== undefined ? { remove } : {}),
        ...(cookieKey !== undefined ? { cookieKey } : {}),
        now: () => clock,
        allowLoopbackHttp: true,
      });
    }

    function extractCsrfFromHtml(html: string): string {
      const match =
        /<input\b[^>]*\bname="csrf"[^>]*\bvalue="([^"]*)"/i.exec(html) ??
        /<input\b[^>]*\bvalue="([^"]*)"[^>]*\bname="csrf"/i.exec(html);
      expect(match?.[1]).toBeTruthy();
      return match?.[1] ?? '';
    }

    async function postDeleteConfirm(
      door: FrontDoor,
      browser: BrowserSession,
      body: string | Uint8Array,
      overrides: {
        readonly originHeader?: string | null;
        readonly secFetchSite?: string | null;
        readonly contentType?: string | null;
        readonly cookieHeader?: string | null;
      } = {},
    ): Promise<Response> {
      const headers = new Headers();
      if (overrides.originHeader !== null) {
        headers.set('origin', overrides.originHeader ?? origin);
      }
      if (overrides.secFetchSite !== undefined) {
        if (overrides.secFetchSite !== null) {
          headers.set('sec-fetch-site', overrides.secFetchSite);
        }
      } else {
        headers.set('sec-fetch-site', 'same-origin');
      }
      if (overrides.contentType !== null) {
        headers.set('content-type', overrides.contentType ?? 'application/x-www-form-urlencoded');
      }
      if (overrides.cookieHeader !== undefined) {
        if (overrides.cookieHeader !== null) {
          headers.set('cookie', overrides.cookieHeader);
        }
      } else if (browser.cookieValue !== undefined) {
        headers.set('cookie', `__Host-fd-door=${browser.cookieValue}`);
      }
      const payload = typeof body === 'string' ? body : Buffer.from(body);
      const response = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          method: 'POST',
          headers,
          body: payload,
        }),
      );
      browser.recordResponse(response);
      return response;
    }

    function expectDeleteFormHeaders(headers: Headers): void {
      for (const [name, expected] of Object.entries(requiredSecurityHeaders)) {
        expect(headers.get(name)).toBe(name === 'referrer-policy' ? 'same-origin' : expected);
      }
      const csp = headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("style-src 'unsafe-inline'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain('script-src');
      expect(csp).not.toContain("'unsafe-eval'");
    }

    async function obtainDeletePermit(
      door: FrontDoor,
      browser = new BrowserSession(),
    ): Promise<{
      readonly browser: BrowserSession;
      readonly permitCookie: string;
      readonly csrf: string;
      readonly html: string;
    }> {
      const start = await browser.get(door, '/delete/sign-in');
      expect(start.status).toBe(302);
      const authorizeUrl = start.headers.get('location') ?? '';
      expect(new URL(authorizeUrl).searchParams.get('prompt')).toBe('select_account');
      const cbUrl = await authorizeAtIdp(authorizeUrl);
      const cbRes = await browser.get(door, callbackPathFromUrl(cbUrl));
      expect(cbRes.status).toBe(303);
      expect(cbRes.headers.get('location')).toBe('/delete/confirm');
      const permitCookie = browser.cookieValue ?? '';
      expect(permitCookie.length).toBeGreaterThan(20);

      const confirmGet = await browser.get(door, '/delete/confirm');
      expect(confirmGet.status).toBe(200);
      expectDeleteFormHeaders(confirmGet.headers);
      const html = await confirmGet.text();
      const csrf = extractCsrfFromHtml(html);
      return { browser, permitCookie, csrf, html };
    }

    it('answers 404 on every delete path when remove is omitted', async () => {
      const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal);

      for (const req of [
        new Request(`${origin}/delete`),
        new Request(`${origin}/delete/sign-in`),
        new Request(`${origin}/delete/confirm`),
        new Request(`${origin}/delete/confirm`, {
          method: 'POST',
          headers: {
            origin,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: 'name=k7m2q9xw4d&csrf=abc',
        }),
      ]) {
        const res = await door.handle(req);
        expect(res.status).toBe(404);
        expectSecurityHeaders(res.headers);
      }
    });

    it('completes the delete flow with prompt=select_account, calls remove once with the right home and account, clears the cookie, and enforces methods and headers', async () => {
      const plannedHome = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [plannedHome] });
      directory.invite('someone@example.com', clock);
      const admitted = directory.admit(
        { issuer: idp.issuer, subject: 'subject-1', email: 'someone@example.com' },
        clock,
      );
      expect(admitted).toBeDefined();
      directory.admitCalls.length = 0;

      const removeCalls: Array<{ readonly home: string; readonly account: Account }> = [];
      const { seal, sealed } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async (home, account) => {
        removeCalls.push({ home, account });
        return true;
      });

      const browser = new BrowserSession();
      const landing = await door.handle(
        new Request(`${origin}/delete`, {
          headers: { cookie: '__Host-fd-door=ignored-cookie-value' },
        }),
      );
      expect(landing.status).toBe(200);
      expectSecurityHeaders(landing.headers);
      expect(landing.headers.get('content-security-policy')).toContain("form-action 'none'");
      expect(landing.headers.get('set-cookie')).toBeNull();
      const landingHtml = await landing.text();
      expect(landingHtml).toMatch(/settings/i);
      expect(landingHtml).toMatch(/key/i);
      expect(landingHtml).toMatch(/account/i);
      expect(landingHtml).toMatch(/never/i);
      expect(landingHtml).toMatch(/undone/i);
      const landingLinks = [...landingHtml.matchAll(/<a\s+href="([^"]+)">([^<]+)<\/a>/g)];
      expect(landingLinks).toEqual([expect.arrayContaining(['/delete/sign-in', 'Sign in to continue'])]);

      const queryRejected = await door.handle(new Request(`${origin}/delete/sign-in?extra=1`));
      expect(queryRejected.status).toBe(400);
      expectSecurityHeaders(queryRejected.headers);
      expect(queryRejected.headers.get('set-cookie')).toBeNull();

      const homeParamRejected = await door.handle(
        new Request(`${origin}/delete/sign-in?home=${plannedHome}&bind=${sampleBind}`),
      );
      expect(homeParamRejected.status).toBe(400);
      expect(homeParamRejected.headers.get('set-cookie')).toBeNull();

      for (const [path, method, allow] of [
        ['/delete', 'POST', 'GET'],
        ['/delete/sign-in', 'POST', 'GET'],
        ['/delete/confirm', 'PUT', 'GET, POST'],
        ['/delete/confirm', 'DELETE', 'GET, POST'],
      ] as const) {
        const res = await door.handle(new Request(`${origin}${path}`, { method }));
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe(allow);
        expectSecurityHeaders(res.headers);
      }

      const withoutPermitGet = await door.handle(new Request(`${origin}/delete/confirm`));
      expect(withoutPermitGet.status).toBe(303);
      expect(withoutPermitGet.headers.get('location')).toBe('/delete');
      expectSecurityHeaders(withoutPermitGet.headers);

      const start = await browser.get(door, '/delete/sign-in');
      expect(start.status).toBe(302);
      expectSecurityHeaders(start.headers);
      const signInCookieValue = browser.cookieValue ?? '';
      const authorizeUrl = start.headers.get('location') ?? '';
      expect(new URL(authorizeUrl).searchParams.get('prompt')).toBe('select_account');
      const cbLocation = await authorizeAtIdp(authorizeUrl);
      expect(idp.authorizeRequests.at(-1)?.prompt).toBe('select_account');

      const cbRes = await browser.get(door, callbackPathFromUrl(cbLocation));
      expect(cbRes.status).toBe(303);
      expect(cbRes.headers.get('location')).toBe('/delete/confirm');
      expectSecurityHeaders(cbRes.headers);
      const permitSetCookie = cbRes.headers.get('set-cookie') ?? '';
      expect(
        permitSetCookie
          .split(';')
          .map((part) => part.trim())
          .slice(1),
      ).toEqual(['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=300']);
      const permitCookieValue = browser.cookieValue ?? '';
      expect(permitCookieValue).not.toBe(signInCookieValue);
      expect(directory.admitCalls).toEqual([]);
      expect(sealed).toEqual([]);

      const confirmGet = await browser.get(door, '/delete/confirm');
      expect(confirmGet.status).toBe(200);
      expectDeleteFormHeaders(confirmGet.headers);
      const formHtml = await confirmGet.text();
      expect(formHtml).toContain(`${plannedHome}.${domain}`);
      expect(formHtml).toContain('method="post"');
      expect(formHtml).toContain('action="/delete/confirm"');
      expect(formHtml).toContain('Delete my home for good');
      const csrf = extractCsrfFromHtml(formHtml);
      const strippedForm = formHtml.replace(/<input\b[^>]*\btype="hidden"[^>]*>/gi, '');
      expect(strippedForm).not.toContain(csrf);

      const postBody = new URLSearchParams({ name: plannedHome, csrf }).toString();
      const postRes = await postDeleteConfirm(door, browser, postBody);
      expect(postRes.status).toBe(200);
      expectSecurityHeaders(postRes.headers);
      expect(browser.cookieValue).toBeUndefined();
      expect(postRes.headers.get('set-cookie')).toBe(
        '__Host-fd-door=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
      );
      const deletedHtml = await postRes.text();
      expect(deletedHtml).toContain('Your home is deleted');
      expect(deletedHtml).not.toContain(csrf);
      expect(deletedHtml).not.toContain(permitCookieValue);
      expect(removeCalls).toEqual([{ home: plannedHome, account: admitted!.account }]);
      expect(directory.admitCalls).toEqual([]);
      expect(sealed).toEqual([]);

      const running = await serveFrontDoor(door, 0);
      try {
        const httpDeleteRes = await rawHttpGet({
          port: running.port,
          path: '/delete',
          hostHeader: 'app.example.com',
        });
        expect(httpDeleteRes.status).toBe(200);
        expect(httpDeleteRes.body).toContain('Sign in to continue');

        const livePermit = await obtainDeletePermit(door);
        const formPayload = new URLSearchParams({
          name: plannedHome,
          csrf: livePermit.csrf,
        }).toString();
        const rawPostReq = [
          'POST /delete/confirm HTTP/1.1',
          'Host: app.example.com',
          `Origin: ${origin}`,
          'Sec-Fetch-Site: same-origin',
          'Content-Type: application/x-www-form-urlencoded',
          `Cookie: __Host-fd-door=${livePermit.permitCookie}`,
          `Content-Length: ${Buffer.byteLength(formPayload, 'utf8')}`,
          'Connection: close',
          '',
          formPayload,
        ].join('\r\n');
        const rawPostRes = (await sendRawRequest(running.port, rawPostReq)).toString('utf8');
        expect(rawPostRes.startsWith('HTTP/1.1 200 ')).toBe(true);
        expect(rawPostRes).toContain('Your home is deleted');
        expect(removeCalls).toHaveLength(2);
      } finally {
        await running.close();
      }
    });

    it('refuses delete sign-in with 403 when the person has no account or no home without admitting, creating, or consuming an invitation', async () => {
      const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
      directory.invite('someone@example.com', clock);
      const removeCalls: string[] = [];
      const { seal, sealed } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async (home) => {
        removeCalls.push(home);
        return true;
      });

      const browser = new BrowserSession();
      const start = await browser.get(door, '/delete/sign-in');
      const cbUrl = await authorizeAtIdp(start.headers.get('location') ?? '');
      const finish = await browser.get(door, callbackPathFromUrl(cbUrl));

      expect(finish.status).toBe(403);
      expectSecurityHeaders(finish.headers);
      expect(browser.cookieValue).toBeUndefined();
      expect(await finish.text()).toContain('There is no home for this account');
      expect(directory.admitCalls).toEqual([]);
      expect(directory.account(idp.issuer, 'subject-1')).toBeUndefined();
      expect(directory.homes()).toEqual([]);
      expect(directory.invitations()).toEqual(['someone@example.com']);
      expect(sealed).toEqual([]);
      expect(removeCalls).toEqual([]);

      const homelessDirectory: Directory = {
        invite: () => false,
        uninvite: () => false,
        invitations: () => [],
        admit: () => {
          throw new Error('admit must not be called');
        },
        account: (iss, sub) => ({
          id: 7,
          issuer: iss,
          subject: sub,
          email: 'someone@example.com',
          createdAt: clock,
          lastUsedAt: clock,
        }),
        homeOf: () => undefined,
        membersOf: () => [],
        homes: () => [],
        home: () => undefined,
        retired: () => false,
        retiredHome: () => undefined,
        unreleasedRetiredHomes: () => [],
        releaseRetiredUid: () => false,
        removeHome: () => false,
        close: () => undefined,
      };
      const homelessDoor = makeDeleteDoor(homelessDirectory, seal, async () => true);
      const browser2 = new BrowserSession();
      const start2 = await browser2.get(homelessDoor, '/delete/sign-in');
      const cbUrl2 = await authorizeAtIdp(start2.headers.get('location') ?? '');
      const finish2 = await browser2.get(homelessDoor, callbackPathFromUrl(cbUrl2));
      expect(finish2.status).toBe(403);
      expect(browser2.cookieValue).toBeUndefined();
      expect(await finish2.text()).toContain('There is no home for this account');
    });

    it('accepts a permit of 299,999 ms age, refuses one of 300,000 ms age, and refuses a permit from the future', async () => {
      const homeOne = fixtureHomes.first;
      const homeTwo = fixtureHomes.second;
      const homeThree = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo, homeThree] });
      directory.invite('one@example.com', clock);
      directory.invite('two@example.com', clock);
      directory.invite('three@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-1', email: 'one@example.com' }, clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-2', email: 'two@example.com' }, clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-3', email: 'three@example.com' }, clock);

      const removed: string[] = [];
      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async (home) => {
        removed.push(home);
        return true;
      });

      idp.setAccount({ sub: 'sub-1', email: 'one@example.com', emailVerified: true });
      const issuedAt1 = clock;
      const permit1 = await obtainDeletePermit(door);
      clock = issuedAt1 + 299_999;
      const getAt299999 = await permit1.browser.get(door, '/delete/confirm');
      expect(getAt299999.status).toBe(200);
      const postAt299999 = await postDeleteConfirm(
        door,
        permit1.browser,
        new URLSearchParams({ name: homeOne, csrf: permit1.csrf }).toString(),
      );
      expect(postAt299999.status).toBe(200);
      expect(removed).toEqual([homeOne]);

      idp.setAccount({ sub: 'sub-2', email: 'two@example.com', emailVerified: true });
      const issuedAt2 = clock;
      const permit2 = await obtainDeletePermit(door);
      clock = issuedAt2 + 300_000;
      const getAt300000 = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          headers: { cookie: `__Host-fd-door=${permit2.permitCookie}` },
        }),
      );
      expect(getAt300000.status).toBe(303);
      expect(getAt300000.headers.get('location')).toBe('/delete');
      const postAt300000 = await postDeleteConfirm(
        door,
        permit2.browser,
        new URLSearchParams({ name: homeTwo, csrf: permit2.csrf }).toString(),
        { cookieHeader: `__Host-fd-door=${permit2.permitCookie}` },
      );
      expect(postAt300000.status).toBe(400);
      expect(removed).toEqual([homeOne]);

      idp.setAccount({ sub: 'sub-3', email: 'three@example.com', emailVerified: true });
      const issuedAt3 = clock;
      const permit3 = await obtainDeletePermit(door);
      clock = issuedAt3 - 1;
      const getFuture = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          headers: { cookie: `__Host-fd-door=${permit3.permitCookie}` },
        }),
      );
      expect(getFuture.status).toBe(303);
      expect(getFuture.headers.get('location')).toBe('/delete');
      const postFuture = await postDeleteConfirm(
        door,
        permit3.browser,
        new URLSearchParams({ name: homeThree, csrf: permit3.csrf }).toString(),
        { cookieHeader: `__Host-fd-door=${permit3.permitCookie}` },
      );
      expect(postFuture.status).toBe(400);
      expect(removed).toEqual([homeOne]);
    });

    it('refuses each invalid POST /delete/confirm request on its own without calling remove, including replay after true or false', async () => {
      const homeName = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [homeName, fixtureHomes.second] });
      directory.invite('someone@example.com', clock);
      directory.invite('second@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: 'subject-1', email: 'someone@example.com' }, clock);
      directory.admit({ issuer: idp.issuer, subject: 'subject-2', email: 'second@example.com' }, clock);

      const keyA = Buffer.alloc(32, 0x21);
      const keyB = Buffer.alloc(32, 0x22);
      let removeOutcome: boolean | 'throw' = true;
      let removeCalls = 0;
      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(
        directory,
        seal,
        async () => {
          removeCalls += 1;
          if (removeOutcome === 'throw') {
            throw new Error('simulated remove failure');
          }
          return removeOutcome;
        },
        keyA,
      );
      const otherDoor = makeDeleteDoor(directory, seal, async () => true, keyB);

      idp.setAccount({ sub: 'subject-1', email: 'someone@example.com', emailVerified: true });
      const { browser, permitCookie, csrf } = await obtainDeletePermit(door);
      const otherPermit = await obtainDeletePermit(otherDoor);

      const signInBrowser = new BrowserSession();
      await signInBrowser.get(door, `/sign-in?home=${homeName}&bind=${sampleBind}`);
      const signInCookie = signInBrowser.cookieValue ?? '';

      const deleteSignInBrowser = new BrowserSession();
      await deleteSignInBrowser.get(door, '/delete/sign-in');
      const deleteSignInCookie = deleteSignInBrowser.cookieValue ?? '';

      const validBody = new URLSearchParams({ name: homeName, csrf }).toString();

      const noCookieRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        cookieHeader: null,
      });
      expect(noCookieRes.status).toBe(400);

      const twoCookiesRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        cookieHeader: `__Host-fd-door=${permitCookie}; __Host-fd-door=${permitCookie}`,
      });
      expect(twoCookiesRes.status).toBe(400);

      const signInCookieRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        cookieHeader: `__Host-fd-door=${signInCookie}`,
      });
      expect(signInCookieRes.status).toBe(400);

      const deleteSignInCookieRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        cookieHeader: `__Host-fd-door=${deleteSignInCookie}`,
      });
      expect(deleteSignInCookieRes.status).toBe(400);

      const otherDoorPermitRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        new URLSearchParams({ name: homeName, csrf: otherPermit.csrf }).toString(),
        { cookieHeader: `__Host-fd-door=${otherPermit.permitCookie}` },
      );
      expect(otherDoorPermitRes.status).toBe(400);

      const wrongCsrfRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        new URLSearchParams({ name: homeName, csrf: 'x'.repeat(csrf.length) }).toString(),
        { cookieHeader: `__Host-fd-door=${permitCookie}` },
      );
      expect(wrongCsrfRes.status).toBe(400);

      const missingOriginRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        originHeader: null,
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(missingOriginRes.status).toBe(400);

      const otherOriginRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        originHeader: `https://${homeName}.${domain}`,
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(otherOriginRes.status).toBe(400);

      const crossSiteRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        secFetchSite: 'cross-site',
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(crossSiteRes.status).toBe(400);

      const wrongContentTypeRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        contentType: 'application/json',
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(wrongContentTypeRes.status).toBe(400);

      const missingContentTypeRes = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        contentType: null,
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(missingContentTypeRes.status).toBe(400);

      const oversizePrefix = 'name=';
      const oversizeSuffix = `${homeName}&csrf=${encodeURIComponent(csrf)}`;
      const paddingLen = 1025 - Buffer.byteLength(`${oversizePrefix}${oversizeSuffix}`, 'utf8');
      const oversizeBody = `${oversizePrefix}${'+'.repeat(paddingLen)}${oversizeSuffix}`;
      expect(Buffer.byteLength(oversizeBody, 'utf8')).toBe(1025);
      const oversizeRes = await postDeleteConfirm(door, new BrowserSession(), oversizeBody, {
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(oversizeRes.status).toBe(400);
      const oversizeHtml = await oversizeRes.text();
      expect(oversizeHtml).toContain('That did not work. Start again.');
      expect(oversizeHtml).not.toContain('That is not the name of your home');

      const oversizeDeclaredRes = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          method: 'POST',
          headers: {
            origin,
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': '1025',
            cookie: `__Host-fd-door=${permitCookie}`,
          },
          body: oversizeBody,
        }),
      );
      expect(oversizeDeclaredRes.status).toBe(400);
      expect(await oversizeDeclaredRes.text()).toContain('That did not work. Start again.');

      const dupNameRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        `name=${homeName}&name=${homeName}&csrf=${encodeURIComponent(csrf)}`,
        { cookieHeader: `__Host-fd-door=${permitCookie}` },
      );
      expect(dupNameRes.status).toBe(400);

      const dupCsrfRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        `name=${homeName}&csrf=${encodeURIComponent(csrf)}&csrf=${encodeURIComponent(csrf)}`,
        { cookieHeader: `__Host-fd-door=${permitCookie}` },
      );
      expect(dupCsrfRes.status).toBe(400);

      const extraFieldRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        `name=${homeName}&csrf=${encodeURIComponent(csrf)}&extra=1`,
        { cookieHeader: `__Host-fd-door=${permitCookie}` },
      );
      expect(extraFieldRes.status).toBe(400);

      for (let wrongTry = 1; wrongTry <= 5; wrongTry += 1) {
        const wrongAfterOversize = await postDeleteConfirm(
          door,
          browser,
          new URLSearchParams({ name: `wrong-after-${wrongTry}`, csrf }).toString(),
        );
        expect(wrongAfterOversize.status).toBe(400);
        expect(await wrongAfterOversize.text()).toContain('That is not the name of your home');
      }

      expect(removeCalls).toBe(0);

      const okRes = await postDeleteConfirm(door, browser, validBody);
      expect(okRes.status).toBe(200);
      expect(removeCalls).toBe(1);

      const replayAfterSuccess = await postDeleteConfirm(door, new BrowserSession(), validBody, {
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(replayAfterSuccess.status).toBe(400);
      expect(removeCalls).toBe(1);

      idp.setAccount({ sub: 'subject-2', email: 'second@example.com', emailVerified: true });
      removeOutcome = false;
      const secondPermit = await obtainDeletePermit(door);
      const secondBody = new URLSearchParams({
        name: fixtureHomes.second,
        csrf: secondPermit.csrf,
      }).toString();
      const falseRes = await postDeleteConfirm(door, secondPermit.browser, secondBody);
      expect(falseRes.status).toBe(503);
      expectSecurityHeaders(falseRes.headers);
      expect(secondPermit.browser.cookieValue).toBeUndefined();
      expect(await falseRes.text()).toContain('Your home could not be deleted. Try again');
      expect(removeCalls).toBe(2);

      removeOutcome = true;
      const replayAfterFalse = await postDeleteConfirm(door, new BrowserSession(), secondBody, {
        cookieHeader: `__Host-fd-door=${secondPermit.permitCookie}`,
      });
      expect(replayAfterFalse.status).toBe(400);
      expect(removeCalls).toBe(2);

      removeOutcome = 'throw';
      const thirdPermit = await obtainDeletePermit(door);
      const thirdBody = new URLSearchParams({
        name: fixtureHomes.second,
        csrf: thirdPermit.csrf,
      }).toString();
      const throwRes = await postDeleteConfirm(door, thirdPermit.browser, thirdBody);
      expect(throwRes.status).toBe(503);
      expect(thirdPermit.browser.cookieValue).toBeUndefined();
      expect(await throwRes.text()).toContain('Your home could not be deleted. Try again');
      expect(removeCalls).toBe(3);

      const fourthPermit = await obtainDeletePermit(door);
      directory.removeHome(fixtureHomes.second, clock);
      const afterGoneRes = await postDeleteConfirm(
        door,
        new BrowserSession(),
        new URLSearchParams({ name: fixtureHomes.second, csrf: fourthPermit.csrf }).toString(),
        { cookieHeader: `__Host-fd-door=${fourthPermit.permitCookie}` },
      );
      expect(afterGoneRes.status).toBe(400);
      expect(removeCalls).toBe(3);
    });

    it('shows the form again on up to five wrong names, uses the permit up on the sixth, and accepts outer spaces/tabs, capitals, and the full address', async () => {
      const homeOne = fixtureHomes.first;
      const homeTwo = fixtureHomes.second;
      const homeThree = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [homeOne, homeTwo, homeThree] });
      directory.invite('one@example.com', clock);
      directory.invite('two@example.com', clock);
      directory.invite('three@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-1', email: 'one@example.com' }, clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-2', email: 'two@example.com' }, clock);
      directory.admit({ issuer: idp.issuer, subject: 'sub-3', email: 'three@example.com' }, clock);

      const removed: string[] = [];
      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async (home) => {
        removed.push(home);
        return true;
      });

      idp.setAccount({ sub: 'sub-1', email: 'one@example.com', emailVerified: true });
      const permit1 = await obtainDeletePermit(door);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const wrongRes = await postDeleteConfirm(
          door,
          permit1.browser,
          new URLSearchParams({ name: `wrong-${attempt}`, csrf: permit1.csrf }).toString(),
        );
        expect(wrongRes.status).toBe(400);
        expectDeleteFormHeaders(wrongRes.headers);
        expect(permit1.browser.cookieValue).toBe(permit1.permitCookie);
        const wrongHtml = await wrongRes.text();
        expect(wrongHtml).toContain('That is not the name of your home');
        expect(extractCsrfFromHtml(wrongHtml)).toBe(permit1.csrf);
      }
      expect(removed).toEqual([]);

      const acceptedCapsSpaces = await postDeleteConfirm(
        door,
        permit1.browser,
        new URLSearchParams({ name: ` \t${homeOne.toUpperCase()}\t `, csrf: permit1.csrf }).toString(),
      );
      expect(acceptedCapsSpaces.status).toBe(200);
      expect(removed).toEqual([homeOne]);

      idp.setAccount({ sub: 'sub-2', email: 'two@example.com', emailVerified: true });
      const permit2 = await obtainDeletePermit(door);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const wrongRes = await postDeleteConfirm(
          door,
          permit2.browser,
          new URLSearchParams({ name: `bad-${attempt}`, csrf: permit2.csrf }).toString(),
        );
        expect(wrongRes.status).toBe(400);
        expect(await wrongRes.text()).toContain('That is not the name of your home');
      }
      const sixthWrong = await postDeleteConfirm(
        door,
        permit2.browser,
        new URLSearchParams({ name: 'bad-6', csrf: permit2.csrf }).toString(),
      );
      expect(sixthWrong.status).toBe(400);
      expect(permit2.browser.cookieValue).toBeUndefined();

      const seventhWithRightName = await postDeleteConfirm(
        door,
        new BrowserSession(),
        new URLSearchParams({ name: homeTwo, csrf: permit2.csrf }).toString(),
        { cookieHeader: `__Host-fd-door=${permit2.permitCookie}` },
      );
      expect(seventhWithRightName.status).toBe(400);
      expect(removed).toEqual([homeOne]);

      const getAfterSixth = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          headers: { cookie: `__Host-fd-door=${permit2.permitCookie}` },
        }),
      );
      expect(getAfterSixth.status).toBe(303);
      expect(getAfterSixth.headers.get('location')).toBe('/delete');

      idp.setAccount({ sub: 'sub-3', email: 'three@example.com', emailVerified: true });
      const permit3 = await obtainDeletePermit(door);
      const acceptedFullAddress = await postDeleteConfirm(
        door,
        permit3.browser,
        new URLSearchParams({
          name: `\t ${homeThree.toUpperCase()}.${domain.toUpperCase()} `,
          csrf: permit3.csrf,
        }).toString(),
      );
      expect(acceptedFullAddress.status).toBe(200);
      expect(removed).toEqual([homeOne, homeThree]);
    });

    it('calls remove once when two POSTs arrive with the same permit at once', async () => {
      const homeName = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [homeName] });
      directory.invite('someone@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: 'subject-1', email: 'someone@example.com' }, clock);

      let removeCalls = 0;
      let notifyRemoveEntered!: () => void;
      const removeEntered = new Promise<void>((resolve) => {
        notifyRemoveEntered = resolve;
      });
      let releaseRemove!: (ok: boolean) => void;
      const removeGate = new Promise<boolean>((resolve) => {
        releaseRemove = resolve;
      });

      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async () => {
        removeCalls += 1;
        if (removeCalls === 1) {
          notifyRemoveEntered();
          return await removeGate;
        }
        return true;
      });

      const { permitCookie, csrf } = await obtainDeletePermit(door);
      const body = new URLSearchParams({ name: homeName, csrf }).toString();

      const firstPost = postDeleteConfirm(door, new BrowserSession(), body, {
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      await removeEntered;
      expect(removeCalls).toBe(1);

      const secondPost = await postDeleteConfirm(door, new BrowserSession(), body, {
        cookieHeader: `__Host-fd-door=${permitCookie}`,
      });
      expect(secondPost.status).toBe(400);
      expect(removeCalls).toBe(1);

      releaseRemove(true);
      const firstRes = await firstPost;
      expect(firstRes.status).toBe(200);
      expect(removeCalls).toBe(1);
    });

    it('accepts a legacy sign-in cookie without purpose, rejects unknown purposes, and never makes a permit on a normal sign-in callback', async () => {
      const homeName = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [homeName] });
      directory.invite('someone@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: 'subject-1', email: 'someone@example.com' }, clock);

      const cookieKey = Buffer.alloc(32, 0x61);
      const { seal, sealed } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async () => true, cookieKey);

      const legacyState = 'l'.repeat(43);
      const legacyNonce = 'm'.repeat(43);
      const legacyVerifier = 'n'.repeat(43);
      const legacyChallenge = createHash('sha256').update(legacyVerifier, 'ascii').digest('base64url');
      const authUrl = new URL(`${idp.issuer}/authorize`);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', idp.clientId);
      authUrl.searchParams.set('redirect_uri', `${origin}/callback`);
      authUrl.searchParams.set('scope', 'openid email');
      authUrl.searchParams.set('state', legacyState);
      authUrl.searchParams.set('nonce', legacyNonce);
      authUrl.searchParams.set('code_challenge', legacyChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      const legacyCookie = sealDoorCookieForTest(
        {
          v: 1,
          state: legacyState,
          nonce: legacyNonce,
          verifier: legacyVerifier,
          home: homeName,
          bind: sampleBind,
          at: clock,
        },
        cookieKey,
      );
      const legacyCb = callbackPathFromUrl(await authorizeAtIdp(authUrl.toString()));
      const legacyFinish = await door.handle(
        new Request(`${origin}${legacyCb}`, {
          headers: { cookie: `__Host-fd-door=${legacyCookie}` },
        }),
      );
      expect(legacyFinish.status).toBe(302);
      expect(legacyFinish.headers.get('location')).toContain(`https://${homeName}.${domain}/auth/ticket?t=`);
      expect(sealed).toHaveLength(1);

      const explicitState = 'e'.repeat(43);
      const explicitAuthUrl = new URL(authUrl.toString());
      explicitAuthUrl.searchParams.set('state', explicitState);
      const explicitSignInCookie = sealDoorCookieForTest(
        {
          v: 1,
          purpose: 'sign-in',
          state: explicitState,
          nonce: legacyNonce,
          verifier: legacyVerifier,
          home: homeName,
          bind: sampleBind,
          at: clock,
        },
        cookieKey,
      );
      const explicitCb = callbackPathFromUrl(await authorizeAtIdp(explicitAuthUrl.toString()));
      const explicitFinish = await door.handle(
        new Request(`${origin}${explicitCb}`, {
          headers: { cookie: `__Host-fd-door=${explicitSignInCookie}` },
        }),
      );
      expect(explicitFinish.status).toBe(302);
      expect(sealed).toHaveLength(2);

      for (const badCookiePayload of [
        {
          v: 1,
          purpose: 'other',
          state: 'a'.repeat(43),
          nonce: legacyNonce,
          verifier: legacyVerifier,
          at: clock,
        },
        {
          v: 1,
          purpose: 'delete',
          state: 'b'.repeat(43),
          nonce: legacyNonce,
          verifier: legacyVerifier,
          home: homeName,
          bind: sampleBind,
          at: clock,
        },
      ]) {
        const forged = sealDoorCookieForTest(badCookiePayload, cookieKey);
        const res = await door.handle(
          new Request(`${origin}/callback?state=${badCookiePayload.state}&code=abc`, {
            headers: { cookie: `__Host-fd-door=${forged}` },
          }),
        );
        expect(res.status).toBe(400);
      }

      const normalBrowser = new BrowserSession();
      const normalStart = await normalBrowser.get(door, '/sign-in');
      expect(new URL(normalStart.headers.get('location') ?? '').searchParams.get('prompt')).toBeNull();
      const normalSignInCookie = normalBrowser.cookieValue ?? '';
      const normalCb = callbackPathFromUrl(await authorizeAtIdp(normalStart.headers.get('location') ?? ''));
      const normalFinish = await normalBrowser.get(door, normalCb);
      expect(normalFinish.status).toBe(302);
      expect(normalFinish.headers.get('location')).toBe(`https://${homeName}.${domain}/`);
      expect(normalBrowser.cookieValue).toBeUndefined();

      const confirmWithNormalCookie = await door.handle(
        new Request(`${origin}/delete/confirm`, {
          headers: { cookie: `__Host-fd-door=${normalSignInCookie}` },
        }),
      );
      expect(confirmWithNormalCookie.status).toBe(303);
      expect(confirmWithNormalCookie.headers.get('location')).toBe('/delete');
    });

    it('aborts held delete discovery, token, and JWKS requests on stop, and answers 503 on every delete route after stop without calling directory or remove', async () => {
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
          let removeCalls = 0;
          const { seal, sealed } = makeTestSealer();
          const door = makeDeleteDoor(directory, seal, async () => {
            removeCalls += 1;
            return true;
          });
          const accountSpy = vi.spyOn(directory, 'account');
          const homeOfSpy = vi.spyOn(directory, 'homeOf');
          const browser = new BrowserSession();

          const heldDiscPromise = idp.holdNextDiscovery();
          let handlerEnded = false;
          const deleteSignInPromise = browser.get(door, '/delete/sign-in').finally(() => {
            handlerEnded = true;
          });
          const heldDisc = await heldDiscPromise;
          expect(handlerEnded).toBe(false);
          expect(activeHostTimeouts.size).toBe(1);

          await door.stop().then(() => {
            expect(handlerEnded).toBe(true);
          });
          const res = await deleteSignInPromise;
          expect(res.status).toBe(503);
          await heldDisc.aborted;
          heldDisc.release();
          await heldDisc.settled;
          expect(accountSpy).not.toHaveBeenCalled();
          expect(homeOfSpy).not.toHaveBeenCalled();
          expect(directory.admitCalls).toEqual([]);
          expect(removeCalls).toBe(0);
          expect(sealed).toEqual([]);
          expect([...activeHostTimeouts.values()]).toEqual([]);
        }

        {
          const directory = new MemoryDirectory({ homeNames: [fixtureHomes.first] });
          directory.invite('alice@example.test', clock);
          directory.admit(
            { issuer: idp.issuer, subject: 'sub-del-token', email: 'alice@example.test' },
            clock,
          );
          directory.admitCalls.length = 0;
          let removeCalls = 0;
          const { seal, sealed } = makeTestSealer();
          const door = makeDeleteDoor(directory, seal, async () => {
            removeCalls += 1;
            return true;
          });
          const accountSpy = vi.spyOn(directory, 'account');
          const homeOfSpy = vi.spyOn(directory, 'homeOf');
          const browser = new BrowserSession();

          idp.setAccount({ sub: 'sub-del-token', email: 'alice@example.test', emailVerified: true });
          const start = await browser.get(door, '/delete/sign-in');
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
          const cbRes = await cbPromise;
          expect(cbRes.status).toBe(503);
          await heldToken.aborted;
          heldToken.release();
          await heldToken.settled;

          await fetch(`${idp.issuer}/_flush`);
          expect(idp.counts.jwks).toBe(jwksBefore);
          expect(accountSpy).not.toHaveBeenCalled();
          expect(homeOfSpy).not.toHaveBeenCalled();
          expect(directory.admitCalls).toEqual([]);
          expect(removeCalls).toBe(0);
          expect(sealed).toEqual([]);
          expect([...activeHostTimeouts.values()]).toEqual([]);
        }

        {
          const directory = new MemoryDirectory({ homeNames: [fixtureHomes.second] });
          directory.invite('bob@example.test', clock);
          directory.admit({ issuer: idp.issuer, subject: 'sub-del-jwks', email: 'bob@example.test' }, clock);
          directory.admitCalls.length = 0;
          let removeCalls = 0;
          const { seal, sealed } = makeTestSealer();
          const door = makeDeleteDoor(directory, seal, async () => {
            removeCalls += 1;
            return true;
          });
          const accountSpy = vi.spyOn(directory, 'account');
          const homeOfSpy = vi.spyOn(directory, 'homeOf');
          const browser = new BrowserSession();

          idp.setAccount({ sub: 'sub-del-jwks', email: 'bob@example.test', emailVerified: true });
          const start = await browser.get(door, '/delete/sign-in');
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
          const cbRes = await cbPromise;
          expect(cbRes.status).toBe(503);
          await heldJwks.aborted;
          heldJwks.release();
          await heldJwks.settled;

          await fetch(`${idp.issuer}/_flush`);
          expect(accountSpy).not.toHaveBeenCalled();
          expect(homeOfSpy).not.toHaveBeenCalled();
          expect(directory.admitCalls).toEqual([]);
          expect(removeCalls).toBe(0);
          expect(sealed).toEqual([]);
          expect([...activeHostTimeouts.values()]).toEqual([]);
        }

        {
          const homeName = fixtureHomes.primary;
          const directory = new MemoryDirectory({ homeNames: [homeName] });
          directory.invite('carol@example.test', clock);
          directory.admit(
            { issuer: idp.issuer, subject: 'sub-del-after', email: 'carol@example.test' },
            clock,
          );
          directory.admitCalls.length = 0;

          let removeCalls = 0;
          const { seal } = makeTestSealer();
          const door = makeDeleteDoor(directory, seal, async () => {
            removeCalls += 1;
            return true;
          });

          idp.setAccount({ sub: 'sub-del-after', email: 'carol@example.test', emailVerified: true });
          const permit = await obtainDeletePermit(door);
          const pendingCbBrowser = new BrowserSession();
          const pendingStart = await pendingCbBrowser.get(door, '/delete/sign-in');
          const pendingCbPath = callbackPathFromUrl(
            await authorizeAtIdp(pendingStart.headers.get('location') ?? ''),
          );
          const pendingDeleteCookie = pendingCbBrowser.cookieValue ?? '';

          await door.stop();

          let dirCallsAfterStop = 0;
          vi.spyOn(directory, 'account').mockImplementation(() => {
            dirCallsAfterStop += 1;
            return undefined;
          });
          vi.spyOn(directory, 'homeOf').mockImplementation(() => {
            dirCallsAfterStop += 1;
            return undefined;
          });
          vi.spyOn(directory, 'admit').mockImplementation(() => {
            dirCallsAfterStop += 1;
            return undefined;
          });
          const countsAtStop = { ...idp.counts };

          const getDeleteRes = await door.handle(new Request(`${origin}/delete`));
          expect(getDeleteRes.status).toBe(503);

          const getDeleteSignInRes = await door.handle(new Request(`${origin}/delete/sign-in`));
          expect(getDeleteSignInRes.status).toBe(503);

          const getDeleteCbRes = await door.handle(
            new Request(`${origin}${pendingCbPath}`, {
              headers: { cookie: `__Host-fd-door=${pendingDeleteCookie}` },
            }),
          );
          expect(getDeleteCbRes.status).toBe(503);

          const getConfirmRes = await door.handle(
            new Request(`${origin}/delete/confirm`, {
              headers: { cookie: `__Host-fd-door=${permit.permitCookie}` },
            }),
          );
          expect(getConfirmRes.status).toBe(503);

          const postConfirmRes = await postDeleteConfirm(
            door,
            new BrowserSession(),
            new URLSearchParams({ name: homeName, csrf: permit.csrf }).toString(),
            { cookieHeader: `__Host-fd-door=${permit.permitCookie}` },
          );
          expect(postConfirmRes.status).toBe(503);

          expect(dirCallsAfterStop).toBe(0);
          expect(removeCalls).toBe(0);
          expect(idp.counts).toEqual(countsAtStop);
          expect([...activeHostTimeouts.values()]).toEqual([]);
        }
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });

    it('completes delete round trips for the longest accepted issuer with a 255-char ASCII subject and for a 255-char multi-byte subject, and refuses old-shape permits carrying issuer', async () => {
      const asciiMaxSubject = 's'.repeat(255);
      const multiByteMaxSubject = '語'.repeat(255);
      expect(asciiMaxSubject).toHaveLength(255);
      expect(multiByteMaxSubject).toHaveLength(255);
      expect(Buffer.byteLength(multiByteMaxSubject, 'utf8')).toBe(765);

      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const realSeal: Sealer = (claims) => sealTicket(claims, privateKey);

      const makeProbeTicket = (issuerLen: number) =>
        sealTicket(
          {
            v: 1,
            home: `${fixtureHomes.first}.${domain}`,
            iss: `https://idp.example.com/${'r'.repeat(Math.max(1, issuerLen - 24))}`,
            sub: asciiMaxSubject,
            email: 'long@example.com',
            bind: sampleBind,
            id: 'i'.repeat(22),
            at: clock,
          },
          privateKey,
        );
      let maxSignInIssuerLength = 312;
      while (makeProbeTicket(maxSignInIssuerLength + 1).length <= 2048) {
        maxSignInIssuerLength += 1;
      }
      expect(makeProbeTicket(maxSignInIssuerLength).length).toBeLessThanOrEqual(2048);
      expect(makeProbeTicket(maxSignInIssuerLength + 1).length).toBeGreaterThan(2048);

      const longIdp = await startStandInIdp({
        now: () => clock,
        issuerTargetLength: maxSignInIssuerLength,
      });
      onTestFinished(() => longIdp.close());
      expect(longIdp.issuer).toHaveLength(maxSignInIssuerLength);
      expect(
        isAllowedOidcUrl(
          longIdp.issuer.replace(/^http:\/\/127\.0\.0\.1:\d+/, 'https://idp.example.com'),
          false,
          {
            allowQuery: false,
          },
        ),
      ).toBe(true);

      const veryLongIdp = await startStandInIdp({
        now: () => clock,
        issuerPath: `/realms/${'v'.repeat(8000)}`,
      });
      onTestFinished(() => veryLongIdp.close());
      expect(veryLongIdp.issuer.length).toBeGreaterThan(8000);

      for (const [caseIndex, activeIdp, checkTicketGate] of [
        [0, longIdp, true],
        [1, veryLongIdp, false],
      ] as const) {
        const homeName = caseIndex === 0 ? fixtureHomes.first : fixtureHomes.second;
        const directory = new MemoryDirectory({ homeNames: [homeName] });
        directory.invite('long@example.com', clock);

        const removed: Array<{ readonly home: string; readonly subject: string }> = [];
        const door = createFrontDoor({
          origin,
          domain,
          issuer: activeIdp.issuer,
          clientId: activeIdp.clientId,
          clientSecret: activeIdp.clientSecret,
          directory,
          seal: realSeal,
          remove: async (home, account) => {
            removed.push({ home, subject: account.subject });
            return true;
          },
          now: () => clock,
          allowLoopbackHttp: true,
        });

        activeIdp.setAccount({
          sub: asciiMaxSubject,
          email: 'long@example.com',
          emailVerified: true,
        });

        const signInBrowser = new BrowserSession();
        const signInPath = checkTicketGate ? `/sign-in?home=${homeName}&bind=${sampleBind}` : '/sign-in';
        const signInStart = await signInBrowser.get(door, signInPath);
        expect(signInStart.status).toBe(302);
        const signInCb = callbackPathFromUrl(await authorizeAtIdp(signInStart.headers.get('location') ?? ''));
        const signInFinish = await signInBrowser.get(door, signInCb);
        expect(signInFinish.status).toBe(302);

        if (checkTicketGate) {
          const ticketText = new URL(signInFinish.headers.get('location') ?? '').searchParams.get('t') ?? '';
          expect(ticketText.length).toBeLessThanOrEqual(2048);
          const gate = new TicketGate({
            key: publicKey,
            home: `${homeName}.${domain}`,
            startedAt: clock - 1000,
            now: () => clock,
          });
          expect(gate.accept(ticketText, sampleBind)?.sub).toBe(asciiMaxSubject);
        }

        const deleteBrowser = new BrowserSession();
        const delStart = await deleteBrowser.get(door, '/delete/sign-in');
        expect(delStart.status).toBe(302);
        const delCb = callbackPathFromUrl(await authorizeAtIdp(delStart.headers.get('location') ?? ''));
        const delCbRes = await deleteBrowser.get(door, delCb);
        expect(delCbRes.status).toBe(303);
        expect(delCbRes.headers.get('location')).toBe('/delete/confirm');

        const confirmGet = await deleteBrowser.get(door, '/delete/confirm');
        expect(confirmGet.status).toBe(200);
        const formHtml = await confirmGet.text();
        expect(formHtml).toContain(`${homeName}.${domain}`);
        expect(formHtml).toContain('action="/delete/confirm"');
        const csrf = extractCsrfFromHtml(formHtml);

        const confirmPost = await postDeleteConfirm(
          door,
          deleteBrowser,
          new URLSearchParams({ name: homeName, csrf }).toString(),
        );
        expect(confirmPost.status).toBe(200);
        expect(await confirmPost.text()).toContain('Your home is deleted');
        expect(removed).toEqual([{ home: homeName, subject: asciiMaxSubject }]);
      }

      const unicodeHome = fixtureHomes.primary;
      const unicodeDirectory = new MemoryDirectory({ homeNames: [unicodeHome] });
      unicodeDirectory.invite('unicode@example.com', clock);
      unicodeDirectory.admit(
        { issuer: idp.issuer, subject: multiByteMaxSubject, email: 'unicode@example.com' },
        clock,
      );

      const cookieKey = Buffer.alloc(32, 0x73);
      const unicodeRemoved: Array<{ readonly home: string; readonly subject: string }> = [];
      const unicodeDoor = makeDeleteDoor(
        unicodeDirectory,
        realSeal,
        async (home, account) => {
          unicodeRemoved.push({ home, subject: account.subject });
          return true;
        },
        cookieKey,
      );

      idp.setAccount({
        sub: multiByteMaxSubject,
        email: 'unicode@example.com',
        emailVerified: true,
      });

      const unicodeBrowser = new BrowserSession();
      const unicodeStart = await unicodeBrowser.get(unicodeDoor, '/delete/sign-in');
      expect(unicodeStart.status).toBe(302);
      const unicodeCb = callbackPathFromUrl(await authorizeAtIdp(unicodeStart.headers.get('location') ?? ''));
      const unicodeCbRes = await unicodeBrowser.get(unicodeDoor, unicodeCb);
      expect(unicodeCbRes.status).toBe(303);
      expect(unicodeCbRes.headers.get('location')).toBe('/delete/confirm');
      expect((unicodeBrowser.cookieValue ?? '').length).toBeGreaterThan(1024);

      const unicodeConfirmGet = await unicodeBrowser.get(unicodeDoor, '/delete/confirm');
      expect(unicodeConfirmGet.status).toBe(200);
      const unicodeHtml = await unicodeConfirmGet.text();
      expect(unicodeHtml).toContain(`${unicodeHome}.${domain}`);
      const unicodeCsrf = extractCsrfFromHtml(unicodeHtml);

      const oldShapeCsrf = 'c'.repeat(43);
      const oldShapeCookie = sealDoorCookieForTest(
        {
          v: 1,
          purpose: 'delete-permit',
          issuer: idp.issuer,
          subject: multiByteMaxSubject,
          home: unicodeHome,
          at: clock,
          csrf: oldShapeCsrf,
          id: 'd'.repeat(43),
        },
        cookieKey,
      );
      const oldShapeGet = await unicodeDoor.handle(
        new Request(`${origin}/delete/confirm`, {
          headers: { cookie: `__Host-fd-door=${oldShapeCookie}` },
        }),
      );
      expect(oldShapeGet.status).toBe(303);
      expect(oldShapeGet.headers.get('location')).toBe('/delete');

      const oldShapePost = await postDeleteConfirm(
        unicodeDoor,
        new BrowserSession(),
        new URLSearchParams({ name: unicodeHome, csrf: oldShapeCsrf }).toString(),
        { cookieHeader: `__Host-fd-door=${oldShapeCookie}` },
      );
      expect(oldShapePost.status).toBe(400);
      expect(unicodeRemoved).toEqual([]);

      const unicodeConfirmPost = await postDeleteConfirm(
        unicodeDoor,
        unicodeBrowser,
        new URLSearchParams({ name: unicodeHome, csrf: unicodeCsrf }).toString(),
      );
      expect(unicodeConfirmPost.status).toBe(200);
      expect(await unicodeConfirmPost.text()).toContain('Your home is deleted');
      expect(unicodeRemoved).toEqual([{ home: unicodeHome, subject: multiByteMaxSubject }]);
    });

    it('completes a delete round trip for a 255-char subject of control characters, the longest permit the front door can seal', async () => {
      const controlSubject = '\u0001'.repeat(255);
      expect(Buffer.byteLength(JSON.stringify(controlSubject), 'utf8')).toBe(1532);

      const controlHome = fixtureHomes.primary;
      const controlDirectory = new MemoryDirectory({ homeNames: [controlHome] });
      controlDirectory.invite('control@example.com', clock);
      controlDirectory.admit(
        { issuer: idp.issuer, subject: controlSubject, email: 'control@example.com' },
        clock,
      );

      const controlRemoved: string[] = [];
      const controlSeal: Sealer = (claims) => sealTicket(claims, generateKeyPairSync('ed25519').privateKey);
      const controlDoor = makeDeleteDoor(
        controlDirectory,
        controlSeal,
        async (home) => {
          controlRemoved.push(home);
          return true;
        },
        Buffer.alloc(32, 0x74),
      );

      idp.setAccount({ sub: controlSubject, email: 'control@example.com', emailVerified: true });

      const controlBrowser = new BrowserSession();
      const controlStart = await controlBrowser.get(controlDoor, '/delete/sign-in');
      expect(controlStart.status).toBe(302);
      const controlCb = callbackPathFromUrl(await authorizeAtIdp(controlStart.headers.get('location') ?? ''));
      const controlCbRes = await controlBrowser.get(controlDoor, controlCb);
      expect(controlCbRes.status).toBe(303);
      expect(controlCbRes.headers.get('location')).toBe('/delete/confirm');
      const controlCookieLength = (controlBrowser.cookieValue ?? '').length;
      expect(controlCookieLength).toBeGreaterThan(1664);
      expect(controlCookieLength).toBeLessThan(3000);

      const controlConfirmGet = await controlBrowser.get(controlDoor, '/delete/confirm');
      expect(controlConfirmGet.status).toBe(200);
      const controlCsrf = extractCsrfFromHtml(await controlConfirmGet.text());

      const controlConfirmPost = await postDeleteConfirm(
        controlDoor,
        controlBrowser,
        new URLSearchParams({ name: controlHome, csrf: controlCsrf }).toString(),
      );
      expect(controlConfirmPost.status).toBe(200);
      expect(controlRemoved).toEqual([controlHome]);
    });

    it('keeps the whole Cookie header line of the longest delete permit under 2500 bytes against the router 4096-byte head limit', async () => {
      const longestSubject = '\u0001'.repeat(255);
      expect(Buffer.byteLength(JSON.stringify(longestSubject), 'utf8')).toBe(1532);

      const permitHome = fixtureHomes.primary;
      const directory = new MemoryDirectory({ homeNames: [permitHome] });
      directory.invite('margin@example.com', clock);
      directory.admit({ issuer: idp.issuer, subject: longestSubject, email: 'margin@example.com' }, clock);

      const { seal } = makeTestSealer();
      const door = makeDeleteDoor(directory, seal, async () => true, Buffer.alloc(32, 0x75));
      idp.setAccount({ sub: longestSubject, email: 'margin@example.com', emailVerified: true });

      const browser = new BrowserSession();
      const startRes = await browser.get(door, '/delete/sign-in');
      expect(startRes.status).toBe(302);
      const cbPath = callbackPathFromUrl(await authorizeAtIdp(startRes.headers.get('location') ?? ''));
      const cbRes = await browser.get(door, cbPath);
      expect(cbRes.status).toBe(303);

      const setCookieHeader = cbRes.headers.get('set-cookie') ?? '';
      expect(setCookieHeader.startsWith('__Host-fd-door=')).toBe(true);
      const permitValue = browser.cookieValue ?? '';
      expect(permitValue.length).toBeGreaterThan(2300);

      const cookieHeaderLine = `Cookie: __Host-fd-door=${permitValue}\r\n`;
      expect(Buffer.byteLength(cookieHeaderLine, 'utf8')).toBeLessThan(2500);
    });

    it('ends an in-flight delete form body read with 503 when stop() fires while the body stream and its cancel stay held, leaving no timer', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      onTestFinished(() => {
        process.off('unhandledRejection', onUnhandled);
      });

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
        const homeName = fixtureHomes.primary;
        const directory = new MemoryDirectory({ homeNames: [homeName] });
        directory.invite('stream@example.com', clock);
        directory.admit({ issuer: idp.issuer, subject: 'sub-stream', email: 'stream@example.com' }, clock);

        let removeCalls = 0;
        const { seal } = makeTestSealer();
        const door = makeDeleteDoor(directory, seal, async () => {
          removeCalls += 1;
          return true;
        });

        idp.setAccount({ sub: 'sub-stream', email: 'stream@example.com', emailVerified: true });
        const permit = await obtainDeletePermit(door);
        activeHostTimeouts.clear();

        let notifyPullEntered!: () => void;
        const pullEntered = new Promise<void>((resolve) => {
          notifyPullEntered = resolve;
        });
        let releaseStreamHeld!: () => void;
        const streamHeldGate = new Promise<void>((resolve) => {
          releaseStreamHeld = resolve;
        });
        let streamStillHeld = true;

        const heldStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('name=', 'utf8'));
          },
          async pull() {
            notifyPullEntered();
            await streamHeldGate;
          },
          async cancel() {
            await streamHeldGate;
            throw new Error('caller stream cancel rejected');
          },
        });
        onTestFinished(() => {
          streamStillHeld = false;
          releaseStreamHeld();
        });

        const init: RequestInit & { readonly duplex: 'half' } = {
          method: 'POST',
          headers: {
            origin,
            'sec-fetch-site': 'same-origin',
            'content-type': 'application/x-www-form-urlencoded',
            cookie: `__Host-fd-door=${permit.permitCookie}`,
          },
          body: heldStream,
          duplex: 'half',
        };
        const postPromise = door.handle(new Request(`${origin}/delete/confirm`, init));
        await pullEntered;

        await door.stop();
        expect(streamStillHeld).toBe(true);

        const response = await postPromise;
        expect(streamStillHeld).toBe(true);
        expect(response.status).toBe(503);
        expect(await response.text()).toContain('Sign in is busy.');
        expect(removeCalls).toBe(0);
        expect([...activeHostTimeouts.values()]).toEqual([]);

        const afterStopHeldStream = new ReadableStream<Uint8Array>({
          async pull() {
            await streamHeldGate;
          },
          async cancel() {
            await streamHeldGate;
            throw new Error('after-stop cancel rejected');
          },
        });
        const afterStopRes = await door.handle(
          new Request(`${origin}/delete/confirm`, {
            ...init,
            body: afterStopHeldStream,
          }),
        );
        expect(streamStillHeld).toBe(true);
        expect(afterStopRes.status).toBe(503);
        expect([...activeHostTimeouts.values()]).toEqual([]);

        streamStillHeld = false;
        releaseStreamHeld();
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));
        expect(unhandled).toEqual([]);
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
      }
    });
  });

  describe('per-IP rate limits and exchange caps', () => {
    it('validates maxExchangesPerIp and rateLimit options', () => {
      const directory = new MemoryDirectory();
      const { seal } = makeTestSealer();
      const base = {
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        maxExchanges: 4,
        allowLoopbackHttp: true,
      };
      for (const bad of [0, -1, 1.5, Number.NaN, 5]) {
        expect(() => createFrontDoor({ ...base, maxExchangesPerIp: bad })).toThrow(
          'Invalid front door maxExchangesPerIp',
        );
      }
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(() => createFrontDoor({ ...base, rateLimit: { maxTrackedIps: bad } })).toThrow(
          'Invalid front door maxTrackedIps',
        );
      }
    });

    it('caps one IP at maxExchangesPerIp while allowing another IP to finish sign-in and releases counts on failure and stop', async () => {
      const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary, fixtureHomes.second] });
      directory.invite('honest@example.com', clock);
      const { seal, sealed } = makeTestSealer();
      let notifyTwoHeld!: () => void;
      const waitTwoHeld = new Promise<void>((resolveWait) => {
        notifyTwoHeld = resolveWait;
      });
      const heldReleases: (() => void)[] = [];
      let honestCode = '';
      const heldFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/token')) {
          const body = typeof init?.body === 'string' ? init.body : '';
          const params = new URLSearchParams(body);
          const code = params.get('code') ?? '';
          if (code !== honestCode) {
            await new Promise<void>((resolveRelease) => {
              heldReleases.push(resolveRelease);
              if (heldReleases.length === 2) notifyTwoHeld();
            });
            return new Response(JSON.stringify({ error: 'invalid_grant' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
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
        maxExchanges: 16,
        maxExchangesPerIp: 2,
        now: () => clock,
        fetch: heldFetch,
        allowLoopbackHttp: true,
      });

      const makeCallbackRequest = async (): Promise<Request> => {
        const startRes = await door.handle(new Request(`${origin}/sign-in`));
        const setCookie = startRes.headers.get('set-cookie') ?? '';
        const cookiePair = setCookie.split(';')[0] ?? '';
        const cbPath = callbackPathFromUrl(await authorizeAtIdp(startRes.headers.get('location') ?? ''));
        return new Request(`${origin}${cbPath}`, { headers: { cookie: cookiePair } });
      };

      const ipAReqs = await Promise.all(Array.from({ length: 16 }, () => makeCallbackRequest()));
      const pendingA1 = door.handle(ipAReqs[0]!, { clientIp: '198.51.100.10' });
      const pendingA2 = door.handle(ipAReqs[1]!, { clientIp: '198.51.100.10' });
      await waitTwoHeld;

      for (let i = 2; i < ipAReqs.length; i += 1) {
        const limited = await door.handle(ipAReqs[i]!, { clientIp: '198.51.100.10' });
        expect(limited.status).toBe(429);
        expectSecurityHeaders(limited.headers);
        expect(limited.headers.get('retry-after')).toBe('5');
        expect(limited.headers.get('set-cookie')).toBeNull();
      }

      idp.enqueueAccount({ sub: 'sub-honest-ip', email: 'honest@example.com', emailVerified: true });
      const honestStart = await door.handle(
        new Request(`${origin}/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`),
        { clientIp: '203.0.113.20' },
      );
      const honestCookie = (honestStart.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const honestCbPath = callbackPathFromUrl(
        await authorizeAtIdp(honestStart.headers.get('location') ?? ''),
      );
      honestCode = new URL(honestCbPath, origin).searchParams.get('code') ?? '';
      const honestRes = await door.handle(
        new Request(`${origin}${honestCbPath}`, { headers: { cookie: honestCookie } }),
        { clientIp: '203.0.113.20' },
      );
      expect(honestRes.status).toBe(302);
      expect(honestRes.headers.get('location')).toContain('/auth/ticket?t=');
      expect(sealed).toHaveLength(1);

      for (const release of heldReleases) {
        release();
      }
      const [resA1, resA2] = await Promise.all([pendingA1, pendingA2]);
      expect(resA1.status).toBe(400);
      expect(resA2.status).toBe(400);

      idp.enqueueAccount({ sub: 'sub-honest-ip', email: 'honest@example.com', emailVerified: true });
      const retryReq = await makeCallbackRequest();
      honestCode = new URL(retryReq.url).searchParams.get('code') ?? '';
      const retryRes = await door.handle(retryReq, { clientIp: '198.51.100.10' });
      expect(retryRes.status).toBe(302);
    });

    it('rate-limits /sign-in, /callback, /delete/sign-in, GET/POST /delete/confirm per IP, cancels POST bodies, and prioritizes 503 after stop()', async () => {
      const directory = new MemoryDirectory({ homeNames: [fixtureHomes.primary] });
      const { seal } = makeTestSealer();
      let removeCalls = 0;
      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        remove: async () => {
          removeCalls += 1;
          return true;
        },
        rateLimit: {
          signInPerMinute: 1,
          callbackPerMinute: 1,
          deletePerMinute: 1,
          maxTrackedIps: 100,
        },
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const signIn1 = await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.5' });
      expect(signIn1.status).toBe(302);
      const signIn2 = await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.5' });
      expect(signIn2.status).toBe(429);
      expect(signIn2.headers.get('retry-after')).toBe('60');
      expect(signIn2.headers.get('set-cookie')).toBeNull();
      const signInOther = await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.6' });
      expect(signInOther.status).toBe(302);

      const cb1 = await door.handle(new Request(`${origin}/callback`), { clientIp: '198.51.100.5' });
      expect(cb1.status).toBe(400);
      const cb2 = await door.handle(new Request(`${origin}/callback`), { clientIp: '198.51.100.5' });
      expect(cb2.status).toBe(429);

      const del1 = await door.handle(new Request(`${origin}/delete/sign-in`), { clientIp: '198.51.100.5' });
      expect(del1.status).toBe(302);
      const delGetLimited = await door.handle(new Request(`${origin}/delete/confirm`), {
        clientIp: '198.51.100.5',
      });
      expect(delGetLimited.status).toBe(429);
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      const init: RequestInit & { readonly duplex: 'half' } = {
        method: 'POST',
        headers: {
          origin,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
        duplex: 'half',
      };
      const del2 = await door.handle(new Request(`${origin}/delete/confirm`, init), {
        clientIp: '198.51.100.5',
      });
      expect(del2.status).toBe(429);
      expect(cancelled).toBe(true);
      expect(removeCalls).toBe(0);

      clock += 60_000;
      const signInAfterWindow = await door.handle(new Request(`${origin}/sign-in`), {
        clientIp: '198.51.100.5',
      });
      expect(signInAfterWindow.status).toBe(302);

      const cbWindow = await door.handle(new Request(`${origin}/callback`), { clientIp: '198.51.100.5' });
      expect(cbWindow.status).toBe(400);
      const delWindow = await door.handle(new Request(`${origin}/delete/sign-in`), {
        clientIp: '198.51.100.5',
      });
      expect(delWindow.status).toBe(302);

      await door.stop();
      expect((await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.5' })).status).toBe(
        503,
      );
      expect(
        (await door.handle(new Request(`${origin}/callback`), { clientIp: '198.51.100.5' })).status,
      ).toBe(503);
      expect(
        (await door.handle(new Request(`${origin}/delete/sign-in`), { clientIp: '198.51.100.5' })).status,
      ).toBe(503);
      expect(
        (await door.handle(new Request(`${origin}/delete/confirm`), { clientIp: '198.51.100.5' })).status,
      ).toBe(503);
      let stoppedCancelled = false;
      const stoppedBody = new ReadableStream<Uint8Array>({
        cancel() {
          stoppedCancelled = true;
        },
      });
      const stoppedPost = await door.handle(
        new Request(`${origin}/delete/confirm`, { ...init, body: stoppedBody }),
        { clientIp: '198.51.100.5' },
      );
      expect(stoppedPost.status).toBe(503);
      expect(stoppedCancelled).toBe(true);
    });

    it('bounds rate limiter memory across 20,000 unique IPs by evicting old entries while retaining recent ones', async () => {
      const directory = new MemoryDirectory();
      const { seal } = makeTestSealer();
      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        rateLimit: { signInPerMinute: 1, maxTrackedIps: 128 },
        now: () => clock,
        allowLoopbackHttp: true,
      });

      for (let i = 0; i < 20_000; i += 1) {
        const oct3 = (i >> 8) & 0xff;
        const oct4 = i & 0xff;
        const res = await door.handle(new Request(`${origin}/sign-in`), {
          clientIp: `192.0.${oct3}.${oct4}`,
        });
        expect(res.status).toBe(302);
      }
      const blocked = await door.handle(new Request(`${origin}/sign-in`), {
        clientIp: '192.0.78.31',
      });
      expect(blocked.status).toBe(429);
      const evictedAllowed = await door.handle(new Request(`${origin}/sign-in`), {
        clientIp: '192.0.0.0',
      });
      expect(evictedAllowed.status).toBe(302);
    });

    it('releases activeExchangesByIp when an exchange fails or is aborted by stop()', async () => {
      const directory = new MemoryDirectory();
      const { seal } = makeTestSealer();
      let failNext = true;
      let notified!: () => void;
      const started = new Promise<void>((resolveStarted) => {
        notified = resolveStarted;
      });
      const hangingFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/token')) {
          if (failNext) {
            failNext = false;
            return new Response(JSON.stringify({ error: 'invalid_grant' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          notified();
          await new Promise<void>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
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
        maxExchangesPerIp: 1,
        fetch: hangingFetch,
        now: () => clock,
        allowLoopbackHttp: true,
      });
      const start1 = await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.77' });
      const cookie1 = (start1.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const cbPath1 = callbackPathFromUrl(await authorizeAtIdp(start1.headers.get('location') ?? ''));
      const failedRes = await door.handle(
        new Request(`${origin}${cbPath1}`, { headers: { cookie: cookie1 } }),
        {
          clientIp: '198.51.100.77',
        },
      );
      expect(failedRes.status).toBe(400);

      const start2 = await door.handle(new Request(`${origin}/sign-in`), { clientIp: '198.51.100.77' });
      const cookie2 = (start2.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const cbPath2 = callbackPathFromUrl(await authorizeAtIdp(start2.headers.get('location') ?? ''));
      const inFlight = door.handle(new Request(`${origin}${cbPath2}`, { headers: { cookie: cookie2 } }), {
        clientIp: '198.51.100.77',
      });
      await started;
      await door.stop();
      const abortedRes = await inFlight;
      expect(abortedRes.status).toBe(503);
    });

    it('invokes onSocketClose without resolveClientIp when Node rejects a malformed HTTP request', async () => {
      const directory = new MemoryDirectory();
      const { seal } = makeTestSealer();
      const door = createFrontDoor({
        origin,
        domain,
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        directory,
        seal,
        allowLoopbackHttp: true,
      });
      const resolvedPorts: (number | undefined)[] = [];
      let closedPort: number | undefined;
      let notifyClosed!: () => void;
      const closedPromise = new Promise<void>((resolveClosed) => {
        notifyClosed = resolveClosed;
      });
      const server = await serveFrontDoor(door, 0, {
        resolveClientIp: (socket) => {
          resolvedPorts.push(socket.remotePort);
          return '198.51.100.44';
        },
        onSocketClose: (remotePort) => {
          closedPort = remotePort;
          notifyClosed();
        },
      });
      onTestFinished(async () => {
        await server.close();
        await door.stop();
      });

      const socket = tcpConnect({ host: '127.0.0.1', port: server.port });
      let rawResponse = '';
      socket.on('data', (chunk: Buffer) => {
        rawResponse += chunk.toString('utf8');
      });
      await new Promise<void>((resolveConnect) => socket.once('connect', resolveConnect));
      const clientLocalPort = socket.localPort;
      socket.write('GET / HTTP/1.1\r\nHost: app.example.com\r\nContent-Length: invalid\r\n\r\n');
      await new Promise<void>((resolveEnd) => socket.once('close', () => resolveEnd()));
      await closedPromise;

      expect(rawResponse).toContain('400 Bad Request');
      expect(resolvedPorts).toEqual([]);
      expect(clientLocalPort).toBeDefined();
      expect(closedPort).toBe(clientLocalPort);
    });
  });
});
