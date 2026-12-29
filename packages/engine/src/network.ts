import { lookup as resolve } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as send } from 'undici';

export type Reach = 'public' | 'any';

export type Requester = (url: URL, init: RequestInit, reach: Reach) => Promise<Response>;

const inside = new BlockList();
const ranges: readonly (readonly [address: string, prefix: number, family: 'ipv4' | 'ipv6'])[] = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
];
for (const [address, prefix, family] of ranges) inside.addSubnet(address, prefix, family);

const bare = (host: string) => host.replace(/^\[|\]$/g, '').split('%')[0] ?? '';

export function isPrivateAddress(address: string): boolean {
  const plain = bare(address);
  const family = isIP(plain);
  return family !== 0 && inside.check(plain, family === 4 ? 'ipv4' : 'ipv6');
}

const homeEndings = ['.local', '.lan', '.home', '.internal', '.localhost', '.home.arpa'];

export function isHomeName(host: string): boolean {
  const name = bare(host).toLowerCase().replace(/\.+$/, '');
  if (isIP(name) !== 0) return isPrivateAddress(name);
  return !name.includes('.') || homeEndings.some((ending) => name.endsWith(ending));
}

export function reachOf(host: string, patterns: readonly string[], publicOnly = false): Reach | undefined {
  const home = isHomeName(host);
  if (publicOnly && home) return undefined;
  const named = patterns.includes(host);
  const listed =
    named ||
    patterns.some(
      (pattern) => pattern === '*' || (pattern.startsWith('*.') && host.endsWith(pattern.slice(1))),
    );
  if (publicOnly) return listed ? 'public' : undefined;
  if (patterns.includes('home') && (home || listed)) return 'any';
  if (home) return named ? 'any' : undefined;
  return listed ? 'public' : undefined;
}

function createPublicLookup(lookup: typeof resolve): LookupFunction {
  return (host, options, callback) => {
    lookup(host, options, (cause, address, family) => {
      const found = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
      if (cause === null && found.some(isPrivateAddress)) {
        const refusal: NodeJS.ErrnoException = new Error(
          `${host} leads to an address inside the home network`,
        );
        refusal.code = 'EHOMEADDRESS';
        callback(refusal, '', 4);
        return;
      }
      callback(cause, address, family);
    });
  };
}

export function createRequester(lookup: typeof resolve = resolve): Requester {
  const agents = {
    public: new Agent({ connect: { lookup: createPublicLookup(lookup) } }),
    any: new Agent({ connect: { lookup } }),
  };
  return async (url, init, reach) => await send(url, { ...init, dispatcher: agents[reach] });
}
