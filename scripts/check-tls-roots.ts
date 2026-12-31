import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect as tlsConnect, type DetailedPeerCertificate } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const defaultRootsHeaderPath = fileURLToPath(new URL('../firmware/wall/src/roots.h', import.meta.url));

export interface RootCertInfo {
  readonly pem: string;
  readonly cert: X509Certificate;
  readonly subject: string;
  readonly cn: string;
  readonly fingerprint256: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export interface ChainCertSummary {
  readonly subject: string;
  readonly cn: string;
  readonly issuer: string;
  readonly issuerCn: string;
  readonly ca: boolean;
  readonly fingerprint256: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export interface TlsVerifyResult {
  readonly ok: boolean;
  readonly host: string | null;
  readonly matchedRoot: string | null;
  readonly chain: readonly ChainCertSummary[];
  readonly daysRemaining: number | null;
  readonly minDays: number;
  readonly rootsCount: number;
  readonly error: string | null;
}

export interface LiveCheckOptions {
  readonly host: string;
  readonly port?: number;
  readonly connectHost?: string;
  readonly servername?: string;
  readonly roots?: readonly RootCertInfo[];
  readonly minDays?: number;
  readonly timeoutMs?: number;
  readonly now?: Date;
}

const pemBlockPattern = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const maxChainDepth = 16;
const msPerDay = 86_400_000;
const defaultMinDays = 7;
const defaultTimeoutMs = 10_000;

function extractCn(dn: string): string {
  for (const line of dn.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('CN=')) {
      return trimmed.slice(3);
    }
  }
  return dn.replaceAll(/\s+/g, ' ').trim();
}

function summarizeCert(cert: X509Certificate): ChainCertSummary {
  return {
    subject: cert.subject,
    cn: extractCn(cert.subject),
    issuer: cert.issuer,
    issuerCn: extractCn(cert.issuer),
    ca: cert.ca,
    fingerprint256: cert.fingerprint256,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
  };
}

function isValidAt(cert: X509Certificate, now: Date): boolean {
  const time = now.getTime();
  return cert.validFromDate.getTime() <= time && time <= cert.validToDate.getTime();
}

function signedBy(child: X509Certificate, parent: X509Certificate): boolean {
  try {
    return child.checkIssued(parent) && child.verify(parent.publicKey);
  } catch {
    return false;
  }
}

const serverAuthOid = '1.3.6.1.5.5.7.3.1';
const anyExtendedKeyUsageOid = '2.5.29.37.0';

function allowsServerAuth(cert: X509Certificate): boolean {
  const usage = cert.keyUsage;
  if (usage === undefined) return true;
  return usage.includes(serverAuthOid) || usage.includes(anyExtendedKeyUsageOid);
}

function verifyPathWithOpenssl(
  leaf: X509Certificate,
  intermediates: readonly X509Certificate[],
  root: RootCertInfo,
  now: Date,
): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'fd-x509-'));
  try {
    const rootPath = join(dir, 'root.pem');
    const leafPath = join(dir, 'leaf.pem');
    writeFileSync(rootPath, root.pem);
    writeFileSync(leafPath, leaf.toString());
    const args = ['verify', '-CAfile', rootPath];
    if (intermediates.length > 0) {
      const interPath = join(dir, 'intermediates.pem');
      writeFileSync(interPath, intermediates.map((cert) => cert.toString()).join('\n'));
      args.push('-untrusted', interPath);
    }
    args.push('-purpose', 'sslserver', '-attime', String(Math.floor(now.getTime() / 1000)), leafPath);
    execFileSync('openssl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return null;
  } catch (cause) {
    const err = cause as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const detail = `${String(err.stderr ?? '')}\n${String(err.stdout ?? '')}`.trim();
    const firstLine = detail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine ?? err.message ?? 'openssl verify failed';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function extractPemChain(pemText: string): readonly X509Certificate[] {
  const blocks = pemText.match(pemBlockPattern);
  if (blocks === null || blocks.length === 0) {
    throw new Error('No PEM certificates found.');
  }
  return blocks.map((block) => new X509Certificate(block));
}

export function extractRootsFromHeader(headerPath: string = defaultRootsHeaderPath): readonly RootCertInfo[] {
  const text = readFileSync(headerPath, 'utf8');
  const blocks = text.match(pemBlockPattern);
  if (blocks === null || blocks.length === 0) {
    throw new Error(`No PEM certificates found in ${headerPath}.`);
  }
  return blocks.map((pem) => {
    const cert = new X509Certificate(pem);
    return {
      pem,
      cert,
      subject: cert.subject,
      cn: extractCn(cert.subject),
      fingerprint256: cert.fingerprint256,
      validFrom: cert.validFrom,
      validTo: cert.validTo,
    };
  });
}

export function verifyChainAgainstRoots(
  chain: readonly X509Certificate[],
  roots: readonly RootCertInfo[],
  options: { readonly host?: string; readonly minDays?: number; readonly now?: Date } = {},
): TlsVerifyResult {
  const host = options.host ?? null;
  const minDays = options.minDays ?? defaultMinDays;
  const now = options.now ?? new Date();
  const summaries = chain.map(summarizeCert);
  const leaf = chain[0];
  if (leaf === undefined) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: [],
      daysRemaining: null,
      minDays,
      rootsCount: roots.length,
      error: 'Certificate chain is empty.',
    };
  }
  const daysRemaining = (leaf.validToDate.getTime() - now.getTime()) / msPerDay;
  if (now.getTime() < leaf.validFromDate.getTime()) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: `Leaf certificate is not yet valid (validFrom ${leaf.validFrom}).`,
    };
  }
  if (now.getTime() > leaf.validToDate.getTime()) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: `Leaf certificate has expired (validTo ${leaf.validTo}).`,
    };
  }
  if (daysRemaining < minDays) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: `Leaf certificate expires in ${daysRemaining.toFixed(1)} days, below minimum ${String(minDays)}.`,
    };
  }
  if (host !== null && leaf.checkHost(host, { subject: 'default' }) === undefined) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: `Leaf certificate does not match host "${host}".`,
    };
  }

  if (leaf.ca) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: 'Leaf certificate has CA:TRUE and is not suitable for TLS server authentication.',
    };
  }
  if (!allowsServerAuth(leaf)) {
    return {
      ok: false,
      host,
      matchedRoot: null,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: 'Leaf certificate has unsuitable certificate purpose for TLS server authentication.',
    };
  }

  let deepestCert: X509Certificate = leaf;
  let deepestDepth = 0;
  const visited = new Set<string>([leaf.fingerprint256]);
  const search = (
    current: X509Certificate,
    depth: number,
    intermediates: readonly X509Certificate[],
  ): { readonly matchedRoot: string | null; readonly purposeError: string | null } => {
    if (depth > deepestDepth) {
      deepestDepth = depth;
      deepestCert = current;
    }
    let branchPurposeError: string | null = null;
    for (const root of roots) {
      if (!isValidAt(root.cert, now)) continue;
      if (!allowsServerAuth(root.cert)) continue;
      if (
        (depth > 0 && current.fingerprint256 === root.fingerprint256) ||
        (root.cert.ca && signedBy(current, root.cert))
      ) {
        const purposeError = verifyPathWithOpenssl(leaf, intermediates, root, now);
        if (purposeError === null) {
          return { matchedRoot: root.cn, purposeError: null };
        }
        branchPurposeError = purposeError;
      }
    }
    if (depth >= maxChainDepth) {
      return { matchedRoot: null, purposeError: branchPurposeError };
    }
    for (const candidate of chain) {
      if (visited.has(candidate.fingerprint256)) continue;
      if (!isValidAt(candidate, now)) continue;
      if (!candidate.ca) continue;
      if (!allowsServerAuth(candidate)) continue;
      if (!signedBy(current, candidate)) continue;
      visited.add(candidate.fingerprint256);
      const result = search(candidate, depth + 1, [...intermediates, candidate]);
      visited.delete(candidate.fingerprint256);
      if (result.matchedRoot !== null) {
        return result;
      }
      if (result.purposeError !== null) {
        branchPurposeError = result.purposeError;
      }
    }
    return { matchedRoot: null, purposeError: branchPurposeError };
  };
  const { matchedRoot, purposeError } = search(leaf, 0, []);
  if (matchedRoot !== null) {
    return {
      ok: true,
      host,
      matchedRoot,
      chain: summaries,
      daysRemaining,
      minDays,
      rootsCount: roots.length,
      error: null,
    };
  }

  return {
    ok: false,
    host,
    matchedRoot: null,
    chain: summaries,
    daysRemaining,
    minDays,
    rootsCount: roots.length,
    error:
      purposeError !== null
        ? `Certificate chain failed TLS server purpose validation: ${purposeError}`
        : `Certificate chain does not verify to any trusted root in roots.h (stopped at "${extractCn(deepestCert.subject)}" issued by "${extractCn(deepestCert.issuer)}").`,
  };
}

