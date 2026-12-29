import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  bindOf,
  sealTicket,
  type TicketClaims,
  TicketGate,
  ticketKeyFrom,
  ticketKeyText,
} from '../src/index.ts';

const home = 'k7m2q9xw4d.example.com';
const cookieValue = 'browser-signin-cookie-value';
const bind = bindOf(cookieValue);
const startedAt = Date.parse('2026-12-28T12:00:00Z');

function ticketIdFor(counter: number): string {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(counter >>> 0, 12);
  return bytes.toString('base64url');
}

function makeClaims(overrides: Partial<TicketClaims> = {}, at = startedAt + 1000): TicketClaims {
  return {
    v: 1,
    home,
    iss: 'https://accounts.google.com',
    sub: 'subject-12345',
    email: 'someone@example.com',
    bind,
    id: randomBytes(16).toString('base64url'),
    at,
    ...overrides,
  };
}

function sealRawJson(payload: unknown, privateKey: KeyObject): string {
  const first = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const second = sign(null, Buffer.from(first, 'ascii'), privateKey).toString('base64url');
  return `${first}.${second}`;
}

describe('tickets and TicketGate', () => {
  it('seals a ticket and accepts it back with the exact claims', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const claims = makeClaims({}, now);
    const ticket = sealTicket(claims, privateKey);

    expect(ticket).not.toContain('=');
    expect(ticket.split('.')).toHaveLength(2);
    expect(gate.accept(ticket, bind)).toEqual(claims);

    const atStart = makeClaims({ at: startedAt });
    now = startedAt + 60_000;
    expect(gate.accept(sealTicket(atStart, privateKey), bind)).toEqual(atStart);

    const futureEdge = makeClaims({ at: now + 5000 });
    expect(gate.accept(sealTicket(futureEdge, privateKey), bind)).toEqual(futureEdge);
  });

  it('refuses a ticket with a changed payload', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, now), privateKey);
    const [, signature = ''] = ticket.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify(makeClaims({ sub: 'attacker-999' }, now)),
      'utf8',
    ).toString('base64url');

    expect(gate.accept(`${tamperedPayload}.${signature}`, bind)).toBeUndefined();
  });

  it('refuses a ticket with a changed signature', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, now), privateKey);
    const [payload = '', signature = ''] = ticket.split('.');
    const sigBytes = Buffer.from(signature, 'base64url');
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
    const flipped = sigBytes.toString('base64url');

    expect(gate.accept(`${payload}.${flipped}`, bind)).toBeUndefined();
  });

  it('refuses a ticket signed by another key', () => {
    const { publicKey } = generateKeyPairSync('ed25519');
    const other = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, now), other.privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket for another home', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({ home: 'otherhome.example.com' }, now), privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket with another bind', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, now), privateKey);

    expect(gate.accept(ticket, bindOf('different-browser-cookie'))).toBeUndefined();
  });

  it('refuses a ticket that is 60,001 ms old', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let now = startedAt;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, startedAt), privateKey);
    now = startedAt + 60_001;

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket that is 5,001 ms in the future', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({ at: now + 5001 }), privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket made before startedAt', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({ at: startedAt - 1 }), privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket used a second time', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const claims = makeClaims({}, now);
    const ticket = sealTicket(claims, privateKey);

    expect(gate.accept(ticket, bind)).toEqual(claims);
    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('uses up an eligible ticket on its first presentation even with missing or wrong binding, while ineligible tickets record nothing', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const otherKey = generateKeyPairSync('ed25519');
    let now = startedAt + 70_000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });

    const wrongBindClaims = makeClaims({}, now);
    const wrongBindTicket = sealTicket(wrongBindClaims, privateKey);
    expect(gate.accept(wrongBindTicket, bindOf('wrong-browser-cookie'))).toBeUndefined();

    const emptyBindClaims = makeClaims({}, now);
    const emptyBindTicket = sealTicket(emptyBindClaims, privateKey);
    expect(gate.accept(emptyBindTicket, '')).toBeUndefined();

    const missingBindClaims = makeClaims({}, now);
    const missingBindTicket = sealTicket(missingBindClaims, privateKey);
    expect(gate.accept(missingBindTicket, undefined)).toBeUndefined();

    for (const offset of [0, 30_000, 60_000, 60_001]) {
      now = startedAt + 70_000 + offset;
      expect(gate.accept(wrongBindTicket, bind)).toBeUndefined();
      expect(gate.accept(emptyBindTicket, bind)).toBeUndefined();
      expect(gate.accept(missingBindTicket, bind)).toBeUndefined();
    }

    now = startedAt + 70_000;
    const goodClaims = makeClaims({}, now);
    const goodTicket = sealTicket(goodClaims, privateKey);
    const [goodPayload = '', goodSig = ''] = goodTicket.split('.');
    const badSigBytes = Buffer.from(goodSig, 'base64url');
    badSigBytes[0] = (badSigBytes[0] ?? 0) ^ 0xff;

    expect(gate.accept(`${goodPayload}.${badSigBytes.toString('base64url')}`, bind)).toBeUndefined();
    expect(gate.accept(sealTicket(goodClaims, otherKey.privateKey), bind)).toBeUndefined();
    expect(
      gate.accept(
        sealTicket(makeClaims({ id: goodClaims.id, home: 'other.example.com' }, now), privateKey),
        bind,
      ),
    ).toBeUndefined();
    expect(
      gate.accept(sealTicket(makeClaims({ id: goodClaims.id }, now - 60_001), privateKey), bind),
    ).toBeUndefined();
    expect(
      gate.accept(sealTicket(makeClaims({ id: goodClaims.id }, now + 5001), privateKey), bind),
    ).toBeUndefined();
    expect(
      gate.accept(sealTicket(makeClaims({ id: goodClaims.id }, startedAt - 1), privateKey), bind),
    ).toBeUndefined();
    expect(gate.accept(sealRawJson({ ...goodClaims, extra: true }, privateKey), bind)).toBeUndefined();

    expect(gate.accept(goodTicket, bind)).toEqual(goodClaims);
  });

  it('refuses a ticket with three parts', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealTicket(makeClaims({}, now), privateKey);

    expect(gate.accept(`${ticket}.extra`, bind)).toBeUndefined();
  });

  it('refuses a ticket with one part', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const [onlyPayload = ''] = sealTicket(makeClaims({}, now), privateKey).split('.');

    expect(gate.accept(onlyPayload, bind)).toBeUndefined();
  });

  it('refuses a payload with an extra field', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealRawJson({ ...makeClaims({}, now), role: 'owner' }, privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a payload with a missing field', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const { email: _omitted, ...withoutEmail } = makeClaims({}, now);
    const ticket = sealRawJson(withoutEmail, privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a payload with a field of the wrong type', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const wrongAt = sealRawJson({ ...makeClaims({}, now), at: String(now) }, privateKey);
    const wrongSub = sealRawJson({ ...makeClaims({}, now), sub: 12345 }, privateKey);

    expect(gate.accept(wrongAt, bind)).toBeUndefined();
    expect(gate.accept(wrongSub, bind)).toBeUndefined();
  });

  it('refuses a payload with v: 2', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const ticket = sealRawJson({ ...makeClaims({}, now), v: 2 }, privateKey);

    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('refuses a ticket longer than 2048 characters', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const longTicket = sealTicket(makeClaims({ sub: 's'.repeat(1700) }, now), privateKey);

    expect(longTicket.length).toBeGreaterThan(2048);
    expect(gate.accept(longTicket, bind)).toBeUndefined();
  });

  it('remembers a used id for as long as the ticket could pass, including future clock skew', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });
    const skewedClaims = makeClaims({ at: now + 5000 });
    const ticket = sealTicket(skewedClaims, privateKey);

    expect(gate.accept(ticket, bind)).toEqual(skewedClaims);

    now += 60_000;
    expect(gate.accept(ticket, bind)).toBeUndefined();

    now += 5000;
    expect(gate.accept(ticket, bind)).toBeUndefined();

    now += 1;
    expect(gate.accept(ticket, bind)).toBeUndefined();
  });

  it('bounds the store of used ids at 10,000 and evicts ids once they are too old to pass', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    let now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });

    for (let i = 0; i < 10_000; i += 1) {
      const claims = makeClaims({ id: ticketIdFor(i) }, now);
      expect(gate.accept(sealTicket(claims, privateKey), bind)).toEqual(claims);
    }

    const overflow = makeClaims({ id: ticketIdFor(10_000) }, now);
    expect(gate.accept(sealTicket(overflow, privateKey), bind)).toBeUndefined();

    now += 60_001;
    const afterExpiry = makeClaims({ id: ticketIdFor(10_001) }, now);
    expect(gate.accept(sealTicket(afterExpiry, privateKey), bind)).toEqual(afterExpiry);
  });

  it('accepts only canonical 16-byte base64url ticket ids and uses up nothing on malformed ids', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });

    const canonicalZeroId = Buffer.alloc(16, 0).toString('base64url');
    const nonCanonicalZeroId = `${canonicalZeroId.slice(0, -1)}B`;
    const highBytes = Buffer.from('fbfefbfefbfefbfefbfefbfefbfefbfe', 'hex');
    const plainBase64NoPad = highBytes.toString('base64').replace(/=+$/, '');
    const canonicalHighId = highBytes.toString('base64url');

    const badIds = [
      Buffer.alloc(15, 1).toString('base64url'),
      canonicalZeroId.slice(0, 21),
      Buffer.alloc(17, 1).toString('base64url'),
      `${canonicalZeroId}A`,
      `${canonicalZeroId}==`,
      `${canonicalZeroId}=`,
      plainBase64NoPad,
      nonCanonicalZeroId,
    ];

    for (const badId of badIds) {
      const badTicket = sealTicket(makeClaims({ id: badId }, now), privateKey);
      expect(gate.accept(badTicket, bind)).toBeUndefined();
    }

    const validZero = makeClaims({ id: canonicalZeroId }, now);
    expect(gate.accept(sealTicket(validZero, privateKey), bind)).toEqual(validZero);

    const validHigh = makeClaims({ id: canonicalHighId }, now);
    expect(gate.accept(sealTicket(validHigh, privateKey), bind)).toEqual(validHigh);

    for (let i = 1; i <= 9998; i += 1) {
      const claims = makeClaims({ id: ticketIdFor(i) }, now);
      expect(gate.accept(sealTicket(claims, privateKey), bind)).toEqual(claims);
    }
  });

  it('round-trips Ed25519 public keys with ticketKeyText and ticketKeyFrom and throws on invalid text', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const text = ticketKeyText(publicKey);
    const parsedKey = ticketKeyFrom(text);
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: parsedKey, home, startedAt, now: () => now });
    const claims = makeClaims({}, now);

    expect(ticketKeyText(parsedKey)).toBe(text);
    expect(gate.accept(sealTicket(claims, privateKey), bind)).toEqual(claims);

    expect(() => ticketKeyText(privateKey)).toThrow();
    expect(() => ticketKeyFrom('')).toThrow();
    expect(() => ticketKeyFrom(randomBytes(31).toString('base64url'))).toThrow();
    expect(() => ticketKeyFrom(randomBytes(33).toString('base64url'))).toThrow();
    expect(() => ticketKeyFrom(`${text}=`)).toThrow();
    expect(() => ticketKeyFrom(`${text.slice(0, 42)}+`)).toThrow();
    expect(() => ticketKeyFrom(`${text.slice(0, 42)}/`)).toThrow();
    expect(() => ticketKeyFrom('not a valid key!')).toThrow();
  });
});
