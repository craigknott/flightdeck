import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createFrontDoor } from '../src/front-door.ts';
import { createOidcClient, isAllowedOidcUrl, OidcError, pkceChallenge } from '../src/oidc.ts';
import { startStandInIdp } from './support/idp.ts';
import { MemoryDirectory } from './support/memory-directory.ts';

describe('oidc client', () => {
  it('enforces https endpoints by default and permits http://127.0.0.1 only when allowLoopbackHttp is enabled', async () => {
    const idp = await startStandInIdp();
    try {
      expect(() =>
        createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
        }),
      ).toThrow(OidcError);

      expect(isAllowedOidcUrl('https://idp.example.com/authorize', false, { allowQuery: true })).toBe(true);
      expect(isAllowedOidcUrl('http://127.0.0.1:8080/authorize', false, { allowQuery: true })).toBe(false);
      expect(isAllowedOidcUrl('http://127.0.0.1:8080/authorize', true, { allowQuery: true })).toBe(true);
      expect(isAllowedOidcUrl('http://idp.example.com/authorize', true, { allowQuery: true })).toBe(false);

      for (const acceptedIssuer of [
        'https://accounts.example.test',
        'https://accounts.example.test/realms/main',
      ]) {
        expect(isAllowedOidcUrl(acceptedIssuer, false, { allowQuery: false })).toBe(true);
      }
      for (const acceptedLoopbackIssuer of ['http://127.0.0.1:8080', 'http://127.0.0.1:8080/realms/main']) {
        expect(isAllowedOidcUrl(acceptedLoopbackIssuer, true, { allowQuery: false })).toBe(true);
      }

      for (const refusedIssuer of [
        'https:example.test',
        'https://',
        'https:///realms/main',
        'https://example.test?',
        'https://example.test?x=1',
        'https://example.test#',
        'https://example.test#frag',
        'https://user:pass@example.test',
        'https://user@example.test',
        'https://@example.test',
        'https://:@example.test',
        'https://EXAMPLE.TEST',
        'HTTPS://example.test',
        'https://example.test:443',
        'https://example.test:',
        'https://example.test\\idp',
        'https://ex%61mple.test',
        ' https://example.test',
        'https://example.test ',
      ]) {
        expect(isAllowedOidcUrl(refusedIssuer, false, { allowQuery: false })).toBe(false);
        expect(() =>
          createOidcClient({
            issuer: refusedIssuer,
            clientId: 'client-1',
            clientSecret: 'secret-1',
          }),
        ).toThrow(OidcError);
      }

      for (const refusedLoopback of [
        'http:127.0.0.1:8080',
        'http://127.0.0.1:8080?',
        'http://127.0.0.1:8080#',
        'http://@127.0.0.1:8080',
        'http://127.0.0.1:80',
      ]) {
        expect(isAllowedOidcUrl(refusedLoopback, true, { allowQuery: false })).toBe(false);
      }

      idp.setMisbehavior({
        discoveryTokenEndpoint: 'http://idp.example.com/token',
      });
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      await expect(client.discover()).rejects.toThrow(OidcError);
    } finally {
      await idp.close();
    }
  });

  it('caches the discovery document for one hour and rejects issuer mismatches', async () => {
    let clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock });
    try {
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const first = await client.discover();
      expect(first.issuer).toBe(idp.issuer);
      expect(idp.counts.discovery).toBe(1);

      clock += 3_599_999;
      await client.discover();
      expect(idp.counts.discovery).toBe(1);

      clock += 1;
      await client.discover();
      expect(idp.counts.discovery).toBe(2);

      clock += 3_600_000;
      idp.setMisbehavior({ discoveryIssuer: `${idp.issuer}/` });
      await expect(client.discover()).rejects.toThrow(OidcError);
    } finally {
      await idp.close();
    }
  });

  it('expires cached JWKS after one hour and refreshes at most once per minute when a cached kid fails signature check', async () => {
    let clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock });
    try {
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const mintForNow = async (nonce: string) => {
        const nowSeconds = Math.floor(clock / 1000);
        return await idp.mintCustomToken({
          iss: idp.issuer,
          aud: idp.clientId,
          sub: 'person-1',
          email: 'someone@example.com',
          email_verified: true,
          nonce,
          iat: nowSeconds,
          exp: nowSeconds + 300,
        });
      };

      await client.verifyIdToken(await mintForNow('n1'), 'n1');
      expect(idp.counts.discovery).toBe(1);
      expect(idp.counts.jwks).toBe(1);

      clock += 3_599_999;
      await client.verifyIdToken(await mintForNow('n2'), 'n2');
      expect(idp.counts.discovery).toBe(1);
      expect(idp.counts.jwks).toBe(1);

      clock += 1;
      const [ttlA, ttlB] = await Promise.all([
        client.verifyIdToken(await mintForNow('n2a'), 'n2a'),
        client.verifyIdToken(await mintForNow('n2b'), 'n2b'),
      ]);
      expect(ttlA.subject).toBe('person-1');
      expect(ttlB.subject).toBe('person-1');
      expect(idp.counts.discovery).toBe(2);
      expect(idp.counts.jwks).toBe(2);

      await idp.rotateKey({ kid: 'key-1', keepPrevious: false });
      clock += 3_600_000;
      const afterOneHour = await client.verifyIdToken(await mintForNow('n3'), 'n3');
      expect(afterOneHour.subject).toBe('person-1');
      expect(idp.counts.discovery).toBe(3);
      expect(idp.counts.jwks).toBe(3);

      await idp.rotateKey({ kid: 'key-1', keepPrevious: false });
      clock += 24 * 3_600_000;
      const afterTwentyFiveHours = await client.verifyIdToken(await mintForNow('n4'), 'n4');
      expect(afterTwentyFiveHours.subject).toBe('person-1');
      expect(idp.counts.discovery).toBe(4);
      expect(idp.counts.jwks).toBe(4);

      await idp.rotateKey({ kid: 'key-1', keepPrevious: false });
      clock += 10_000;
      const healedSameKid = await client.verifyIdToken(await mintForNow('n5'), 'n5');
      expect(healedSameKid.subject).toBe('person-1');
      expect(idp.counts.jwks).toBe(5);

      await idp.rotateKey({ kid: 'key-1', keepPrevious: false });
      clock += 15_000;
      await expect(client.verifyIdToken(await mintForNow('n5-cooldown'), 'n5-cooldown')).rejects.toThrow(
        OidcError,
      );
      expect(idp.counts.jwks).toBe(5);

      clock += 45_000;
      const healedAfterCooldown = await client.verifyIdToken(await mintForNow('n6'), 'n6');
      expect(healedAfterCooldown.subject).toBe('person-1');
      expect(idp.counts.jwks).toBe(6);

      for (let attempt = 0; attempt < 4; attempt += 1) {
        clock += 5_000;
        const badSigSameKid = await idp.mintCustomToken(
          {
            iss: idp.issuer,
            aud: idp.clientId,
            sub: 'person-1',
            email: 'someone@example.com',
            email_verified: true,
            nonce: `bad-${attempt}`,
            iat: Math.floor(clock / 1000),
            exp: Math.floor(clock / 1000) + 300,
          },
          { kid: 'key-1', useUnpublishedKey: true },
        );
        await expect(client.verifyIdToken(badSigSameKid, `bad-${attempt}`)).rejects.toThrow(OidcError);
      }
      expect(idp.counts.jwks).toBe(6);
    } finally {
      await idp.close();
    }
  });

  it('accepts valid discovery, JWKS, and token responses just under 1 MB and refuses them just over 1 MB, with Content-Length and streamed without Content-Length', async () => {
    const oneMb = 1_048_576;
    const justUnder = oneMb - 1;
    const justOver = oneMb + 1;
    const redirectUri = 'https://app.example.com/callback';
    const verifier = 'v'.repeat(43);
    const challenge = pkceChallenge(verifier);
    const idp = await startStandInIdp();

    try {
      const makeClient = () =>
        createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          allowLoopbackHttp: true,
        });

      const obtainCode = async (nonce: string): Promise<string> => {
        const authorizeUrl = new URL(`${idp.issuer}/authorize`);
        authorizeUrl.searchParams.set('response_type', 'code');
        authorizeUrl.searchParams.set('client_id', idp.clientId);
        authorizeUrl.searchParams.set('redirect_uri', redirectUri);
        authorizeUrl.searchParams.set('scope', 'openid email');
        authorizeUrl.searchParams.set('state', 's'.repeat(43));
        authorizeUrl.searchParams.set('nonce', nonce);
        authorizeUrl.searchParams.set('code_challenge', challenge);
        authorizeUrl.searchParams.set('code_challenge_method', 'S256');
        const res = await fetch(authorizeUrl, { redirect: 'manual' });
        const location = res.headers.get('location') ?? '';
        return new URL(location).searchParams.get('code') ?? '';
      };

      for (const chunked of [false, true]) {
        idp.setMisbehavior({ discoveryTargetBytes: justUnder, discoveryChunked: chunked });
        const discoveryUnder = await makeClient().discover();
        expect(discoveryUnder.issuer).toBe(idp.issuer);

        idp.setMisbehavior({ discoveryTargetBytes: justOver, discoveryChunked: chunked });
        await expect(makeClient().discover()).rejects.toThrow(OidcError);

        const nowSeconds = Math.floor(Date.now() / 1000);
        const sampleToken = await idp.mintCustomToken({
          iss: idp.issuer,
          aud: idp.clientId,
          sub: 'person-size',
          email: 'someone@example.com',
          email_verified: true,
          nonce: 'nonce-size',
          iat: nowSeconds,
          exp: nowSeconds + 300,
        });

        idp.setMisbehavior({ jwksTargetBytes: justUnder, jwksChunked: chunked });
        const jwksUnder = await makeClient().verifyIdToken(sampleToken, 'nonce-size');
        expect(jwksUnder.subject).toBe('person-size');

        idp.setMisbehavior({ jwksTargetBytes: justOver, jwksChunked: chunked });
        await expect(makeClient().verifyIdToken(sampleToken, 'nonce-size')).rejects.toThrow(OidcError);

        const codeUnder = await obtainCode('nonce-token-under');
        idp.setMisbehavior({ tokenTargetBytes: justUnder, tokenChunked: chunked });
        const tokenUnder = await makeClient().exchangeCode({
          code: codeUnder,
          redirectUri,
          codeVerifier: verifier,
          expectedNonce: 'nonce-token-under',
        });
        expect(tokenUnder.subject).toBe('subject-1');

        const codeOver = await obtainCode('nonce-token-over');
        idp.setMisbehavior({ tokenTargetBytes: justOver, tokenChunked: chunked });
        await expect(
          makeClient().exchangeCode({
            code: codeOver,
            redirectUri,
            codeVerifier: verifier,
            expectedNonce: 'nonce-token-over',
          }),
        ).rejects.toThrow(OidcError);
      }
    } finally {
      await idp.close();
    }
  });

  it('enforces the 10 second timeout on token fetches', async () => {
    const idp = await startStandInIdp();
    try {
      const timeoutClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      await timeoutClient.discover();
      expect(idp.counts).toEqual({ discovery: 1, jwks: 0, authorize: 0, token: 0 });

      idp.setMisbehavior({ tokenHang: true });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let settled = false;
        const pending = timeoutClient.exchangeCode({
          code: 'code-1',
          redirectUri: 'https://app.example.com/callback',
          codeVerifier: 'verifier-1',
          expectedNonce: 'nonce-1',
        });
        const assertion = expect(pending).rejects.toThrow(OidcError);
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );

        await idp.waitForTokenRequest(1);
        expect(idp.tokenRequests).toHaveLength(1);
        expect(idp.tokenRequests[0]?.code).toBe('code-1');
        expect(idp.counts).toEqual({ discovery: 1, jwks: 0, authorize: 0, token: 1 });

        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await assertion;
        expect(settled).toBe(true);
        expect(idp.counts).toEqual({ discovery: 1, jwks: 0, authorize: 0, token: 1 });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await idp.close();
    }
  });

  it('verifies RS256 and ES256 tokens, enforces 60-second clock slack and 10-minute iat age, and validates sub bounds', async () => {
    const clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock, initialAlg: 'RS256' });
    try {
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });
      const nowSeconds = Math.floor(clock / 1000);

      const rsToken = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: [idp.clientId, 'sibling-client'],
        azp: idp.clientId,
        sub: 'a'.repeat(255),
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-ok',
        iat: nowSeconds - 650,
        exp: nowSeconds - 30,
      });
      const verified = await client.verifyIdToken(rsToken, 'nonce-ok');
      expect(verified).toEqual({
        issuer: idp.issuer,
        subject: 'a'.repeat(255),
        email: 'someone@example.com',
      });

      const tooLongSub = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'a'.repeat(256),
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-ok',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });
      await expect(client.verifyIdToken(tooLongSub, 'nonce-ok')).rejects.toThrow(OidcError);

      const emptySub = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: '',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-ok',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });
      await expect(client.verifyIdToken(emptySub, 'nonce-ok')).rejects.toThrow(OidcError);

      const tooOldIat = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-ok',
        iat: nowSeconds - 661,
        exp: nowSeconds + 300,
      });
      await expect(client.verifyIdToken(tooOldIat, 'nonce-ok')).rejects.toThrow(OidcError);

      const futureIat = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-ok',
        iat: nowSeconds + 61,
        exp: nowSeconds + 300,
      });
      await expect(client.verifyIdToken(futureIat, 'nonce-ok')).rejects.toThrow(OidcError);

      await idp.rotateKey({ alg: 'ES256' });
      const esToken = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-es',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-es',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });
      const verifiedEs = await client.verifyIdToken(esToken, 'nonce-es');
      expect(verifiedEs.subject).toBe('person-es');
    } finally {
      await idp.close();
    }
  });

  it('computes RFC 7636 S256 PKCE challenges', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('refuses tokens missing exp, iat, sub, aud, or iss, tokens with future nbf, and kids naming keys of incompatible types or uses', async () => {
    const clock = 1_700_000_000_000;
    const nowSeconds = Math.floor(clock / 1000);
    const idp = await startStandInIdp({ now: () => clock, initialAlg: 'ES256' });

    try {
      const makeClient = () =>
        createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          now: () => clock,
          allowLoopbackHttp: true,
        });

      const baseClaims = () => ({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-req',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });

      const client = makeClient();
      for (const requiredClaim of ['exp', 'iat', 'sub', 'aud', 'iss'] as const) {
        const claims: Record<string, unknown> = { ...baseClaims() };
        delete claims[requiredClaim];
        const missingToken = await idp.mintCustomToken(claims);
        await expect(client.verifyIdToken(missingToken, 'nonce-req')).rejects.toThrow(OidcError);
      }

      const futureNbfToken = await idp.mintCustomToken({
        ...baseClaims(),
        nbf: nowSeconds + 61,
      });
      await expect(client.verifyIdToken(futureNbfToken, 'nonce-req')).rejects.toThrow(OidcError);

      const withinSlackNbfToken = await idp.mintCustomToken({
        ...baseClaims(),
        nbf: nowSeconds + 30,
      });
      await expect(client.verifyIdToken(withinSlackNbfToken, 'nonce-req')).resolves.toMatchObject({
        subject: 'person-1',
      });

      const rsaPair = await generateKeyPair('RS256');
      const rsaJwk = await exportJWK(rsaPair.publicKey);
      rsaJwk.kid = 'rsa-kid';
      rsaJwk.use = 'sig';
      rsaJwk.alg = 'RS256';

      const p384Pair = await generateKeyPair('ES384');
      const p384Jwk = await exportJWK(p384Pair.publicKey);
      p384Jwk.kid = 'p384-kid';
      p384Jwk.use = 'sig';

      const edPair = await generateKeyPair('EdDSA');
      const edJwk = await exportJWK(edPair.publicKey);
      edJwk.kid = 'okp-kid';
      edJwk.use = 'sig';

      const encPair = await generateKeyPair('ES256');
      const encJwk = await exportJWK(encPair.publicKey);
      encJwk.kid = 'enc-kid';
      encJwk.use = 'enc';

      const octJwk = { kty: 'oct', kid: 'oct-kid', k: 'c2VjcmV0LWtleS1tYXRlcmlhbC0xMjM0NTY3ODkw' };

      idp.setMisbehavior({
        jwksExtraKeys: [rsaJwk, p384Jwk, edJwk, encJwk, octJwk],
      });

      const typeClient = makeClient();
      const esTokenNamingRsaKid = await idp.mintCustomToken(baseClaims(), { kid: 'rsa-kid' });
      await expect(typeClient.verifyIdToken(esTokenNamingRsaKid, 'nonce-req')).rejects.toThrow(OidcError);

      const rsTokenNamingEcKid = await new SignJWT(baseClaims())
        .setProtectedHeader({ alg: 'RS256', kid: 'key-1', typ: 'JWT' })
        .sign(rsaPair.privateKey);
      await expect(typeClient.verifyIdToken(rsTokenNamingEcKid, 'nonce-req')).rejects.toThrow(OidcError);

      const esTokenNamingP384Kid = await idp.mintCustomToken(baseClaims(), { kid: 'p384-kid' });
      await expect(typeClient.verifyIdToken(esTokenNamingP384Kid, 'nonce-req')).rejects.toThrow(OidcError);

      const esTokenNamingOkpKid = await idp.mintCustomToken(baseClaims(), { kid: 'okp-kid' });
      await expect(typeClient.verifyIdToken(esTokenNamingOkpKid, 'nonce-req')).rejects.toThrow(OidcError);

      const edTokenNamingOkpKid = await new SignJWT(baseClaims())
        .setProtectedHeader({ alg: 'EdDSA', kid: 'okp-kid', typ: 'JWT' })
        .sign(edPair.privateKey);
      await expect(typeClient.verifyIdToken(edTokenNamingOkpKid, 'nonce-req')).rejects.toThrow(OidcError);

      const esTokenNamingOctKid = await idp.mintCustomToken(baseClaims(), { kid: 'oct-kid' });
      await expect(typeClient.verifyIdToken(esTokenNamingOctKid, 'nonce-req')).rejects.toThrow(OidcError);

      const esTokenSignedWithEncKey = await new SignJWT(baseClaims())
        .setProtectedHeader({ alg: 'ES256', kid: 'enc-kid', typ: 'JWT' })
        .sign(encPair.privateKey);
      await expect(typeClient.verifyIdToken(esTokenSignedWithEncKey, 'nonce-req')).rejects.toThrow(OidcError);
    } finally {
      await idp.close();
    }
  });

  it('refuses HTTP redirects on discovery without requesting the redirect target', async () => {
    const idp = await startStandInIdp();
    try {
      idp.setMisbehavior({ discoveryRedirectTo: `${idp.issuer}/other` });
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      await expect(client.discover()).rejects.toThrow(OidcError);
      expect(idp.requestsTo('/other')).toBe(0);
    } finally {
      await idp.close();
    }
  });

  it('refuses HTTP redirects on JWKS without requesting the redirect target', async () => {
    const clock = 1_700_000_000_000;
    const nowSeconds = Math.floor(clock / 1000);
    const idp = await startStandInIdp({ now: () => clock });
    try {
      idp.setMisbehavior({ jwksRedirectTo: `${idp.issuer}/other` });
      const validToken = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-req',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });
      await expect(client.verifyIdToken(validToken, 'nonce-req')).rejects.toThrow(OidcError);
      expect(idp.requestsTo('/other')).toBe(0);
    } finally {
      await idp.close();
    }
  });

  it('refuses HTTP redirects on token exchange without requesting the redirect target', async () => {
    const idp = await startStandInIdp();
    try {
      idp.setMisbehavior({ tokenRedirectTo: `${idp.issuer}/other` });
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      await expect(
        client.exchangeCode({
          code: 'code-1',
          redirectUri: 'https://app.example.com/callback',
          codeVerifier: 'v'.repeat(43),
          expectedNonce: 'nonce-req',
        }),
      ).rejects.toThrow(OidcError);
      expect(idp.requestsTo('/other')).toBe(0);
    } finally {
      await idp.close();
    }
  });

  it('verifies a token against a new JWKS URI on the first try while an old-URI refresh is held open across discovery expiry, in both response orders', async () => {
    for (const order of ['old-first', 'new-first'] as const) {
      const baseClock = 1_700_000_000_000;
      let clock = baseClock;
      const idp = await startStandInIdp({ now: () => clock });
      try {
        const makeClient = () =>
          createOidcClient({
            issuer: idp.issuer,
            clientId: idp.clientId,
            clientSecret: idp.clientSecret,
            now: () => clock,
            allowLoopbackHttp: true,
          });
        const unchangedClient = makeClient();
        const client = makeClient();

        const mintForNow = async (
          nonce: string,
          options?: { readonly kid?: string; readonly useUnpublishedKey?: boolean },
        ) => {
          const nowSeconds = Math.floor(clock / 1000);
          return await idp.mintCustomToken(
            {
              iss: idp.issuer,
              aud: idp.clientId,
              sub: 'person-1',
              email: 'someone@example.com',
              email_verified: true,
              nonce,
              iat: nowSeconds,
              exp: nowSeconds + 300,
            },
            options,
          );
        };

        const warmToken = await mintForNow('n-initial');
        await unchangedClient.verifyIdToken(warmToken, 'n-initial');
        await client.verifyIdToken(warmToken, 'n-initial');
        expect(idp.jwksRequests).toEqual(['/jwks', '/jwks']);

        clock = baseClock + 3_590_000;
        await idp.rotateKey({ kid: 'key-old-rotated', keepPrevious: true });
        const staleToken = await mintForNow('n-stale');

        const heldUnchangedPromise = idp.holdNextJwks();
        const unchangedVerify = unchangedClient.verifyIdToken(staleToken, 'n-stale');
        const heldUnchanged = await heldUnchangedPromise;
        expect(heldUnchanged.requestUrl).toBe('/jwks');

        clock = baseClock + 3_600_000;
        const sameUriDiscovery = await unchangedClient.discover();
        expect(sameUriDiscovery.jwksUri).toBe(`${idp.issuer}/jwks`);
        const secondSameUri = unchangedClient.verifyIdToken(await mintForNow('n-same-uri'), 'n-same-uri');
        heldUnchanged.release();
        expect((await unchangedVerify).subject).toBe('person-1');
        expect((await secondSameUri).subject).toBe('person-1');

        clock = baseClock + 3_590_000;
        idp.jwksRequests.length = 0;

        const heldOldPromise = idp.holdNextJwks();
        const staleAssertion = expect(client.verifyIdToken(staleToken, 'n-stale')).rejects.toThrow(OidcError);
        const heldOld = await heldOldPromise;
        expect(heldOld.requestUrl).toBe('/jwks');

        clock = baseClock + 3_600_000;
        idp.setMisbehavior({ discoveryJwksUri: `${idp.issuer}/jwks?v=2` });
        await idp.rotateKey({ kid: 'key-v2', keepPrevious: false });

        const newToken1 = await mintForNow('n-new-1');
        const newToken2 = await mintForNow('n-new-2');
        const newToken3 = await mintForNow('n-new-3');

        if (order === 'old-first') {
          const heldNewPromise = idp.holdNextJwks();
          const verify1 = client.verifyIdToken(newToken1, 'n-new-1');
          const verify2 = client.verifyIdToken(newToken2, 'n-new-2');
          void verify1.catch(() => undefined);
          void verify2.catch(() => undefined);
          const heldNew = await heldNewPromise;
          expect(heldNew.requestUrl).toBe('/jwks?v=2');

          heldOld.release();
          await staleAssertion;

          heldNew.release();
          expect((await verify1).subject).toBe('person-1');
          expect((await verify2).subject).toBe('person-1');
          expect(idp.jwksRequests).toEqual(['/jwks', '/jwks?v=2']);

          expect((await client.verifyIdToken(newToken3, 'n-new-3')).subject).toBe('person-1');
          expect(idp.jwksRequests).toEqual(['/jwks', '/jwks?v=2']);
        } else {
          expect((await client.verifyIdToken(newToken1, 'n-new-1')).subject).toBe('person-1');
          expect(idp.jwksRequests).toEqual(['/jwks', '/jwks?v=2']);

          heldOld.release();
          await staleAssertion;

          expect((await client.verifyIdToken(newToken2, 'n-new-2')).subject).toBe('person-1');
          expect(idp.jwksRequests).toEqual(['/jwks', '/jwks?v=2']);
        }
      } finally {
        await idp.close();
      }
    }
  });

  it('succeeds for two concurrent verifications after a same-kid rotation with one refresh when the refresh finishes before the second original verification settles', async () => {
    const clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock });
    try {
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const mintForNow = async (nonce: string) => {
        const nowSeconds = Math.floor(clock / 1000);
        return await idp.mintCustomToken({
          iss: idp.issuer,
          aud: idp.clientId,
          sub: 'person-1',
          email: 'someone@example.com',
          email_verified: true,
          nonce,
          iat: nowSeconds,
          exp: nowSeconds + 300,
        });
      };

      await client.verifyIdToken(await mintForNow('n-warm'), 'n-warm');
      expect(idp.counts.jwks).toBe(1);

      await idp.rotateKey({ kid: 'key-1', keepPrevious: false });
      const tokenA = await mintForNow('n-a');
      const tokenB = await mintForNow('n-b');

      const realSubtleVerify = crypto.subtle.verify.bind(crypto.subtle);
      let verifyCalls = 0;
      let markSecondStarted!: () => void;
      const secondOriginalStarted = new Promise<void>((resolve) => {
        markSecondStarted = resolve;
      });
      let releaseSecondOriginal!: () => void;
      const secondOriginalGate = new Promise<void>((resolve) => {
        releaseSecondOriginal = resolve;
      });

      const spy = vi.spyOn(crypto.subtle, 'verify').mockImplementation(async (...args) => {
        verifyCalls += 1;
        if (verifyCalls === 2) {
          const result = await realSubtleVerify(...args);
          markSecondStarted();
          await secondOriginalGate;
          return result;
        }
        return await realSubtleVerify(...args);
      });

      try {
        const first = client.verifyIdToken(tokenA, 'n-a');
        const second = client.verifyIdToken(tokenB, 'n-b');

        await secondOriginalStarted;
        expect((await first).subject).toBe('person-1');
        expect(idp.counts.jwks).toBe(2);

        releaseSecondOriginal();
        expect((await second).subject).toBe('person-1');
        expect(idp.counts.jwks).toBe(2);
      } finally {
        releaseSecondOriginal();
        spy.mockRestore();
      }
    } finally {
      await idp.close();
    }
  });

  it('rate-limits failed expired-cache JWKS refreshes and refuses verification until recovery at the retry time', async () => {
    let clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock });
    try {
      const client = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
      });

      const mintForNow = async (nonce: string) => {
        const nowSeconds = Math.floor(clock / 1000);
        return await idp.mintCustomToken({
          iss: idp.issuer,
          aud: idp.clientId,
          sub: 'person-1',
          email: 'someone@example.com',
          email_verified: true,
          nonce,
          iat: nowSeconds,
          exp: nowSeconds + 300,
        });
      };

      await client.verifyIdToken(await mintForNow('n-init'), 'n-init');
      expect(idp.counts.jwks).toBe(1);

      clock += 3_600_000;
      idp.setMisbehavior({ jwksStatus: 503 });

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const token = await mintForNow(`n-503-${attempt}`);
        await expect(client.verifyIdToken(token, `n-503-${attempt}`)).rejects.toThrow(OidcError);
      }
      expect(idp.counts.jwks).toBe(2);

      idp.clearMisbehavior();
      clock += 59_999;
      await expect(client.verifyIdToken(await mintForNow('n-early'), 'n-early')).rejects.toThrow(OidcError);
      expect(idp.counts.jwks).toBe(2);

      clock += 1;
      const recovered = await client.verifyIdToken(await mintForNow('n-recovered'), 'n-recovered');
      expect(recovered.subject).toBe('person-1');
      expect(idp.counts.jwks).toBe(3);
    } finally {
      await idp.close();
    }
  });

  it('detaches held response stream cancel promises, swallows late cancel rejections, and clears request timers at once when stopped', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const cases = ['reading', 'non-200', 'oversize-header', 'oversize-chunks'] as const;

    for (const kind of cases) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        let rejectHeldCancel!: (reason: Error) => void;
        const heldCancel = new Promise<void>((_resolve, reject) => {
          rejectHeldCancel = reject;
        });
        let cancelCalls = 0;
        let cancelSettled = false;
        void heldCancel.then(
          () => {
            cancelSettled = true;
          },
          () => {
            cancelSettled = true;
          },
        );

        const customFetch: typeof fetch = () => {
          const stream = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                if (kind === 'reading') {
                  controller.enqueue(new Uint8Array([0x7b]));
                }
              },
              pull(controller) {
                if (kind === 'oversize-chunks') {
                  controller.enqueue(new Uint8Array(1_048_577));
                  return;
                }
                if (kind === 'reading') {
                  markEntered();
                }
                return new Promise<void>(() => undefined);
              },
              cancel() {
                cancelCalls += 1;
                if (kind !== 'reading') {
                  markEntered();
                }
                return heldCancel;
              },
            },
            new CountQueuingStrategy({ highWaterMark: 1 }),
          );

          if (kind === 'non-200') {
            return Promise.resolve(new Response(stream, { status: 503 }));
          }
          if (kind === 'oversize-header') {
            return Promise.resolve(
              new Response(stream, {
                status: 200,
                headers: { 'content-length': '2000000' },
              }),
            );
          }
          return Promise.resolve(new Response(stream, { status: 200 }));
        };

        const door = createFrontDoor({
          origin: 'https://app.example.test',
          domain: 'example.test',
          issuer: 'https://accounts.example.test',
          clientId: 'client-1',
          clientSecret: 'secret-1',
          directory: new MemoryDirectory(),
          seal: () => 'ticket',
          fetch: customFetch,
        });

        const signInPromise = door.handle(new Request('https://app.example.test/sign-in'));
        await entered;
        expect(vi.getTimerCount(), kind).toBe(1);

        let stopSettled = false;
        const stopPromise = door.stop().then(() => {
          stopSettled = true;
        });

        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

        expect(stopSettled, kind).toBe(true);
        await stopPromise;
        const response = await signInPromise;
        expect(response.status, kind).toBe(503);
        expect(cancelCalls, kind).toBe(1);
        expect(cancelSettled, kind).toBe(false);
        expect(vi.getTimerCount(), kind).toBe(0);

        rejectHeldCancel(new Error(`cancel-failed-${kind}`));
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
        expect(cancelSettled, kind).toBe(true);
        expect(unhandled, kind).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('races every discovery and JWKS caller against its own call signal while stopping shared work only on the client signal', async () => {
    const clock = 1_700_000_000_000;
    const idp = await startStandInIdp({ now: () => clock });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    try {
      for (const withClientSignal of [true, false] as const) {
        const clientController = new AbortController();
        const clientOne = createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          now: () => clock,
          allowLoopbackHttp: true,
          ...(withClientSignal ? { signal: clientController.signal } : {}),
        });

        const discoveryBeforeOne = idp.counts.discovery;
        const heldOnePromise = idp.holdNextDiscovery();
        const callOneA = new AbortController();
        const callOneB = new AbortController();
        const firstDiscover = clientOne.discover({ signal: callOneA.signal });
        const secondDiscover = clientOne.discover({ signal: callOneB.signal });
        void secondDiscover.catch(() => undefined);
        const heldOne = await heldOnePromise;
        try {
          callOneA.abort();
          let firstSettled = false;
          void firstDiscover.then(
            () => {
              firstSettled = true;
            },
            () => {
              firstSettled = true;
            },
          );
          await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
          expect(firstSettled).toBe(true);
          await expect(firstDiscover).rejects.toThrow(OidcError);
          expect(heldOne.wasAborted()).toBe(false);
        } finally {
          heldOne.release();
        }
        const resolvedSecond = await secondDiscover;
        expect(resolvedSecond.issuer).toBe(idp.issuer);
        expect(idp.counts.discovery - discoveryBeforeOne).toBe(1);

        const clientTwoController = new AbortController();
        const clientTwo = createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          now: () => clock,
          allowLoopbackHttp: true,
          ...(withClientSignal ? { signal: clientTwoController.signal } : {}),
        });

        const discoveryBeforeTwo = idp.counts.discovery;
        const heldTwoPromise = idp.holdNextDiscovery();
        const callTwoA = new AbortController();
        const callTwoB = new AbortController();
        const bothA = clientTwo.discover({ signal: callTwoA.signal });
        const bothB = clientTwo.discover({ signal: callTwoB.signal });
        void bothB.catch(() => undefined);
        const heldTwo = await heldTwoPromise;

        try {
          callTwoA.abort();
          callTwoB.abort();
          let bothASettled = false;
          void bothA.then(
            () => {
              bothASettled = true;
            },
            () => {
              bothASettled = true;
            },
          );
          await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
          expect(bothASettled).toBe(true);
          await expect(bothA).rejects.toThrow(OidcError);
          await expect(bothB).rejects.toThrow(OidcError);
          expect(heldTwo.wasAborted()).toBe(false);
          expect(idp.counts.discovery - discoveryBeforeTwo).toBe(1);
        } finally {
          heldTwo.release();
        }
        await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      }

      const stopClientController = new AbortController();
      const stopClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
        signal: stopClientController.signal,
      });
      const heldStopPromise = idp.holdNextDiscovery();
      const stopCallA = new AbortController();
      const stopCallB = new AbortController();
      const pendingStopA = stopClient.discover({ signal: stopCallA.signal });
      const pendingStopB = stopClient.discover({ signal: stopCallB.signal });
      const heldStop = await heldStopPromise;

      stopClientController.abort();
      await expect(pendingStopA).rejects.toThrow(OidcError);
      await expect(pendingStopB).rejects.toThrow(OidcError);
      await heldStop.aborted;
      expect(heldStop.wasAborted()).toBe(true);
      heldStop.release();

      const nowSeconds = Math.floor(clock / 1000);
      const tokenA = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'n-jwks-a',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });
      const tokenB = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-2',
        email: 'two@example.com',
        email_verified: true,
        nonce: 'n-jwks-b',
        iat: nowSeconds,
        exp: nowSeconds + 300,
      });

      const jwksClientCtrl = new AbortController();
      const jwksClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
        signal: jwksClientCtrl.signal,
      });
      await jwksClient.discover();

      const jwksBefore = idp.counts.jwks;
      const heldJwksPromise = idp.holdNextJwks();
      const jwksSigA = new AbortController();
      const jwksSigB = new AbortController();
      const verifyA = jwksClient.verifyIdToken(tokenA, 'n-jwks-a', { signal: jwksSigA.signal });
      const verifyB = jwksClient.verifyIdToken(tokenB, 'n-jwks-b', { signal: jwksSigB.signal });
      const heldJwks = await heldJwksPromise;

      jwksSigA.abort();
      await expect(verifyA).rejects.toThrow(OidcError);
      expect(heldJwks.wasAborted()).toBe(false);

      heldJwks.release();
      expect((await verifyB).subject).toBe('person-2');
      expect(idp.counts.jwks - jwksBefore).toBe(1);

      const jwksBothCtrl = new AbortController();
      const jwksBothClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        now: () => clock,
        allowLoopbackHttp: true,
        signal: jwksBothCtrl.signal,
      });
      await jwksBothClient.discover();

      const jwksBothBefore = idp.counts.jwks;
      const heldJwksBothPromise = idp.holdNextJwks();
      const bothJwksA = new AbortController();
      const bothJwksB = new AbortController();
      const verifyBothA = jwksBothClient.verifyIdToken(tokenA, 'n-jwks-a', { signal: bothJwksA.signal });
      const verifyBothB = jwksBothClient.verifyIdToken(tokenB, 'n-jwks-b', { signal: bothJwksB.signal });
      const heldJwksBoth = await heldJwksBothPromise;

      bothJwksA.abort();
      bothJwksB.abort();
      await expect(verifyBothA).rejects.toThrow(OidcError);
      await expect(verifyBothB).rejects.toThrow(OidcError);
      expect(idp.counts.jwks - jwksBothBefore).toBe(1);
      heldJwksBoth.release();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

      expect(unhandled).toEqual([]);
    } finally {
      await idp.close();
    }
  });
});
