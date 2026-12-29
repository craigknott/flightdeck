import type { Socket as DgramSocket } from 'node:dgram';
import { lookup as resolve } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as send } from 'undici';

export type Reach = 'public' | 'any';

export type Requester = (url: URL, init: RequestInit, reach: Reach) => Promise<Response>;

const inside = new BlockList();
const hostedInside = new BlockList();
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
const hostedExtraRanges: readonly (readonly [address: string, prefix: number, family: 'ipv4' | 'ipv6'])[] = [
  ['::', 96, 'ipv6'],
  ['0:0:0:0:ffff:0:0:0', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
  ['2002::', 16, 'ipv6'],
  ['fec0::', 10, 'ipv6'],
];
for (const [address, prefix, family] of ranges) {
  inside.addSubnet(address, prefix, family);
  hostedInside.addSubnet(address, prefix, family);
}
for (const [address, prefix, family] of hostedExtraRanges) {
  hostedInside.addSubnet(address, prefix, family);
}

const bare = (host: string) => host.replace(/^\[|\]$/g, '').split('%')[0] ?? '';

export function isPrivateAddress(address: string, publicOnly = false): boolean {
  const plain = bare(address);
  const family = isIP(plain);
  const list = publicOnly ? hostedInside : inside;
  return family !== 0 && list.check(plain, family === 4 ? 'ipv4' : 'ipv6');
}

const homeEndings = ['.local', '.lan', '.home', '.internal', '.localhost', '.home.arpa'];

export function isHomeName(host: string, publicOnly = false): boolean {
  const name = bare(host)
    .toLowerCase()
    .replace(publicOnly ? /\.+$/ : /\.$/, '');
  if (isIP(name) !== 0) return isPrivateAddress(name, publicOnly);
  return !name.includes('.') || homeEndings.some((ending) => name.endsWith(ending));
}

export function reachOf(host: string, patterns: readonly string[], publicOnly = false): Reach | undefined {
  const home = isHomeName(host, publicOnly);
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

export function createPublicLookup(lookup: typeof resolve = resolve, publicOnly = false): LookupFunction {
  return (host, options, callback) => {
    lookup(host, options, (cause, address, family) => {
      const found = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
      if (cause === null && found.some((item) => isPrivateAddress(item, publicOnly))) {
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

export function createRequester(lookup: typeof resolve = resolve, publicOnly = false): Requester {
  const agents = {
    public: new Agent({ connect: { lookup: createPublicLookup(lookup, publicOnly) } }),
    any: new Agent({ connect: { lookup } }),
  };
  return async (url, init, reach) => await send(url, { ...init, dispatcher: agents[reach] });
}

export function installDatagramGuard(target: Pick<DgramSocket, 'connect' | 'send' | 'addMembership'>): void {
  const datagramRefusal = (host: string): NodeJS.ErrnoException => {
    const refusal: NodeJS.ErrnoException = new Error(
      `${host} leads to an address that a hosted home may not reach over UDP`,
    );
    refusal.code = 'EHOMEADDRESS';
    return refusal;
  };

  target.connect = function (
    this: DgramSocket,
    _port: number,
    address?: string | (() => void),
    _callback?: () => void,
  ) {
    const host = typeof address === 'string' && address.length > 0 ? address : '127.0.0.1';
    const refusal = datagramRefusal(host);
    queueMicrotask(() => {
      this.emit('error', refusal);
    });
  };

  target.send = function (this: DgramSocket, ...args: readonly unknown[]) {
    const sliced = typeof args[1] === 'number' && typeof args[2] === 'number';
    const addrArg = sliced ? args[4] : args[2];
    const host = typeof addrArg === 'string' && addrArg.length > 0 ? addrArg : '127.0.0.1';
    const refusal = datagramRefusal(host);
    const cbArg = args.find(
      (arg): arg is (error: Error | null, bytes: number) => void => typeof arg === 'function',
    );
    if (cbArg !== undefined) {
      queueMicrotask(() => cbArg(refusal, 0));
    } else {
      queueMicrotask(() => this.emit('error', refusal));
    }
  };

  target.addMembership = function (multicastAddress: string) {
    throw datagramRefusal(multicastAddress);
  };
}
