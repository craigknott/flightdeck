import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const wallKeyBytes = 32;
export const streamTagBytes = 16;
export const challengeLife = 30_000;
const signedMost = 320;
const signaturePattern = /^(.{1,320})&sig=([0-9a-f]{64})$/s;
const noncePattern = /^[0-9a-f]{32}$/;
const wallNoncePattern = /^[0-9a-f]{16}$/;
const counterPattern = /&c=([1-9]\d{0,9})$/;

export const newWallKey = (): string => randomBytes(wallKeyBytes).toString('hex');

export const mac = (key: Uint8Array, text: string | Uint8Array): Buffer =>
  createHmac('sha256', key).update(text).digest();

const same = (one: Uint8Array, two: Uint8Array): boolean =>
  one.length === two.length && timingSafeEqual(one, two);

export function signTarget(key: Uint8Array, target: string): string {
  if (Buffer.byteLength(target, 'latin1') > signedMost) throw new Error('This request is too long to sign.');
  return `${target}&sig=${mac(key, Buffer.from(target, 'latin1')).toString('hex')}`;
}

export function signedPart(key: Uint8Array, target: string): string | undefined {
  const found = signaturePattern.exec(target);
  const [, signed, signature] = found ?? [];
  if (signed === undefined || signature === undefined) return undefined;
  const right = mac(key, Buffer.from(signed, 'latin1'));
  return same(right, Buffer.from(signature, 'hex')) ? signed : undefined;
}

export const counterOf = (signed: string): number | undefined => {
  const digits = counterPattern.exec(signed)?.[1];
  return digits === undefined ? undefined : Number(digits);
};

export interface SessionKeys {
  readonly proof: Buffer;
  readonly session: Buffer;
}

export function sessionKeys(key: Uint8Array, id: string, nonce: string, wallNonce: string): SessionKeys {
  return {
    proof: mac(key, `server\n${id}\n${nonce}\n${wallNonce}`),
    session: mac(key, `session\n${id}\n${nonce}\n${wallNonce}`),
  };
}

export function seal(session: Uint8Array, kind: string, body: Uint8Array): Buffer {
  const inner = Buffer.concat([Buffer.from(kind, 'latin1'), body]);
  return Buffer.concat([mac(session, inner), inner]);
}

export function streamTag(session: Uint8Array, number: number, message: Uint8Array): Buffer {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(number >>> 0);
  return createHmac('sha256', session).update(count).update(message).digest().subarray(0, streamTagBytes);
}

export const isWallNonce = (text: string): boolean => wallNoncePattern.test(text);

export class Challenges {
  private readonly secret = randomBytes(32);
  private readonly used = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  issue(id: string): string {
    const body = Buffer.alloc(10);
    randomBytes(6).copy(body);
    body.writeUInt32BE(Math.floor((this.now() + challengeLife) / 1000), 6);
    return Buffer.concat([body, this.tag(id, body)]).toString('hex');
  }

  spend(id: string, nonce: string): boolean {
    if (!this.fresh(id, nonce)) return false;
    const now = this.now();
    for (const [old, expires] of this.used) if (expires < now) this.used.delete(old);
    this.used.set(nonce, now + challengeLife + 2000);
    return true;
  }

  fresh(id: string, nonce: string): boolean {
    if (!noncePattern.test(nonce) || this.used.has(nonce)) return false;
    const bytes = Buffer.from(nonce, 'hex');
    const body = bytes.subarray(0, 10);
    if (!same(this.tag(id, body), bytes.subarray(10))) return false;
    const expires = body.readUInt32BE(6) * 1000;
    const now = this.now();
    return expires >= now - 1000 && expires <= now + challengeLife + 1000;
  }

  private tag(id: string, body: Uint8Array): Buffer {
    return mac(this.secret, Buffer.concat([Buffer.from(`${id}\n`, 'latin1'), body])).subarray(0, 6);
  }
}
