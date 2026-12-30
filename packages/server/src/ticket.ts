import { createHash, createPublicKey, type KeyObject, sign, timingSafeEqual, verify } from 'node:crypto';
import { type Disk, realDisk, replaceFile } from './disk.ts';

export interface TicketClaims {
  readonly v: 1;
  readonly home: string;
  readonly iss: string;
  readonly sub: string;
  readonly email: string;
  readonly bind: string;
  readonly id: string;
  readonly at: number;
}

export interface LeaveClaims {
  readonly v: 1;
  readonly kind: 'leave';
  readonly home: string;
  readonly id: string;
  readonly at: number;
}

export interface TicketGateOptions {
  readonly key: KeyObject;
  readonly home: string;
  readonly startedAt: number;
  readonly now: () => number;
  readonly file?: string;
  readonly disk?: Disk;
  readonly onClockBehind?: () => void;
}

const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const ed25519PublicBytes = 32;
const ed25519SignatureBytes = 64;
const ticketIdBytes = 16;
const maxTicketLength = 2048;
const maxFutureSkewMs = 5000;
const maxTicketAgeMs = 60_000;
const maxRememberedAgeMs = maxTicketAgeMs + maxFutureSkewMs;
const maxRememberedIds = 10_000;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const claimKeys = ['v', 'home', 'iss', 'sub', 'email', 'bind', 'id', 'at'] as const;
const leaveClaimKeys = ['v', 'kind', 'home', 'id', 'at'] as const;

function constantTimeSame(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.byteLength !== b.byteLength) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

function isCanonicalTicketId(value: string): boolean {
  if (!base64UrlPattern.test(value)) return false;
  const raw = Buffer.from(value, 'base64url');
  return raw.byteLength === ticketIdBytes && raw.toString('base64url') === value;
}

function parseClaims(raw: unknown): TicketClaims | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== claimKeys.length) return undefined;
  for (const key of claimKeys) {
    if (!Object.hasOwn(raw, key)) return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record['v'] !== 1) return undefined;
  const home = record['home'];
  const iss = record['iss'];
  const sub = record['sub'];
  const email = record['email'];
  const bind = record['bind'];
  const id = record['id'];
  const at = record['at'];
  if (
    typeof home !== 'string' ||
    home.length === 0 ||
    typeof iss !== 'string' ||
    iss.length === 0 ||
    typeof sub !== 'string' ||
    sub.length === 0 ||
    typeof email !== 'string' ||
    email.length === 0 ||
    typeof bind !== 'string' ||
    bind.length === 0 ||
    typeof id !== 'string' ||
    !isCanonicalTicketId(id) ||
    typeof at !== 'number' ||
    !Number.isFinite(at)
  ) {
    return undefined;
  }
  return { v: 1, home, iss, sub, email, bind, id, at };
}

function parseLeaveClaims(raw: unknown): LeaveClaims | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== leaveClaimKeys.length) return undefined;
  for (const key of leaveClaimKeys) {
    if (!Object.hasOwn(raw, key)) return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record['v'] !== 1 || record['kind'] !== 'leave') return undefined;
  const home = record['home'];
  const id = record['id'];
  const at = record['at'];
  if (
    typeof home !== 'string' ||
    home.length === 0 ||
    typeof id !== 'string' ||
    !isCanonicalTicketId(id) ||
    typeof at !== 'number' ||
    !Number.isFinite(at)
  ) {
    return undefined;
  }
  return { v: 1, kind: 'leave', home, id, at };
}

export function sealTicket(claims: TicketClaims, privateKey: KeyObject): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = sign(null, Buffer.from(payload, 'ascii'), privateKey).toString('base64url');
  return `${payload}.${signature}`;
}

export function sealLeave(claims: LeaveClaims, privateKey: KeyObject): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = sign(null, Buffer.from(payload, 'ascii'), privateKey).toString('base64url');
  return `${payload}.${signature}`;
}

