import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function plant(file: string, table: string): void {
  const other = new DatabaseSync(file);
  other.exec(`CREATE TRIGGER planted BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'planted'); END;`);
  other.close();
}

const directorySource = fileURLToPath(new URL('../src/directory.ts', import.meta.url));

interface Elsewhere {
  readonly ready: Promise<void>;
  readonly answer: Promise<string>;
  readonly go: () => void;
}

function admitElsewhere(file: string, subject: string): Elsewhere {
  const script = `
    import { openDirectory } from ${JSON.stringify(directorySource)};
    const [file, subject] = process.argv.slice(1);
    const directory = openDirectory(file);
    process.once('message', () => {
      const person = { issuer: 'https://accounts.example.com', subject, email: 'alice@example.com' };
      const admitted = directory.admit(person, 2000);
      directory.close();
      process.send(admitted === undefined ? 'refused' : 'created', () => process.disconnect());
    });
    process.send('ready');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, file, subject], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const next = () =>
    new Promise<string>((resolve, reject) => {
      child.once('message', (message) => resolve(typeof message === 'string' ? message : ''));
      child.once('error', reject);
      child.once('exit', () => reject(new Error('The other process ended without an answer.')));
    });
  const ready = next().then((message) => {
    if (message !== 'ready') throw new Error(`The other process said ${message}.`);
  });
  const answer = ready.then(next);
  return { ready, answer, go: () => child.send('go') };
}

function listElsewhere(file: string): Promise<number | null> {
  const script = `
    import { openDirectory } from ${JSON.stringify(directorySource)};
    const directory = openDirectory(process.argv[1]);
    directory.invitations();
    directory.close();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, file], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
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
      { issuer: issuerA, subject: 'sub-1', email: 'Alice.New@Example.COM' },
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

  it('admits a known account again without any invitation', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('alice@example.com', 1_000);
    const first = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 2_000);
    expect(directory.invitations()).toEqual([]);

    const again = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 3_000);
    expect(again?.created).toBe(false);
    expect(again?.account.id).toBe(first?.account.id);
    expect(again?.home).toEqual(first?.home);
    expect(directory.invitations()).toEqual([]);
    expect(directory.homes()).toHaveLength(1);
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

  it('takes a file that others could read back to its owner, with the files next to it', () => {
    const file = temporaryFile();
    const first = openDirectory(file);
    first.invite('alice@example.com', 1_000);
    first.close();
    chmodSync(file, 0o644);

    const second = openDirectory(file);
    onTestFinished(() => second.close());
    second.invite('bob@example.com', 2_000);
    for (const path of [file, `${file}-wal`, `${file}-shm`]) {
      expect(existsSync(path)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(second.invitations()).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('leaves nothing of an admission whose last write fails', () => {
    const { file, directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('alice@example.com', 1_000);
    plant(file, 'memberships');

    expect(() =>
      directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 2_000),
    ).toThrow(/planted/);
    expect(directory.invitations()).toEqual(['alice@example.com']);
    expect(directory.account(issuerA, 'sub-1')).toBeUndefined();
    expect(directory.homes()).toEqual([]);
  });

  it('leaves a home whole when the last write of its removal fails', () => {
    const { file, directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('alice@example.com', 1_000);
    const admitted = directory.admit(
      { issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' },
      2_000,
    );
    plant(file, 'retired_homes');

    expect(() => directory.removeHome('k7m2q9xw4d', 3_000)).toThrow(/planted/);
    expect(directory.home('k7m2q9xw4d')).toEqual({ name: 'k7m2q9xw4d', createdAt: 2_000 });
    expect(directory.membersOf('k7m2q9xw4d')).toEqual([admitted?.account]);
    expect(directory.account(issuerA, 'sub-1')).toEqual(admitted?.account);
    expect(directory.retired('k7m2q9xw4d')).toBe(false);
  });

  it('gives one invitation to one of two processes that ask at once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const file = temporaryFile();
      const first = openDirectory(file);
      first.invite('alice@example.com', 1_000);
      first.close();

      const others = [admitElsewhere(file, 'sub-1'), admitElsewhere(file, 'sub-2')];
      await Promise.all(others.map((other) => other.ready));
      for (const other of others) other.go();
      const answers = await Promise.all(others.map((other) => other.answer));
      expect(answers.toSorted()).toEqual(['created', 'refused']);

      const after = openDirectory(file);
      expect(after.homes()).toHaveLength(1);
      expect(after.invitations()).toEqual([]);
      after.close();
    }
  });

  it('lets nobody else write while an admission is under way', () => {
    const file = temporaryFile();
    const seen = { refusals: 0, other: undefined as DatabaseSync | undefined };
    const directory = openDirectory(file, {
      draw: () => {
        expect(() => seen.other?.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
        seen.refusals += 1;
        return 'k7m2q9xw4d';
      },
    });
    onTestFinished(() => directory.close());
    const other = new DatabaseSync(file);
    onTestFinished(() => other.close());
    other.exec('PRAGMA busy_timeout = 0');
    seen.other = other;
    directory.invite('alice@example.com', 1_000);
    const admitted = directory.admit(
      { issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' },
      2_000,
    );
    expect(admitted?.created).toBe(true);
    expect(seen.refusals).toBe(1);
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
  });

  it('corrects the files next to a database that another connection holds open', () => {
    const file = temporaryFile();
    const first = openDirectory(file);
    onTestFinished(() => first.close());
    first.invite('alice@example.com', 1_000);
    for (const path of [file, `${file}-wal`, `${file}-shm`]) chmodSync(path, 0o644);

    const second = openDirectory(file);
    onTestFinished(() => second.close());
    for (const path of [file, `${file}-wal`, `${file}-shm`]) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(second.invitations()).toEqual(['alice@example.com']);
  });

  it('opens cleanly when the -wal and -shm files disappear between lstat and chmod', () => {
    const file = temporaryFile();
    const first = openDirectory(file);
    let firstClosed = false;
    onTestFinished(() => {
      if (!firstClosed) first.close();
    });
    first.invite('alice@example.com', 1_000);
    for (const path of [file, `${file}-wal`, `${file}-shm`]) {
      expect(existsSync(path)).toBe(true);
      chmodSync(path, 0o644);
    }

    const chmodAttempts: string[] = [];
    const second = openDirectory(file, {
      chmod: (targetPath, mode) => {
        chmodAttempts.push(targetPath);
        if (targetPath === file && !firstClosed) {
          firstClosed = true;
          first.close();
        }
        chmodSync(targetPath, mode);
      },
    });
    onTestFinished(() => second.close());

    expect(chmodAttempts).toEqual([file, `${file}-wal`, `${file}-shm`]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(second.invitations()).toEqual(['alice@example.com']);

    for (const path of [file, `${file}-wal`, `${file}-shm`]) chmodSync(path, 0o644);
    expect(() =>
      openDirectory(file, {
        chmod: (targetPath) => {
          if (targetPath === `${file}-wal`) {
            const denied: NodeJS.ErrnoException = new Error('operation not permitted');
            denied.code = 'EPERM';
            throw denied;
          }
        },
      }),
    ).toThrow(/operation not permitted/);
  });

  it('refuses a database or a file next to it that is a link, and changes no mode', () => {
    const real = temporaryFile();
    const first = openDirectory(real);
    onTestFinished(() => first.close());
    first.invite('alice@example.com', 1_000);
    for (const path of [real, `${real}-wal`, `${real}-shm`]) chmodSync(path, 0o644);

    const link = temporaryFile();
    symlinkSync(real, link);
    expect(() => openDirectory(link)).toThrow(/plain file/);
    for (const path of [real, `${real}-wal`, `${real}-shm`]) {
      expect(statSync(path).mode & 0o777).toBe(0o644);
    }

    const other = temporaryFile();
    openDirectory(other).close();
    symlinkSync(`${real}-wal`, `${other}-wal`);
    expect(() => openDirectory(other)).toThrow(/plain file/);
    expect(statSync(`${real}-wal`).mode & 0o777).toBe(0o644);
  });

  it('keeps the locks of an open directory when the same process opens it again', async () => {
    const file = temporaryFile();
    const first = openDirectory(file);
    first.invite('alice@example.com', 1_000);
    const second = openDirectory(file);
    expect(await listElsewhere(file)).toBe(0);
    for (const path of [`${file}-wal`, `${file}-shm`]) expect(existsSync(path)).toBe(true);

    const here = first.admit({ issuer: issuerA, subject: 'sub-1', email: 'alice@example.com' }, 2_000);
    const other = admitElsewhere(file, 'sub-2');
    await other.ready;
    other.go();
    expect(here?.created).toBe(true);
    expect(await other.answer).toBe('refused');
    first.close();
    second.close();

    const after = openDirectory(file);
    onTestFinished(() => after.close());
    expect(after.homes().map(({ name }) => name)).toEqual([here?.home.name]);
    expect(after.membersOf(here?.home.name ?? '').map(({ subject }) => subject)).toEqual(['sub-1']);
    expect(after.invitations()).toEqual([]);
  });

  it('refuses a database or a file next to it that has a second name, and leaves that file alone', () => {
    for (const ending of ['', '-wal', '-shm']) {
      const file = temporaryFile();
      if (ending !== '') openDirectory(file).close();
      const sample = join(temporaryFile(), '..', 'sample.txt');
      writeFileSync(sample, 'sample data', { mode: 0o644 });
      chmodSync(sample, 0o644);
      linkSync(sample, `${file}${ending}`);
      expect(() => openDirectory(file)).toThrow(/one name/);
      expect(readFileSync(sample, 'utf8')).toBe('sample data');
      expect(statSync(sample).mode & 0o777).toBe(0o644);
    }
  });

  it('changes nothing when it refuses a file next to the database', () => {
    const real = temporaryFile();
    writeFileSync(real, '');
    const absent = temporaryFile();
    symlinkSync(real, `${absent}-shm`);
    expect(() => openDirectory(absent)).toThrow(/plain file/);
    expect(existsSync(absent)).toBe(false);

    const loose = temporaryFile();
    openDirectory(loose).close();
    chmodSync(loose, 0o644);
    symlinkSync(real, `${loose}-shm`);
    expect(() => openDirectory(loose)).toThrow(/plain file/);
    expect(statSync(loose).mode & 0o777).toBe(0o644);
  });

  it('does not open a file where the system knows no owner of a file', () => {
    const file = temporaryFile();
    const getuid = process.getuid;
    onTestFinished(() => {
      Reflect.set(process, 'getuid', getuid);
    });
    Reflect.set(process, 'getuid', undefined);
    expect(() => openDirectory(file)).toThrow(/owner of a file/);
    expect(existsSync(file)).toBe(false);
    const memory = openDirectory(':memory:');
    expect(memory.invitations()).toEqual([]);
    memory.close();
  });

  it('refuses a folder in the place of the database and leaves its mode alone', () => {
    const file = temporaryFile();
    mkdirSync(file, { mode: 0o700 });
    expect(() => openDirectory(file)).toThrow(/plain file/);
    expect(statSync(file).mode & 0o777).toBe(0o700);
  });

  it('refuses a folder that others may write to', () => {
    const file = temporaryFile();
    chmodSync(join(file, '..'), 0o777);
    expect(() => openDirectory(file)).toThrow(/nobody else may write/);
    expect(existsSync(file)).toBe(false);
  });

  it('matches an invited address without regard to case, and outer spaces only where the operator types', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    expect(directory.invite('  Alice@Example.COM  ', 1_000)).toBe(true);
    expect(directory.invite('alice@example.com', 1_100)).toBe(false);
    expect(directory.invitations()).toEqual(['alice@example.com']);
    expect(directory.uninvite('  ALICE@example.com\t')).toBe(true);
    expect(directory.uninvite('alice@example.com')).toBe(false);

    expect(directory.invite('  BOB@Example.COM ', 1_200)).toBe(true);
    const admitted = directory.admit({ issuer: issuerA, subject: 'sub-b', email: 'bob@EXAMPLE.com' }, 2_000);
    expect(admitted?.created).toBe(true);
    expect(admitted?.account.email).toBe('bob@example.com');
  });

  const invalidClaimedEmails = [
    ' victim@example.com',
    'victim@example.com\t',
    ' alice@example.org ',
    '\u00a0\u3000Victim@Example.com\ufeff\u2028',
    'victim@example.com\n',
    'victim@example.com\u001b[2J',
    'victim@example.com\x7f',
    `${'v'.repeat(100_000)}@example.com`,
    `${'a'.repeat(100_000)}\u001b@example.com`,
    `${'a'.repeat(243)}@example.com`,
    'victim@@example.com',
    'no-at',
    '@example.com',
    'user@',
    'a b@example.com',
    'zo\u00eb@example.com',
    '\u212aate@example.com',
    '   ',
    '',
  ];

  it('admits nobody whose claimed address is not a plain address as it stands', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('victim@example.com', 1_000);
    for (const [at, email] of invalidClaimedEmails.entries()) {
      expect(directory.admit({ issuer: issuerA, subject: `sub-${at}`, email }, 2_000 + at)).toBeUndefined();
    }
    expect(directory.invitations()).toEqual(['victim@example.com']);
    expect(directory.homes()).toEqual([]);
    expect(
      directory.admit({ issuer: issuerA, subject: 'sub-v', email: 'Victim@Example.com' }, 3_000)?.created,
    ).toBe(true);
  });

  it('keeps the address of an account when a later claim is not a plain address', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('alice@example.com', 1_000);
    const person = { issuer: issuerA, subject: 'sub-a', email: 'alice@example.com' };
    directory.admit(person, 2_000);
    for (const email of invalidClaimedEmails) {
      const again = directory.admit({ ...person, email }, 3_000);
      expect([again?.created, again?.account.email]).toEqual([false, 'alice@example.com']);
      expect(directory.account(issuerA, 'sub-a')?.email).toBe('alice@example.com');
    }
    expect(directory.admit({ ...person, email: 'Alice@Example.org' }, 4_000)?.account.email).toBe(
      'alice@example.org',
    );
  });

  it('validates e-mail addresses on invite and on uninvite', () => {
    const { directory } = openTemp();
    const longLocal = 'a'.repeat(242);
    expect(directory.invite(`${longLocal}@example.com`, 1_000)).toBe(true);
    expect(() => directory.invite(`${longLocal}a@example.com`, 1_000)).toThrow(/e-mail/i);
    const bad = ['', '   ', 'no-at', '@example.com', 'user@', 'a@b@example.com', 'a b@example.com'];
    for (const address of [...bad, 'zo\u00eb@example.com', '\u212aate@example.com']) {
      expect(() => directory.invite(address, 1_000)).toThrow(/e-mail/i);
      expect(() => directory.uninvite(address)).toThrow(/e-mail/i);
    }
  });

  it('matches an invitation only with the same plain letters, whatever lower case does to other signs', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d']));
    directory.invite('kate@example.com', 1_000);
    const kelvin = directory.admit(
      { issuer: issuerA, subject: 'sub-k', email: '\u212aate@example.com' },
      2_000,
    );
    expect(kelvin).toBeUndefined();
    expect(directory.invitations()).toEqual(['kate@example.com']);
    const plain = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'Kate@Example.com' }, 3_000);
    expect(plain?.created).toBe(true);
  });

  it('says so when an invitation cannot be saved, and does not call it a second one', () => {
    const { directory } = openTemp();
    expect(() => directory.invite('alice@example.com', Number.NaN)).toThrow();
    expect(directory.invitations()).toEqual([]);
    expect(directory.invite('alice@example.com', 1_000)).toBe(true);
    expect(directory.invite('alice@example.com', 2_000)).toBe(false);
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
    expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
    expect(raw.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    raw.exec('PRAGMA user_version = 3;');
    raw.close();

    expect(() => openDirectory(file)).toThrow(/version 3/i);
  });

  it('preserves a future-version database in DELETE mode and reports version error in a read-only folder', () => {
    const file = temporaryFile();
    const parentDir = dirname(file);
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = DELETE; PRAGMA user_version = 3;');
    raw.close();
    chmodSync(file, 0o600);

    const before = readFileSync(file);
    expect(() => openDirectory(file)).toThrow(/version 3/i);
    expect(Buffer.compare(readFileSync(file), before)).toBe(0);
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);

    const check = new DatabaseSync(file);
    try {
      expect(check.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    } finally {
      check.close();
    }

    chmodSync(parentDir, 0o500);
    try {
      expect(() => openDirectory(file)).toThrow(/version 3/i);
    } finally {
      chmodSync(parentDir, 0o700);
    }
  });

  it('refuses new admissions with full at maxHomes while keeping the invitation, admitting existing accounts, and admitting after removeHome', () => {
    const { directory } = openTemp(sequence(['k7m2q9xw4d', 'm3n4p5q6r7', 'p3n8r5tv6y']));
    directory.invite('alice@example.com', 1_000);
    directory.invite('bob@example.com', 1_100);

    const first = directory.admit(
      { issuer: issuerA, subject: 'sub-alice', email: 'alice@example.com' },
      2_000,
      { maxHomes: 1 },
    );
    expect(first).not.toBe('full');
    expect(first).toBeDefined();
    if (!first || first === 'full') {
      throw new Error('Expected first admission to succeed.');
    }
    expect(first.created).toBe(true);
    expect(first.home.name).toBe('k7m2q9xw4d');

    const uninvitedAtLimit = directory.admit(
      { issuer: issuerA, subject: 'sub-stranger', email: 'stranger@example.com' },
      2_100,
      { maxHomes: 1 },
    );
    expect(uninvitedAtLimit).toBeUndefined();

    const second = directory.admit({ issuer: issuerA, subject: 'sub-bob', email: 'bob@example.com' }, 2_200, {
      maxHomes: 1,
    });
    expect(second).toBe('full');
    expect(directory.invitations()).toEqual(['bob@example.com']);
    expect(directory.homes()).toEqual([{ name: 'k7m2q9xw4d', createdAt: 2_000 }]);
    expect(directory.account(issuerA, 'sub-bob')).toBeUndefined();

    const returningAtLimit = directory.admit(
      { issuer: issuerA, subject: 'sub-alice', email: 'alice@example.com' },
      2_300,
      { maxHomes: 1 },
    );
    expect(returningAtLimit).not.toBe('full');
    expect(returningAtLimit).toBeDefined();
    if (!returningAtLimit || returningAtLimit === 'full') {
      throw new Error('Expected returning account admission to succeed.');
    }
    expect(returningAtLimit.created).toBe(false);
    expect(returningAtLimit.home.name).toBe('k7m2q9xw4d');
    expect(returningAtLimit.account.lastUsedAt).toBe(2_300);

    expect(directory.removeHome('k7m2q9xw4d', 2_400)).toBe(true);

    const bobAfterRemove = directory.admit(
      { issuer: issuerA, subject: 'sub-bob', email: 'bob@example.com' },
      2_500,
      { maxHomes: 1 },
    );
    expect(bobAfterRemove).not.toBe('full');
    expect(bobAfterRemove).toBeDefined();
    if (!bobAfterRemove || bobAfterRemove === 'full') {
      throw new Error('Expected second invited person to be admitted after removeHome.');
    }
    expect(bobAfterRemove.created).toBe(true);
    expect(bobAfterRemove.home.name).toBe('m3n4p5q6r7');
    expect(directory.invitations()).toEqual([]);

    directory.invite('carol@example.com', 2_600);
    const withoutLimits = directory.admit(
      { issuer: issuerA, subject: 'sub-carol', email: 'carol@example.com' },
      2_700,
    );
    expect(withoutLimits?.created).toBe(true);
    expect(withoutLimits?.home.name).toBe('p3n8r5tv6y');
    expect(directory.homes()).toHaveLength(2);
  });

  it('migrates schema v1 directories to v2 and preserves non-isolated homes without UIDs', () => {
    const file = temporaryFile();
    const v1 = new DatabaseSync(file);
    v1.exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        email TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        UNIQUE (issuer, subject)
      );
      CREATE TABLE homes (
        name TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE memberships (
        home TEXT NOT NULL REFERENCES homes (name),
        account_id INTEGER NOT NULL REFERENCES accounts (id),
        PRIMARY KEY (home, account_id)
      );
      CREATE INDEX memberships_by_account ON memberships (account_id);
      CREATE TABLE invitations (
        email TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE retired_homes (
        name TEXT PRIMARY KEY,
        retired_at INTEGER NOT NULL
      );
      INSERT INTO homes (name, created_at) VALUES ('k7m2q9xw4d', 1000);
      INSERT INTO retired_homes (name, retired_at) VALUES ('m3n4p5q6r7', 900);
      PRAGMA user_version = 1;
    `);
    v1.close();

    const directory = openDirectory(file);
    onTestFinished(() => directory.close());
    expect(directory.homes()).toEqual([{ name: 'k7m2q9xw4d', createdAt: 1_000 }]);
    expect(directory.homes()[0]?.uid).toBeUndefined();
    expect(directory.retiredHome('m3n4p5q6r7')).toEqual({
      name: 'm3n4p5q6r7',
      retiredAt: 900,
      uidReleased: true,
    });

    const check = new DatabaseSync(file);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(2);
    } finally {
      check.close();
    }
  });

  it('allocates never-used UIDs, locks retired UIDs until released, and returns full when exhausted', () => {
    const { directory } = openTemp(
      sequence(['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd', 'eeeeeeeeee']),
    );
    const uidRange = { first: 61_000, count: 2 };

    directory.invite('u1@example.com', 1_000);
    directory.invite('u2@example.com', 1_100);
    directory.invite('u3@example.com', 1_200);

    const a1 = directory.admit({ issuer: issuerA, subject: 'sub-1', email: 'u1@example.com' }, 2_000, {
      uidRange,
    });
    const a2 = directory.admit({ issuer: issuerA, subject: 'sub-2', email: 'u2@example.com' }, 2_100, {
      uidRange,
    });
    if (!a1 || a1 === 'full' || !a2 || a2 === 'full') throw new Error('Expected UID admissions.');
    expect(a1.home.uid).toBe(61_000);
    expect(a2.home.uid).toBe(61_001);

    const full1 = directory.admit({ issuer: issuerA, subject: 'sub-3', email: 'u3@example.com' }, 2_200, {
      uidRange,
    });
    expect(full1).toBe('full');
    expect(directory.invitations()).toEqual(['u3@example.com']);

    expect(directory.removeHome('aaaaaaaaaa', 2_300)).toBe(true);
    expect(directory.retiredHome('aaaaaaaaaa')).toEqual({
      name: 'aaaaaaaaaa',
      retiredAt: 2_300,
      uid: 61_000,
      uidReleased: false,
    });

    const fullLocked = directory.admit(
      { issuer: issuerA, subject: 'sub-3', email: 'u3@example.com' },
      2_400,
      { uidRange },
    );
    expect(fullLocked).toBe('full');

    expect(directory.releaseRetiredUid('aaaaaaaaaa')).toBe(true);
    expect(directory.releaseRetiredUid('aaaaaaaaaa')).toBe(false);
    expect(directory.retiredHome('aaaaaaaaaa')?.uidReleased).toBe(true);

    const a3 = directory.admit({ issuer: issuerA, subject: 'sub-3', email: 'u3@example.com' }, 2_500, {
      uidRange,
    });
    if (!a3 || a3 === 'full') throw new Error('Expected UID reuse after release.');
    expect(a3.home.name).toBe('cccccccccc');
    expect(a3.home.uid).toBe(61_000);

    expect(directory.removeHome('bbbbbbbbbb', 2_600)).toBe(true);
    expect(directory.releaseRetiredUid('bbbbbbbbbb')).toBe(true);
    expect(directory.removeHome('cccccccccc', 2_700)).toBe(true);
    expect(directory.releaseRetiredUid('cccccccccc')).toBe(true);

    directory.invite('u4@example.com', 2_800);
    const a4 = directory.admit({ issuer: issuerA, subject: 'sub-4', email: 'u4@example.com' }, 2_900, {
      uidRange,
    });
    if (!a4 || a4 === 'full') throw new Error('Expected oldest released UID reuse.');
    expect(a4.home.uid).toBe(61_001);

    expect(() =>
      directory.admit({ issuer: issuerA, subject: 'sub-x', email: 'x@example.com' }, 3_000, {
        uidRange: { first: 500, count: 2 },
      }),
    ).toThrow(/Invalid uidRange/i);
  });

  it('migrates schema v1 concurrently across two processes without duplicating ALTER TABLE', async () => {
    for (let round = 0; round < 10; round += 1) {
      const file = temporaryFile();
      const v1 = new DatabaseSync(file);
      v1.exec(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          email TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL,
          UNIQUE (issuer, subject)
        );
        CREATE TABLE homes (
          name TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE memberships (
          home TEXT NOT NULL REFERENCES homes (name),
          account_id INTEGER NOT NULL REFERENCES accounts (id),
          PRIMARY KEY (home, account_id)
        );
        CREATE INDEX memberships_by_account ON memberships (account_id);
        CREATE TABLE invitations (
          email TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE retired_homes (
          name TEXT PRIMARY KEY,
          retired_at INTEGER NOT NULL
        );
        INSERT INTO homes (name, created_at) VALUES ('k7m2q9xw4d', 1000);
        INSERT INTO retired_homes (name, retired_at) VALUES ('m3n4p5q6r7', 900);
        PRAGMA user_version = 1;
      `);
      v1.close();

      const openElsewhere = () => {
        const script = `
          import { openDirectory } from ${JSON.stringify(directorySource)};
          process.once('message', () => {
            const directory = openDirectory(process.argv[1]);
            directory.homes();
            directory.close();
            process.send('ok', () => process.disconnect());
          });
          process.send('ready');
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, file], {
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        const exitPromise = new Promise<number | null>((resolveExit) => {
          child.once('close', (code) => resolveExit(code));
          child.once('error', () => resolveExit(1));
        });
        const next = () =>
          new Promise<string>((resolveMsg, rejectMsg) => {
            child.once('message', (msg) => resolveMsg(typeof msg === 'string' ? msg : ''));
            child.once('error', rejectMsg);
            child.once('exit', () => rejectMsg(new Error('Child exited early.')));
          });
        const ready = next().then((msg) => {
          if (msg !== 'ready') throw new Error(`Expected ready, got ${msg}`);
        });
        return {
          ready,
          go: () => child.send('go'),
          done: ready.then(async () => {
            const msg = await next();
            const code = await exitPromise;
            return { msg, code };
          }),
        };
      };

      const first = openElsewhere();
      const second = openElsewhere();
      await Promise.all([first.ready, second.ready]);
      first.go();
      second.go();
      const [r1, r2] = await Promise.all([first.done, second.done]);
      expect(r1, `round ${round} child 1`).toEqual({ msg: 'ok', code: 0 });
      expect(r2, `round ${round} child 2`).toEqual({ msg: 'ok', code: 0 });

      const checkDb = new DatabaseSync(file);
      const versionRow = checkDb.prepare('PRAGMA user_version').get();
      checkDb.close();
      expect(Number(versionRow?.['user_version']), `round ${round} user_version`).toBe(2);

      const reopened = openDirectory(file);
      try {
        expect(reopened.homes(), `round ${round} homes`).toEqual([{ name: 'k7m2q9xw4d', createdAt: 1_000 }]);
        expect(reopened.retiredHome('m3n4p5q6r7'), `round ${round} retired`).toEqual({
          name: 'm3n4p5q6r7',
          retiredAt: 900,
          uidReleased: true,
        });
      } finally {
        reopened.close();
      }
    }
  });
});
