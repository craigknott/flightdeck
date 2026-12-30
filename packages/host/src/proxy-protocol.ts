import { isIP } from 'node:net';
import { normalizeAddress } from '@flightdeck/server';

export const maxProxyV1Bytes = 107;

export type ProxyV1Result =
  | {
      readonly ok: true;
      readonly clientIp: string | undefined;
      readonly protocol: 'TCP4' | 'TCP6' | 'UNKNOWN';
    }
  | { readonly ok: false };

export type ProxyV1ScanResult =
  | { readonly status: 'need-more' }
  | { readonly status: 'invalid' }
  | { readonly status: 'found'; readonly headerBytes: Buffer; readonly remainder: Buffer };

const proxyPrefix = Buffer.from('PROXY ', 'ascii');
const ipv4Pattern = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const portPattern = /^(?:0|[1-9]\d{0,4})$/;

function isValidPort(raw: string): boolean {
  if (!portPattern.test(raw)) return false;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65535;
}

function isStrictIpv4(raw: string): boolean {
  return ipv4Pattern.test(raw) && isIP(raw) === 4;
}

function isStrictIpv6(raw: string): boolean {
  if (raw.includes('%') || raw.includes('[') || raw.includes(']')) return false;
  return isIP(raw) === 6;
}

export function canonicalizeClientIp(raw: string): string | undefined {
  const first = normalizeAddress(raw);
  if (first.length === 0) return undefined;
  const family = isIP(first);
  if (family === 4) return first;
  if (family !== 6) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`http://[${first}]`);
  } catch {
    return undefined;
  }
  const hostname = parsed.hostname;
  const inner = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const normalized = normalizeAddress(inner);
  return normalized.length > 0 && isIP(normalized) !== 0 ? normalized : undefined;
}

export function findProxyV1End(chunks: readonly Buffer[], totalBytes: number): ProxyV1ScanResult {
  let scanned = 0;
  let sawCr = false;

  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      const byte = chunk[i]!;
      if (sawCr) {
        if (byte !== 0x0a) {
          return { status: 'invalid' };
        }
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
        const headerEnd = scanned - 1;
        return {
          status: 'found',
          headerBytes: combined.subarray(0, headerEnd),
          remainder: combined.subarray(scanned + 1),
        };
      }
      if (scanned >= maxProxyV1Bytes - 2) {
        if (byte === 0x0d && scanned === maxProxyV1Bytes - 2) {
          sawCr = true;
          scanned += 1;
          continue;
        }
        return { status: 'invalid' };
      }
      if (byte === 0x0a) {
        return { status: 'invalid' };
      }
      if (byte === 0x0d) {
        sawCr = true;
        scanned += 1;
        continue;
      }
      if (byte < 0x20 || byte > 0x7e) {
        return { status: 'invalid' };
      }
      if (scanned < proxyPrefix.length && byte !== proxyPrefix[scanned]) {
        return { status: 'invalid' };
      }
      scanned += 1;
    }
  }

  return { status: 'need-more' };
}

export function parseProxyV1Line(lineBytes: Buffer): ProxyV1Result {
  if (lineBytes.byteLength < 13 || lineBytes.byteLength > maxProxyV1Bytes - 2) {
    return { ok: false };
  }
  for (let i = 0; i < lineBytes.byteLength; i += 1) {
    const byte = lineBytes[i]!;
    if (byte < 0x20 || byte > 0x7e) {
      return { ok: false };
    }
  }
  const line = lineBytes.toString('ascii');
  if (!line.startsWith('PROXY ')) {
    return { ok: false };
  }
  if (line === 'PROXY UNKNOWN') {
    return { ok: true, clientIp: undefined, protocol: 'UNKNOWN' };
  }
  if (line.startsWith('PROXY UNKNOWN ')) {
    const suffix = line.slice('PROXY UNKNOWN '.length);
    if (suffix.length === 0 || suffix.startsWith(' ') || suffix.endsWith(' ') || suffix.includes('  ')) {
      return { ok: false };
    }
    return { ok: true, clientIp: undefined, protocol: 'UNKNOWN' };
  }
  const parts = line.split(' ');
  if (parts.length !== 6) {
    return { ok: false };
  }
  const [, protocol, src, dst, srcPort, dstPort] = parts;
  if (
    src === undefined ||
    dst === undefined ||
    srcPort === undefined ||
    dstPort === undefined ||
    !isValidPort(srcPort) ||
    !isValidPort(dstPort)
  ) {
    return { ok: false };
  }
  if (protocol === 'TCP4') {
    if (!isStrictIpv4(src) || !isStrictIpv4(dst)) {
      return { ok: false };
    }
    return { ok: true, clientIp: src, protocol: 'TCP4' };
  }
  if (protocol === 'TCP6') {
    if (!isStrictIpv6(src) || !isStrictIpv6(dst)) {
      return { ok: false };
    }
    const normalized = canonicalizeClientIp(src);
    if (normalized === undefined) {
      return { ok: false };
    }
    return { ok: true, clientIp: normalized, protocol: 'TCP6' };
  }
  return { ok: false };
}
