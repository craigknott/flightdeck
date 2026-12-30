import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  bindOf,
  type LeaveClaims,
  sealLeave,
  sealTicket,
  type TicketClaims,
  TicketGate,
  ticketKeyFrom,
  ticketKeyText,
} from '../src/index.ts';
import { CrashDisk } from './support/crash-disk.ts';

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

    now = startedAt + 140_000;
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

    now += 65_000;
    const stillFull = makeClaims({ id: ticketIdFor(10_001) }, now);
    expect(gate.accept(sealTicket(stillFull, privateKey), bind)).toBeUndefined();

    now += 1;
    const afterExpiry = makeClaims({ id: ticketIdFor(10_002) }, now);
    expect(gate.accept(sealTicket(afterExpiry, privateKey), bind)).toEqual(afterExpiry);
  });

  it('persists used ticket ids in tickets.json across gate restarts within the clock-skew window and still accepts new tickets', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');

    let now = startedAt + 10_000;
    const firstNow = now;
    const gate1 = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    const skewedClaims = makeClaims({ at: firstNow + 5000 });
    const skewedTicket = sealTicket(skewedClaims, privateKey);
    expect(gate1.accept(skewedTicket, bind)).toEqual(skewedClaims);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    for (const restartAt of [firstNow + 1, firstNow + 5000, firstNow + 5001]) {
      now = restartAt;
      const restarted = new TicketGate({
        key: publicKey,
        home,
        startedAt: restartAt,
        now: () => now,
        file,
      });
      expect(restarted.accept(skewedTicket, bind)).toBeUndefined();

      const freshClaims = makeClaims({}, restartAt);
      expect(restarted.accept(sealTicket(freshClaims, privateKey), bind)).toEqual(freshClaims);
    }
  });

  it('refuses a ticket when writing tickets.json fails and keeps the id remembered in memory', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 10_000;
    const file = '/data/tickets.json';

    for (const failStep of [0, 1, 2, 3]) {
      const disk = new CrashDisk();
      const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file, disk });
      const claims = makeClaims({}, now);
      const ticket = sealTicket(claims, privateKey);

      disk.failOnce(failStep, 'before');
      expect(gate.accept(ticket, bind)).toBeUndefined();
      expect(gate.accept(ticket, bind)).toBeUndefined();

      const nextClaims = makeClaims({}, now);
      expect(gate.accept(sealTicket(nextClaims, privateKey), bind)).toEqual(nextClaims);
    }
  });

  it('refuses to start when tickets.json cannot be read or parsed without leaking its contents', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-bad-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const { publicKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 10_000;

    const dirAsFile = join(folder, 'dir-tickets.json');
    mkdirSync(dirAsFile);
    expect(
      () => new TicketGate({ key: publicKey, home, startedAt, now: () => now, file: dirAsFile }),
    ).toThrow(dirAsFile);

    const disk = new CrashDisk();
    disk.blind = '/data/tickets.json';
    expect(
      () =>
        new TicketGate({
          key: publicKey,
          home,
          startedAt,
          now: () => now,
          file: '/data/tickets.json',
          disk,
        }),
    ).toThrow('/data/tickets.json');

    const secretMarker = 'PRIVATE_TICKET_FILE_MARKER_987';
    const malformedBodies = [
      '',
      secretMarker,
      `{"bad": "${secretMarker}"}`,
      '[]',
      'null',
      JSON.stringify({ version: 2, floor: 0, tickets: {} }),
      JSON.stringify({ version: 1, floor: 0, tickets: { [secretMarker]: now } }),
      JSON.stringify({ version: 1, floor: 0, tickets: { [ticketIdFor(1)]: secretMarker } }),
      JSON.stringify({ version: 1, floor: 0, tickets: {}, extra: secretMarker }),
    ];

    for (const body of malformedBodies) {
      const badFile = join(folder, 'tickets.json');
      writeFileSync(badFile, body, { mode: 0o600 });
      let caught: unknown;
      try {
        new TicketGate({ key: publicKey, home, startedAt, now: () => now, file: badFile });
      } catch (cause) {
        caught = cause;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain(badFile);
      expect(message).not.toContain(secretMarker);
    }
    const goodFile = join(folder, 'tickets.json');
    writeFileSync(goodFile, JSON.stringify({ version: 1, floor: 0, tickets: { [ticketIdFor(1)]: now } }), {
      mode: 0o600,
    });
    expect(
      () => new TicketGate({ key: publicKey, home, startedAt, now: () => now, file: goodFile }),
    ).not.toThrow();
  });

  it('drops entries more than 65 seconds past their at from tickets.json at the next write and drops nothing when the clock goes backwards', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-evict-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');

    let now = startedAt + 100_000;
    const t0 = now;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });

    const first = makeClaims({ id: ticketIdFor(1) }, t0);
    expect(gate.accept(sealTicket(first, privateKey), bind)).toEqual(first);
    expect(readFileSync(file, 'utf8')).toContain(first.id);

    now = t0 + 65_000;
    const atBoundary = makeClaims({ id: ticketIdFor(2) }, now);
    expect(gate.accept(sealTicket(atBoundary, privateKey), bind)).toEqual(atBoundary);
    const textAtBoundary = readFileSync(file, 'utf8');
    expect(textAtBoundary).toContain(first.id);
    expect(textAtBoundary).toContain(atBoundary.id);

    const steppedBackClock = t0 - 20_000;
    const restartedBehind = new TicketGate({
      key: publicKey,
      home,
      startedAt,
      now: () => steppedBackClock,
      file,
    });
    const whileBehind = makeClaims({ id: ticketIdFor(3) }, steppedBackClock);
    expect(restartedBehind.accept(sealTicket(whileBehind, privateKey), bind)).toEqual(whileBehind);
    const textWhileBehind = readFileSync(file, 'utf8');
    expect(textWhileBehind).toContain(first.id);
    expect(textWhileBehind).toContain(atBoundary.id);
    expect(textWhileBehind).toContain(whileBehind.id);

    now = t0 + 65_001;
    const afterBoundaryGate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    const after65s = makeClaims({ id: ticketIdFor(4) }, now);
    expect(afterBoundaryGate.accept(sealTicket(after65s, privateKey), bind)).toEqual(after65s);
    const textAfter65s = readFileSync(file, 'utf8');
    expect(textAfter65s).not.toContain(first.id);
    expect(textAfter65s).not.toContain(whileBehind.id);
    expect(textAfter65s).toContain(atBoundary.id);
    expect(textAfter65s).toContain(after65s.id);
  });

  it('never lets TicketGate time move backward within one process life after an old id was dropped', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-monotonic-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');

    const t0 = startedAt + 10_000;
    let now = t0;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });

    const firstClaims = makeClaims({ id: ticketIdFor(1) }, t0);
    const firstTicket = sealTicket(firstClaims, privateKey);
    expect(gate.accept(firstTicket, bind)).toEqual(firstClaims);

    now = t0 + 66_000;
    const dropTrigger = makeClaims({ id: ticketIdFor(2) }, now);
    expect(gate.accept(sealTicket(dropTrigger, privateKey), bind)).toEqual(dropTrigger);
    const storedAfterDrop = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(storedAfterDrop)).toEqual(['version', 'floor', 'tickets']);
    expect(storedAfterDrop['floor']).toBe(t0);
    expect(readFileSync(file, 'utf8')).not.toContain(firstClaims.id);

    now = t0;
    expect(gate.accept(firstTicket, bind)).toBeUndefined();

    const tooFarBehind = makeClaims({ id: ticketIdFor(3) }, now);
    expect(gate.accept(sealTicket(tooFarBehind, privateKey), bind)).toBeUndefined();

    now = t0 + 30_000;
    const madeWhileSteppedBack = makeClaims({ id: ticketIdFor(4) }, now);
    const madeWhileSteppedBackTicket = sealTicket(madeWhileSteppedBack, privateKey);

    now = t0 + 66_000;
    expect(gate.accept(madeWhileSteppedBackTicket, bind)).toEqual(madeWhileSteppedBack);

    const madeAfterCatchUp = makeClaims({ id: ticketIdFor(5) }, now);
    expect(gate.accept(sealTicket(madeAfterCatchUp, privateKey), bind)).toEqual(madeAfterCatchUp);
  });

  it('refuses a used ticket after its id was dropped, the clock went back, and the gate started again', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-floor-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');

    const t0 = startedAt + 10_000;
    let now = t0;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    const used = makeClaims({ id: ticketIdFor(1) }, t0);
    const usedTicket = sealTicket(used, privateKey);
    expect(gate.accept(usedTicket, bind)).toEqual(used);
    const sameMoment = makeClaims({ id: ticketIdFor(2) }, t0);
    const sameMomentTicket = sealTicket(sameMoment, privateKey);
    const justAfter = makeClaims({ id: ticketIdFor(3) }, t0 + 1);
    const justAfterTicket = sealTicket(justAfter, privateKey);

    now = t0 + 66_000;
    const dropTrigger = makeClaims({ id: ticketIdFor(4) }, now);
    expect(gate.accept(sealTicket(dropTrigger, privateKey), bind)).toEqual(dropTrigger);
    expect(readFileSync(file, 'utf8')).not.toContain(used.id);

    for (const back of [t0 - 1, t0, t0 + 1, t0 + 5000, t0 - 86_400_000]) {
      now = back;
      const again = new TicketGate({
        key: publicKey,
        home,
        startedAt: Math.min(back, startedAt),
        now: () => now,
        file,
      });
      expect(again.accept(usedTicket, bind), String(back - t0)).toBeUndefined();
      expect(again.accept(sameMomentTicket, bind), String(back - t0)).toBeUndefined();
    }

    now = t0 + 1;
    const last = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    expect(last.accept(justAfterTicket, bind)).toEqual(justAfter);
    expect(last.accept(justAfterTicket, bind)).toBeUndefined();
  });

  it('keeps a ticket refused that was first shown while the list of used ids was full', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-full-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');

    const t0 = startedAt + 10_000;
    const tickets: Record<string, number> = {};
    for (let i = 0; i < 10_000; i += 1) tickets[ticketIdFor(i)] = t0 - 60_000;
    writeFileSync(file, `${JSON.stringify({ version: 1, floor: 0, tickets })}\n`, { mode: 0o600 });

    let now = t0;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    const shownWhileFull = makeClaims({ id: ticketIdFor(20_000) }, t0);
    const shownWhileFullTicket = sealTicket(shownWhileFull, privateKey);
    expect(gate.accept(shownWhileFullTicket)).toBeUndefined();
    expect((JSON.parse(readFileSync(file, 'utf8')) as { floor: number }).floor).toBe(t0);

    now = t0 + 5001;
    expect(gate.accept(shownWhileFullTicket, bind)).toBeUndefined();
    const restarted = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });
    expect(restarted.accept(shownWhileFullTicket, bind)).toBeUndefined();

    const later = makeClaims({ id: ticketIdFor(20_001) }, now);
    expect(restarted.accept(sealTicket(later, privateKey), bind)).toEqual(later);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { tickets: Record<string, number> };
    expect(Object.keys(stored.tickets)).toEqual([later.id]);
  });

  it('refuses to start with a list of used ids that has no lower bound or a wrong one', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-shape-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey } = generateKeyPairSync('ed25519');
    const texts = [
      '{"version":1,"tickets":{}}',
      '{"version":1,"floor":-1,"tickets":{}}',
      '{"version":1,"floor":"0","tickets":{}}',
      '{"version":1,"floor":null,"tickets":{}}',
      '{"version":1,"floor":0,"tickets":{},"more":1}',
    ];
    for (const text of texts) {
      writeFileSync(file, text, { mode: 0o600 });
      expect(
        () => new TicketGate({ key: publicKey, home, startedAt, now: () => startedAt, file }),
        text,
      ).toThrow(`Could not parse ${file}.`);
    }
    writeFileSync(file, '{"version":1,"floor":0,"tickets":{}}', { mode: 0o600 });
    expect(
      () => new TicketGate({ key: publicKey, home, startedAt, now: () => startedAt, file }),
    ).not.toThrow();
  });

  it('reports a clock that went back by more than five seconds once for each time it does so', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const t0 = startedAt + 10_000;
    let now = t0;
    let reports = 0;
    const gate = new TicketGate({
      key: publicKey,
      home,
      startedAt,
      now: () => now,
      onClockBehind: () => {
        reports += 1;
      },
    });
    const show = (at: number) => gate.accept(sealTicket(makeClaims({}, at), privateKey), bind);
    const other = generateKeyPairSync('ed25519');

    expect(show(t0)).toBeDefined();
    now = t0 - 5000;
    expect(show(t0)).toBeDefined();
    expect(reports).toBe(0);

    now = t0 - 5001;
    expect(gate.accept('x', bind)).toBeUndefined();
    expect(gate.accept(sealTicket(makeClaims({}, t0), other.privateKey), bind)).toBeUndefined();
    expect(
      gate.accept(sealTicket(makeClaims({ home: 'other.example.com' }, t0), privateKey), bind),
    ).toBeUndefined();
    expect(reports).toBe(0);
    expect(show(t0)).toBeDefined();
    expect(reports).toBe(1);
    now = t0 - 86_400_000;
    expect(show(t0)).toBeDefined();
    expect(show(t0 - 86_400_000)).toBeUndefined();
    expect(reports).toBe(1);

    now = t0;
    expect(show(t0)).toBeDefined();
    expect(reports).toBe(1);
    now = t0 - 6000;
    expect(show(t0)).toBeDefined();
    expect(reports).toBe(2);
  });

  it('keeps working when the report of a clock that went back throws', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const t0 = startedAt + 10_000;
    let now = t0;
    let reports = 0;
    const gate = new TicketGate({
      key: publicKey,
      home,
      startedAt,
      now: () => now,
      onClockBehind: () => {
        reports += 1;
        throw new Error('log is full');
      },
    });
    const first = makeClaims({}, t0);
    expect(gate.accept(sealTicket(first, privateKey), bind)).toEqual(first);
    expect(reports).toBe(0);
    now = t0 - 60_000;
    const second = makeClaims({}, t0);
    const secondTicket = sealTicket(second, privateKey);
    expect(gate.accept(secondTicket, bind)).toEqual(second);
    expect(reports).toBe(1);
    expect(gate.accept(secondTicket, bind)).toBeUndefined();
    expect(reports).toBe(1);
  });

  it('reports once at the start when the saved lower bound is more than five seconds ahead of the clock', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-tickets-ahead-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const t0 = startedAt + 10_000;
    const startWith = (floor: number, hook: () => void) => {
      writeFileSync(file, JSON.stringify({ version: 1, floor, tickets: {} }), { mode: 0o600 });
      return new TicketGate({ key: publicKey, home, startedAt, now: () => t0, file, onClockBehind: hook });
    };
    let reports = 0;
    const count = () => {
      reports += 1;
    };

    startWith(0, count);
    startWith(t0, count);
    startWith(t0 + 5000, count);
    expect(reports).toBe(0);

    const gate = startWith(t0 + 5001, count);
    expect(reports).toBe(1);
    expect(gate.accept(sealTicket(makeClaims({}, t0), privateKey), bind)).toBeUndefined();
    expect(gate.accept(sealTicket(makeClaims({}, t0 + 5000), privateKey), bind)).toBeUndefined();
    expect(reports).toBe(1);

    startWith(t0 + 120_000, count);
    expect(reports).toBe(2);

    let thrown = 0;
    const quiet = startWith(t0 + 120_000, () => {
      thrown += 1;
      throw new Error('log is full');
    });
    expect(thrown).toBe(1);
    expect(quiet.accept(sealTicket(makeClaims({}, t0), privateKey), bind)).toBeUndefined();
  });

  it('never takes one ticket twice in random orders of use, clock steps, restarts, and failed writes', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const file = '/data/tickets.json';
    const steps = [1, 1000, 5000, 30_000, 61_000, 66_000];
    let taken = 0;
    let restarts = 0;
    for (let run = 0; run < 12; run += 1) {
      let seed = run * 7919 + 13;
      const pick = (below: number): number => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return Math.floor(seed / 256) % below;
      };
      const stored = new Map<string, string>();
      let failing = false;
      const disk = {
        read: (path: string) => stored.get(path),
        create: (path: string, text: string) => {
          if (failing) throw new Error('The disk is full.');
          stored.set(path, text);
        },
        sync: () => undefined,
        rename: (from: string, to: string) => {
          const text = stored.get(from);
          if (text === undefined) throw new Error('Nothing to rename.');
          stored.set(to, text);
          stored.delete(from);
        },
        syncFolder: () => undefined,
        remove: (path: string) => {
          stored.delete(path);
        },
      };
      let now = startedAt;
      const open = () => new TicketGate({ key: publicKey, home, startedAt: now, now: () => now, file, disk });
      let gate = open();
      const made: { readonly text: string; uses: number }[] = [];
      for (let step = 0; step < 4000; step += 1) {
        const what = pick(1000);
        if (what < 300) {
          made.push({ text: sealTicket(makeClaims({}, now + pick(9000) - 4000), privateKey), uses: 0 });
        } else if (what < 700) {
          const ticket = made[Math.max(0, made.length - 1 - pick(Math.min(made.length, 60) + 1))];
          if (!ticket) continue;
          const withBind = pick(4) !== 0;
          failing = pick(50) === 0;
          const accepted = gate.accept(ticket.text, withBind ? bind : undefined);
          failing = false;
          if (accepted) {
            ticket.uses += 1;
            taken += 1;
            if (ticket.uses > 1) throw new Error(`Run ${run}, step ${step}: one ticket was taken twice.`);
          }
        } else if (what < 830) {
          now += steps[pick(steps.length)] ?? 0;
        } else if (what < 900) {
          now -= steps[pick(steps.length)] ?? 0;
        } else if (what < 905) {
          now += pick(2) === 0 ? 86_400_000 : -86_400_000;
        } else if (what < 960) {
          gate = open();
          restarts += 1;
        }
      }
    }
    expect(taken).toBeGreaterThan(500);
    expect(restarts).toBeGreaterThan(500);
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

  function makeLeaveClaims(overrides: Partial<LeaveClaims> = {}, at = startedAt + 1000): LeaveClaims {
    return {
      v: 1,
      kind: 'leave',
      home,
      id: randomBytes(16).toString('base64url'),
      at,
      ...overrides,
    };
  }

  it('seals a leave word and accepts it with acceptLeave, while accept and acceptLeave each refuse the other', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now });

    const ticketClaims = makeClaims({}, now);
    const ticket = sealTicket(ticketClaims, privateKey);
    const leaveClaims = makeLeaveClaims({}, now);
    const leaveWord = sealLeave(leaveClaims, privateKey);

    expect(leaveWord).not.toContain('=');
    expect(leaveWord.split('.')).toHaveLength(2);

    expect(gate.acceptLeave(ticket)).toBeUndefined();
    expect(gate.accept(leaveWord, bind)).toBeUndefined();
    expect(gate.accept(leaveWord)).toBeUndefined();

    expect(gate.accept(ticket, bind)).toEqual(ticketClaims);
    expect(gate.acceptLeave(leaveWord)).toEqual(leaveClaims);

    const extraKey = sealRawJson({ ...makeLeaveClaims({}, now), bind }, privateKey);
    const { kind: _omitted, ...withoutKind } = makeLeaveClaims({}, now);
    const missingKey = sealRawJson(withoutKind, privateKey);
    const wrongKind = sealRawJson({ ...makeLeaveClaims({}, now), kind: 'ticket' }, privateKey);
    const wrongVersion = sealRawJson({ ...makeLeaveClaims({}, now), v: 2 }, privateKey);

    expect(gate.acceptLeave(extraKey)).toBeUndefined();
    expect(gate.acceptLeave(missingKey)).toBeUndefined();
    expect(gate.acceptLeave(wrongKind)).toBeUndefined();
    expect(gate.acceptLeave(wrongVersion)).toBeUndefined();
  });

  it('checks signature, home, 60-second age, future skew, startedAt, floor, replay, and restart persistence in acceptLeave', () => {
    const folder = mkdtempSync(join(tmpdir(), 'flightdeck-leave-gate-'));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, 'tickets.json');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const otherKey = generateKeyPairSync('ed25519');

    let now = startedAt + 1000;
    const gate = new TicketGate({ key: publicKey, home, startedAt, now: () => now, file });

    const beforeStart = makeLeaveClaims({}, startedAt - 1);
    expect(gate.acceptLeave(sealLeave(beforeStart, privateKey))).toBeUndefined();

    const atStart = makeLeaveClaims({}, startedAt);
    expect(gate.acceptLeave(sealLeave(atStart, privateKey))).toEqual(atStart);

    now = startedAt + 70_000;

    const goodClaims = makeLeaveClaims({}, now);
    const goodWord = sealLeave(goodClaims, privateKey);
    const [goodPayload = '', goodSig = ''] = goodWord.split('.');
    const flippedSigBytes = Buffer.from(goodSig, 'base64url');
    flippedSigBytes[0] = (flippedSigBytes[0] ?? 0) ^ 0xff;
    const tamperedPayload = Buffer.from(
      JSON.stringify(makeLeaveClaims({ home: 'tampered.example.com' }, now)),
      'utf8',
    ).toString('base64url');

    expect(gate.acceptLeave(`${goodPayload}.${flippedSigBytes.toString('base64url')}`)).toBeUndefined();
    expect(gate.acceptLeave(`${tamperedPayload}.${goodSig}`)).toBeUndefined();
    expect(gate.acceptLeave(sealLeave(goodClaims, otherKey.privateKey))).toBeUndefined();
    expect(
      gate.acceptLeave(
        sealLeave(makeLeaveClaims({ id: goodClaims.id, home: 'other.example.com' }, now), privateKey),
      ),
    ).toBeUndefined();

    const atAgeLimit = makeLeaveClaims({}, now - 60_000);
    expect(gate.acceptLeave(sealLeave(atAgeLimit, privateKey))).toEqual(atAgeLimit);

    const pastAgeLimit = makeLeaveClaims({}, now - 60_001);
    expect(gate.acceptLeave(sealLeave(pastAgeLimit, privateKey))).toBeUndefined();

    const atFutureLimit = makeLeaveClaims({}, now + 5000);
    expect(gate.acceptLeave(sealLeave(atFutureLimit, privateKey))).toEqual(atFutureLimit);

    const pastFutureLimit = makeLeaveClaims({}, now + 5001);
    expect(gate.acceptLeave(sealLeave(pastFutureLimit, privateKey))).toBeUndefined();

    expect(gate.acceptLeave(goodWord)).toEqual(goodClaims);
    expect(gate.acceptLeave(goodWord)).toBeUndefined();

    const restarted = new TicketGate({
      key: publicKey,
      home,
      startedAt,
      now: () => now,
      file,
    });
    expect(restarted.acceptLeave(goodWord)).toBeUndefined();
    expect(restarted.acceptLeave(sealLeave(atFutureLimit, privateKey))).toBeUndefined();

    const floorSeedAt = now;
    const floorSeed = makeLeaveClaims({}, floorSeedAt);
    expect(restarted.acceptLeave(sealLeave(floorSeed, privateKey))).toEqual(floorSeed);

    now = floorSeedAt + 66_000;
    const evictor = makeLeaveClaims({}, now);
    expect(restarted.acceptLeave(sealLeave(evictor, privateKey))).toEqual(evictor);

    now = floorSeedAt + 1000;
    const afterStepBack = new TicketGate({
      key: publicKey,
      home,
      startedAt,
      now: () => now,
      file,
    });
    const underFloor = makeLeaveClaims({}, floorSeedAt - 1);
    const atFloor = makeLeaveClaims({}, floorSeedAt);
    const aboveFloor = makeLeaveClaims({}, floorSeedAt + 1);
    expect(afterStepBack.acceptLeave(sealLeave(underFloor, privateKey))).toBeUndefined();
    expect(afterStepBack.acceptLeave(sealLeave(atFloor, privateKey))).toBeUndefined();
    expect(afterStepBack.acceptLeave(sealLeave(aboveFloor, privateKey))).toEqual(aboveFloor);
  });
});
