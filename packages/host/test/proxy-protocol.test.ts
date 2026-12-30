import { describe, expect, it } from 'vitest';
import {
  canonicalizeClientIp,
  createIpRateLimiter,
  findProxyV1End,
  maxProxyV1Bytes,
  parseProxyV1Line,
} from '../src/index.ts';

describe('PROXY protocol v1 parser', () => {
  it('canonicalizes equivalent IPv6 and mapped IPv4 addresses to identical keys', () => {
    const ordinaryVariants = [
      '2001:db8::1',
      '2001:0db8:0000:0000:0000:0000:0000:0001',
      '2001:DB8::0001',
      '2001:db8:0:0::1',
    ];
    for (const variant of ordinaryVariants) {
      expect(canonicalizeClientIp(variant), variant).toBe('2001:db8::1');
      expect(parseProxyV1Line(Buffer.from(`PROXY TCP6 ${variant} 2001:db8::2 1234 443`, 'ascii'))).toEqual({
        ok: true,
        clientIp: '2001:db8::1',
        protocol: 'TCP6',
      });
    }

    const mappedVariants = [
      '203.0.113.5',
      '::ffff:203.0.113.5',
      '0:0:0:0:0:ffff:203.0.113.5',
      '::FFFF:cb00:7105',
      '0:0:0:0:0:ffff:cb00:7105',
    ];
    for (const variant of mappedVariants) {
      expect(canonicalizeClientIp(variant), variant).toBe('203.0.113.5');
    }
    expect(canonicalizeClientIp('fe80::1%eth0')).toBe('fe80::1');
    expect(canonicalizeClientIp('not-an-ip')).toBeUndefined();
  });

  it('accepts valid TCP4, TCP6, IPv4-mapped TCP6, and UNKNOWN lines up to 107 bytes', () => {
    expect(parseProxyV1Line(Buffer.from('PROXY TCP4 198.51.100.7 10.0.0.2 54321 443', 'ascii'))).toEqual({
      ok: true,
      clientIp: '198.51.100.7',
      protocol: 'TCP4',
    });

    expect(parseProxyV1Line(Buffer.from('PROXY TCP4 0.0.0.0 255.255.255.255 0 65535', 'ascii'))).toEqual({
      ok: true,
      clientIp: '0.0.0.0',
      protocol: 'TCP4',
    });

    expect(parseProxyV1Line(Buffer.from('PROXY TCP6 2001:db8::1 2001:db8::2 12345 443', 'ascii'))).toEqual({
      ok: true,
      clientIp: '2001:db8::1',
      protocol: 'TCP6',
    });

    expect(
      parseProxyV1Line(Buffer.from('PROXY TCP6 ::ffff:203.0.113.5 ::ffff:10.0.0.1 40000 443', 'ascii')),
    ).toEqual({
      ok: true,
      clientIp: '203.0.113.5',
      protocol: 'TCP6',
    });

    expect(parseProxyV1Line(Buffer.from('PROXY UNKNOWN', 'ascii'))).toEqual({
      ok: true,
      clientIp: undefined,
      protocol: 'UNKNOWN',
    });

    const maxUnknown = `PROXY UNKNOWN ${'x'.repeat(maxProxyV1Bytes - 2 - 'PROXY UNKNOWN '.length)}`;
    expect(maxUnknown.length).toBe(maxProxyV1Bytes - 2);
    expect(parseProxyV1Line(Buffer.from(maxUnknown, 'ascii'))).toEqual({
      ok: true,
      clientIp: undefined,
      protocol: 'UNKNOWN',
    });

    const maxScan = findProxyV1End([Buffer.from(`${maxUnknown}\r\nGET /`, 'ascii')], maxUnknown.length + 7);
    expect(maxScan.status).toBe('found');
    if (maxScan.status === 'found') {
      expect(maxScan.headerBytes.toString('ascii')).toBe(maxUnknown);
      expect(maxScan.remainder.toString('ascii')).toBe('GET /');
    }
  });

  it('rejects malformed, oversized, non-canonical, and non-PROXY lines', () => {
    const oversized = `PROXY UNKNOWN ${'x'.repeat(maxProxyV1Bytes - 1 - 'PROXY UNKNOWN '.length)}`;
    expect(parseProxyV1Line(Buffer.from(oversized, 'ascii'))).toEqual({ ok: false });

    const badLines = [
      '',
      'PROXY',
      'PROXY ',
      'PROXY TCP4 198.51.100.7 10.0.0.2 1234',
      'PROXY TCP4 198.51.100.7 10.0.0.2 1234 443 extra',
      'PROXY TCP4  198.51.100.7 10.0.0.2 1234 443',
      'PROXY TCP4 198.51.100.7 10.0.0.2 1234 443 ',
      'PROXY TCP4 01.2.3.4 10.0.0.2 1234 443',
      'PROXY TCP4 198.51.100.7 10.0.0.2 01234 443',
      'PROXY TCP4 198.51.100.7 10.0.0.2 65536 443',
      'PROXY TCP4 198.51.100.7 10.0.0.2 -1 443',
      'PROXY TCP4 2001:db8::1 10.0.0.2 1234 443',
      'PROXY TCP6 198.51.100.7 2001:db8::2 1234 443',
      'PROXY TCP6 [2001:db8::1] 2001:db8::2 1234 443',
      'PROXY TCP6 fe80::1%eth0 2001:db8::2 1234 443',
      'PROXY UNKNOWN ',
      'PROXY UNKNOWN  foo',
      'PROXY UNKNOWN foo ',
      'PROXY UNKNOWN foo  bar',
      'PROXY UNKNOWN foo\tbar',
      'PROXY UDP4 198.51.100.7 10.0.0.2 1234 443',
      'proxy TCP4 198.51.100.7 10.0.0.2 1234 443',
      'GET / HTTP/1.1',
    ];
    for (const line of badLines) {
      expect(parseProxyV1Line(Buffer.from(line, 'ascii')), line).toEqual({ ok: false });
    }

    expect(parseProxyV1Line(Buffer.from('PROXY UNKNOWN \u0000', 'latin1'))).toEqual({ ok: false });
    expect(parseProxyV1Line(Buffer.from('PROXY UNKNOWN \u007f', 'latin1'))).toEqual({ ok: false });
    expect(parseProxyV1Line(Buffer.from('PROXY UNKNOWN \u0080', 'latin1'))).toEqual({ ok: false });
  });

  it('scans incrementally across chunk boundaries and rejects bare LF, bare CR, and overflow', () => {
    const line = 'PROXY TCP4 203.0.113.5 10.0.0.1 12345 443\r\nGET /healthz HTTP/1.0\r\n';
    const chunks: Buffer[] = [];
    let total = 0;
    let found: ReturnType<typeof findProxyV1End> | undefined;
    for (let i = 0; i < line.length; i += 1) {
      const piece = Buffer.from(line[i]!, 'ascii');
      chunks.push(piece);
      total += piece.length;
      const result = findProxyV1End(chunks, total);
      if (result.status !== 'need-more') {
        found = result;
        break;
      }
    }
    expect(found?.status).toBe('found');
    if (found?.status === 'found') {
      expect(found.headerBytes.toString('ascii')).toBe('PROXY TCP4 203.0.113.5 10.0.0.1 12345 443');
      expect(found.remainder.toString('ascii')).toBe('');
    }

    expect(findProxyV1End([Buffer.from('PROXY UNKNOWN\n', 'ascii')], 14)).toEqual({ status: 'invalid' });
    expect(findProxyV1End([Buffer.from('PROXY UNKNOWN\rX', 'ascii')], 15)).toEqual({ status: 'invalid' });
    expect(findProxyV1End([Buffer.from('GET / HTTP/1.1\r\n', 'ascii')], 16)).toEqual({ status: 'invalid' });
    expect(findProxyV1End([Buffer.from('PROXY UNKNOWN\r', 'ascii')], 14)).toEqual({ status: 'need-more' });

    const tooLong = `PROXY UNKNOWN ${'a'.repeat(maxProxyV1Bytes - 'PROXY UNKNOWN '.length)}`;
    expect(findProxyV1End([Buffer.from(tooLong, 'ascii')], tooLong.length)).toEqual({ status: 'invalid' });
    const exact106WithCr = `PROXY UNKNOWN ${'a'.repeat(maxProxyV1Bytes - 2 - 'PROXY UNKNOWN '.length)}\r`;
    expect(exact106WithCr.length).toBe(maxProxyV1Bytes - 1);
    expect(findProxyV1End([Buffer.from(exact106WithCr, 'ascii')], exact106WithCr.length)).toEqual({
      status: 'need-more',
    });
    const exact108WithCr = `PROXY UNKNOWN ${'a'.repeat(maxProxyV1Bytes - 1 - 'PROXY UNKNOWN '.length)}\r\n`;
    expect(exact108WithCr.length).toBe(maxProxyV1Bytes + 1);
    expect(findProxyV1End([Buffer.from(exact108WithCr, 'ascii')], exact108WithCr.length)).toEqual({
      status: 'invalid',
    });
  });
});