function collectPeerCertificates(peer: DetailedPeerCertificate | undefined): X509Certificate[] {
  const certs: X509Certificate[] = [];
  const seen = new Set<string>();
  let current: DetailedPeerCertificate | undefined = peer;
  while (current !== undefined && certs.length < maxChainDepth) {
    if (current.raw === undefined || current.raw.byteLength === 0) break;
    const cert = new X509Certificate(current.raw);
    if (seen.has(cert.fingerprint256)) break;
    seen.add(cert.fingerprint256);
    certs.push(cert);
    const next: DetailedPeerCertificate | undefined = current.issuerCertificate;
    if (next === undefined || next === current) break;
    current = next;
  }
  return certs;
}

function probePresentedChain(
  connectHost: string,
  port: number,
  servername: string,
  timeoutMs: number,
): Promise<X509Certificate[]> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = tlsConnect({
      host: connectHost,
      port,
      servername,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    });
    const finish = (certs: X509Certificate[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(certs);
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    socket.once('secureConnect', () => {
      finish(collectPeerCertificates(socket.getPeerCertificate(true)));
    });
    socket.once('error', () => finish([]));
  });
}

export async function checkLiveTlsEndpoint(options: LiveCheckOptions): Promise<TlsVerifyResult> {
  const roots = options.roots ?? extractRootsFromHeader();
  const minDays = options.minDays ?? defaultMinDays;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const now = options.now ?? new Date();
  const port = options.port ?? 443;
  const connectHost = options.connectHost ?? options.host;
  const servername = options.servername ?? options.host;
  const ca = roots.map((root) => root.pem);

  const attempt = await new Promise<
    | { readonly ok: true; readonly certs: readonly X509Certificate[] }
    | { readonly ok: false; readonly error: string }
  >((resolveAttempt) => {
    let settled = false;
    const socket = tlsConnect({
      host: connectHost,
      port,
      servername,
      ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    });
    const finish = (
      result:
        | { readonly ok: true; readonly certs: readonly X509Certificate[] }
        | { readonly ok: false; readonly error: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveAttempt(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: `TLS connection timed out after ${String(timeoutMs)} ms.` }),
      timeoutMs,
    );
    socket.once('secureConnect', () => {
      finish({ ok: true, certs: collectPeerCertificates(socket.getPeerCertificate(true)) });
    });
    socket.once('error', (cause: Error) => {
      finish({ ok: false, error: cause.message });
    });
  });

  if (attempt.ok) {
    return verifyChainAgainstRoots(attempt.certs, roots, { host: servername, minDays, now });
  }

  const presented = await probePresentedChain(connectHost, port, servername, timeoutMs);
  const leaf = presented[0];
  const daysRemaining = leaf === undefined ? null : (leaf.validToDate.getTime() - now.getTime()) / msPerDay;
  return {
    ok: false,
    host: servername,
    matchedRoot: null,
    chain: presented.map(summarizeCert),
    daysRemaining,
    minDays,
    rootsCount: roots.length,
    error: attempt.error,
  };
}