export function ticketKeyFrom(text: string): KeyObject {
  if (typeof text !== 'string' || !base64UrlPattern.test(text)) {
    throw new Error('Invalid ticket public key: expected base64url text.');
  }
  const raw = Buffer.from(text, 'base64url');
  if (raw.byteLength !== ed25519PublicBytes || raw.toString('base64url') !== text) {
    throw new Error('Invalid ticket public key: expected 32 raw Ed25519 bytes.');
  }
  try {
    return createPublicKey({
      key: Buffer.concat([ed25519SpkiPrefix, raw]),
      format: 'der',
      type: 'spki',
    });
  } catch (cause) {
    throw new Error('Invalid ticket public key.', { cause });
  }
}

export function ticketKeyText(publicKey: KeyObject): string {
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Expected an Ed25519 public key.');
  }
  const der = publicKey.export({ format: 'der', type: 'spki' });
  if (
    der.byteLength !== ed25519SpkiPrefix.byteLength + ed25519PublicBytes ||
    !der.subarray(0, ed25519SpkiPrefix.byteLength).equals(ed25519SpkiPrefix)
  ) {
    throw new Error('Unexpected Ed25519 public key encoding.');
  }
  return der.subarray(ed25519SpkiPrefix.byteLength).toString('base64url');
}

export function bindOf(cookieValue: string): string {
  return createHash('sha256').update(cookieValue, 'utf8').digest('base64url');
}

interface StoredTickets {
  readonly floor: number;
  readonly tickets: readonly (readonly [string, number])[];
}

