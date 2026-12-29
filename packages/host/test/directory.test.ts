import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openDirectory } from '../src/directory.ts';
import type { Directory } from '../src/types.ts';

function temporaryFile(): string {
  const folder = mkdtempSync(join(tmpdir(), 'flightdeck-host-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'directory.sqlite');
}

function openTemp(draw?: () => string): { file: string; directory: Directory } {
  const file = temporaryFile();
  const directory = openDirectory(file, draw ? { draw } : undefined);
  onTestFinished(() => {
    try {
      directory.close();
    } catch {
      return;
    }
  });
  return { file, directory };
}

function sequence(names: readonly string[]): () => string {
  let index = 0;
  return () => {
    const value = names[index];
    index += 1;
    if (value === undefined) throw new Error('Ran out of test names.');
    return value;
  };
}

const issuerA = 'https://accounts.example.com';
const issuerB = 'https://login.example.com';

describe('the host directory', () => {
  it('refuses a first admit without an invitation and leaves no rows', () => {
    const { directory } = openTemp();
    const result = directory.admit(
      { issuer: issuerA, subject: 'sub-1', email: 'someone@example.com' },
      1_000,
    );
    expect(result).toBeUndefined();
    expect(directory.account(issuerA, 'sub-1')).toBeUndefined();
    expect(directory.homes()).toEqual([]);
    expect(directory.invitations()).toEqual([]);
  });

  it('admits an invited person once, creates one home, uses up the invitation, and refuses another subject with the same e-mail', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d', 'm3n4p5q6r7']));
    expect(directory.invite('someone@example.com', 1_000)).toBe(true);
    expect(directory.invite('someone@example.com', 1_100)).toBe(false);

    const first = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'someone@example.com' }, 2_000);
    expect(first).toEqual({
      account: {
        id: 1,
        issuer: issuerA,
        subject: 'sub-1',
        email: 'someone@example.com',
        createdAt: 2_000,
        lastUsedAt: 2_000,
      },
      home: { name: 'k7m2q9xw4d', createdAt: 2_000 },
      created: true,
    });
    expect(directory.invitations()).toEqual([]);
    expect(directory.account(issuerA, 'sub-1')).toEqual(first?.account);
    expect(directory.homeOf(first?.account.id ?? -1)).toEqual(first?.home);
    expect(directory.home('k7m2q9xw4d')).toEqual(first?.home);
    expect(directory.membersOf('k7m2q9xw4d')).toEqual([first?.account]);

    const second = directory.admit(
      { issuer: issuerA, subject: 'sub-2', email: 'someone@example.com' },
      3_000,
    );
    expect(second).toBeUndefined();
    expect(directory.account(issuerA, 'sub-2')).toBeUndefined();
    expect(directory.homes()).toEqual([{ name: 'k7m2q9xw4d', createdAt: 2_000 }]);
  });

  it('re-admits an existing account with created false and updates e-mail and lastUsedAt', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d', 'm3n4p5q6r7']));
    directory.invite('alice@example.com', 1_000);
    const created = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 2_000);
    expect(created?.created).toBe(true);

    directory.invite('alice.new@example.com', 2_500);

    const again = directory.admit(
      { issuer: issuerA, subject: 'sub-1', email: '  Alice.New@Example.COM  ' },
      5_000,
    );
    expect(again).toEqual({
      account: {
        id: created?.account.id,
        issuer: issuerA,
        subject: 'sub-1',
        email: 'alice.new@example.com',
        createdAt: 2_000,
        lastUsedAt: 5_000,
      },
      home: { name: 'k7m2q9xw4d', createdAt: 2_000 },
      created: false,
    });
    expect(directory.account(issuerA, 'sub-1')).toEqual(again?.account);
    expect(directory.invitations()).toEqual(['alice.new@example.com']);
  });

  it('treats the same subject under another issuer as a separate account', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d', 'm3n4p5q6r7']));
    directory.invite('alice@example.com', 1_000);
    const first = directory.admit(
      { issuer: issuerA, subject: 'same-sub', email: 'alice@example.com' },
      2_000,
    );
    directory.invite('alice@example.com', 2_500);
    const second = directory.admit(
      { issuer: issuerB, subject: 'same-sub', email: 'alice@example.com' },
      3_000,
    );

    expect(first?.created).toBe(true);
    expect(second?.created).toBe(true);
    expect(first?.account.id).not.toBe(second?.account.id);
    expect(first?.home.name).toBe('k7m2q9xw4d');
    expect(second?.home.name).toBe('m3n4p5q6r7');
    expect(directory.account(issuerA, 'same-sub')?.id).toBe(first?.account.id);
    expect(directory.account(issuerB, 'same-sub')?.id).toBe(second?.account.id);
  });

  it('draws again on name clashes, never reuses retired names, and throws after 20 clashes without creating an account', () => {
    const names = [
      'aaaaaaaaaa',
      'bbbbbbbbbb',
      'aaaaaaaaaa',
      'bbbbbbbbbb',
      'cccccccccc',
      ...Array<string>(20).fill('aaaaaaaaaa'),
    ];
    const { directory } = openTemp(sequence(names));

    directory.invite('one@example.com', 1_000);
    const one = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'one@example.com' }, 1_000);
    expect(one?.home.name).toBe('aaaaaaaaaa');

    directory.invite('two@example.com', 1_100);
    const two = directory.admit({ issuer: issuerA, subject: 'sub-2', email: 'two@example.com' }, 1_100);
    expect(two?.home.name).toBe('bbbbbbbbbb');
    expect(directory.removeHome('bbbbbbbbbb', 1_200)).toBe(true);

    directory.invite('three@example.com', 1_300);
    const three = directory.admit({ issuer: issuerA, subject: 'sub-3', email: 'three@example.com' }, 1_300);
    expect(three?.home.name).toBe('cccccccccc');

    directory.invite('four@example.com', 1_400);
    expect(() =>
      directory.admit({ issuer: issuerA, subject: 'sub-4', email: 'four@example.com' }, 1_400),
    ).toThrow(/20 tries/);
    expect(directory.account(issuerA, 'sub-4')).toBeUndefined();
    expect(directory.invitations()).toEqual(['four@example.com']);
    expect(directory.homes().map((home) => home.name)).toEqual(['aaaaaaaaaa', 'cccccccccc']);
  });

  it('removes a home, its memberships and accounts, retires its name, returns false a second time, and lets the person return under a new name', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d', 'k7m2q9xw4d', 'm3n4p5q6r7']));
    directory.invite('alice@example.com', 1_000);
    const first = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 2_000);
    expect(first?.home.name).toBe('k7m2q9xw4d');
    expect(directory.retired('k7m2q9xw4d')).toBe(false);

    expect(directory.removeHome('k7m2q9xw4d', 3_000)).toBe(true);
    expect(directory.removeHome('k7m2q9xw4d', 3_100)).toBe(false);
    expect(directory.retired('k7m2q9xw4d')).toBe(true);
    expect(directory.home('k7m2q9xw4d')).toBeUndefined();
    expect(directory.homes()).toEqual([]);
    expect(directory.membersOf('k7m2q9xw4d')).toEqual([]);
    expect(directory.account(issuerA, 'sub-1')).toBeUndefined();
    expect(directory.homeOf(first?.account.id ?? -1)).toBeUndefined();

    expect(
      directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 4_000),
    ).toBeUndefined();

    directory.invite('alice@example.com', 4_500);
    const second = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 5_000);
    expect(second?.created).toBe(true);
    expect(second?.home.name).toBe('m3n4p5q6r7');
    expect(second?.account.createdAt).toBe(5_000);
  });

  it('persists accounts, homes, memberships, invitations, and retired names across close and reopen', () => {
    const file = temporaryFile();
    const first = openDirectory(file, { draw: sequence(['k7m2q9xw4d', 'm3n4p5q6r7']) });
    first.invite('alice@example.com', 1_000);
    first.invite('bob@example.com', 1_100);
    first.invite('carol@example.com', 1_200);
    const alice = first.admit({ issuer: issuerA, subject: 'sub-a', email: 'alice@example.com' }, 2_000);
    const bob = first.admit({ issuer: issuerA, subject: 'sub-b', email: 'bob@example.com' }, 2_100);
    expect(first.removeHome(bob?.home.name ?? '', 2_200)).toBe(true);
    first.close();

    const second = openDirectory(file);
    try {
      expect(second.account(issuerA, 'sub-a')).toEqual(alice?.account);
      expect(second.account(issuerA, 'sub-b')).toBeUndefined();
      expect(second.homeOf(alice?.account.id ?? -1)).toEqual(alice?.home);
      expect(second.membersOf('k7m2q9xw4d')).toEqual([alice?.account]);
      expect(second.homes()).toEqual([{ name: 'k7m2q9xw4d', createdAt: 2_000 }]);
      expect(second.invitations()).toEqual(['carol@example.com']);
      expect(second.retired('m3n4p5q6r7')).toBe(true);
      expect(second.retired('k7m2q9xw4d')).toBe(false);
    } finally {
      second.close();
    }
  });

  it('creates the database file with mode 0600', () => {
    const { file } = openTemp();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('matches e-mail addresses without regard to case and outer spaces', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    expect(directory.invite('  Alice@Example.COM  ', 1_000)).toBe(true);
    expect(directory.invite('alice@example.com', 1_100)).toBe(false);
    expect(directory.invitations()).toEqual(['alice@example.com']);
    expect(directory.uninvite('  ALICE@example.com\t')).toBe(true);
    expect(directory.uninvite('alice@example.com')).toBe(false);

    expect(directory.invite('  BOB@Example.COM ', 1_200)).toBe(true);
    const admitted = directory.admit(
      { issuer: issuerA, subject: 'sub-b', email: '\t bob@EXAMPLE.com  ' },
      2_000,
    );
    expect(admitted?.created).toBe(true);
    expect(admitted?.account.email).toBe('bob@example.com');
  });

  it('validates e-mail addresses on invite', () => {
    const { directory } = openTemp();
    const longLocal = 'a'.repeat(242);
    expect(directory.invite(`${longLocal}@example.com`, 1_000)).toBe(true);
    expect(() => directory.invite(`${longLocal}a@example.com`, 1_000)).toThrow(/e-mail/i);
    for (const bad of ['', '   ', 'no-at', '@example.com', 'user@', 'a@b@example.com', 'a b@example.com']) {
      expect(() => directory.invite(bad, 1_000)).toThrow(/e-mail/i);
    }
  });

  it('sorts homes by date then name, invitations by address, and members by account id', () => {
    const file = temporaryFile();
    const directory = openDirectory(file, {
      draw: sequence(['zzzzzzzzzz', 'aaaaaaaaaa', 'mmmmmmmmmm']),
    });
    directory.invite('zoe@example.com', 1_000);
    directory.invite('amy@example.com', 1_000);
    directory.invite('mia@example.com', 1_000);
    expect(directory.invitations()).toEqual(['amy@example.com', 'mia@example.com', 'zoe@example.com']);

    const first = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'zoe@example.com' }, 2_000);
    const second = directory.admit({ issuer: issuerA, subject: 'sub-2', email: 'amy@example.com' }, 2_000);
    directory.admit({ issuer: issuerA, subject: 'sub-3', email: 'mia@example.com' }, 1_500);
    expect(directory.homes()).toEqual([
      { name: 'mmmmmmmmmm', createdAt: 1_500 },
      { name: 'aaaaaaaaaa', createdAt: 2_000 },
      { name: 'zzzzzzzzzz', createdAt: 2_000 },
    ]);
    directory.close();

    const raw = new DatabaseSync(file);
    raw
      .prepare('INSERT INTO memberships (home, account_id) VALUES (?, ?)')
      .run('zzzzzzzzzz', second?.account.id ?? 0);
    raw.close();

    const reopened = openDirectory(file);
    try {
      expect(reopened.membersOf('zzzzzzzzzz').map((member) => member.id)).toEqual([
        first?.account.id,
        second?.account.id,
      ]);
    } finally {
      reopened.close();
    }
  });

  it('refuses to open a directory with a newer schema version', () => {
    const file = temporaryFile();
    const directory = openDirectory(file);
    directory.close();

    const raw = new DatabaseSync(file);
    expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    raw.exec('PRAGMA user_version = 2;');
    raw.close();

    expect(() => openDirectory(file)).toThrow(/version 2/i);
  });
});
