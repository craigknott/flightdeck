import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { isPrivateAddress } from '@flightdeck/engine';

const proxyHeaders = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'via',
  'cf-connecting-ip',
  'cf-ray',
  'true-client-ip',
  'x-envoy-external-address',
  'fly-client-ip',
] as const;

const corsHeaders = [
  'origin',
  'access-control-request-method',
  'access-control-request-headers',
  'sec-fetch-site',
] as const;

const localEndings = ['.local', '.lan', '.home', '.internal', '.localhost', '.home.arpa'] as const;
const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const portPattern = /^(?:[1-9]\d{0,4})$/;
const mappedDotted = /^(?:0{1,4}:){5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/;
const mappedShortDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/;
const mappedHex = /^(?:0{1,4}:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const mappedShortHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const badHostChars = /[\s,/\\@?#%]/;

export interface ParsedHost {
  readonly host: string;
  readonly port: string | null;
}

export interface ParsedHttpsOrigin {
  readonly origin: string;
  readonly host: string;
}

export function parseHttpsOrigin(raw: string, label = 'origin'): ParsedHttpsOrigin {
  if (typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw || hasControlChars(raw)) {
    throw new Error(`Invalid ${label}: use https://<hostname> with nothing after the host name.`);
  }
  const prefix = 'https://';
  if (!raw.toLowerCase().startsWith(prefix)) {
    throw new Error(`Invalid ${label}: ${label} must start with https:// (https://<hostname>).`);
  }
  const rest = raw.slice(prefix.length);
  if (rest.length === 0 || /[/?#@:\\]/.test(rest)) {
    throw new Error(`Invalid ${label}: use https://<hostname> without a path, port, or user.`);
  }
  const host = rest.toLowerCase();
  if (host.length > 253 || isIP(host) !== 0 || !hostnamePattern.test(host)) {
    throw new Error(`Invalid ${label}: expected https://<hostname> with a valid host name.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch (cause) {
    throw new Error(`Invalid ${label}: expected https://<hostname> with a valid host name.`, { cause });
  }
  if (parsed.hostname !== host || parsed.origin !== `https://${host}`) {
    throw new Error(`Invalid ${label}: expected https://<hostname> with a valid host name.`);
  }
  return { origin: `https://${host}`, host };
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hexPairToIpv4(highText: string, lowText: string): string {
  const high = Number.parseInt(highText, 16);
  const low = Number.parseInt(lowText, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

export function normalizeAddress(address: string | undefined): string {
  if (!address) return '';
  let plain = address.trim();
  if (plain.startsWith('[') && plain.endsWith(']')) plain = plain.slice(1, -1);
  const zone = plain.indexOf('%');
  if (zone >= 0) plain = plain.slice(0, zone);
  plain = plain.toLowerCase();
  const dotted = mappedShortDotted.exec(plain) ?? mappedDotted.exec(plain);
  if (dotted?.[1] && isIP(dotted[1]) === 4) return dotted[1];
  const hex = mappedShortHex.exec(plain) ?? mappedHex.exec(plain);
  if (hex?.[1] && hex[2]) {
    const ipv4 = hexPairToIpv4(hex[1], hex[2]);
    if (isIP(ipv4) === 4) return ipv4;
  }
  return plain;
}

export function isPrivateIp(address: string | undefined): boolean {
  const plain = normalizeAddress(address);
  return plain.length > 0 && isPrivateAddress(plain);
}

function headerValue(headers: IncomingHttpHeaders | Headers, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const value = headers[name];
  if (Array.isArray(value)) return value.join(',');
  return value;
}

function hasAnyHeader(headers: IncomingHttpHeaders | Headers, names: readonly string[]): boolean {
  return names.some((name) => {
    const value = headerValue(headers, name);
    return value !== undefined && value.trim().length > 0;
  });
}

export const hasProxyHeaders = (headers: IncomingHttpHeaders | Headers): boolean =>
  hasAnyHeader(headers, proxyHeaders);

export const hasCorsHeaders = (headers: IncomingHttpHeaders | Headers): boolean =>
  hasAnyHeader(headers, corsHeaders);

function validPort(raw: string): string | undefined {
  if (!portPattern.test(raw)) return undefined;
  const number = Number(raw);
  return number >= 1 && number <= 65535 ? raw : undefined;
}

export function parseHostHeader(raw: string | undefined): ParsedHost | undefined {
  if (!raw || raw.length === 0 || badHostChars.test(raw) || hasControlChars(raw)) return undefined;
  const lowered = raw.toLowerCase();
  if (lowered.startsWith('[')) {
    const close = lowered.indexOf(']');
    if (close < 0) return undefined;
    const inner = lowered.slice(1, close);
    if (isIP(inner) !== 6) return undefined;
    const rest = lowered.slice(close + 1);
    if (rest.length === 0) return { host: inner, port: null };
    if (!rest.startsWith(':')) return undefined;
    const port = validPort(rest.slice(1));
    return port === undefined ? undefined : { host: inner, port };
  }
  const colon = lowered.lastIndexOf(':');
  let hostPart = lowered;
  let port: string | null = null;
  if (colon >= 0) {
    if (lowered.indexOf(':') !== colon) return undefined;
    const parsedPort = validPort(lowered.slice(colon + 1));
    if (parsedPort === undefined) return undefined;
    hostPart = lowered.slice(0, colon);
    port = parsedPort;
  }
  if (hostPart.endsWith('.')) hostPart = hostPart.slice(0, -1);
  if (hostPart.length === 0 || hostPart.length > 253) return undefined;
  if (isIP(hostPart) === 4) return { host: hostPart, port };
  if (!hostnamePattern.test(hostPart)) return undefined;
  return { host: hostPart, port };
}

function normalizeAllowedHosts(extra?: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const entry of extra ?? []) {
    const parsed = parseHostHeader(entry.trim());
    if (parsed) {
      allowed.add(parsed.host);
      continue;
    }
    const plain = entry
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '');
    if (plain.length > 0) allowed.add(plain);
  }
  return allowed;
}

function isLocalName(host: string): boolean {
  if (host === 'localhost') return true;
  if (!host.includes('.')) return true;
  return localEndings.some((ending) => host.endsWith(ending));
}

export function isAllowedWallHost(rawHost: string | undefined, extra?: readonly string[]): boolean {
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  if (isPrivateIp(parsed.host)) return true;
  if (isIP(parsed.host) !== 0) return false;
  if (isLocalName(parsed.host)) return true;
  return normalizeAllowedHosts(extra).has(parsed.host);
}

export function namedHosts(entries?: readonly string[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of entries ?? []) {
    const parsed = parseHostHeader(entry.trim());
    if (parsed && isIP(parsed.host) === 0) names.add(parsed.host);
  }
  return names;
}

export function isNamedHost(rawHost: string | undefined, names?: readonly string[]): boolean {
  const parsed = parseHostHeader(rawHost);
  return !!parsed && namedHosts(names).has(parsed.host);
}

export function isAllowedDashboardHost(rawHost: string | undefined, extra?: readonly string[]): boolean {
  const parsed = parseHostHeader(rawHost);
  if (!parsed) return false;
  if (isIP(parsed.host) !== 0) return true;
  if (isLocalName(parsed.host)) return true;
  if (parsed.host.endsWith('.ts.net') && parsed.host.length > 7) return true;
  return normalizeAllowedHosts(extra).has(parsed.host);
}

export function isHostedDashboardHost(rawHost: string | undefined, expectedHost: string): boolean {
  if (!rawHost || rawHost.trim().endsWith('.')) return false;
  const parsed = parseHostHeader(rawHost);
  if (!parsed || parsed.port !== null) return false;
  return parsed.host === expectedHost;
}

export interface SameOriginInput {
  readonly host: string | undefined;
  readonly origin: string | undefined;
  readonly referer?: string | undefined;
  readonly secFetchSite?: string | undefined;
  readonly expectedOrigin?: string | undefined;
}

export function isSameOrigin({
  host,
  origin,
  referer,
  secFetchSite,
  expectedOrigin,
}: SameOriginInput): boolean {
  if (expectedOrigin !== undefined) {
    let expectedUrl: URL;
    try {
      expectedUrl = new URL(expectedOrigin);
    } catch {
      return false;
    }
    if (!isHostedDashboardHost(host, expectedUrl.hostname)) return false;
    const site = secFetchSite?.trim().toLowerCase();
    if (site !== undefined && site.length > 0 && site !== 'same-origin') return false;
    if (origin !== undefined) {
      const trimmed = origin.trim();
      if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return false;
      let originUrl: URL;
      try {
        originUrl = new URL(trimmed);
      } catch {
        return false;
      }
      return originUrl.origin === expectedUrl.origin && trimmed.toLowerCase() === expectedUrl.origin;
    }
    const fallback = referer?.trim();
    if (!fallback || fallback.toLowerCase() === 'null') return false;
    let refererUrl: URL;
    try {
      refererUrl = new URL(fallback);
    } catch {
      return false;
    }
    return refererUrl.origin === expectedUrl.origin;
  }
  const parsedHost = parseHostHeader(host);
  if (!parsedHost) return false;
  const site = secFetchSite?.trim().toLowerCase();
  if (site !== undefined && site.length > 0 && site !== 'same-origin') return false;
  const candidate = origin?.trim() || referer?.trim();
  if (!candidate || candidate.toLowerCase() === 'null') return false;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const originHost = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (originHost !== parsedHost.host) return false;
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  const originPort = url.port || defaultPort;
  const hostPort = parsedHost.port ?? defaultPort;
  return originPort === hostPort;
}
