import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  checkLiveTlsEndpoint,
  defaultRootsHeaderPath,
  extractPemChain,
  extractRootsFromHeader,
  type RootCertInfo,
  verifyChainAgainstRoots,
} from './check-tls-roots.ts';

function openssl(args: readonly string[], cwd: string): void {
  execFileSync('openssl', [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

interface EphemeralPki {
  readonly dir: string;
  readonly rootPem: string;
  readonly rootInfo: RootCertInfo;
  readonly leafKeyPem: string;
  readonly leafCertPem: string;
  readonly interCertPem: string;
  readonly fullChainPem: string;
  readonly fullChainPath: string;
  readonly untrustedRootPem: string;
  readonly crossSignedBadInterPem: string;
  readonly untrustedKeyPem: string;
  readonly untrustedLeafPem: string;
  readonly untrustedChainPath: string;
  readonly shortKeyPem: string;
  readonly shortLeafPem: string;
  readonly clientAuthKeyPem: string;
  readonly clientAuthLeafPem: string;
  readonly crlOnlyLeafPem: string;
  readonly nonCaInterChain: readonly X509Certificate[];
}

function makeEphemeralPki(): EphemeralPki {
  const dir = mkdtempSync(join(tmpdir(), 'fd-tls-check-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  const caConfig = join(dir, 'ca.cnf');
  writeFileSync(
    caConfig,
    [
      '[req]',
      'distinguished_name = dn',
      '[dn]',
      '[v3_ca]',
      'basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,keyCertSign,cRLSign',
      '',
    ].join('\n'),
  );
  const caExt = join(dir, 'ca.ext');
  writeFileSync(caExt, 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  const nonCaExt = join(dir, 'nonca.ext');
  writeFileSync(nonCaExt, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n');
  const leafExt = join(dir, 'leaf.ext');
  writeFileSync(
    leafExt,
    'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:app.example.test\n',
  );

  openssl(['genrsa', '-out', 'root.key', '2048'], dir);
  openssl(
    [
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      'root.key',
      '-sha256',
      '-days',
      '365',
      '-subj',
      '/CN=Test Trusted Root',
      '-config',
      caConfig,
      '-extensions',
      'v3_ca',
      '-out',
      'root.pem',
    ],
    dir,
  );

  openssl(['genrsa', '-out', 'inter.key', '2048'], dir);
  openssl(
    ['req', '-new', '-key', 'inter.key', '-subj', '/CN=Test Intermediate CA', '-out', 'inter.csr'],
    dir,
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'inter.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-days',
      '180',
      '-sha256',
      '-extfile',
      caExt,
      '-out',
      'inter.pem',
    ],
    dir,
  );

  openssl(['genrsa', '-out', 'leaf.key', '2048'], dir);
  openssl(['req', '-new', '-key', 'leaf.key', '-subj', '/CN=app.example.test', '-out', 'leaf.csr'], dir);
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'inter.pem',
      '-CAkey',
      'inter.key',
      '-CAcreateserial',
      '-days',
      '60',
      '-sha256',
      '-extfile',
      leafExt,
      '-out',
      'leaf.pem',
    ],
    dir,
  );

  openssl(['genrsa', '-out', 'badroot.key', '2048'], dir);
  openssl(
    [
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      'badroot.key',
      '-sha256',
      '-days',
      '365',
      '-subj',
      '/CN=Untrusted Root',
      '-config',
      caConfig,
      '-extensions',
      'v3_ca',
      '-out',
      'badroot.pem',
    ],
    dir,
  );
  openssl(['genrsa', '-out', 'badleaf.key', '2048'], dir);
  openssl(
    ['req', '-new', '-key', 'badleaf.key', '-subj', '/CN=app.example.test', '-out', 'badleaf.csr'],
    dir,
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'badleaf.csr',
      '-CA',
      'badroot.pem',
      '-CAkey',
      'badroot.key',
      '-CAcreateserial',
      '-days',
      '60',
      '-sha256',
      '-extfile',
      leafExt,
      '-out',
      'badleaf.pem',
    ],
    dir,
  );

  openssl(['genrsa', '-out', 'short.key', '2048'], dir);
  openssl(['req', '-new', '-key', 'short.key', '-subj', '/CN=app.example.test', '-out', 'short.csr'], dir);
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'short.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-days',
      '2',
      '-sha256',
      '-extfile',
      leafExt,
      '-out',
      'short.pem',
    ],
    dir,
  );

  openssl(['genrsa', '-out', 'nonca.key', '2048'], dir);
  openssl(['req', '-new', '-key', 'nonca.key', '-subj', '/CN=Non-CA Inter', '-out', 'nonca.csr'], dir);
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'nonca.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-days',
      '180',
      '-sha256',
      '-extfile',
      nonCaExt,
      '-out',
      'nonca.pem',
    ],
    dir,
  );
  openssl(['genrsa', '-out', 'noncaleaf.key', '2048'], dir);
  openssl(
    ['req', '-new', '-key', 'noncaleaf.key', '-subj', '/CN=app.example.test', '-out', 'noncaleaf.csr'],
    dir,
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'noncaleaf.csr',
      '-CA',
      'nonca.pem',
      '-CAkey',
      'nonca.key',
      '-CAcreateserial',
      '-days',
      '30',
      '-sha256',
      '-extfile',
      leafExt,
      '-out',
      'noncaleaf.pem',
    ],
    dir,
  );

  openssl(
    [
      'x509',
      '-req',
      '-in',
      'inter.csr',
      '-CA',
      'badroot.pem',
      '-CAkey',
      'badroot.key',
      '-CAcreateserial',
      '-days',
      '180',
      '-sha256',
      '-extfile',
      caExt,
      '-out',
      'inter-bad.pem',
    ],
    dir,
  );
  const clientAuthExt = join(dir, 'clientauth.ext');
  writeFileSync(
    clientAuthExt,
    'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\nsubjectAltName=DNS:app.example.test\n',
  );
  openssl(['genrsa', '-out', 'clientauth.key', '2048'], dir);
  openssl(
    ['req', '-new', '-key', 'clientauth.key', '-subj', '/CN=app.example.test', '-out', 'clientauth.csr'],
    dir,
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'clientauth.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-days',
      '30',
      '-sha256',
      '-extfile',
      clientAuthExt,
      '-out',
      'clientauth.pem',
    ],
    dir,
  );

  const crlOnlyExt = join(dir, 'crlonly.ext');
  writeFileSync(
    crlOnlyExt,
    'basicConstraints=CA:FALSE\nkeyUsage=critical,cRLSign\nsubjectAltName=DNS:app.example.test\n',
  );
  openssl(['genrsa', '-out', 'crlonly.key', '2048'], dir);
  openssl(
    ['req', '-new', '-key', 'crlonly.key', '-subj', '/CN=app.example.test', '-out', 'crlonly.csr'],
    dir,
  );
  openssl(
    [
      'x509',
      '-req',
      '-in',
      'crlonly.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'root.key',
      '-CAcreateserial',
      '-days',
      '30',
      '-sha256',
      '-extfile',
      crlOnlyExt,
      '-out',
      'crlonly.pem',
    ],
    dir,
  );

  const rootPem = readFileSync(join(dir, 'root.pem'), 'utf8');
  const rootCert = new X509Certificate(rootPem);
  const rootInfo: RootCertInfo = {
    pem: rootPem,
    cert: rootCert,
    subject: rootCert.subject,
    cn: 'Test Trusted Root',
    fingerprint256: rootCert.fingerprint256,
    validFrom: rootCert.validFrom,
    validTo: rootCert.validTo,
  };
  const leafCertPem = readFileSync(join(dir, 'leaf.pem'), 'utf8');
  const interCertPem = readFileSync(join(dir, 'inter.pem'), 'utf8');
  const fullChainPem = `${leafCertPem}\n${interCertPem}`;
  const fullChainPath = join(dir, 'fullchain.pem');
  writeFileSync(fullChainPath, fullChainPem);
  const untrustedLeafPem = readFileSync(join(dir, 'badleaf.pem'), 'utf8');
  const untrustedRootPem = readFileSync(join(dir, 'badroot.pem'), 'utf8');
  const untrustedChainPath = join(dir, 'badchain.pem');
  writeFileSync(untrustedChainPath, `${untrustedLeafPem}\n${untrustedRootPem}`);

  return {
    dir,
    rootPem,
    rootInfo,
    leafKeyPem: readFileSync(join(dir, 'leaf.key'), 'utf8'),
    leafCertPem,
    interCertPem,
    fullChainPem,
    fullChainPath,
    untrustedRootPem,
    crossSignedBadInterPem: readFileSync(join(dir, 'inter-bad.pem'), 'utf8'),
    untrustedKeyPem: readFileSync(join(dir, 'badleaf.key'), 'utf8'),
    untrustedLeafPem,
    untrustedChainPath,
    shortKeyPem: readFileSync(join(dir, 'short.key'), 'utf8'),
    shortLeafPem: readFileSync(join(dir, 'short.pem'), 'utf8'),
    clientAuthKeyPem: readFileSync(join(dir, 'clientauth.key'), 'utf8'),
    clientAuthLeafPem: readFileSync(join(dir, 'clientauth.pem'), 'utf8'),
    crlOnlyLeafPem: readFileSync(join(dir, 'crlonly.pem'), 'utf8'),
    nonCaInterChain: [
      new X509Certificate(readFileSync(join(dir, 'noncaleaf.pem'), 'utf8')),
      new X509Certificate(readFileSync(join(dir, 'nonca.pem'), 'utf8')),
    ],
  };
}

