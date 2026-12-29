import { beforeEach, describe, expect, it } from 'vitest';
import { Access, AccessError, type Revocation, scope, ThrottledError } from '../src/access.ts';
import { Crash, CrashDisk } from './support/crash-disk.ts';

const [file, codeFile] = ['/data/access.json', '/data/setup-code.txt'];
const [here, there] = ['192.0.2.1', '192.0.2.2'];
const password = 'correct horse battery';
const day = 86_400_000;

let disk: CrashDisk;
let now: number;
let access: Access;

const open = () => new Access({ file, codeFile, disk, now: () => now, cost: 1024 });

async function setUp(): Promise<string> {
  return access.setUp(access.setupCode ?? '', password, 'Test browser', here);
}

function revocations(): Revocation[] {
  const seen: Revocation[] = [];
  access.on('revoked', (revoked) => seen.push(revoked));
  return seen;
}

beforeEach(() => {
  disk = new CrashDisk();
  now = Date.parse('2026-12-25T18:00:00Z');
  access = open();
});

describe('setting the password', () => {
  it('needs the code from the terminal, in any spelling, and only once', async () => {
    const code = access.setupCode ?? '';
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(disk.read(codeFile)).toBe(`${code}\n`);
    await expect(access.setUp('AAAA-AAAA', password, '', here)).rejects.toThrow(/not the setup code/);
    const secret = await access.setUp(` ${code.toLowerCase().replace('-', ' ')}`, password, 'Phone', here);
    expect(access.session(secret)).toMatchObject({ label: 'Phone' });
    expect(access.setupCode).toBeUndefined();
    expect(disk.read(codeFile)).toBeUndefined();
    await expect(access.setUp(code, 'another password', '', here)).rejects.toThrow(/already has a password/);
  });

  it('lets only one of two people win', async () => {
    const code = access.setupCode ?? '';
    const both = await Promise.allSettled([
      access.setUp(code, password, 'One', here),
      access.setUp(code, 'a different password', 'Two', there),
    ]);
    expect(both.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect(access.sessions).toHaveLength(1);
  });

  it('refuses short and endless passwords', async () => {
    const code = access.setupCode ?? '';
    await expect(access.setUp(code, 'short', '', here)).rejects.toThrow(/at least 10/);
    await expect(access.setUp(code, 'x'.repeat(5000), '', here)).rejects.toThrow(/at most 200/);
    expect(access.setupCode).toBe(code);
  });

  it('does not let anyone try many codes', async () => {
    for (let round = 0; round < 5; round += 1) {
      await expect(access.setUp(`0000-000${round}`, password, '', here)).rejects.toThrow(AccessError);
    }
    await expect(access.setUp(access.setupCode ?? '', password, '', here)).rejects.toThrow(ThrottledError);
  });

  it('gives a new code after the password was forgotten, and keeps keys and walls', async () => {
    const secret = await setUp();
    access.approveWall('7803df', 'Kitchen', '192.168.7.20');
    access.forgetPassword();
    access = open();
    expect(access.setupCode).toBeDefined();
    expect(access.session(secret)).toBeUndefined();
    expect(access.walls).toHaveLength(1);
  });
});

describe('walls', () => {
  it('binds approval to the wall address and allows legacy null addresses', () => {
    access.approveWall('7803df', 'Kitchen', '192.168.7.20');
    expect(access.trustsWall('7803df', '192.168.7.20')).toBe(true);
    expect(access.trustsWall('7803df', '192.168.7.99')).toBe(false);
    expect(access.trustsWall('000000', '192.168.7.20')).toBe(false);

    access.approveWall('7803df', 'Kitchen', '192.168.7.99');
    expect(access.walls).toHaveLength(1);
    expect(access.trustsWall('7803df', '192.168.7.99')).toBe(true);
    expect(access.trustsWall('7803df', '192.168.7.20')).toBe(false);

    access.approveWall('abcdef', 'Hall', null);
    expect(access.trustsWall('abcdef', '192.168.7.50')).toBe(true);
  });

  it('report a change as failed when the folder could not be synced, also when the bytes are there', () => {
    access.approveWall('7803df', 'Kitchen', null);
    disk.crashAfter(3);
    expect(() => access.changeWall('7803df', { name: 'Hall' })).toThrow(Crash);
    expect(() => access.approveWall('abcdef', 'Stairs', null)).toThrow(Crash);
    expect(access.wall('7803df')?.name).toBe('Kitchen');
    expect(access.wall('abcdef')).toBeUndefined();
    disk.crashAfter(Number.POSITIVE_INFINITY);
    disk = disk.restart('names');
    expect(open().wall('7803df')?.name).toBe('Kitchen');
  });

  it('are gone from the disk before anybody hears of the removal', () => {
    access.approveWall('7803df', 'Kitchen', null);
    const onDisk: (boolean | undefined)[] = [];
    access.on('revoked', () => onDisk.push(disk.read(file)?.includes('7803df')));
    const seen = revocations();
    access.removeWall('7803df');
    expect(onDisk).toEqual([false]);
    expect(seen).toEqual([{ kind: 'wall', id: '7803df', saved: true }]);
  });

  it('are gone at once when the removal cannot be written, and the listeners hear that it was not saved', () => {
    access.approveWall('7803df', 'Kitchen', null);
    const seen = revocations();
    let changes = 0;
    access.on('changed', () => (changes += 1));
    disk.crashAfter(0);
    expect(() => access.removeWall('7803df')).toThrow(Crash);
    expect(access.wall('7803df')).toBeUndefined();
    expect(seen).toEqual([{ kind: 'wall', id: '7803df', saved: false }]);
    expect(changes).toBe(1);
    disk.crashAfter(Number.POSITIVE_INFINITY);
    expect(open().wall('7803df')?.name).toBe('Kitchen');
  });

  it('are recorded for a pairing as saved, as absent, or as unknown', () => {
    const changes: number[] = [];
    access.on('changed', () => changes.push(access.walls.length));
    expect(access.recordWall('7803df', 'Kitchen')).toBe('saved');
    expect(access.wall('7803df')).toMatchObject({
      name: 'Kitchen',
      address: null,
      secured: true,
      update: null,
    });
    disk.crashAfter(0);
    expect(access.recordWall('abcdef', 'Hall')).toBe('absent');
    expect(access.wall('abcdef')).toBeUndefined();
    disk.crashAfter(3);
    expect(access.recordWall('abcdef', 'Hall')).toBe('landed');
    expect(access.wall('abcdef')).toMatchObject({ name: 'Hall' });
    disk.cutPowerAfter(3);
    expect(access.recordWall('000001', 'Stairs')).toBe('unknown');
    expect(access.wall('000001')).toBeUndefined();
    expect(changes).toEqual([1, 2]);
  });

  it('are not called absent while the disk holds any record of that wall, or a file that cannot be read', () => {
    access.approveWall('7803df', 'Kitchen', null);
    disk.crashAfter(0);
    expect(() => access.removeWall('7803df')).toThrow(Crash);
    expect(access.wall('7803df')).toBeUndefined();
    expect(access.recordWall('7803df', 'Hall')).toBe('unknown');
    expect(access.recordWall('abcdef', 'Stairs')).toBe('absent');
    disk.crashAfter(Number.POSITIVE_INFINITY);
    disk.create(file, '{ "version": 1, "walls": [');
    disk.crashAfter(0);
    expect(access.recordWall('abcdef', 'Stairs')).toBe('unknown');
    disk.crashAfter(Number.POSITIVE_INFINITY);
    disk.remove(file);
    disk.crashAfter(0);
    expect(access.recordWall('abcdef', 'Stairs')).toBe('absent');
  });
});

describe('signing in', () => {
  beforeEach(setUp);

  it('accepts the password, also after a restart', async () => {
    const secret = await access.signIn(password, 'Laptop', here);
    access = open();
    expect(access.setupCode).toBeUndefined();
    expect(access.session(secret)?.label).toBe('Laptop');
    expect(access.session(`${secret}x`)).toBeUndefined();
    expect(access.session('')).toBeUndefined();
  });

  it('stores neither the password nor the session itself', async () => {
    const secret = await access.signIn(password, 'Laptop', here);
    const text = disk.read(file) ?? '';
    expect(text).not.toContain(password);
    expect(text).not.toContain(secret);
  });

  it('slows down wrong tries for one address, not for the others', async () => {
    for (let round = 0; round < 5; round += 1) {
      await expect(access.signIn('wrong password', '', here)).rejects.toThrow(/not right/);
    }
    await expect(access.signIn(password, '', here)).rejects.toThrow(ThrottledError);
    await expect(access.signIn(password, '', there)).resolves.toBeTypeOf('string');
    now += 5000;
    await expect(access.signIn('wrong password', '', here)).rejects.toThrow(/not right/);
    now += 5000;
    await expect(access.signIn(password, '', here)).rejects.toThrow(ThrottledError);
    now += 5000;
    await expect(access.signIn(password, '', here)).resolves.toBeTypeOf('string');
    await expect(access.signIn('wrong password', '', here)).rejects.toThrow(/not right/);
  });

  it('counts tries that run at the same time', async () => {
    const tries = await Promise.allSettled(
      Array.from({ length: 12 }, () => access.signIn('wrong password', '', here)),
    );
    const reasons = tries.map((one) => (one.status === 'rejected' ? (one.reason as Error).name : 'in'));
    expect(reasons.filter((name) => name === 'ThrottledError').length).toBeGreaterThanOrEqual(7);
    expect(reasons).not.toContain('in');
  });

  it('ends a session after 90 days without a visit, and not before', async () => {
    const secret = await access.signIn(password, '', here);
    now += 80 * day;
    expect(access.session(secret)).toBeDefined();
    now += 80 * day;
    expect(access.session(secret)).toBeDefined();
    now += 91 * day;
    expect(access.session(secret)).toBeUndefined();
  });

  it('tells open pages when they are signed out', async () => {
    const [one, two] = [await access.signIn(password, '', here), await access.signIn(password, '', here)];
    const [first, second] = [access.session(one)?.id ?? '', access.session(two)?.id ?? ''];
    const seen = revocations();
    access.signOut(first);
    expect(seen).toEqual([{ kind: 'session', id: first }]);
    expect(access.session(one)).toBeUndefined();
    access.signOutOthers(second);
    expect(access.sessions.map(({ id }) => id)).toEqual([second]);
    expect(seen).toHaveLength(2);
  });

  it('signs out all other devices when the password changes', async () => {
    const [mine, other] = [await access.signIn(password, '', here), await access.signIn(password, '', here)];
    await expect(access.changePassword('wrong password', 'a new password', '', here)).rejects.toThrow(
      /not right/,
    );
    await access.changePassword(password, 'a new password', access.session(mine)?.id ?? '', here);
    expect(access.session(mine)).toBeDefined();
    expect(access.session(other)).toBeUndefined();
    await expect(access.signIn(password, '', there)).rejects.toThrow(/not right/);
  });

  it('signs out at once even when the disk is full', async () => {
    const secret = await access.signIn(password, '', here);
    const id = access.session(secret)?.id ?? '';
    disk.crashAfter(0);
    expect(() => access.signOut(id)).toThrow();
    expect(access.session(secret)).toBeUndefined();
  });

  it('does not sign in when the session could not be saved', async () => {
    const before = access.sessions.length;
    disk.crashAfter(0);
    await expect(access.signIn(password, '', here)).rejects.toThrow();
    expect(access.sessions).toHaveLength(before);
  });
});

describe('keys', () => {
  const wish = { name: 'Phone', scope: 'hooks', input: {}, inUrl: false, expires: null } as const;

  it('work until they end or are removed', () => {
    const { secret, token } = access.createToken({ ...wish, expires: now + 1000 });
    expect(secret).toMatch(/^fd_[\w-]{43}$/);
    expect(disk.read(file)).not.toContain(secret);
    expect(access.token(secret)).toMatchObject({ id: token.id, used: now });
    now += 1000;
    expect(access.token(secret)).toBeUndefined();

    const lasting = access.createToken(wish);
    const seen = revocations();
    expect(access.isValid({ kind: 'token', token: lasting.token })).toBe(true);
    access.revokeToken(lasting.token.id);
    expect(access.token(lasting.secret)).toBeUndefined();
    expect(access.isValid({ kind: 'token', token: lasting.token })).toBe(false);
    expect(seen).toEqual([{ kind: 'token', id: lasting.token.id }]);
  });

  it('have a scope that names one hook, or a known word', () => {
    expect(scope.safeParse('hook:presence/update').success).toBe(true);
    for (const wrong of ['hook:', 'hook:presence', 'hook:presence/', 'admin', 'hook:a/b/c', 'hook:../x/y']) {
      expect(scope.safeParse(wrong).success).toBe(false);
    }
  });

  it('do not write to the disk on every use', () => {
    const { secret } = access.createToken(wish);
    access.token(secret);
    const writes = disk.log.length;
    for (let round = 0; round < 50; round += 1) access.token(secret);
    expect(disk.log).toHaveLength(writes);
  });
});

describe('the access file', () => {
  it('stops the start when it cannot be read', () => {
    disk.create(file, '{"version":1,"password":"plain"}');
    expect(open).toThrow(/cannot be read/);
    expect(disk.read(file)).toContain('plain');
  });
});

describe('shared pairing brake', () => {
  beforeEach(setUp);

  it('shares the brake with passwords, refuses before running while braked, and never resets another caller', async () => {
    for (let round = 0; round < 3; round += 1) {
      await expect(access.signIn('wrong password', '', here)).rejects.toThrow(/not right/);
    }
    for (let round = 0; round < 2; round += 1) {
      expect(
        access.attempt(
          here,
          () => 'unknown',
          () => 'fail',
        ),
      ).toBe('unknown');
    }

    let ran = false;
    expect(() =>
      access.attempt(
        here,
        () => {
          ran = true;
          return 'sent';
        },
        () => 'pass',
      ),
    ).toThrow(ThrottledError);
    expect(ran).toBe(false);
    await expect(access.signIn(password, '', here)).rejects.toThrow(ThrottledError);

    expect(
      access.attempt(
        there,
        () => 'sent',
        () => 'pass',
      ),
    ).toBe('sent');
    expect(() =>
      access.attempt(
        here,
        () => 'sent',
        () => 'pass',
      ),
    ).toThrow(ThrottledError);

    now += 5000;
    expect(
      access.attempt(
        here,
        () => {
          ran = true;
          return 'confirm';
        },
        () => 'keep',
      ),
    ).toBe('confirm');
    expect(ran).toBe(true);
    expect(
      access.attempt(
        here,
        () => 'unknown',
        () => 'fail',
      ),
    ).toBe('unknown');
    now += 5000;
    expect(() =>
      access.attempt(
        here,
        () => 'sent',
        () => 'pass',
      ),
    ).toThrow(ThrottledError);
    now += 5000;
    expect(
      access.attempt(
        here,
        () => 'sent',
        () => 'pass',
      ),
    ).toBe('sent');

    for (let round = 0; round < 54; round += 1) {
      access.attempt(
        `198.51.100.${(round % 200) + 1}`,
        () => 'unknown',
        () => 'fail',
      );
    }
    expect(() =>
      access.attempt(
        there,
        () => 'sent',
        () => 'pass',
      ),
    ).toThrow(ThrottledError);
    now += 1000;
    expect(
      access.attempt(
        there,
        () => 'sent',
        () => 'pass',
      ),
    ).toBe('sent');
    access.attempt(
      '198.51.100.250',
      () => 'unknown',
      () => 'fail',
    );
    expect(() =>
      access.attempt(
        here,
        () => 'sent',
        () => 'pass',
      ),
    ).toThrow(ThrottledError);
  });
});
