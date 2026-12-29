import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { run } from '../src/cli.ts';
import { openDirectory } from '../src/directory.ts';

function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'flightdeck-host-cli-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function invoke(
  argv: readonly string[],
  env: Record<string, string | undefined> = {},
  now = 1_700_000_000_000,
): { code: number; output: string } {
  let output = '';
  const code = run(argv, {
    out: (text) => {
      output += text;
    },
    env,
    now: () => now,
  });
  return { code, output };
}

describe('the host command line', () => {
  it('invites, lists, and uninvites e-mail addresses with --data and creates the folder with mode 0700', () => {
    const dataDir = join(temporaryFolder(), 'host-data');

    expect(invoke(['invitations', '--data', dataDir])).toEqual({
      code: 0,
      output: 'No invitations.\n',
    });
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'directory.sqlite')).mode & 0o777).toBe(0o600);

    expect(invoke(['invite', '  Bob@Example.COM ', '--data', dataDir])).toEqual({
      code: 0,
      output: 'Invited bob@example.com.\n',
    });
    expect(invoke(['invite', 'bob@example.com', '--data', dataDir])).toEqual({
      code: 0,
      output: 'bob@example.com is already invited.\n',
    });
    expect(invoke(['invite', 'alice@example.com', '--data', dataDir])).toEqual({
      code: 0,
      output: 'Invited alice@example.com.\n',
    });

    expect(invoke(['invitations', '--data', dataDir])).toEqual({
      code: 0,
      output: 'alice@example.com\nbob@example.com\n',
    });

    expect(invoke(['uninvite', 'ALICE@example.com', '--data', dataDir])).toEqual({
      code: 0,
      output: 'Removed invitation for alice@example.com.\n',
    });
    expect(invoke(['uninvite', 'alice@example.com', '--data', dataDir])).toEqual({
      code: 0,
      output: 'No invitation for alice@example.com.\n',
    });
    expect(invoke(['invitations', '--data', dataDir])).toEqual({
      code: 0,
      output: 'bob@example.com\n',
    });
  });

  it('lists homes with name, date, and member e-mail addresses', () => {
    const dataDir = join(temporaryFolder(), 'host-data');

    expect(invoke(['homes', '--data', dataDir])).toEqual({
      code: 0,
      output: 'No homes.\n',
    });

    const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: (() => {
        const names = ['k7m2q9xw4d', 'm3n4p5q6r7'];
        let index = 0;
        return () => names[index++] ?? 'zzzzzzzzzz';
      })(),
    });
    try {
      directory.invite('alice@example.com', 1_000);
      directory.invite('bob@example.com', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.com', subject: 'sub-1', email: 'alice@example.com' },
        Date.UTC(2026, 0, 2, 3, 4, 5),
      );
      directory.admit(
        { issuer: 'https://accounts.example.com', subject: 'sub-2', email: 'bob@example.com' },
        Date.UTC(2026, 0, 3, 4, 5, 6),
      );
    } finally {
      directory.close();
    }

    expect(invoke(['--data', dataDir, 'homes'])).toEqual({
      code: 0,
      output:
        'k7m2q9xw4d\t2026-01-02T03:04:05.000Z\talice@example.com\n' +
        'm3n4p5q6r7\t2026-01-03T04:05:06.000Z\tbob@example.com\n',
    });
  });

  it('uses FLIGHTDECK_HOST_DATA and defaults to ~/.flightdeck-host', () => {
    const root = temporaryFolder();
    const envDir = join(root, 'from-env');
    expect(invoke(['invite', 'someone@example.com'], { FLIGHTDECK_HOST_DATA: envDir })).toEqual({
      code: 0,
      output: 'Invited someone@example.com.\n',
    });
    expect(existsSync(join(envDir, 'directory.sqlite'))).toBe(true);

    const fakeHome = join(root, 'fake-home');
    expect(invoke(['invitations'], { HOME: fakeHome })).toEqual({
      code: 0,
      output: 'No invitations.\n',
    });
    expect(existsSync(join(fakeHome, '.flightdeck-host', 'directory.sqlite'))).toBe(true);
  });

  it('returns exit code 1 for start and unknown commands', () => {
    const startResult = invoke(['start']);
    expect(startResult.code).toBe(1);
    expect(startResult.output).toMatch(/start/i);

    const unknownResult = invoke(['nope']);
    expect(unknownResult.code).toBe(1);
    expect(unknownResult.output).toMatch(/unknown command/i);
  });

  it('prints help and rejects invalid usage or bad e-mail addresses', () => {
    const help = invoke(['--help']);
    expect(help.code).toBe(0);
    expect(help.output).toContain('flightdeck-host');

    const empty = invoke([]);
    expect(empty.code).toBe(1);
    expect(empty.output).toContain('Usage:');

    const dataDir = join(temporaryFolder(), 'host-data');
    const missingEmail = invoke(['invite', '--data', dataDir]);
    expect(missingEmail.code).toBe(1);
    expect(missingEmail.output).toContain('invite <e-mail>');
    expect(existsSync(dataDir)).toBe(false);

    const badEmail = invoke(['invite', 'not-an-email', '--data', dataDir]);
    expect(badEmail.code).toBe(1);
    expect(badEmail.output).toMatch(/e-mail/i);

    const badRemoval = invoke(['uninvite', 'not-an-email', '--data', dataDir]);
    expect(badRemoval.code).toBe(1);
    expect(badRemoval.output).toMatch(/e-mail/i);

    const folderData = join(temporaryFolder(), 'host-data');
    mkdirSync(join(folderData, 'directory.sqlite'), { recursive: true, mode: 0o700 });
    const folderInPlace = invoke(['homes', '--data', folderData]);
    expect(folderInPlace.code).toBe(1);
    expect(folderInPlace.output).toMatch(/plain file/);
    expect(statSync(join(folderData, 'directory.sqlite')).mode & 0o777).toBe(0o700);

    const badFlag = invoke(['--unknown-flag']);
    expect(badFlag.code).toBe(1);
    expect(badFlag.output.length).toBeGreaterThan(0);
  });
});