function parseTicketsFile(path: string, text: string): StoredTickets {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (cause) {
    throw new Error(`Could not parse ${path}.`, { cause });
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Could not parse ${path}.`);
  }
  const keys = Object.keys(raw);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(raw, 'version') ||
    !Object.hasOwn(raw, 'floor') ||
    !Object.hasOwn(raw, 'tickets')
  ) {
    throw new Error(`Could not parse ${path}.`);
  }
  const record = raw as Record<string, unknown>;
  if (record['version'] !== 1) {
    throw new Error(`Could not parse ${path}.`);
  }
  const floor = record['floor'];
  if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0) {
    throw new Error(`Could not parse ${path}.`);
  }
  const tickets = record['tickets'];
  if (typeof tickets !== 'object' || tickets === null || Array.isArray(tickets)) {
    throw new Error(`Could not parse ${path}.`);
  }
  const entries = Object.entries(tickets);
  if (entries.length > maxRememberedIds) {
    throw new Error(`Could not parse ${path}.`);
  }
  const parsed: [string, number][] = [];
  for (const [id, at] of entries) {
    if (!isCanonicalTicketId(id) || typeof at !== 'number' || !Number.isFinite(at)) {
      throw new Error(`Could not parse ${path}.`);
    }
    parsed.push([id, at]);
  }
  return { floor, tickets: parsed };
}

export class TicketGate {
  private readonly key: KeyObject;
  private readonly home: string;
  private readonly startedAt: number;
  private readonly now: () => number;
  private readonly file: string | undefined;
  private readonly disk: Disk;
  private readonly seen = new Map<string, number>();
  private highestNow: number;
  private floor = 0;
  private readonly onClockBehind: (() => void) | undefined;
  private clockBehind = false;

  constructor(options: TicketGateOptions) {
    if (options.key.type !== 'public' || options.key.asymmetricKeyType !== 'ed25519') {
      throw new Error('TicketGate requires an Ed25519 public key.');
    }
    this.key = options.key;
    this.home = options.home;
    this.startedAt = options.startedAt;
    this.now = options.now;
    this.highestNow = this.now();
    this.onClockBehind = options.onClockBehind;
    this.file = options.file;
    this.disk = options.disk ?? realDisk;
    if (this.file !== undefined) {
      let text: string | undefined;
      try {
        text = this.disk.read(this.file);
      } catch (cause) {
        throw new Error(`Could not read ${this.file}.`, { cause });
      }
      if (text !== undefined) {
        const stored = parseTicketsFile(this.file, text);
        this.floor = stored.floor;
        for (const [id, at] of stored.tickets) {
          this.seen.set(id, at);
        }
      }
    }
    if (this.floor - this.highestNow > maxFutureSkewMs) this.reportClockBehind();
  }

  private reportClockBehind(): void {
    try {
      this.onClockBehind?.();
    } catch {
      return;
    }
  }

  private currentTime(): number {
    const current = this.now();
    if (current >= this.highestNow) {
      this.highestNow = current;
      this.clockBehind = false;
    } else if (!this.clockBehind && this.highestNow - current > maxFutureSkewMs) {
      this.clockBehind = true;
      this.reportClockBehind();
    }
    return this.highestNow;
  }

  private save(): boolean {
    if (this.file === undefined) return true;
    const stored = { version: 1, floor: this.floor, tickets: Object.fromEntries(this.seen) };
    try {
      replaceFile(this.disk, this.file, `${JSON.stringify(stored, null, 2)}\n`);
    } catch {
      return false;
    }
    return true;
  }

  private verifyAndRecord<T extends { readonly home: string; readonly id: string; readonly at: number }>(
    word: string,
    parse: (raw: unknown) => T | undefined,
  ): T | undefined {
    if (typeof word !== 'string' || word.length === 0 || word.length > maxTicketLength) {
      return undefined;
    }
    const dot = word.indexOf('.');
    if (dot <= 0 || word.indexOf('.', dot + 1) !== -1) return undefined;
    const payloadPart = word.slice(0, dot);
    const signaturePart = word.slice(dot + 1);
    if (!base64UrlPattern.test(payloadPart) || !base64UrlPattern.test(signaturePart)) {
      return undefined;
    }
    const signature = Buffer.from(signaturePart, 'base64url');
    if (signature.byteLength !== ed25519SignatureBytes || signature.toString('base64url') !== signaturePart) {
      return undefined;
    }
    const payloadBytes = Buffer.from(payloadPart, 'base64url');
    if (payloadBytes.toString('base64url') !== payloadPart) {
      return undefined;
    }
    let verified: boolean;
    try {
      verified = verify(null, Buffer.from(payloadPart, 'ascii'), this.key, signature);
    } catch {
      return undefined;
    }
    if (!verified) return undefined;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(utf8Decoder.decode(payloadBytes)) as unknown;
    } catch {
      return undefined;
    }
    const claims = parse(parsedJson);
    if (!claims) return undefined;
    if (claims.home !== this.home) return undefined;
    const currentNow = this.currentTime();
    if (claims.at > currentNow + maxFutureSkewMs) return undefined;
    if (currentNow - claims.at > maxTicketAgeMs) return undefined;
    if (claims.at < this.startedAt) return undefined;
    if (claims.at <= this.floor) return undefined;
    for (const [seenId, seenAt] of this.seen) {
      if (currentNow - seenAt > maxRememberedAgeMs) {
        this.seen.delete(seenId);
        if (seenAt > this.floor) this.floor = seenAt;
      }
    }
    if (claims.at <= this.floor) return undefined;
    if (this.seen.has(claims.id)) return undefined;
    if (this.seen.size >= maxRememberedIds) {
      this.floor = claims.at;
      this.save();
      return undefined;
    }
    this.seen.set(claims.id, claims.at);
    if (!this.save()) return undefined;
    return claims;
  }

  accept(ticket: string, bind?: string): TicketClaims | undefined {
    const claims = this.verifyAndRecord(ticket, parseClaims);
    if (!claims) return undefined;
    if (typeof bind !== 'string' || bind.length === 0 || !constantTimeSame(claims.bind, bind)) {
      return undefined;
    }
    return claims;
  }

  acceptLeave(word: string): LeaveClaims | undefined {
    return this.verifyAndRecord(word, parseLeaveClaims);
  }
}
