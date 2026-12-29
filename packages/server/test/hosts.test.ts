import { describe, expect, it } from 'vitest';
import {
  hasCorsHeaders,
  hasProxyHeaders,
  isAllowedDashboardHost,
  isAllowedWallHost,
  isNamedHost,
  isPrivateIp,
  namedHosts,
  isSameOrigin,
  normalizeAddress,
  parseHostHeader,
} from '../src/hosts.ts';

describe('normalizeAddress', () => {
  it('normalizes IPv4, IPv6, brackets, zones, and IPv4-mapped addresses', () => {
    expect(normalizeAddress(undefined)).toBe('');
    expect(normalizeAddress(' 192.168.1.20 ')).toBe('192.168.1.20');
    expect(normalizeAddress('[::1]')).toBe('::1');
    expect(normalizeAddress('[FE80::1%en0]')).toBe('fe80::1');
    expect(normalizeAddress('::ffff:192.168.1.20')).toBe('192.168.1.20');
    expect(normalizeAddress('0:0:0:0:0:ffff:192.168.1.20')).toBe('192.168.1.20');
    expect(normalizeAddress('::ffff:c0a8:0114')).toBe('192.168.1.20');
    expect(normalizeAddress('0000:0000:0000:0000:0000:ffff:0808:0808')).toBe('8.8.8.8');
  });
});

describe('isPrivateIp', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.5',
    '172.16.4.1',
    '192.168.1.236',
    '100.64.0.1',
    '169.254.1.2',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1%en0',
    '::ffff:192.168.1.236',
    '::ffff:c0a8:01ec',
    '::ffff:127.0.0.1',
  ])('accepts private address %s', (address) => {
    expect(isPrivateIp(address)).toBe(true);
  });

  it.each([
    undefined,
    '',
    '8.8.8.8',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '::ffff:0808:0808',
    'not-an-ip',
  ])('rejects non-private address %s', (address) => {
    expect(isPrivateIp(address)).toBe(false);
  });
});

describe('proxy and CORS headers', () => {
  it('detects proxy headers on Node objects and Fetch Headers', () => {
    expect(hasProxyHeaders({})).toBe(false);
    expect(hasProxyHeaders({ 'x-forwarded-for': '203.0.113.10' })).toBe(true);
    expect(hasProxyHeaders({ forwarded: 'for=192.0.2.1' })).toBe(true);
    expect(hasProxyHeaders({ via: '1.1 proxy' })).toBe(true);
    expect(hasProxyHeaders({ 'cf-connecting-ip': '198.51.100.1' })).toBe(true);
    expect(hasProxyHeaders({ 'x-real-ip': '   ' })).toBe(false);
    expect(hasProxyHeaders(new Headers({ 'X-Forwarded-Host': 'example.com' }))).toBe(true);
  });

  it('detects CORS and Fetch metadata headers', () => {
    expect(hasCorsHeaders({})).toBe(false);
    expect(hasCorsHeaders({ origin: 'http://evil.example' })).toBe(true);
    expect(hasCorsHeaders({ 'sec-fetch-site': 'cross-site' })).toBe(true);
    expect(hasCorsHeaders({ 'access-control-request-method': 'GET' })).toBe(true);
    expect(hasCorsHeaders(new Headers({ Origin: 'http://localhost:8770' }))).toBe(true);
  });
});

describe('parseHostHeader', () => {
  it('parses IPv4, bracketed IPv6, and hostnames with optional ports', () => {
    expect(parseHostHeader('192.168.1.10:8770')).toEqual({ host: '192.168.1.10', port: '8770' });
    expect(parseHostHeader('[::1]:8771')).toEqual({ host: '::1', port: '8771' });
    expect(parseHostHeader('[::1]')).toEqual({ host: '::1', port: null });
    expect(parseHostHeader('Wall.Local.')).toEqual({ host: 'wall.local', port: null });
    expect(parseHostHeader('localhost:8771')).toEqual({ host: 'localhost', port: '8771' });
  });

  it.each([
    undefined,
    '',
    'evil.com/foo',
    'user@localhost',
    'localhost:0',
    'localhost:080',
    'localhost:99999',
    'localhost:abc',
    '[::1',
    'a b.local',
    'a,b',
    'localhost\r\nX-Test: 1',
    '::1',
    'host%20name',
  ])('rejects malformed host %s', (raw) => {
    expect(parseHostHeader(raw)).toBeUndefined();
  });
});