describe('check-tls-roots', () => {
  it('extracts all 6 embedded roots from firmware/wall/src/roots.h', () => {
    const roots = extractRootsFromHeader(defaultRootsHeaderPath);
    expect(roots.map((root) => root.cn)).toEqual([
      'ISRG Root X1',
      'ISRG Root X2',
      'Root YE',
      'Root YR',
      'GTS Root R1',
      'GTS Root R4',
    ]);
  });

  it('verifies valid chains and rejects untrusted, mismatched, expired, short, and non-CA chains', () => {
    const pki = makeEphemeralPki();
    const chain = extractPemChain(pki.fullChainPem);

    const ok = verifyChainAgainstRoots(chain, [pki.rootInfo], { host: 'app.example.test', minDays: 7 });
    expect(ok.ok).toBe(true);
    expect(ok.matchedRoot).toBe('Test Trusted Root');
    expect(ok.error).toBeNull();
    expect(ok.chain.map((entry) => entry.cn)).toEqual(['app.example.test', 'Test Intermediate CA']);

    const untrusted = verifyChainAgainstRoots(extractPemChain(pki.untrustedLeafPem), [pki.rootInfo], {
      host: 'app.example.test',
    });
    expect(untrusted.ok).toBe(false);
    expect(untrusted.error).toMatch(/trusted root/i);

    const wrongHost = verifyChainAgainstRoots(chain, [pki.rootInfo], { host: 'other.example.test' });
    expect(wrongHost.ok).toBe(false);
    expect(wrongHost.error).toMatch(/does not match host/i);

    const expired = verifyChainAgainstRoots(chain, [pki.rootInfo], {
      host: 'app.example.test',
      now: new Date(Date.now() + 90 * 86_400_000),
    });
    expect(expired.ok).toBe(false);
    expect(expired.error).toMatch(/expired/i);

    const notYetValid = verifyChainAgainstRoots(chain, [pki.rootInfo], {
      host: 'app.example.test',
      now: new Date(Date.now() - 10 * 86_400_000),
    });
    expect(notYetValid.ok).toBe(false);
    expect(notYetValid.error).toMatch(/not yet valid/i);

    const shortLeaf = verifyChainAgainstRoots(extractPemChain(pki.shortLeafPem), [pki.rootInfo], {
      host: 'app.example.test',
      minDays: 7,
    });
    expect(shortLeaf.ok).toBe(false);
    expect(shortLeaf.error).toMatch(/below minimum/i);

    const nonCa = verifyChainAgainstRoots(pki.nonCaInterChain, [pki.rootInfo], {
      host: 'app.example.test',
    });
    expect(nonCa.ok).toBe(false);
    expect(nonCa.error).toMatch(/trusted root/i);

    const crossSignedChain = [
      new X509Certificate(pki.leafCertPem),
      new X509Certificate(pki.crossSignedBadInterPem),
      new X509Certificate(pki.untrustedRootPem),
      new X509Certificate(pki.interCertPem),
    ];
    const crossSigned = verifyChainAgainstRoots(crossSignedChain, [pki.rootInfo], {
      host: 'app.example.test',
      minDays: 7,
    });
    expect(crossSigned.ok).toBe(true);
    expect(crossSigned.matchedRoot).toBe('Test Trusted Root');
    expect(crossSigned.error).toBeNull();

    const clientAuthOffline = verifyChainAgainstRoots(
      extractPemChain(pki.clientAuthLeafPem),
      [pki.rootInfo],
      {
        host: 'app.example.test',
        minDays: 7,
      },
    );
    expect(clientAuthOffline.ok).toBe(false);
    expect(clientAuthOffline.error).toMatch(/purpose/i);

    const crlOnlyOffline = verifyChainAgainstRoots(extractPemChain(pki.crlOnlyLeafPem), [pki.rootInfo], {
      host: 'app.example.test',
      minDays: 7,
    });
    expect(crlOnlyOffline.ok).toBe(false);
    expect(crlOnlyOffline.error).toMatch(/purpose/i);
  });

  it('checks live loopback TLS endpoints including failure chain diagnostics', async () => {
    const pki = makeEphemeralPki();
    const listen = async (key: string, cert: string) => {
      const server = createTlsServer({ key, cert }, (socket) => socket.end());
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
      return (server.address() as AddressInfo).port;
    };

    const trustedPort = await listen(pki.leafKeyPem, pki.fullChainPem);
    const untrustedPort = await listen(pki.untrustedKeyPem, pki.untrustedLeafPem);
    const shortPort = await listen(pki.shortKeyPem, pki.shortLeafPem);
    const clientAuthPort = await listen(pki.clientAuthKeyPem, pki.clientAuthLeafPem);

    const ok = await checkLiveTlsEndpoint({
      host: 'app.example.test',
      connectHost: '127.0.0.1',
      port: trustedPort,
      roots: [pki.rootInfo],
      minDays: 7,
    });
    expect(ok.ok).toBe(true);
    expect(ok.matchedRoot).toBe('Test Trusted Root');

    const badRoot = await checkLiveTlsEndpoint({
      host: 'app.example.test',
      connectHost: '127.0.0.1',
      port: untrustedPort,
      roots: [pki.rootInfo],
      minDays: 7,
    });
    expect(badRoot.ok).toBe(false);
    expect(badRoot.chain.length).toBeGreaterThan(0);
    expect(badRoot.chain[0]?.issuerCn).toBe('Untrusted Root');

    const wrongSni = await checkLiveTlsEndpoint({
      host: 'other.example.test',
      connectHost: '127.0.0.1',
      port: trustedPort,
      roots: [pki.rootInfo],
      minDays: 7,
    });
    expect(wrongSni.ok).toBe(false);
    expect(wrongSni.error).toBeTruthy();

    const tooSoon = await checkLiveTlsEndpoint({
      host: 'app.example.test',
      connectHost: '127.0.0.1',
      port: shortPort,
      roots: [pki.rootInfo],
      minDays: 7,
    });
    expect(tooSoon.ok).toBe(false);
    expect(tooSoon.error).toMatch(/below minimum/i);

    const clientAuthLive = await checkLiveTlsEndpoint({
      host: 'app.example.test',
      connectHost: '127.0.0.1',
      port: clientAuthPort,
      roots: [pki.rootInfo],
      minDays: 7,
    });
    expect(clientAuthLive.ok).toBe(false);
    expect(clientAuthLive.error).toMatch(/purpose/i);
  });

  it('supports --list-roots --json and --pem --json on the CLI', () => {
    const pki = makeEphemeralPki();
    const scriptPath = resolve(process.cwd(), 'scripts', 'check-tls-roots.ts');

    const listRun = spawnSync(process.execPath, [scriptPath, '--list-roots', '--json'], {
      encoding: 'utf8',
    });
    expect(listRun.status).toBe(0);
    const roots = JSON.parse(listRun.stdout) as Array<{ cn: string }>;
    expect(roots).toHaveLength(6);

    const rootHeader = join(pki.dir, 'test-roots.h');
    writeFileSync(rootHeader, `static const char ROOTS[] = R"PEM(${pki.rootPem})PEM";\n`);

    const pemOk = spawnSync(
      process.execPath,
      [scriptPath, '--pem', pki.fullChainPath, '--host', 'app.example.test', '--roots', rootHeader, '--json'],
      { encoding: 'utf8' },
    );
    expect(pemOk.status).toBe(0);
    const okBody = JSON.parse(pemOk.stdout) as { ok: boolean; matchedRoot: string };
    expect(okBody).toMatchObject({ ok: true, matchedRoot: 'Test Trusted Root' });

    const pemFail = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--pem',
        pki.untrustedChainPath,
        '--host',
        'app.example.test',
        '--roots',
        rootHeader,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(pemFail.status).toBe(1);
    const failBody = JSON.parse(pemFail.stdout) as { ok: boolean };
    expect(failBody.ok).toBe(false);
  });
});