function parseHostPort(raw: string): { readonly host: string; readonly port?: number } {
  if (raw.startsWith('[')) {
    const closeBracket = raw.indexOf(']');
    if (closeBracket < 0) {
      throw new Error(`Invalid host "${raw}".`);
    }
    const host = raw.slice(1, closeBracket);
    const tail = raw.slice(closeBracket + 1);
    if (tail.length === 0) return { host };
    if (!tail.startsWith(':')) {
      throw new Error(`Invalid host "${raw}".`);
    }
    return { host, port: parsePort(tail.slice(1)) };
  }
  const colon = raw.lastIndexOf(':');
  if (colon > 0 && raw.indexOf(':') === colon) {
    return { host: raw.slice(0, colon), port: parsePort(raw.slice(colon + 1)) };
  }
  return { host: raw };
}

function parsePort(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid port "${raw}".`);
  }
  return value;
}

function parseNonNegativeNumber(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${label} "${raw}".`);
  }
  return value;
}

function parsePositiveInteger(raw: string, label: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${label} "${raw}".`);
  }
  return value;
}

const usage = `Usage: node scripts/check-tls-roots.ts [options] [host[:port]]

Options:
  --list-roots           List embedded roots from roots.h
  --pem <file>           Verify a PEM certificate chain file instead of connecting
  --host <name[:port]>   Target hostname (and optional port)
  --port <num>           TLS port (default: 443)
  --connect-host <addr>  Override TCP connect host/IP while keeping SNI/host check
  --servername <sni>     Override TLS SNI and hostname verification target
  --roots <path>         Path to roots.h (default: firmware/wall/src/roots.h)
  --min-days <num>       Minimum remaining leaf validity days (default: 7)
  --timeout <ms>         Connect timeout in milliseconds (default: 10000)
  --json                 Print machine-readable JSON output
  -h, --help             Show this help
`;

function formatResult(result: TlsVerifyResult): string {
  const lines: string[] = [];
  if (result.ok) {
    lines.push(
      `OK: ${result.host ?? 'PEM chain'} chains to ${result.matchedRoot ?? 'trusted root'} (${result.daysRemaining?.toFixed(1) ?? '?'} days remaining, min ${String(result.minDays)}).`,
    );
  } else {
    lines.push(`FAIL: ${result.error ?? 'verification failed'}`);
  }
  for (const [index, cert] of result.chain.entries()) {
    lines.push(
      `  [${String(index)}] CN=${cert.cn} | issuer=${cert.issuerCn} | ca=${String(cert.ca)} | validTo=${cert.validTo}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function sameEntry(left: string | undefined, right: string): boolean {
  if (left === undefined || left.length === 0) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      'list-roots': { type: 'boolean' },
      pem: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'connect-host': { type: 'string' },
      servername: { type: 'string' },
      roots: { type: 'string' },
      'min-days': { type: 'string' },
      timeout: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help === true) {
    process.stdout.write(usage);
    return;
  }

  const roots = extractRootsFromHeader(values.roots ?? defaultRootsHeaderPath);
  if (values['list-roots'] === true) {
    if (values.json === true) {
      const payload = roots.map((root) => ({
        cn: root.cn,
        subject: root.subject,
        fingerprint256: root.fingerprint256,
        validFrom: root.validFrom,
        validTo: root.validTo,
      }));
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      for (const root of roots) {
        process.stdout.write(`${root.cn} | validTo=${root.validTo} | ${root.fingerprint256}\n`);
      }
    }
    return;
  }

  const minDays =
    values['min-days'] === undefined
      ? defaultMinDays
      : parseNonNegativeNumber(values['min-days'], 'min-days');
  const timeoutMs =
    values.timeout === undefined ? defaultTimeoutMs : parsePositiveInteger(values.timeout, 'timeout');

  const rawHost = values.host ?? positionals[0];
  const parsedHost = rawHost === undefined ? undefined : parseHostPort(rawHost);

  let result: TlsVerifyResult;
  if (values.pem !== undefined) {
    const chain = extractPemChain(readFileSync(values.pem, 'utf8'));
    result = verifyChainAgainstRoots(chain, roots, {
      ...(values.servername !== undefined
        ? { host: values.servername }
        : parsedHost !== undefined
          ? { host: parsedHost.host }
          : {}),
      minDays,
    });
  } else {
    if (parsedHost === undefined) {
      throw new Error('Provide --host <name[:port]>, --pem <file>, or --list-roots.');
    }
    const port = values.port === undefined ? (parsedHost.port ?? 443) : parsePort(values.port);
    result = await checkLiveTlsEndpoint({
      host: parsedHost.host,
      port,
      ...(values['connect-host'] !== undefined ? { connectHost: values['connect-host'] } : {}),
      ...(values.servername !== undefined ? { servername: values.servername } : {}),
      roots,
      minDays,
      timeoutMs,
    });
  }

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(formatResult(result));
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

if (sameEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
