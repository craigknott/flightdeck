import { describe, expect, it, vi } from 'vitest';
import { createOidcClient, isAllowedOidcUrl, OidcError, pkceChallenge } from '../src/oidc.ts';
import { startStandInIdp } from './support/idp.ts';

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

  it('enforces the 1 MB size limit and 10 second timeout on discovery, JWKS, and token fetches', async () => {
    const idp = await startStandInIdp();
    try {
      idp.setMisbehavior({ discoveryOversizeBytes: 1_100_000 });
      const oversizeClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      await expect(oversizeClient.discover()).rejects.toThrow(OidcError);

      idp.setMisbehavior({ jwksOversizeBytes: 1_100_000 });
      const jwksClient = createOidcClient({
        issuer: idp.issuer,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        allowLoopbackHttp: true,
      });
      const sampleToken = await idp.mintCustomToken({
        iss: idp.issuer,
        aud: idp.clientId,
        sub: 'person-1',
        email: 'someone@example.com',
        email_verified: true,
        nonce: 'nonce-1',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      await expect(jwksClient.verifyIdToken(sampleToken, 'nonce-1')).rejects.toThrow(OidcError);

      idp.setMisbehavior({ tokenHang: true });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const timeoutClient = createOidcClient({
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          allowLoopbackHttp: true,
        });
        const pending = timeoutClient.exchangeCode({
          code: 'code-1',
          redirectUri: 'https://app.example.com/callback',
          codeVerifier: 'verifier-1',
          expectedNonce: 'nonce-1',
        });
        const assertion = expect(pending).rejects.toThrow(OidcError);
        await vi.advanceTimersByTimeAsync(10_000);
        await assertion;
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
});