describe('host allowlists', () => {
  it('allows private IPs, local names, and explicit entries for the wall server', () => {
    expect(isAllowedWallHost('192.168.1.10:8770')).toBe(true);
    expect(isAllowedWallHost('127.0.0.1:8770')).toBe(true);
    expect(isAllowedWallHost('[::1]:8770')).toBe(true);
    expect(isAllowedWallHost('flightdeck.local:8770')).toBe(true);
    expect(isAllowedWallHost('flightdeck:8770')).toBe(true);
    expect(isAllowedWallHost('wall.example.com:8770')).toBe(false);
    expect(isAllowedWallHost('wall.example.com:8770', ['wall.example.com'])).toBe(true);
    expect(isAllowedWallHost('8.8.8.8:8770')).toBe(false);
    expect(isAllowedWallHost('8.8.8.8:8770', ['8.8.8.8'])).toBe(false);
    expect(isAllowedWallHost('home.ts.net:8770')).toBe(false);
    expect(isAllowedWallHost(undefined)).toBe(false);
  });

  it('allows any IP literal, local names, Tailscale names, and explicit entries for the dashboard', () => {
    expect(isAllowedDashboardHost('127.0.0.1:8771')).toBe(true);
    expect(isAllowedDashboardHost('203.0.113.10:8771')).toBe(true);
    expect(isAllowedDashboardHost('[fd00::1]:8771')).toBe(true);
    expect(isAllowedDashboardHost('localhost:8771')).toBe(true);
    expect(isAllowedDashboardHost('mac.tail1234.ts.net')).toBe(true);
    expect(isAllowedDashboardHost('.ts.net')).toBe(false);
    expect(isAllowedDashboardHost('evil.example.com')).toBe(false);
    expect(isAllowedDashboardHost('panel.example.com', ['panel.example.com'])).toBe(true);
    expect(isAllowedDashboardHost('evil.example.com:8771/x')).toBe(false);
  });
});

describe('the name of a server that pairs by number', () => {
  const names = ['K7M2Q9XW4D.example.com.', ' wall.example.com:8770 '];

  it('is a name: an address, a link, and an empty entry name nothing', () => {
    expect([...namedHosts(names)]).toEqual(['k7m2q9xw4d.example.com', 'wall.example.com']);
    const none = [
      '10.1.2.3',
      '203.0.113.10:8770',
      '[fd00::1]',
      'fd00::1',
      'https://wall.example.com',
      ' ',
      '',
    ];
    expect(namedHosts(none).size).toBe(0);
    expect(namedHosts().size).toBe(0);
  });

  it('is the only thing a Host line may name', () => {
    expect(isNamedHost('k7m2q9xw4d.example.com', names)).toBe(true);
    expect(isNamedHost('K7M2Q9XW4D.EXAMPLE.COM.:8770', names)).toBe(true);
    expect(isNamedHost('wall.example.com', names)).toBe(true);
    expect(isNamedHost('other.example.com', names)).toBe(false);
    expect(isNamedHost('example.com', names)).toBe(false);
    expect(isNamedHost(undefined, names)).toBe(false);
    expect(isNamedHost('', names)).toBe(false);
    expect(isNamedHost('k7m2q9xw4d.example.com/x', names)).toBe(false);
    for (const address of ['10.1.2.3', '127.0.0.1:8770', '203.0.113.10', '[::1]:8770', '[fd00::1]']) {
      expect(isNamedHost(address, names)).toBe(false);
      expect(isNamedHost(address, [...names, address])).toBe(false);
    }
    expect(isNamedHost('localhost', names)).toBe(false);
    expect(isNamedHost('flightdeck.local', names)).toBe(false);
  });
});

describe('isSameOrigin', () => {
  it('accepts matching http/https origins and referer fallback', () => {
    expect(isSameOrigin({ host: 'localhost:8771', origin: 'http://localhost:8771' })).toBe(true);
    expect(isSameOrigin({ host: 'localhost', origin: 'http://localhost:80' })).toBe(true);
    expect(isSameOrigin({ host: 'mac.ts.net', origin: 'https://mac.ts.net:443' })).toBe(true);
    expect(isSameOrigin({ host: '[::1]:8771', origin: 'http://[::1]:8771' })).toBe(true);
    expect(
      isSameOrigin({
        host: 'localhost:8771',
        origin: undefined,
        referer: 'http://localhost:8771/settings',
        secFetchSite: 'same-origin',
      }),
    ).toBe(true);
  });

  it('rejects cross-origin, null, missing, port-mismatch, and cross-site requests', () => {
    expect(isSameOrigin({ host: 'localhost:8771', origin: 'http://evil.com' })).toBe(false);
    expect(isSameOrigin({ host: 'localhost:8771', origin: 'http://localhost:8770' })).toBe(false);
    expect(isSameOrigin({ host: 'localhost:8771', origin: 'null' })).toBe(false);
    expect(isSameOrigin({ host: 'localhost:8771', origin: undefined })).toBe(false);
    expect(
      isSameOrigin({
        host: 'localhost:8771',
        origin: 'http://localhost:8771',
        secFetchSite: 'cross-site',
      }),
    ).toBe(false);
    expect(
      isSameOrigin({
        host: 'localhost:8771',
        origin: 'http://localhost:8771',
        secFetchSite: 'same-site',
      }),
    ).toBe(false);
    expect(isSameOrigin({ host: 'localhost:8771', origin: 'ftp://localhost:8771' })).toBe(false);
  });
});
