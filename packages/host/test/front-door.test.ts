import { createHash } from 'node:crypto';
import { type OutgoingHttpHeaders, request as httpRequest } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFrontDoor, type FrontDoor, serveFrontDoor } from '../src/front-door.ts';
import { isName } from '../src/names.ts';
import { escapeHtml, renderPage } from '../src/pages.ts';
import type { Directory, Sealer, TicketClaims } from '../src/types.ts';
import { type StandInIdp, startStandInIdp } from './support/idp.ts';
import { MemoryDirectory } from './support/memory-directory.ts';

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
};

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

  function makeDoor(directory: MemoryDirectory, seal: Sealer): FrontDoor {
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
    expect(browser.cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);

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

    for (const mutateCallback of [
      (cb: URL) => cb.searchParams.append('code', 'second-code'),
      (cb: URL) => cb.searchParams.append('state', cb.searchParams.get('state') ?? ''),
      (cb: URL) => cb.searchParams.append('error', 'access_denied'),
    ]) {
      const browser = new BrowserSession();
      const start = await browser.get(door, `/sign-in?home=${fixtureHomes.primary}&bind=${sampleBind}`);
      const cbUrl = new URL(await authorizeAtIdp(start.headers.get('location') ?? ''));
      mutateCallback(cbUrl);
      const finish = await browser.get(door, `${cbUrl.pathname}${cbUrl.search}`);
      expect(finish.status).toBe(400);
      expect(browser.cookieValue).toBeUndefined();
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
    expect(browser.cookieValue).toBeUndefined();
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
    expect(browserB.cookieValue).toBeUndefined();
    expect(sealed).toEqual([]);
    expect(directory.admitCalls).toEqual([]);

    const replayB = await browserB.get(door, callbackPathFromUrl(callbackB));
    expect(replayB.status).toBe(400);

    const validA = await browserA.get(door, callbackPathFromUrl(callbackA));
    expect(validA.status).toBe(302);
    expect(directory.admitCalls).toHaveLength(1);
    expect(directory.admitCalls[0]?.person.subject).toBe('sub-a');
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
    expect(browser.cookieValue).toBeUndefined();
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

  it('replaces the previous cookie and pending entry when a browser starts a new sign-in', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);
    const browser = new BrowserSession();

    const firstStart = await browser.get(door, '/sign-in');
    const oldCookie = browser.cookieValue ?? '';
    const firstCallback = await authorizeAtIdp(firstStart.headers.get('location') ?? '');

    const secondStart = await browser.get(door, '/sign-in');
    expect(browser.cookieValue).not.toBe(oldCookie);
    const secondCallback = await authorizeAtIdp(secondStart.headers.get('location') ?? '');

    const staleAttempt = await door.handle(
      new Request(`${origin}${callbackPathFromUrl(firstCallback)}`, {
        method: 'GET',
        headers: { cookie: `__Host-fd-door=${oldCookie}` },
      }),
    );
    expect(staleAttempt.status).toBe(400);

    const currentAttempt = await browser.get(door, callbackPathFromUrl(secondCallback));
    expect(currentAttempt.status).toBe(302);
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
      expect(segments[0]).toMatch(/^__Host-fd-door=[A-Za-z0-9_-]{43}$/);
      expect(segments.slice(1)).toEqual(['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']);
      expect(setCookie.toLowerCase()).not.toContain('domain=');

      const badCallback = await rawHttpGet({
        port: running.port,
        path: '/callback?code=abc&state=def',
        hostHeader: 'app.example.com',
      });
      expect(badCallback.status).toBe(400);
      expectSecurityHeaders(badCallback.headers);
      expect(badCallback.headers.get('set-cookie')).toBe(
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

  it('caps pending sign-ins in memory at 10,000 entries by evicting the oldest entry', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    const oldestBrowser = new BrowserSession();
    const oldestStart = await oldestBrowser.get(door, '/sign-in');

    const secondOldestBrowser = new BrowserSession();
    const secondOldestStart = await secondOldestBrowser.get(door, '/sign-in');

    for (let index = 2; index < 10_000; index += 1) {
      const filler = await door.handle(new Request(`${origin}/sign-in`));
      expect(filler.status).toBe(302);
    }

    const newestBrowser = new BrowserSession();
    const newestStart = await newestBrowser.get(door, '/sign-in');

    const oldestCallback = await authorizeAtIdp(oldestStart.headers.get('location') ?? '');
    const evictedResult = await oldestBrowser.get(door, callbackPathFromUrl(oldestCallback));
    expect(evictedResult.status).toBe(400);

    const secondOldestCallback = await authorizeAtIdp(secondOldestStart.headers.get('location') ?? '');
    const keptResult = await secondOldestBrowser.get(door, callbackPathFromUrl(secondOldestCallback));
    expect(keptResult.status).toBe(302);

    const newestCallback = await authorizeAtIdp(newestStart.headers.get('location') ?? '');
    const newestResult = await newestBrowser.get(door, callbackPathFromUrl(newestCallback));
    expect(newestResult.status).toBe(302);
  });

  it('does not evict a live honest sign-in on invalid requests, single-cookie floods, or expired entries', async () => {
    const directory = new MemoryDirectory();
    directory.invite('someone@example.com', clock);
    const { seal } = makeTestSealer();
    const door = makeDoor(directory, seal);

    for (let index = 0; index < 5_000; index += 1) {
      await door.handle(new Request(`${origin}/sign-in`));
    }
    clock += 10 * 60_000;

    const honestBrowser = new BrowserSession();
    const honestStart = await honestBrowser.get(door, '/sign-in');

    for (let index = 0; index < 10_200; index += 1) {
      const bad = await door.handle(new Request(`${origin}/sign-in?home=bad`));
      expect(bad.status).toBe(400);
    }

    const attackerSingleBrowser = new BrowserSession();
    for (let index = 0; index < 500; index += 1) {
      const repeat = await attackerSingleBrowser.get(door, '/sign-in');
      expect(repeat.status).toBe(302);
    }

    for (let index = 0; index < 9_998; index += 1) {
      await door.handle(new Request(`${origin}/sign-in`));
    }

    const honestCallback = await authorizeAtIdp(honestStart.headers.get('location') ?? '');
    const honestFinish = await honestBrowser.get(door, callbackPathFromUrl(honestCallback));
    expect(honestFinish.status).toBe(302);
  });

  it('emits no log output or thrown error message containing codes, tokens, client secret, cookies, tickets, or email addresses', async () => {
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
});