describe('IP rate limiter', () => {
  it('validates options, enforces window limits, handles clock rollback, and bounds tracked keys', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createIpRateLimiter({ limit: bad, windowMs: 1_000 })).toThrow(
        'Invalid rate limiter limit.',
      );
      expect(() => createIpRateLimiter({ limit: 1, windowMs: bad })).toThrow(
        'Invalid rate limiter windowMs.',
      );
      expect(() => createIpRateLimiter({ limit: 1, windowMs: 1_000, maxKeys: bad })).toThrow(
        'Invalid rate limiter maxKeys.',
      );
    }

    let now = 10_000;
    const limiter = createIpRateLimiter({ limit: 2, windowMs: 60_000, maxKeys: 3, now: () => now });
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(limiter.take('198.51.100.2')).toEqual({ allowed: true, retryAfterSeconds: 0 });

    now = 35_000;
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: false, retryAfterSeconds: 35 });

    now = 70_000;
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });

    now = 5_000;
    expect(limiter.take('198.51.100.1')).toEqual({ allowed: true, retryAfterSeconds: 0 });

    limiter.take('198.51.100.3');
    limiter.take('198.51.100.4');
    expect(limiter.size).toBe(3);
    limiter.take('198.51.100.5');
    expect(limiter.size).toBe(3);
  });
});
