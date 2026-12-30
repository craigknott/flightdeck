import { ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer, Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createExit,
  type ExitProcessLike,
  type ExitStreamLike,
  type ExitTimerHandle,
  run,
  runMain,
  stopWatchdogMs,
} from '../src/cli.ts';
import { openDirectory } from '../src/directory.ts';
import { acquireHostLock, leaveTimeoutMs } from '../src/host.ts';
import { defaultGraceMs, defaultPostKillTimeoutMs } from '../src/launcher.ts';
import { defaultRouterCloseTimeoutMs } from '../src/router.ts';
import {
  assertPortFree,
  findHomePids,
  isPidAlive,
  killConfirmedHomePids,
  rawHttp10Get,
  reserveFreePortRange,
} from './support/harness.ts';

const cliPath = resolve(import.meta.dirname, '..', 'src', 'cli.ts');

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
  it('gives the stop watchdog the time of a running removal, the stop of the homes, both closes, and the last flush', () => {
    const childStopMs = defaultGraceMs + defaultPostKillTimeoutMs;
    const removalMs = leaveTimeoutMs + childStopMs;
    expect(stopWatchdogMs()).toBe(removalMs + childStopMs + 2 * defaultRouterCloseTimeoutMs + 2_000 + 1_000);
    expect(stopWatchdogMs()).toBe(41_000);
    expect(
      stopWatchdogMs({
        childStopGraceMs: 100,
        childPostKillTimeoutMs: 50,
        closeTimeoutMs: 30,
        flushTimeoutMs: 20,
      }),
    ).toBe(leaveTimeoutMs + 150 + 150 + 60 + 20 + 1_000);
    expect(
      stopWatchdogMs({
        drainMs: 5_000,
        childStopGraceMs: 100,
        childPostKillTimeoutMs: 50,
        closeTimeoutMs: 30,
        flushTimeoutMs: 20,
      }),
    ).toBe(5_000 + leaveTimeoutMs + 150 + 150 + 60 + 20 + 1_000);
  });

  it('validates --proxy-protocol, --health-listen, --health-listen-host, and --drain-ms options', () => {
    const dataDir = join(temporaryFolder(), 'host-data');
    const secretFile = join(temporaryFolder(), 'oidc-secret');
    writeFileSync(secretFile, 'cli-test-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const baseStart = [
      'start',
      '--data',
      dataDir,
      '--domain',
      'example.test',
      '--listen',
      '8780',
      '--port-first',
      '19000',
      '--port-count',
      '4',
      '--oidc-issuer',
      'https://login.example.test',
      '--oidc-client-id',
      'client-id',
      '--oidc-client-secret-file',
      secretFile,
    ];

    expect(
      invoke([
        ...baseStart,
        '--proxy-protocol',
        '--health-listen',
        '8781',
        '--health-listen-host',
        '127.0.0.1',
        '--drain-ms',
        '5000',
      ]),
    ).toEqual({
      code: 1,
      output: 'Run flightdeck-host start as a process or call startHost().\n',
    });

    expect(invoke([...baseStart, '--health-listen-host', '127.0.0.1'])).toEqual({
      code: 1,
      output: '--health-listen-host requires --health-listen <port>.\n',
    });
    expect(invoke([...baseStart, '--drain-ms', '5000'])).toEqual({
      code: 1,
      output: '--drain-ms greater than 0 requires --health-listen <port>.\n',
    });
    expect(invoke([...baseStart, '--health-listen', '19000'])).toEqual({
      code: 1,
      output: 'The --health-listen port must not fall inside the home port range.\n',
    });
    expect(invoke([...baseStart, '--health-listen', '8780'])).toEqual({
      code: 1,
      output: 'The --health-listen port and the --listen port must not be the same.\n',
    });
    expect(invoke([...baseStart, '--health-listen', '8781', '--drain-ms', '60001'])).toEqual({
      code: 1,
      output: 'Invalid --drain-ms: expected an integer between 0 and 60000.\n',
    });
    expect(invoke(['invitations', '--data', dataDir, '--proxy-protocol'])).toEqual({
      code: 1,
      output: 'Start options cannot be used with "invitations".\n',
    });
    expect(invoke(['invitations', '--data', dataDir, '--health-listen', '8781'])).toEqual({
      code: 1,
      output: 'Start options cannot be used with "invitations".\n',
    });
    expect(invoke(['invitations', '--data', dataDir, '--health-listen-host', '127.0.0.1'])).toEqual({
      code: 1,
      output: 'Start options cannot be used with "invitations".\n',
    });
    expect(invoke(['invitations', '--data', dataDir, '--drain-ms', '100'])).toEqual({
      code: 1,
      output: 'Start options cannot be used with "invitations".\n',
    });
  });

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

    const ambiguousFlag = invoke(['start', '--domain', '--listen', '8770']);
    expect(ambiguousFlag.code).toBe(1);
    expect(ambiguousFlag.output.endsWith('\n')).toBe(true);
    expect(ambiguousFlag.output.slice(0, -1).split(/[\r\n]/)).toHaveLength(1);
    expect(ambiguousFlag.output).toContain("Option '--domain' argument is ambiguous.");

    const newlineDomain = invoke(['start', '--domain', 'alpha\nbeta\r\ngamma']);
    expect(newlineDomain).toEqual({
      code: 1,
      output: 'Invalid host domain "alpha beta gamma".\n',
    });

    const unicodeBreakDomain = invoke([
      'start',
      '--domain',
      'alpha\vbeta\fgamma\u0085delta\u2028epsilon\u2029zeta',
    ]);
    expect(unicodeBreakDomain).toEqual({
      code: 1,
      output: 'Invalid host domain "alpha beta gamma delta epsilon zeta".\n',
    });

    const unicodeBreakCommand = invoke(['bad\vcmd\f1\u00852\u20283\u2029end']);
    expect(unicodeBreakCommand).toEqual({
      code: 1,
      output: 'Unknown command "bad cmd 1 2 3 end". Run with --help for usage.\n',
    });

    const unicodeBreakHome = invoke(['remove-home', 'bad\u0085home\u2028name\u2029x', '--data', dataDir]);
    expect(unicodeBreakHome).toEqual({
      code: 1,
      output: 'Unknown home "bad home name x".\n',
    });

    const longDomain = `UPPER-${'a'.repeat(1_200)}.example.test`;
    const longValidation = invoke(['start', '--domain', longDomain]);
    expect(longValidation).toEqual({
      code: 1,
      output: `Invalid host domain "${longDomain}".\n`,
    });
  });

  it('validates flightdeck-host start options, refuses loose secret file modes without printing secrets, and runs and stops cleanly on SIGTERM', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'host-data');
    const secretValue = 'oidc-secret-must-never-appear-7e4b1c';
    const fileSecretValue = 'oidc-file-secret-must-never-appear-3a9d2f';
    const looseFile = join(root, 'loose-secret.txt');
    writeFileSync(looseFile, `${fileSecretValue}\n`, { mode: 0o644 });
    chmodSync(looseFile, 0o644);

    const goodSecretFile = join(root, 'good-secret.txt');
    writeFileSync(goodSecretFile, `${fileSecretValue}\n`, { mode: 0o600 });
    chmodSync(goodSecretFile, 0o600);

    const symlinkSecret = join(root, 'link-secret.txt');
    symlinkSync(goodSecretFile, symlinkSecret);

    const range = await reserveFreePortRange(3);
    const listenPort = range.first;
    const portFirst = range.first + 1;

    const baseArgs = [
      'start',
      '--data',
      dataDir,
      '--domain',
      'example.test',
      '--listen',
      String(listenPort),
      '--port-first',
      String(portFirst),
      '--port-count',
      '2',
      '--oidc-issuer',
      'https://accounts.example.test',
      '--oidc-client-id',
      'client-1',
    ];

    const runBoundedStart = (
      args: readonly string[],
      extraEnv: Readonly<Record<string, string>> = {},
      boundMs = 15_000,
    ): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> =>
      new Promise((resolveRun, rejectRun) => {
        const proc = spawn(process.execPath, [cliPath, ...args], {
          env: { PATH: process.env['PATH'] ?? '', HOME: root, ...extraEnv },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        proc.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        proc.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          proc.kill('SIGKILL');
        }, boundMs);
        proc.once('error', (cause) => {
          clearTimeout(timer);
          rejectRun(cause);
        });
        proc.once('close', (code) => {
          clearTimeout(timer);
          if (timedOut) {
            rejectRun(new Error(`Command stayed alive past ${boundMs}ms bound for args: ${args.join(' ')}`));
            return;
          }
          resolveRun({ code, stdout: out, stderr: err });
        });
      });

    const invalidCases: ReadonlyArray<{
      readonly args: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      readonly expectedError: string;
    }> = [
      ...(process.platform === 'win32'
        ? []
        : [
            {
              args: [...baseArgs, '--oidc-client-secret-file', looseFile],
              expectedError: 'The OIDC client secret file loose-secret.txt must have mode 0600.\n',
            },
            {
              args: [...baseArgs, '--oidc-client-secret-file', symlinkSecret],
              expectedError:
                'The OIDC client secret file link-secret.txt must be a plain file of this user under one name.\n',
            },
          ]),
      {
        args: [...baseArgs, `--oidc-client-secret=${secretValue}`],
        expectedError:
          'Do not pass the OIDC client secret on the command line. Use FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or --oidc-client-secret-file <path>.\n',
      },
      {
        args: [...baseArgs, '--oidc-client-secret-file', goodSecretFile],
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError:
          'Give the OIDC client secret either in FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or with --oidc-client-secret-file, not both.\n',
      },
      {
        args: [...baseArgs],
        expectedError:
          'flightdeck-host start requires FLIGHTDECK_HOST_OIDC_CLIENT_SECRET or --oidc-client-secret-file <path>.\n',
      },
      {
        args: ['start', '--data', dataDir],
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError: 'flightdeck-host start requires --domain <name>.\n',
      },
      {
        args: baseArgs.filter((arg) => arg !== '--oidc-issuer' && arg !== 'https://accounts.example.test'),
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError: 'flightdeck-host start requires --oidc-issuer <https url>.\n',
      },
      {
        args: [
          'start',
          '--data',
          dataDir,
          '--domain',
          'UPPER.example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(portFirst),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
        ],
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError: 'Invalid host domain "UPPER.example.test".\n',
      },
      {
        args: [
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(portFirst),
          '--port-first',
          String(portFirst),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
        ],
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError: 'The --listen port must not fall inside the home port range.\n',
      },
      {
        args: [
          'start',
          '--data',
          dataDir,
          '--domain',
          'example.test',
          '--listen',
          String(listenPort),
          '--port-first',
          String(portFirst),
          '--port-count',
          '2',
          '--oidc-issuer',
          'http://127.0.0.1:8080',
          '--oidc-client-id',
          'client-1',
        ],
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        expectedError: 'Invalid --oidc-issuer: expected an https:// URL without query or credentials.\n',
      },
    ];

    for (const testCase of invalidCases) {
      const res = await runBoundedStart(testCase.args, testCase.env);
      expect(res.code).toBe(1);
      expect(res.stderr).toBe(testCase.expectedError);
      expect(res.stdout).toBe('');
      expect(res.stdout).not.toContain(secretValue);
      expect(res.stderr).not.toContain(secretValue);
      expect(res.stdout).not.toContain(fileSecretValue);
      expect(res.stderr).not.toContain(fileSecretValue);
    }
    expect(existsSync(dataDir)).toBe(false);

    const emptyDataDir = join(root, 'empty-control-data');
    const controlArgs = [
      'start',
      '--data',
      emptyDataDir,
      '--domain',
      'example.test',
      '--listen',
      String(listenPort),
      '--port-first',
      String(portFirst),
      '--port-count',
      '2',
      '--oidc-issuer',
      'https://accounts.example.test',
      '--oidc-client-id',
      'client-1',
      '--oidc-client-secret-file',
      goodSecretFile,
    ];
    const controlChild = spawn(process.execPath, [cliPath, ...controlArgs], {
      env: { PATH: process.env['PATH'] ?? '', HOME: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onTestFinished(async () => {
      if (controlChild.exitCode === null && controlChild.signalCode === null) {
        controlChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => controlChild.once('exit', () => resolveExit()));
      }
    });

    let controlOut = '';
    let controlErr = '';
    await new Promise<void>((resolveRunning, rejectRunning) => {
      const timer = setTimeout(
        () => rejectRunning(new Error(`Control start did not reach running:\n${controlOut}\n${controlErr}`)),
        15_000,
      );
      controlChild.stderr.on('data', (chunk: Buffer) => {
        controlErr += chunk.toString('utf8');
      });
      controlChild.stdout.on('data', (chunk: Buffer) => {
        controlOut += chunk.toString('utf8');
        if (controlOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveRunning();
        }
      });
      controlChild.once('close', (code) => {
        if (!controlOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          rejectRunning(new Error(`Control start exited early (${String(code)}): ${controlErr}`));
        }
      });
    });

    const controlExit = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Control start did not exit on SIGTERM')), 15_000);
      controlChild.once('close', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      controlChild.kill('SIGTERM');
    });
    expect(controlExit).toBe(0);
    expect(controlOut).toBe('Flightdeck host is running.\n');
    expect(controlErr).toBe('');
    expect(controlOut).not.toContain(fileSecretValue);
    expect(controlErr).not.toContain(fileSecretValue);
    await assertPortFree(listenPort);

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const seededHome = 'k7m2q9xw4d';
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      directory.invite('owner@example.test', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-cli', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      directory.close();
    }

    const child = spawn(
      process.execPath,
      [cliPath, ...baseArgs, '--oidc-client-secret-file', goodSecretFile],
      {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    let stdout = '';
    let stderr = '';
    const waiters: Array<() => void> = [];
    const wake = () => {
      for (const fn of waiters.splice(0)) fn();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      wake();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      wake();
    });

    const waitForOutput = (check: () => boolean): Promise<void> =>
      new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(
          () => rejectWait(new Error(`Timed out waiting for CLI output:\n${stdout}\n${stderr}`)),
          20_000,
        );
        const look = () => {
          if (check()) {
            clearTimeout(timer);
            resolveWait();
            return;
          }
          waiters.push(look);
        };
        look();
      });

    await waitForOutput(
      () =>
        stdout.includes('Flightdeck host is running.\n') &&
        stdout.includes(`[${seededHome}] running on wall `),
    );
    expect(stdout.startsWith('Flightdeck host is running.\n')).toBe(true);
    expect(stdout).toContain(`[${seededHome}] Flightdeck is running.`);

    const doorReply = await rawHttp10Get(listenPort, '/', 'app.example.test');
    expect(doorReply.statusLine).toContain('200');
    const homeReply = await rawHttp10Get(listenPort, '/healthz', `${seededHome}.example.test`);
    expect(homeReply.statusLine).toContain('200');
    expect(homeReply.body).toBe('ok');

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('CLI did not exit on SIGTERM')), 20_000);
      child.once('close', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      child.kill('SIGTERM');
    });

    expect(exitCode).toBe(0);
    expect(`${stdout}${stderr}`).not.toContain(secretValue);
    expect(`${stdout}${stderr}`).not.toContain(fileSecretValue);
    await assertPortFree(listenPort);
    await assertPortFree(portFirst);
    await assertPortFree(portFirst + 1);
  });

  it('exits 0 without leaving a home process or printing the running line when SIGTERM arrives during start', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'host-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'cli-abort-secret-value\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const seededHome = 'k7m2q9xw4d';
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => seededHome });
    try {
      directory.invite('owner@example.test', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-cli-abort', email: 'owner@example.test' },
        1_000,
      );
    } finally {
      directory.close();
    }

    const range = await reserveFreePortRange(3);
    const listenPort = range.first;
    const portFirst = range.first + 1;

    let markRouterHeld!: () => void;
    const routerHeld = new Promise<void>((resolveHeld) => {
      markRouterHeld = resolveHeld;
    });

    const gateServer = createServer((socket) => {
      socket.on('data', () => {
        markRouterHeld();
      });
    });
    await new Promise<void>((resolveListen) => gateServer.listen(0, '127.0.0.1', resolveListen));
    onTestFinished(
      () =>
        new Promise<void>((resolveClose) => {
          gateServer.close(() => resolveClose());
        }),
    );
    const gatePort = (gateServer.address() as AddressInfo).port;

    const preloadPath = join(root, 'hold-router.mjs');
    writeFileSync(
      preloadPath,
      [
        "import { connect, Server } from 'node:net';",
        'const targetPort = Number(process.env.HOLD_LISTEN_PORT);',
        'const gatePort = Number(process.env.HOLD_GATE_PORT);',
        'const origListen = Server.prototype.listen;',
        'const origAbort = AbortController.prototype.abort;',
        'let releaseHeldListen;',
        'AbortController.prototype.abort = function (...args) {',
        '  const res = origAbort.apply(this, args);',
        '  if (releaseHeldListen) {',
        '    const runRelease = releaseHeldListen;',
        '    releaseHeldListen = undefined;',
        '    setImmediate(runRelease);',
        '  }',
        '  return res;',
        '};',
        'Server.prototype.listen = function (...args) {',
        '  if (args[0] === targetPort && !this._heldOnce) {',
        '    this._heldOnce = true;',
        '    releaseHeldListen = () => origListen.apply(this, args);',
        "    const s = connect(gatePort, '127.0.0.1', () => s.end('1'));",
        "    s.on('error', () => undefined);",
        '    return this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const homeDataDir = join(dataDir, 'homes', seededHome);

    let observedPids: number[] = [];
    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        cliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(portFirst),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: root,
          HOLD_LISTEN_PORT: String(listenPort),
          HOLD_GATE_PORT: String(gatePort),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
      killConfirmedHomePids(observedPids, homeDataDir);
      observedPids = [];
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    await routerHeld;
    observedPids = findHomePids(homeDataDir);
    expect(observedPids).toHaveLength(1);
    expect(stdout).not.toContain('Flightdeck host is running.');

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit, rejectExit) => {
        const timer = setTimeout(
          () => rejectExit(new Error('CLI did not exit on SIGTERM during start')),
          20_000,
        );
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveExit({ code, signal });
        });
        child.kill('SIGTERM');
      },
    );

    expect(exitResult).toEqual({ code: 0, signal: null });
    for (const pid of observedPids) {
      expect(isPidAlive(pid)).toBe(false);
    }
    observedPids = [];
    expect(findHomePids(homeDataDir)).toEqual([]);
    expect(stdout).not.toContain('Flightdeck host is running.');
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  });

  it('ignores a second signal during clean-up, removes signal handlers only after clean-up ends, and prints one plain line on close failure', async () => {
    const root = temporaryFolder();
    const secretValue = 'close-failure-secret-marker-9a1b';
    const baseSigtermCount = process.listenerCount('SIGTERM');
    const baseSigintCount = process.listenerCount('SIGINT');

    const rangeOne = await reserveFreePortRange(3);
    const dataOne = join(root, 'data-one');
    let outputOne = '';

    const originalClose: (this: NetServer, cb?: (err?: Error) => void) => NetServer = Reflect.get(
      NetServer.prototype,
      'close',
    );
    let releaseHeldClose: (() => void) | undefined;
    let enteredClose!: () => void;
    const closeEntered = new Promise<void>((resolveEntered) => {
      enteredClose = resolveEntered;
    });
    let closeIntercepted = false;

    const closeSpy = vi.spyOn(NetServer.prototype, 'close').mockImplementation(function (
      this: NetServer,
      cb?: (err?: Error) => void,
    ) {
      if (!closeIntercepted) {
        closeIntercepted = true;
        releaseHeldClose = () => {
          releaseHeldClose = undefined;
          originalClose.call(this, cb);
        };
        enteredClose();
        return this;
      }
      return originalClose.call(this, cb);
    });
    onTestFinished(() => {
      closeSpy.mockRestore();
      releaseHeldClose?.();
    });

    const runOne = runMain(
      [
        'start',
        '--data',
        dataOne,
        '--domain',
        'example.test',
        '--listen',
        String(rangeOne.first),
        '--port-first',
        String(rangeOne.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
      ],
      {
        out: (text) => {
          outputOne += text;
        },
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        now: () => Date.now(),
      },
    );

    await vi.waitFor(() => expect(outputOne).toContain('Flightdeck host is running.\n'), {
      timeout: 15_000,
    });
    expect(process.listenerCount('SIGTERM')).toBe(baseSigtermCount + 1);
    expect(process.listenerCount('SIGINT')).toBe(baseSigintCount + 1);

    const addedSigterm = process.listeners('SIGTERM').at(-1);
    const addedSigint = process.listeners('SIGINT').at(-1);
    addedSigterm?.('SIGTERM');
    await closeEntered;

    expect(process.listenerCount('SIGTERM')).toBe(baseSigtermCount + 1);
    expect(process.listenerCount('SIGINT')).toBe(baseSigintCount + 1);
    addedSigint?.('SIGINT');
    addedSigterm?.('SIGTERM');

    releaseHeldClose?.();
    expect(await runOne).toBe(0);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigtermCount);
    expect(process.listenerCount('SIGINT')).toBe(baseSigintCount);
    closeSpy.mockRestore();

    const rangeTwo = await reserveFreePortRange(3);
    const dataTwo = join(root, 'data-two');
    let outputTwo = '';
    const activeServers: NetServer[] = [];
    let throwOnNextClose = false;

    const failCloseSpy = vi.spyOn(NetServer.prototype, 'close').mockImplementation(function (
      this: NetServer,
      cb?: (err?: Error) => void,
    ) {
      activeServers.push(this);
      const res = originalClose.call(this, cb);
      if (throwOnNextClose) {
        throwOnNextClose = false;
        throw new Error(`internal failure with ${secretValue}`);
      }
      return res;
    });
    onTestFinished(() => {
      failCloseSpy.mockRestore();
      for (const srv of activeServers) {
        try {
          originalClose.call(srv);
        } catch {
          void 0;
        }
      }
    });

    const runTwo = runMain(
      [
        'start',
        '--data',
        dataTwo,
        '--domain',
        'example.test',
        '--listen',
        String(rangeTwo.first),
        '--port-first',
        String(rangeTwo.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
      ],
      {
        out: (text) => {
          outputTwo += text;
        },
        env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
        now: () => Date.now(),
      },
    );

    await vi.waitFor(() => expect(outputTwo).toContain('Flightdeck host is running.\n'), {
      timeout: 15_000,
    });
    outputTwo = '';
    throwOnNextClose = true;
    const secondSigterm = process.listeners('SIGTERM').at(-1);
    secondSigterm?.('SIGTERM');

    expect(await runTwo).toBe(1);
    expect(outputTwo.trim().split('\n')).toHaveLength(1);
    expect(outputTwo).not.toContain(secretValue);
    expect(outputTwo).not.toContain(' at ');
    expect(process.listenerCount('SIGTERM')).toBe(baseSigtermCount);
    expect(process.listenerCount('SIGINT')).toBe(baseSigintCount);
    failCloseSpy.mockRestore();
  });

  it('refuses malformed --oidc-issuer values and accepts https issuers with and without a path', async () => {
    const root = temporaryFolder();
    const secretValue = 'issuer-check-secret-marker-4c2a';
    const range = await reserveFreePortRange(3);

    const argsForIssuer = (issuer: string, dataDir: string) => [
      'start',
      '--data',
      dataDir,
      '--domain',
      'example.test',
      '--listen',
      String(range.first),
      '--port-first',
      String(range.first + 1),
      '--port-count',
      '2',
      '--oidc-issuer',
      issuer,
      '--oidc-client-id',
      'client-1',
    ];

    const refusedIssuers = [
      'https:example.test',
      'https://',
      'https:///idp',
      'https://example.test?',
      'https://example.test?a=1',
      'https://example.test#',
      'https://example.test#frag',
      'https://user:pass@example.test',
      'https://@example.test',
      'https://EXAMPLE.TEST',
      'HTTPS://example.test',
      'https://example.test:443',
      'https://example.test:',
      'https://example.test\\idp',
      'http://127.0.0.1:8080',
    ];

    for (const badIssuer of refusedIssuers) {
      let out = '';
      let err = '';
      const code = await runMain(
        argsForIssuer(badIssuer, join(root, 'refused-data')),
        {
          out: (text) => {
            out += text;
            if (out.includes('Flightdeck host is running.\n')) {
              process.listeners('SIGTERM').at(-1)?.('SIGTERM');
            }
          },
          env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
          now: () => Date.now(),
        },
        (text) => {
          err += text;
        },
      );
      expect(code, badIssuer).toBe(1);
      expect(out, badIssuer).toBe('');
      expect(err, badIssuer).toBe(
        'Invalid --oidc-issuer: expected an https:// URL without query or credentials.\n',
      );
      expect(err).not.toContain(secretValue);
    }

    for (const [index, goodIssuer] of [
      'https://accounts.example.test',
      'https://accounts.example.test/realms/main',
    ].entries()) {
      let out = '';
      let err = '';
      const running = runMain(
        argsForIssuer(goodIssuer, join(root, `accepted-${index}`)),
        {
          out: (text) => {
            out += text;
          },
          env: { FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: secretValue },
          now: () => Date.now(),
        },
        (text) => {
          err += text;
        },
      );
      await vi.waitFor(() => expect(out).toBe('Flightdeck host is running.\n'), { timeout: 15_000 });
      process.listeners('SIGTERM').at(-1)?.('SIGTERM');
      expect(await running).toBe(0);
      expect(err).toBe('');
    }
  });

  it.skipIf(process.platform === 'win32')(
    'refuses secret files with setuid (04600) or sticky (01600) bits set',
    async () => {
      const root = temporaryFolder();
      const secretValue = 'special-bits-secret-marker-8d1e';
      const range = await reserveFreePortRange(3);

      for (const mode of [0o4600, 0o1600]) {
        const fileName = `secret-${mode.toString(8)}.txt`;
        const filePath = join(root, fileName);
        writeFileSync(filePath, `${secretValue}\n`, { mode: 0o600 });
        chmodSync(filePath, mode);
        expect(statSync(filePath).mode & 0o7777).toBe(mode);

        let out = '';
        let err = '';
        const code = await runMain(
          [
            'start',
            '--data',
            join(root, `data-${mode.toString(8)}`),
            '--domain',
            'example.test',
            '--listen',
            String(range.first),
            '--port-first',
            String(range.first + 1),
            '--port-count',
            '2',
            '--oidc-issuer',
            'https://accounts.example.test',
            '--oidc-client-id',
            'client-1',
            '--oidc-client-secret-file',
            filePath,
          ],
          {
            out: (text) => {
              out += text;
              if (out.includes('Flightdeck host is running.\n')) {
                process.listeners('SIGTERM').at(-1)?.('SIGTERM');
              }
            },
            env: {},
            now: () => Date.now(),
          },
          (text) => {
            err += text;
          },
        );
        expect(code).toBe(1);
        expect(out).toBe('');
        expect(err).toBe(`The OIDC client secret file ${fileName} must have mode 0600.\n`);
        expect(err).not.toContain(secretValue);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves intended exit status, directory mutations, and clean stop when stdout or stderr is a pipe whose reader closed before launch',
    async () => {
      const root = temporaryFolder();
      const dataDir = join(root, 'closed-reader-data');
      const secretFile = join(root, 'closed-reader-secret.txt');
      writeFileSync(secretFile, 'closed-reader-secret-value\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);

      let fifoCounter = 0;
      const openReaderlessPipeWriteFd = (): { readonly writeFd: number; readonly closeWrite: () => void } => {
        fifoCounter += 1;
        const fifoPath = join(root, `closed-reader-${fifoCounter}.fifo`);
        execFileSync('mkfifo', [fifoPath]);
        const readFd = openSync(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
        const writeFd = openSync(fifoPath, constants.O_WRONLY);
        closeSync(readFd);
        let closed = false;
        const closeWrite = () => {
          if (closed) return;
          closed = true;
          try {
            closeSync(writeFd);
          } catch {
            void 0;
          }
        };
        onTestFinished(closeWrite);
        return { writeFd, closeWrite };
      };

      const runSyncCliWithClosedStream = (
        closedStream: 'stdout' | 'stderr',
        args: readonly string[],
      ): Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly otherText: string;
      }> => {
        const pipe = openReaderlessPipeWriteFd();
        return new Promise((resolveRun, rejectRun) => {
          const child = spawn(process.execPath, [cliPath, ...args], {
            env: { PATH: process.env['PATH'] ?? '', HOME: root },
            stdio: [
              'ignore',
              closedStream === 'stdout' ? pipe.writeFd : 'pipe',
              closedStream === 'stderr' ? pipe.writeFd : 'pipe',
            ],
          });
          pipe.closeWrite();
          let otherText = '';
          const liveStream = closedStream === 'stdout' ? child.stderr : child.stdout;
          liveStream?.on('data', (chunk: Buffer) => {
            otherText += chunk.toString('utf8');
          });
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            rejectRun(new Error(`Closed-${closedStream} CLI hung for ${args.join(' ')}`));
          }, 15_000);
          child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolveRun({ code, signal, otherText });
          });
        });
      };

      expect(await runSyncCliWithClosedStream('stdout', ['--help'])).toEqual({
        code: 0,
        signal: null,
        otherText: '',
      });

      expect(
        await runSyncCliWithClosedStream('stdout', ['invite', 'owner@example.test', '--data', dataDir]),
      ).toEqual({
        code: 0,
        signal: null,
        otherText: '',
      });

      const inspectAfterInvite = openDirectory(join(dataDir, 'directory.sqlite'));
      try {
        expect(inspectAfterInvite.invitations()).toEqual(['owner@example.test']);
      } finally {
        inspectAfterInvite.close();
      }

      expect(await runSyncCliWithClosedStream('stdout', ['invitations', '--data', dataDir])).toEqual({
        code: 0,
        signal: null,
        otherText: '',
      });

      expect(
        await runSyncCliWithClosedStream('stdout', ['uninvite', 'owner@example.test', '--data', dataDir]),
      ).toEqual({
        code: 0,
        signal: null,
        otherText: '',
      });

      const inspectAfterUninvite = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => 'k7m2q9xw4d',
      });
      try {
        expect(inspectAfterUninvite.invitations()).toEqual([]);
        inspectAfterUninvite.invite('member@example.test', 1_000);
        inspectAfterUninvite.admit(
          {
            issuer: 'https://accounts.example.test',
            subject: 'sub-closed-reader',
            email: 'member@example.test',
          },
          1_000,
        );
      } finally {
        inspectAfterUninvite.close();
      }

      expect(await runSyncCliWithClosedStream('stdout', ['homes', '--data', dataDir])).toEqual({
        code: 0,
        signal: null,
        otherText: '',
      });

      expect(await runSyncCliWithClosedStream('stderr', ['start', '--data', dataDir])).toEqual({
        code: 1,
        signal: null,
        otherText: '',
      });

      const range = await reserveFreePortRange(3);
      const startPipe = openReaderlessPipeWriteFd();
      const startDataDir = join(root, 'closed-stdout-start-data');
      const startChild = spawn(
        process.execPath,
        [
          cliPath,
          'start',
          '--data',
          startDataDir,
          '--domain',
          'example.test',
          '--listen',
          String(range.first),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', startPipe.writeFd, 'pipe'],
        },
      );
      startPipe.closeWrite();
      onTestFinished(async () => {
        if (startChild.exitCode === null && startChild.signalCode === null) {
          startChild.kill('SIGKILL');
          await new Promise<void>((resolveExit) => startChild.once('exit', () => resolveExit()));
        }
      });
      let startStderr = '';
      startChild.stderr?.on('data', (chunk: Buffer) => {
        startStderr += chunk.toString('utf8');
      });

      await vi.waitFor(
        async () => {
          const reply = await rawHttp10Get(range.first, '/healthz', 'missing.example.test');
          expect(reply.statusLine).toContain('404');
        },
        { timeout: 15_000 },
      );

      const startExit = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => rejectClose(new Error('Closed-stdout start hung on SIGTERM')), 15_000);
        startChild.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
        startChild.kill('SIGTERM');
      });

      expect(startExit).toEqual({ code: 0, signal: null });
      expect(startStderr).toBe('');
      await assertPortFree(range.first);
    },
  );

  it('rule E1 stand-in: installs permanent stream error handlers first, settles pending writes and flush immediately on error, drops later writes, and keeps intended status', async () => {
    class FakeExitStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      readonly written: string[] = [];
      readonly pendingCallbacks: Array<(error?: Error | null) => void> = [];
      holdWrites = false;

      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        if (this.holdWrites) {
          this.writableLength += chunk.length;
          if (cb !== undefined) {
            this.pendingCallbacks.push(cb);
          }
          return false;
        }
        cb?.(null);
        return true;
      }
    }

    const procEmitter = new EventEmitter();
    const exitedCodes: number[] = [];
    const fakeProc: ExitProcessLike = {
      exitCode: undefined,
      on: (ev, listener) => procEmitter.on(ev, listener),
      exit: (code) => {
        exitedCodes.push(code);
      },
    };
    const stdout = new FakeExitStream();
    const stderr = new FakeExitStream();
    const timers: Array<{
      readonly ms: number;
      readonly run: () => void;
      unrefCount: number;
      cleared: boolean;
    }> = [];

    const exit = createExit({
      proc: fakeProc,
      stdout,
      stderr,
      setTimer: (runTimer, ms) => {
        const entry = { ms, run: runTimer, unrefCount: 0, cleared: false };
        timers.push(entry);
        const handle: ExitTimerHandle = {
          unref: () => {
            entry.unrefCount += 1;
          },
        };
        return handle;
      },
      clearTimer: () => {
        for (const entry of timers) {
          entry.cleared = true;
        }
      },
      flushTimeoutMs: 2_000,
      killUnreaped: () => undefined,
    });

    expect(stdout.listenerCount('error')).toBe(1);
    expect(stderr.listenerCount('error')).toBe(1);

    stdout.holdWrites = true;
    exit.writeOut('first-home-line\n');
    expect(stdout.written).toEqual(['first-home-line\n']);

    let runResolved = false;
    const runPromise = exit
      .run(async () => ({ code: 0, forceExit: false }))
      .then(() => {
        runResolved = true;
      });
    await Promise.resolve();
    expect(runResolved).toBe(false);

    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    stdout.emit('error', epipe);
    await runPromise;

    expect(runResolved).toBe(true);
    expect(fakeProc.exitCode).toBe(0);
    expect(exitedCodes).toEqual([]);
    expect(stderr.written).toEqual([]);

    exit.writeOut('dropped-after-dead\n');
    expect(stdout.written).toEqual(['first-home-line\n']);
  });

  it('rule E2 and E5b stand-ins and subprocesses: installs permanent SIGTERM/SIGINT before option parsing, remembers early signals until start registers stop, protects refused start under stderr backpressure against repeated signals, and arms unreferenced watchdog on early refusal', async () => {
    class FakeExitStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      readonly written: string[] = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        cb?.(null);
        return true;
      }
    }

    const makeHarness = () => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      let unreapedKills = 0;
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeExitStream();
      const stderr = new FakeExitStream();
      const timers: Array<{
        readonly ms: number;
        readonly run: () => void;
        unrefCount: number;
        cleared: boolean;
      }> = [];
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer, unrefCount: 0, cleared: false };
          timers.push(entry);
          const handle: ExitTimerHandle = {
            unref: () => {
              entry.unrefCount += 1;
            },
          };
          return handle;
        },
        clearTimer: () => {
          for (const entry of timers) {
            entry.cleared = true;
          }
        },
        flushTimeoutMs: 2_000,
        killUnreaped: () => {
          unreapedKills += 1;
        },
      });
      return {
        procEmitter,
        fakeProc,
        stdout,
        stderr,
        timers,
        exitedCodes,
        exit,
        getKills: () => unreapedKills,
      };
    };

    const h1 = makeHarness();
    expect(h1.procEmitter.listenerCount('SIGTERM')).toBe(1);
    expect(h1.procEmitter.listenerCount('SIGINT')).toBe(1);
    h1.procEmitter.emit('SIGTERM');
    await h1.exit.run(async () => {
      h1.exit.writeOut('No homes.\n');
      return { code: 0, forceExit: false };
    });
    expect(h1.fakeProc.exitCode).toBe(0);
    expect(h1.stdout.written).toEqual(['No homes.\n']);
    expect(h1.procEmitter.listenerCount('SIGTERM')).toBe(1);
    expect(h1.procEmitter.listenerCount('SIGINT')).toBe(1);

    const h2 = makeHarness();
    let stopCalls = 0;
    await h2.exit.run(async () => {
      h2.procEmitter.emit('SIGINT');
      expect(stopCalls).toBe(0);
      h2.exit.registerStop(() => {
        stopCalls += 1;
      });
      expect(stopCalls).toBe(1);
      h2.procEmitter.emit('SIGTERM');
      expect(stopCalls).toBe(1);
      return { code: 0, forceExit: false };
    });
    expect(h2.fakeProc.exitCode).toBe(0);

    const h3 = makeHarness();
    await h3.exit.run(async () => {
      h3.exit.writeDiagnostic('flightdeck-host start requires --oidc-client-id <text>.\n');
      return { code: 1, forceExit: false };
    });
    expect(h3.fakeProc.exitCode).toBe(1);
    const watchdog = h3.timers.find((t) => t.ms === stopWatchdogMs());
    expect(watchdog).toBeDefined();
    expect(watchdog!.unrefCount).toBeGreaterThanOrEqual(1);
    watchdog!.run();
    expect(h3.getKills()).toBe(1);
    expect(h3.exitedCodes).toEqual([1]);

    if (process.platform !== 'win32') {
      const root = temporaryFolder();
      const secretFile = join(root, 'sig-during-parse-secret.txt');
      writeFileSync(secretFile, 'sig-during-parse-secret\n', { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      const preloadPath = join(root, 'sig-during-secret-read.mjs');
      const sentFile = join(root, 'sent-sig-in-parse.flag');
      writeFileSync(
        preloadPath,
        [
          "import fs from 'node:fs';",
          "import { syncBuiltinESMExports } from 'node:module';",
          `const targetSecret = ${JSON.stringify(secretFile)};`,
          `const sentFile = ${JSON.stringify(sentFile)};`,
          'const origLstatSync = fs.lstatSync;',
          'let fired = false;',
          'fs.lstatSync = function (p, ...rest) {',
          '  const res = origLstatSync.call(this, p, ...rest);',
          '  if (!fired && String(p) === targetSecret) {',
          '    fired = true;',
          "    fs.writeFileSync(sentFile, String(process.listenerCount('SIGTERM')));",
          "    process.kill(process.pid, 'SIGTERM');",
          '  }',
          '  return res;',
          '};',
          'syncBuiltinESMExports();',
        ].join('\n'),
      );
      const range = await reserveFreePortRange(3);
      const parseChild = spawn(
        process.execPath,
        [
          '--import',
          pathToFileURL(preloadPath).href,
          cliPath,
          'start',
          '--data',
          join(root, 'parse-sig-data'),
          '--domain',
          'example.test',
          '--listen',
          String(range.first),
          '--port-first',
          String(range.first + 1),
          '--port-count',
          '2',
          '--oidc-issuer',
          'https://accounts.example.test',
          '--oidc-client-id',
          'client-1',
          '--oidc-client-secret-file',
          secretFile,
        ],
        {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let parseErr = '';
      parseChild.stdout.resume();
      parseChild.stderr.on('data', (chunk: Buffer) => {
        parseErr += chunk.toString('utf8');
      });
      const parseExit = await new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolveClose, rejectClose) => {
        const timer = setTimeout(() => {
          parseChild.kill('SIGKILL');
          rejectClose(new Error('Signal-during-parse CLI hung'));
        }, 15_000);
        parseChild.once('close', (code, signal) => {
          clearTimeout(timer);
          resolveClose({ code, signal });
        });
      });
      expect(existsSync(sentFile)).toBe(true);
      expect(readFileSync(sentFile, 'utf8')).toBe('1');
      expect(parseExit).toEqual({ code: 0, signal: null });
      expect(parseErr).toBe('');
    }
  });

  it('rules E4, E5a, and E7 stand-ins: sets exitCode=1 immediately on stop begin, keeps watchdog referenced until main settles and unreferences it upon settlement, and exits naturally only on clean flushed completion', async () => {
    class FakeExitStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      holdFlush = false;
      readonly written: string[] = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        if (this.holdFlush) {
          this.writableLength += Math.max(1, chunk.length);
          return false;
        }
        cb?.(null);
        return true;
      }
    }

    const makeHarness = () => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      let unreapedKills = 0;
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeExitStream();
      const stderr = new FakeExitStream();
      const timers: Array<{
        readonly ms: number;
        readonly run: () => void;
        unrefCount: number;
        cleared: boolean;
      }> = [];
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer, unrefCount: 0, cleared: false };
          timers.push(entry);
          const handle: ExitTimerHandle = {
            unref: () => {
              entry.unrefCount += 1;
            },
          };
          return handle;
        },
        clearTimer: (handle) => {
          void handle;
        },
        flushTimeoutMs: 2_000,
        killUnreaped: () => {
          unreapedKills += 1;
        },
      });
      return {
        procEmitter,
        fakeProc,
        stdout,
        stderr,
        timers,
        exitedCodes,
        exit,
        getKills: () => unreapedKills,
      };
    };

    const hPending = makeHarness();
    hPending.exit.markStartCommand();
    let resolveMain!: (value: { readonly code: number; readonly forceExit: boolean }) => void;
    const runPromise = hPending.exit.run(
      () =>
        new Promise((resolve) => {
          resolveMain = resolve;
        }),
    );
    hPending.exit.registerStop(() => undefined);
    expect(hPending.fakeProc.exitCode).toBeUndefined();

    hPending.procEmitter.emit('SIGTERM');
    expect(hPending.fakeProc.exitCode).toBe(1);
    const watchdog = hPending.timers.find((t) => t.ms === stopWatchdogMs());
    expect(watchdog).toBeDefined();
    expect(watchdog!.unrefCount).toBe(0);

    resolveMain({ code: 0, forceExit: false });
    await runPromise;
    expect(watchdog!.unrefCount).toBe(1);
    expect(hPending.fakeProc.exitCode).toBe(0);
    expect(hPending.exitedCodes).toEqual([]);

    const hTimeout = makeHarness();
    hTimeout.exit.markStartCommand();
    hTimeout.stdout.holdFlush = true;
    hTimeout.exit.writeOut('running\n');
    let timeoutDone = false;
    const timeoutRun = hTimeout.exit
      .run(async () => ({ code: 0, forceExit: false }))
      .then(() => {
        timeoutDone = true;
      });
    await Promise.resolve();
    expect(timeoutDone).toBe(false);
    const flushTimer = hTimeout.timers.find((t) => t.ms === 2_000);
    expect(flushTimer).toBeDefined();
    flushTimer!.run();
    await timeoutRun;
    expect(hTimeout.fakeProc.exitCode).toBe(0);
    expect(hTimeout.exitedCodes).toEqual([0]);
    expect(hTimeout.getKills()).toBe(0);

    for (const holdStdout of [false, true] as const) {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      let unreapedKills = 0;
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeExitStream();
      const stderr = new FakeExitStream();
      const timers: Array<{ readonly ms: number; readonly run: () => void }> = [];
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer };
          timers.push(entry);
          return {};
        },
        clearTimer: () => undefined,
        flushTimeoutMs: 2_000,
        killUnreaped: () => {
          unreapedKills += 1;
        },
        hasUnconfirmed: () => true,
      });
      exit.markStartCommand();
      if (holdStdout) {
        stdout.holdFlush = true;
        exit.writeOut('running\n');
      }
      const unconfirmedRun = exit.run(async () => ({ code: 0, forceExit: false }));
      await Promise.resolve();
      if (holdStdout) {
        const timer = timers.find((t) => t.ms === 2_000);
        expect(timer).toBeDefined();
        timer!.run();
      }
      await unconfirmedRun;
      expect(fakeProc.exitCode).toBe(1);
      expect(exitedCodes).toEqual([1]);
      expect(unreapedKills).toBe(1);
      expect(stderr.written).toEqual(['Failed to stop Flightdeck host cleanly.\n']);
    }
  });

  it('rule E6 stand-in: handles first fatal event only, never throws from malformed Error message/name accessors, normalizes line breaks, and truncates at 500 chars', async () => {
    class FakeExitStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      readonly written: string[] = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        cb?.(null);
        return true;
      }
    }

    const runFatalStandIn = async (
      cause: unknown,
    ): Promise<{
      readonly lines: readonly string[];
      readonly exitedCodes: readonly number[];
      readonly exitCode: number | string | null | undefined;
    }> => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeExitStream();
      const stderr = new FakeExitStream();
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        flushTimeoutMs: 2_000,
        killUnreaped: () => undefined,
      });
      exit.markStartCommand();

      let resolveMain!: (value: { readonly code: number; readonly forceExit: boolean }) => void;
      const runPromise = exit.run(
        () =>
          new Promise((resolve) => {
            resolveMain = resolve;
          }),
      );
      exit.registerStop(() => {
        resolveMain({ code: 1, forceExit: true });
      });

      procEmitter.emit('uncaughtException', cause);
      procEmitter.emit('unhandledRejection', new Error('second-fatal-ignored'));
      await runPromise;
      await Promise.resolve();
      await Promise.resolve();

      return {
        lines: stderr.written,
        exitedCodes,
        exitCode: fakeProc.exitCode,
      };
    };

    const numMsgErr = new Error('ignored');
    Object.defineProperty(numMsgErr, 'message', { value: 42 });
    expect(await runFatalStandIn(numMsgErr)).toEqual({
      lines: ['Flightdeck host stopped after an unexpected error: unknown error\n'],
      exitedCodes: [1],
      exitCode: 1,
    });

    const throwMsgErr = new Error('ignored');
    Object.defineProperty(throwMsgErr, 'message', {
      get() {
        throw new Error('accessor-boom');
      },
    });
    expect(await runFatalStandIn(throwMsgErr)).toEqual({
      lines: ['Flightdeck host stopped after an unexpected error: unknown error\n'],
      exitedCodes: [1],
      exitCode: 1,
    });

    const multiNameErr = new Error('');
    multiNameErr.name = 'Bad\r\nMultiline\nName';
    expect(await runFatalStandIn(multiNameErr)).toEqual({
      lines: ['Flightdeck host stopped after an unexpected error: Bad Multiline Name\n'],
      exitedCodes: [1],
      exitCode: 1,
    });

    const objNameErr = new Error('   ');
    Object.defineProperty(objNameErr, 'name', { value: { bad: true } });
    expect(await runFatalStandIn(objNameErr)).toEqual({
      lines: ['Flightdeck host stopped after an unexpected error: unknown error\n'],
      exitedCodes: [1],
      exitCode: 1,
    });

    expect(await runFatalStandIn(null)).toEqual({
      lines: ['Flightdeck host stopped after an unexpected error: non-error value\n'],
      exitedCodes: [1],
      exitCode: 1,
    });

    const longMsgErr = new Error(`${'z'.repeat(1_200)}\n${'y'.repeat(800)}`);
    expect(await runFatalStandIn(longMsgErr)).toEqual({
      lines: [`Flightdeck host stopped after an unexpected error: ${'z'.repeat(500)}\n`],
      exitedCodes: [1],
      exitCode: 1,
    });
  });

  it('rule E3 and synchronous stop guard stand-ins: emits at most one stderr diagnostic across command, fatal, and watchdog sources while preserving failure status and catching synchronous stop throws', async () => {
    class FakeExitStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      holdFlush = false;
      readonly written: string[] = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        if (this.holdFlush) {
          this.writableLength += Math.max(1, chunk.length);
          return false;
        }
        cb?.(null);
        return true;
      }
    }

    const makeHarness = () => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeExitStream();
      const stderr = new FakeExitStream();
      const timers: Array<{ readonly ms: number; readonly run: () => void; unrefCount: number }> = [];
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer, unrefCount: 0 };
          timers.push(entry);
          return {
            unref: () => {
              entry.unrefCount += 1;
            },
          };
        },
        clearTimer: () => undefined,
        flushTimeoutMs: 2_000,
        killUnreaped: () => undefined,
      });
      return { procEmitter, fakeProc, stdout, stderr, timers, exitedCodes, exit };
    };

    const cmdThenFatal = makeHarness();
    cmdThenFatal.stderr.holdFlush = true;
    const run1 = cmdThenFatal.exit.run(async () => {
      cmdThenFatal.exit.writeDiagnostic('Failed to stop Flightdeck host cleanly.\n');
      return { code: 1, forceExit: true };
    });
    await Promise.resolve();
    cmdThenFatal.procEmitter.emit('uncaughtException', new Error('late-timer-boom'));
    const flush1 = cmdThenFatal.timers.find((t) => t.ms === 2_000);
    flush1?.run();
    await run1;
    expect(cmdThenFatal.stderr.written).toEqual(['Failed to stop Flightdeck host cleanly.\n']);
    expect(cmdThenFatal.fakeProc.exitCode).toBe(1);

    const fatalThenWatchdogAndSyncThrow = makeHarness();
    fatalThenWatchdogAndSyncThrow.exit.markStartCommand();
    let resolveMain2!: (value: { readonly code: number; readonly forceExit: boolean }) => void;
    const run2 = fatalThenWatchdogAndSyncThrow.exit.run(
      () =>
        new Promise((resolve) => {
          resolveMain2 = resolve;
        }),
    );
    fatalThenWatchdogAndSyncThrow.exit.registerStop(() => {
      throw new Error('sync-stop-callback-boom');
    });
    expect(() =>
      fatalThenWatchdogAndSyncThrow.procEmitter.emit('uncaughtException', new Error('first-fatal-boom')),
    ).not.toThrow();
    fatalThenWatchdogAndSyncThrow.exit.writeDiagnostic('Failed to stop Flightdeck host cleanly.\n');
    const wd2 = fatalThenWatchdogAndSyncThrow.timers.find((t) => t.ms === stopWatchdogMs());
    expect(wd2).toBeDefined();
    wd2!.run();
    expect(fatalThenWatchdogAndSyncThrow.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: first-fatal-boom\n',
    ]);
    expect(fatalThenWatchdogAndSyncThrow.exitedCodes).toEqual([1]);
    resolveMain2({ code: 1, forceExit: true });
    await run2;

    const cmdThenWatchdog = makeHarness();
    await cmdThenWatchdog.exit.run(async () => {
      cmdThenWatchdog.exit.writeDiagnostic('listen EADDRINUSE: address already in use 127.0.0.1:9999\n');
      return { code: 1, forceExit: false };
    });
    const wd3 = cmdThenWatchdog.timers.find((t) => t.ms === stopWatchdogMs());
    expect(wd3).toBeDefined();
    wd3!.run();
    expect(cmdThenWatchdog.stderr.written).toEqual([
      'listen EADDRINUSE: address already in use 127.0.0.1:9999\n',
    ]);
    expect(cmdThenWatchdog.exitedCodes).toEqual([1]);

    const unicodeFatalMsg = makeHarness();
    const runUnicodeMsg = unicodeFatalMsg.exit.run(() => new Promise<never>(() => undefined));
    void runUnicodeMsg;
    unicodeFatalMsg.procEmitter.emit(
      'uncaughtException',
      new Error('one\vtwo\fthree\u0085four\u2028five\u2029six'),
    );
    expect(unicodeFatalMsg.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: one two three four five six\n',
    ]);

    const unicodeFatalName = makeHarness();
    const runUnicodeName = unicodeFatalName.exit.run(() => new Promise<never>(() => undefined));
    void runUnicodeName;
    const namedErr = new Error('');
    namedErr.name = 'Err\vA\fB\u0085C\u2028D\u2029E';
    unicodeFatalName.procEmitter.emit('uncaughtException', namedErr);
    expect(unicodeFatalName.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: Err A B C D E\n',
    ]);

    const cleanStopThenFatalDuringFlush = makeHarness();
    cleanStopThenFatalDuringFlush.stdout.holdFlush = true;
    cleanStopThenFatalDuringFlush.exit.writeOut('Flightdeck host is running.\n');
    const run4 = cleanStopThenFatalDuringFlush.exit.run(async () => ({ code: 0, forceExit: false }));
    await Promise.resolve();
    expect(cleanStopThenFatalDuringFlush.fakeProc.exitCode).toBe(0);
    cleanStopThenFatalDuringFlush.procEmitter.emit('uncaughtException', new Error('flush-fatal-boom'));
    expect(cleanStopThenFatalDuringFlush.fakeProc.exitCode).toBe(1);
    const flush4 = cleanStopThenFatalDuringFlush.timers.find((t) => t.ms === 2_000);
    flush4?.run();
    await run4;
    await Promise.resolve();
    expect(cleanStopThenFatalDuringFlush.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: flush-fatal-boom\n',
    ]);
    expect(cleanStopThenFatalDuringFlush.exitedCodes.at(-1)).toBe(1);

    const mainRejects = makeHarness();
    await mainRejects.exit.run(() => Promise.reject(new Error('main-boom')));
    expect(mainRejects.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: main-boom\n',
    ]);
    expect(mainRejects.fakeProc.exitCode).toBe(1);
    expect(mainRejects.exitedCodes).toEqual([1]);

    const multilineDiagnostic = makeHarness();
    await multilineDiagnostic.exit.run(async () => {
      multilineDiagnostic.exit.writeDiagnostic('first line\nsecond line\r\nthird line\n');
      return { code: 1, forceExit: false };
    });
    expect(multilineDiagnostic.stderr.written).toEqual(['first line second line third line\n']);
  });

  it('rule D3 stand-in: watchdog locks status 1 and sweeps immediately, drains its tracked stderr line up to flushTimeoutMs, and prevents main completion from overriding status 1', async () => {
    class FakeDrainStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      holdFlush = false;
      readonly written: string[] = [];
      readonly callbacks: Array<(error?: Error | null) => void> = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        if (this.holdFlush) {
          this.writableLength += Math.max(1, chunk.length);
          if (cb !== undefined) {
            this.callbacks.push(cb);
          }
          return false;
        }
        cb?.(null);
        return true;
      }
      drainAll(): void {
        this.holdFlush = false;
        this.writableLength = 0;
        for (const cb of this.callbacks.splice(0)) {
          cb(null);
        }
      }
    }

    const makeWatchdogHarness = () => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      let sweeps = 0;
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeDrainStream();
      const stderr = new FakeDrainStream();
      const timers: Array<{ readonly ms: number; readonly run: () => void; cleared: boolean }> = [];
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer, cleared: false };
          timers.push(entry);
          return entry as unknown as ExitTimerHandle;
        },
        clearTimer: (handle) => {
          const entry = handle as unknown as { cleared: boolean };
          entry.cleared = true;
        },
        flushTimeoutMs: 2_000,
        killUnreaped: () => {
          sweeps += 1;
        },
        hasUnconfirmed: () => false,
      });
      exit.markStartCommand();
      return { procEmitter, fakeProc, stdout, stderr, timers, exitedCodes, exit, getSweeps: () => sweeps };
    };

    const hDrained = makeWatchdogHarness();
    hDrained.stderr.holdFlush = true;
    let resolveMain!: (value: { readonly code: number; readonly forceExit: boolean }) => void;
    const runPromise = hDrained.exit.run(
      () =>
        new Promise((resolve) => {
          resolveMain = resolve;
        }),
    );
    hDrained.exit.registerStop(() => undefined);
    hDrained.procEmitter.emit('SIGTERM');

    const wd = hDrained.timers.find((t) => t.ms === stopWatchdogMs());
    expect(wd).toBeDefined();
    wd!.run();

    expect(hDrained.fakeProc.exitCode).toBe(1);
    expect(hDrained.getSweeps()).toBe(1);
    expect(hDrained.stderr.written).toEqual([
      `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    ]);
    expect(hDrained.exitedCodes).toEqual([]);

    resolveMain({ code: 0, forceExit: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(hDrained.fakeProc.exitCode).toBe(1);
    expect(hDrained.exitedCodes).toEqual([]);

    hDrained.stderr.drainAll();
    await runPromise;
    await Promise.resolve();
    await Promise.resolve();
    expect(hDrained.fakeProc.exitCode).toBe(1);
    expect(hDrained.exitedCodes).toEqual([1]);

    const hTimedOut = makeWatchdogHarness();
    hTimedOut.stderr.holdFlush = true;
    void hTimedOut.exit.run(() => new Promise(() => undefined));
    hTimedOut.exit.registerStop(() => undefined);
    hTimedOut.procEmitter.emit('SIGTERM');
    const wd2 = hTimedOut.timers.find((t) => t.ms === stopWatchdogMs());
    wd2!.run();
    expect(hTimedOut.exitedCodes).toEqual([]);
    const flushTimer = hTimedOut.timers.find((t) => t.ms === 2_000 && !t.cleared);
    expect(flushTimer).toBeDefined();
    flushTimer!.run();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    expect(hTimedOut.fakeProc.exitCode).toBe(1);
    expect(hTimedOut.exitedCodes).toEqual([1]);
  });

  it('preserves original EADDRINUSE startup failure when SIGTERM arrives while startup cleanup is stopping a seeded home', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'f5-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const dir = openDirectory(join(dataDir, 'directory.sqlite'), { draw: () => 'k7m2q9xw4d' });
    try {
      dir.invite('owner@example.test', 1_000);
      dir.admit(
        {
          issuer: 'https://accounts.example.test',
          subject: 'sub-f5',
          email: 'owner@example.test',
        },
        1_000,
      );
    } finally {
      dir.close();
    }

    const secretFile = join(root, 'f5-secret.txt');
    writeFileSync(secretFile, 'f5-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const range = await reserveFreePortRange(3);
    const listenPort = range.first;
    const portFirst = range.first + 1;

    const blocker = createServer();
    await new Promise<void>((resolveListen) => blocker.listen(listenPort, '127.0.0.1', resolveListen));
    onTestFinished(async () => {
      if (blocker.listening) {
        await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
      }
    });

    const origChildKill: (this: ChildProcess, signal?: NodeJS.Signals | number) => boolean = Reflect.get(
      ChildProcess.prototype,
      'kill',
    );
    let intercepted = false;
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
      this: ChildProcess,
      signal?: NodeJS.Signals | number,
    ) {
      if (!intercepted && (signal === 'SIGTERM' || signal === undefined)) {
        intercepted = true;
        process.emit('SIGTERM', 'SIGTERM');
        setImmediate(() => {
          origChildKill.call(this, signal);
        });
        return true;
      }
      return origChildKill.call(this, signal);
    });
    onTestFinished(() => {
      killSpy.mockRestore();
    });

    let outText = '';
    let errText = '';
    const code = await runMain(
      [
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(listenPort),
        '--port-first',
        String(portFirst),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        out: (t) => {
          outText += t;
        },
        env: {},
        now: () => Date.now(),
      },
      (t) => {
        errText += t;
      },
    );

    killSpy.mockRestore();
    await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));

    expect(intercepted).toBe(true);
    expect(code).toBe(1);
    expect(outText).toBe('');
    expect(errText).toBe(`listen EADDRINUSE: address already in use 127.0.0.1:${listenPort}\n`);
  });

  it('rule D5 stand-in: enforces one absolute flush deadline across overlapping stdout and fatal stderr writes', async () => {
    class FakeOverlapStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      holdFlush = false;
      readonly written: string[] = [];
      readonly callbacks: Array<(error?: Error | null) => void> = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        if (this.holdFlush) {
          this.writableLength += Math.max(1, chunk.length);
          if (cb !== undefined) {
            this.callbacks.push(cb);
          }
          return false;
        }
        cb?.(null);
        return true;
      }
      drainAll(): void {
        this.holdFlush = false;
        this.writableLength = 0;
        for (const cb of this.callbacks.splice(0)) {
          cb(null);
        }
      }
    }

    const procEmitter = new EventEmitter();
    const exitedCodes: number[] = [];
    const fakeProc: ExitProcessLike = {
      exitCode: undefined,
      on: (ev, listener) => procEmitter.on(ev, listener),
      exit: (code) => {
        exitedCodes.push(code);
      },
    };
    const stdout = new FakeOverlapStream();
    const stderr = new FakeOverlapStream();
    const timers: Array<{ readonly ms: number; readonly run: () => void; cleared: boolean }> = [];
    const exit = createExit({
      proc: fakeProc,
      stdout,
      stderr,
      setTimer: (runTimer, ms) => {
        const entry = { ms, run: runTimer, cleared: false };
        timers.push(entry);
        return entry as unknown as ExitTimerHandle;
      },
      clearTimer: (handle) => {
        const entry = handle as unknown as { cleared: boolean };
        entry.cleared = true;
      },
      flushTimeoutMs: 2_000,
      killUnreaped: () => undefined,
      hasUnconfirmed: () => false,
    });
    exit.markStartCommand();

    stdout.holdFlush = true;
    stderr.holdFlush = true;
    exit.writeOut('corked-stdout-chunk\n');

    const runPromise = exit.run(async () => ({ code: 0, forceExit: false }));
    await Promise.resolve();

    const initialFlushTimers = timers.filter((t) => t.ms === 2_000);
    expect(initialFlushTimers).toHaveLength(1);

    procEmitter.emit('uncaughtException', new Error('overlap-fatal-boom'));
    expect(stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: overlap-fatal-boom\n',
    ]);

    stdout.drainAll();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));

    const allFlushTimers = timers.filter((t) => t.ms === 2_000);
    expect(allFlushTimers).toHaveLength(1);
    expect(exitedCodes).toEqual([]);

    initialFlushTimers[0]!.run();
    await runPromise;
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    expect(fakeProc.exitCode).toBe(1);
    expect(exitedCodes).toEqual([1]);
  });

  it('rule D6: handles null-prototype synchronous throws from abortController.abort and startHost without stranding or crashing String(cause)', async () => {
    const root = temporaryFolder();
    const secretFile = join(root, 'f8-secret.txt');
    writeFileSync(secretFile, 'f8-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const range = await reserveFreePortRange(3);

    const origAbort: (this: AbortController, reason?: unknown) => void = Reflect.get(
      AbortController.prototype,
      'abort',
    );
    const origListen = Reflect.get(NetServer.prototype, 'listen') as (
      this: NetServer,
      ...args: unknown[]
    ) => NetServer;

    const abortSpy = vi.spyOn(AbortController.prototype, 'abort').mockImplementation(function (
      this: AbortController,
      reason?: unknown,
    ) {
      origAbort.call(this, reason);
      throw Object.create(null);
    });
    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: unknown[]
    ) {
      if (args[0] === range.first) {
        queueMicrotask(() => {
          process.emit('SIGTERM', 'SIGTERM');
        });
      }
      return origListen.apply(this, args);
    });
    onTestFinished(() => {
      abortSpy.mockRestore();
      listenSpy.mockRestore();
    });

    let errText = '';
    const code = await runMain(
      [
        'start',
        '--data',
        join(root, 'f8-data'),
        '--domain',
        'example.test',
        '--listen',
        String(range.first),
        '--port-first',
        String(range.first + 1),
        '--port-count',
        '2',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        out: () => undefined,
        env: {},
        now: () => Date.now(),
      },
      (t) => {
        errText += t;
      },
    );

    abortSpy.mockRestore();
    listenSpy.mockRestore();

    expect(code).toBe(1);
    expect(errText).toBe('Failed to stop Flightdeck host cleanly.\n');
  });

  it('removes a home, retires its name, deletes its folder without following links, and refuses while a host runs', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'host-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const homeA = 'k7m2q9xw4d';
    const homeB = 'm3n4p5q6r7';
    const homeLink = 'p3n8r5tv6y';
    const names = [homeA, homeB, homeLink];
    let nameIdx = 0;
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => names[nameIdx++] ?? 'zzzzzzzzzz',
    });
    try {
      directory.invite('alice@example.test', 1_000);
      directory.invite('bob@example.test', 1_000);
      directory.invite('carol@example.test', 1_000);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-a', email: 'alice@example.test' },
        1_000,
      );
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-b', email: 'bob@example.test' },
        1_000,
      );
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-c', email: 'carol@example.test' },
        1_000,
      );
    } finally {
      directory.close();
    }

    const folderA = join(dataDir, 'homes', homeA);
    const folderB = join(dataDir, 'homes', homeB);
    mkdirSync(folderA, { recursive: true, mode: 0o700 });
    mkdirSync(folderB, { recursive: true, mode: 0o700 });
    writeFileSync(join(folderA, 'settings.json'), '{}');
    writeFileSync(join(folderB, 'settings.json'), '{}');

    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideDir, 'keep.txt'), 'safe');
    symlinkSync(outsideDir, join(dataDir, 'homes', homeLink));

    const missingArg = invoke(['remove-home', '--data', dataDir]);
    expect(missingArg.code).toBe(1);
    expect(missingArg.output).toContain('remove-home <name>');

    const startFlagWithRemove = invoke(['remove-home', homeA, '--data', dataDir, '--domain', 'example.test']);
    expect(startFlagWithRemove.code).toBe(1);

    const unknownName = invoke(['remove-home', 't5v9y3df6g', '--data', dataDir]);
    expect(unknownName.code).toBe(1);
    expect(unknownName.output.trim().split('\n')).toHaveLength(1);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();

    const traversalName = invoke(['remove-home', '../outside', '--data', dataDir]);
    expect(traversalName.code).toBe(1);
    expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);

    const releaseHeldLock = acquireHostLock(dataDir);
    try {
      const whileLocked = invoke(['remove-home', homeA, '--data', dataDir]);
      expect(whileLocked.code).toBe(1);
      expect(whileLocked.output).toMatch(/stop.*host.*first|already running/i);
      expect(existsSync(folderA)).toBe(true);
      expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    } finally {
      releaseHeldLock();
    }

    const removedA = invoke(['remove-home', homeA, '--data', dataDir], {}, 5_000);
    expect(removedA.code).toBe(0);
    expect(removedA.output.trim().split('\n')).toHaveLength(1);
    expect(removedA.output).toContain(homeA);
    expect(existsSync(folderA)).toBe(false);
    expect(existsSync(folderB)).toBe(true);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();

    const secondRemoveA = invoke(['remove-home', homeA, '--data', dataDir], {}, 6_000);
    expect(secondRemoveA.code).toBe(1);

    const refusedLink = invoke(['remove-home', homeLink, '--data', dataDir], {}, 7_000);
    expect(refusedLink.code).toBe(1);
    expect(refusedLink.output).toContain(join(dataDir, 'homes', homeLink));
    expect(refusedLink.output).toMatch(/remove the link by hand.*run remove-home again/i);
    expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);

    const checkDirBeforeUnlink = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(checkDirBeforeUnlink.home(homeLink)?.name).toBe(homeLink);
      expect(checkDirBeforeUnlink.retired(homeLink)).toBe(false);
    } finally {
      checkDirBeforeUnlink.close();
    }

    rmSync(join(dataDir, 'homes', homeLink));
    const removedAfterUnlink = invoke(['remove-home', homeLink, '--data', dataDir], {}, 7_000);
    expect(removedAfterUnlink.code).toBe(0);
    expect(removedAfterUnlink.output.trim().split('\n')).toHaveLength(1);
    expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);

    const checkDir = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(checkDir.home(homeA)).toBeUndefined();
      expect(checkDir.retired(homeA)).toBe(true);
      expect(checkDir.account('https://accounts.example.test', 'sub-a')).toBeUndefined();
      expect(checkDir.retired(homeLink)).toBe(true);
      expect(checkDir.home(homeB)?.name).toBe(homeB);
    } finally {
      checkDir.close();
    }
  });

  it('writes remove-home errors to stderr with exit 1 and empty stdout as a child process, refuses while a host runs, and releases host.lock on failure', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'host-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const secretFile = join(root, 'secret.txt');
    writeFileSync(secretFile, 'remove-home-cli-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    const homeA = 'k7m2q9xw4d';
    const homeB = 'm3n4p5q6r7';
    const names = [homeA, homeB];
    let idx = 0;
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => names[idx++] ?? 'w4x7z2bc8f',
    });
    try {
      directory.invite('alice@example.test', 1_000);
      directory.invite('bob@example.test', 1_100);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-a', email: 'alice@example.test' },
        1_000,
      );
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-b', email: 'bob@example.test' },
        1_100,
      );
    } finally {
      directory.close();
    }

    const folderA = join(dataDir, 'homes', homeA);
    const folderB = join(dataDir, 'homes', homeB);
    mkdirSync(folderA, { recursive: true, mode: 0o700 });
    mkdirSync(folderB, { recursive: true, mode: 0o700 });

    const runCliChild = (args: readonly string[]) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        encoding: 'utf8',
      });

    const missingName = runCliChild(['remove-home', '--data', dataDir]);
    expect(missingName.status).toBe(1);
    expect(missingName.stdout).toBe('');
    expect(missingName.stderr).toBe('Usage: flightdeck-host remove-home <name>\n');

    const extraArg = runCliChild(['remove-home', homeA, 'extra', '--data', dataDir]);
    expect(extraArg.status).toBe(1);
    expect(extraArg.stdout).toBe('');
    expect(extraArg.stderr).toBe('Usage: flightdeck-host remove-home <name>\n');

    const unknownValid = runCliChild(['remove-home', 't5v9y3df6g', '--data', dataDir]);
    expect(unknownValid.status).toBe(1);
    expect(unknownValid.stdout).toBe('');
    expect(unknownValid.stderr).toBe('Unknown home "t5v9y3df6g".\n');
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();

    const unknownInvalid = runCliChild(['remove-home', '../outside', '--data', dataDir]);
    expect(unknownInvalid.status).toBe(1);
    expect(unknownInvalid.stdout).toBe('');
    expect(unknownInvalid.stderr).toBe('Unknown home "../outside".\n');
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();

    const range = await reserveFreePortRange(5);
    const hostChild = spawn(
      process.execPath,
      [
        cliPath,
        'start',
        '--data',
        dataDir,
        '--domain',
        'example.test',
        '--listen',
        String(range.first),
        '--port-first',
        String(range.first + 1),
        '--port-count',
        '4',
        '--oidc-issuer',
        'https://accounts.example.test',
        '--oidc-client-id',
        'client-1',
        '--oidc-client-secret-file',
        secretFile,
      ],
      {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    onTestFinished(async () => {
      if (hostChild.exitCode === null && hostChild.signalCode === null) {
        hostChild.kill('SIGKILL');
        await new Promise<void>((resolveExit) => hostChild.once('exit', () => resolveExit()));
      }
    });

    let hostOut = '';
    await new Promise<void>((resolveRunning, rejectRunning) => {
      const timer = setTimeout(() => rejectRunning(new Error('Host CLI did not reach running')), 15_000);
      hostChild.stdout.on('data', (chunk: Buffer) => {
        hostOut += chunk.toString('utf8');
        if (hostOut.includes('Flightdeck host is running.\n')) {
          clearTimeout(timer);
          resolveRunning();
        }
      });
      hostChild.once('exit', (code) => {
        clearTimeout(timer);
        rejectRunning(new Error(`Host CLI exited early: ${String(code)}`));
      });
    });

    const whileRunning = runCliChild(['remove-home', homeA, '--data', dataDir]);
    expect(whileRunning.status).toBe(1);
    expect(whileRunning.stdout).toBe('');
    expect(whileRunning.stderr).toMatch(/stop the host first/i);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    expect(existsSync(folderA)).toBe(true);

    const stopCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Host CLI did not stop')), 20_000);
      hostChild.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      hostChild.kill('SIGTERM');
    });
    expect(stopCode).toBe(0);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();

    const rawDb = new DatabaseSync(join(dataDir, 'directory.sqlite'));
    rawDb.exec(
      "CREATE TRIGGER planted_cli_retire_fail BEFORE INSERT ON retired_homes BEGIN SELECT RAISE(ABORT, 'planted failure'); END;",
    );
    rawDb.close();

    const failedAfterLock = runCliChild(['remove-home', homeA, '--data', dataDir]);
    expect(failedAfterLock.status).toBe(1);
    expect(failedAfterLock.stdout).toBe('');
    expect(failedAfterLock.stderr.trim().length).toBeGreaterThan(0);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();
    expect(existsSync(folderA)).toBe(true);

    const rawDbFix = new DatabaseSync(join(dataDir, 'directory.sqlite'));
    rawDbFix.exec('DROP TRIGGER planted_cli_retire_fail;');
    rawDbFix.close();

    const succeeded = runCliChild(['remove-home', homeA, '--data', dataDir]);
    expect(succeeded.status).toBe(0);
    expect(succeeded.stderr).toBe('');
    expect(succeeded.stdout).toBe(`Removed home ${homeA}.\n`);
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);
    acquireHostLock(dataDir)();
    expect(existsSync(folderA)).toBe(false);
    expect(existsSync(folderB)).toBe(true);
  });

  it('refuses remove-home while a home lock.db is held, removes it once the home process stops, and refuses when <data>/homes is a link or file', async () => {
    const root = temporaryFolder();
    const dataDir = join(root, 'host-data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const homeA = 'k7m2q9xw4d';
    const homeB = 'm3n4p5q6r7';
    const names = [homeA, homeB];
    let idx = 0;
    const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
      draw: () => names[idx++] ?? 'w4x7z2bc8f',
    });
    try {
      directory.invite('alice@example.test', 1_000);
      directory.invite('bob@example.test', 1_100);
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-a', email: 'alice@example.test' },
        1_000,
      );
      directory.admit(
        { issuer: 'https://accounts.example.test', subject: 'sub-b', email: 'bob@example.test' },
        1_100,
      );
    } finally {
      directory.close();
    }

    const homesDir = join(dataDir, 'homes');
    const folderA = join(homesDir, homeA);
    const markerA = join(folderA, 'marker.txt');
    mkdirSync(folderA, { recursive: true, mode: 0o700 });
    writeFileSync(markerA, 'still-running-marker', { mode: 0o600 });

    acquireHostLock(dataDir)();
    expect(existsSync(join(dataDir, 'host.lock'))).toBe(true);

    const serverLockModule = new URL('../../server/src/lock.ts', import.meta.url).href;
    const holdHomeLockScript = `
      const { lockFolder } = await import(${JSON.stringify(serverLockModule)});
      lockFolder(${JSON.stringify(folderA)}, ${JSON.stringify(join(folderA, 'lock.db'))});
      process.stdout.write('home-locked\\n');
      setInterval(() => undefined, 1000);
    `;
    const homeHolder = spawn(process.execPath, ['--input-type=module', '-e', holdHomeLockScript], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    onTestFinished(() => {
      if (homeHolder.exitCode === null && homeHolder.signalCode === null) {
        homeHolder.kill('SIGKILL');
      }
    });
    await once(homeHolder.stdout, 'data');

    const runCliChild = (args: readonly string[]) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        env: { PATH: process.env['PATH'] ?? '', HOME: root },
        encoding: 'utf8',
      });

    const whileHomeRuns = runCliChild(['remove-home', homeA, '--data', dataDir]);
    expect(whileHomeRuns.status).toBe(1);
    expect(whileHomeRuns.stdout).toBe('');
    expect(whileHomeRuns.stderr).toMatch(/still runs.*try again.*stopped/i);
    expect(existsSync(folderA)).toBe(true);
    expect(readFileSync(markerA, 'utf8')).toBe('still-running-marker');
    acquireHostLock(dataDir)();

    const dirWhileRunning = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(dirWhileRunning.home(homeA)?.name).toBe(homeA);
      expect(dirWhileRunning.retired(homeA)).toBe(false);
      expect(dirWhileRunning.account('https://accounts.example.test', 'sub-a')).toBeDefined();
    } finally {
      dirWhileRunning.close();
    }

    homeHolder.kill('SIGKILL');
    await once(homeHolder, 'exit');

    const afterHomeKilled = runCliChild(['remove-home', homeA, '--data', dataDir]);
    expect(afterHomeKilled.status).toBe(0);
    expect(afterHomeKilled.stderr).toBe('');
    expect(afterHomeKilled.stdout).toBe(`Removed home ${homeA}.\n`);
    expect(existsSync(folderA)).toBe(false);

    const dirAfterRemoved = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(dirAfterRemoved.home(homeA)).toBeUndefined();
      expect(dirAfterRemoved.retired(homeA)).toBe(true);
      expect(dirAfterRemoved.home(homeB)?.name).toBe(homeB);
    } finally {
      dirAfterRemoved.close();
    }

    rmSync(homesDir, { recursive: true, force: true });
    const outsideHomes = join(root, 'outside-homes');
    mkdirSync(join(outsideHomes, homeB), { recursive: true, mode: 0o700 });
    writeFileSync(join(outsideHomes, homeB, 'keep.txt'), 'untouched');
    symlinkSync(outsideHomes, homesDir);

    const refusedLinkHomes = runCliChild(['remove-home', homeB, '--data', dataDir]);
    expect(refusedLinkHomes.status).toBe(1);
    expect(refusedLinkHomes.stdout).toBe('');
    expect(refusedLinkHomes.stderr).toContain(homesDir);
    expect(lstatSync(homesDir).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outsideHomes, homeB, 'keep.txt'), 'utf8')).toBe('untouched');
    acquireHostLock(dataDir)();

    rmSync(homesDir, { force: true });
    writeFileSync(homesDir, 'not-a-folder', { mode: 0o600 });

    const refusedFileHomes = runCliChild(['remove-home', homeB, '--data', dataDir]);
    expect(refusedFileHomes.status).toBe(1);
    expect(refusedFileHomes.stdout).toBe('');
    expect(refusedFileHomes.stderr).toContain(homesDir);
    expect(readFileSync(homesDir, 'utf8')).toBe('not-a-folder');

    const dirUnchanged = openDirectory(join(dataDir, 'directory.sqlite'));
    try {
      expect(dirUnchanged.home(homeB)?.name).toBe(homeB);
      expect(dirUnchanged.retired(homeB)).toBe(false);
    } finally {
      dirUnchanged.close();
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses remove-home on a read-only 0400 home lock.db and lets neither a home lock holder nor remove-home win on a left-behind 0400 lock.db',
    async () => {
      const root = temporaryFolder();
      const dataDir = join(root, 'host-data');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });

      const homeA = 'k7m2q9xw4d';
      const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => homeA,
      });
      try {
        directory.invite('alice@example.test', 1_000);
        directory.admit(
          { issuer: 'https://accounts.example.test', subject: 'sub-a', email: 'alice@example.test' },
          1_000,
        );
      } finally {
        directory.close();
      }

      const folderA = join(dataDir, 'homes', homeA);
      const markerA = join(folderA, 'marker.txt');
      const lockDbA = join(folderA, 'lock.db');
      mkdirSync(folderA, { recursive: true, mode: 0o700 });
      writeFileSync(markerA, 'ro-home-marker', { mode: 0o600 });
      acquireHostLock(dataDir)();

      const serverLockModule = new URL('../../server/src/lock.ts', import.meta.url).href;
      const seedLock = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { lockFolder } = await import(${JSON.stringify(serverLockModule)}); lockFolder(${JSON.stringify(folderA)}, ${JSON.stringify(lockDbA)})();`,
        ],
        { encoding: 'utf8' },
      );
      expect(seedLock.status).toBe(0);
      chmodSync(lockDbA, 0o400);
      onTestFinished(() => {
        if (existsSync(lockDbA)) {
          chmodSync(lockDbA, 0o600);
        }
      });

      const runCliChild = (args: readonly string[]) =>
        spawnSync(process.execPath, [cliPath, ...args], {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          encoding: 'utf8',
        });

      const singleTry = runCliChild(['remove-home', homeA, '--data', dataDir]);
      expect(singleTry.status).toBe(1);
      expect(singleTry.stdout).toBe('');
      expect(singleTry.stderr).toMatch(/cannot take the lock of home/i);
      expect(singleTry.stderr).toContain(lockDbA);
      expect(singleTry.stderr).toMatch(/cannot write.*lock file/i);
      expect(existsSync(folderA)).toBe(true);
      expect(readFileSync(markerA, 'utf8')).toBe('ro-home-marker');

      const homeRacerScript = `
        const { lockFolder } = await import(${JSON.stringify(serverLockModule)});
        process.stdout.write('ready\\n');
        await new Promise((resolveGo) => process.stdin.once('data', resolveGo));
        try {
          lockFolder(${JSON.stringify(folderA)}, ${JSON.stringify(lockDbA)});
          process.stdout.write('acquired\\n');
          setInterval(() => undefined, 1000);
        } catch (cause) {
          process.stderr.write(String(cause instanceof Error ? cause.message : cause) + '\\n');
          process.exit(1);
        }
      `;
      const cliRacerScript = `
        const { spawnSync } = await import('node:child_process');
        process.stdout.write('ready\\n');
        await new Promise((resolveGo) => process.stdin.once('data', resolveGo));
        const res = spawnSync(process.execPath, [${JSON.stringify(cliPath)}, 'remove-home', ${JSON.stringify(homeA)}, '--data', ${JSON.stringify(dataDir)}], {
          env: { PATH: process.env['PATH'] ?? '', HOME: ${JSON.stringify(root)} },
          encoding: 'utf8',
        });
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
        process.exit(res.status ?? 1);
      `;

      const homeRacer = spawn(process.execPath, ['--input-type=module', '-e', homeRacerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cliRacer = spawn(process.execPath, ['--input-type=module', '-e', cliRacerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      for (const proc of [homeRacer, cliRacer]) {
        onTestFinished(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill('SIGKILL');
          }
        });
      }

      const waitReady = (stream: NodeJS.ReadableStream): Promise<void> =>
        new Promise((resolveReady, rejectReady) => {
          let buf = '';
          const timer = setTimeout(() => rejectReady(new Error('Racer did not reach ready')), 10_000);
          const onData = (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (buf.includes('ready\n')) {
              clearTimeout(timer);
              stream.off('data', onData);
              resolveReady();
            }
          };
          stream.on('data', onData);
        });
      await Promise.all([waitReady(homeRacer.stdout), waitReady(cliRacer.stdout)]);

      const collectRacer = (proc: ReturnType<typeof spawn>, winToken: string) =>
        new Promise<{ readonly won: boolean; readonly code: number | null; readonly err: string }>(
          (resolveProc, rejectProc) => {
            let out = '';
            let err = '';
            const timer = setTimeout(() => rejectProc(new Error('Racer timed out')), 10_000);
            proc.stdout!.on('data', (chunk: Buffer) => {
              out += chunk.toString('utf8');
              if (out.includes(winToken)) {
                clearTimeout(timer);
                resolveProc({ won: true, code: 0, err });
              }
            });
            proc.stderr!.on('data', (chunk: Buffer) => {
              err += chunk.toString('utf8');
            });
            proc.once('exit', (code) => {
              clearTimeout(timer);
              if (!out.includes(winToken)) {
                resolveProc({ won: false, code, err });
              }
            });
          },
        );

      const outcomesPromise = Promise.all([
        collectRacer(homeRacer, 'acquired\n'),
        collectRacer(cliRacer, 'Removed home'),
      ]);
      homeRacer.stdin.write('go\n');
      cliRacer.stdin.write('go\n');

      const [homeOutcome, cliOutcome] = await outcomesPromise;
      expect(homeOutcome.won).toBe(false);
      expect(homeOutcome.code).toBe(1);
      expect(homeOutcome.err).toContain(lockDbA);
      expect(cliOutcome.won).toBe(false);
      expect(cliOutcome.code).toBe(1);
      expect(cliOutcome.err).toContain(lockDbA);

      const dirAfter = openDirectory(join(dataDir, 'directory.sqlite'));
      try {
        expect(dirAfter.home(homeA)?.name).toBe(homeA);
        expect(dirAfter.retired(homeA)).toBe(false);
        expect(dirAfter.account('https://accounts.example.test', 'sub-a')).toBeDefined();
      } finally {
        dirAfter.close();
      }
      expect(existsSync(folderA)).toBe(true);
      expect(readFileSync(markerA, 'utf8')).toBe('ro-home-marker');
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses remove-home before touching directory.sqlite when homes or the home folder has mode 000, when lock.db is a folder, or when the home folder is a link to a locked folder',
    async () => {
      const root = temporaryFolder();
      const dataDir = join(root, 'host-data');
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });

      const homeA = 'k7m2q9xw4d';
      const homeB = 'm3n4p5q6r7';
      const homeC = 'p3n8r5tv6y';
      const homeD = 'w4x7z2bc8f';
      const names = [homeA, homeB, homeC, homeD];
      let idx = 0;
      const directory = openDirectory(join(dataDir, 'directory.sqlite'), {
        draw: () => names[idx++] ?? 'y5z8b3cd9g',
      });
      try {
        for (const [n, email, sub] of [
          [0, 'a@example.test', 'sub-a'],
          [1, 'b@example.test', 'sub-b'],
          [2, 'c@example.test', 'sub-c'],
          [3, 'd@example.test', 'sub-d'],
        ] as const) {
          directory.invite(email, 1_000 + n);
          directory.admit({ issuer: 'https://accounts.example.test', subject: sub, email }, 1_000 + n);
        }
      } finally {
        directory.close();
      }

      const homesDir = join(dataDir, 'homes');
      const folderA = join(homesDir, homeA);
      const folderB = join(homesDir, homeB);
      const folderC = join(homesDir, homeC);
      const linkD = join(homesDir, homeD);
      const targetD = join(root, 'linked-live-home');

      mkdirSync(folderA, { recursive: true, mode: 0o700 });
      mkdirSync(folderB, { recursive: true, mode: 0o700 });
      mkdirSync(join(folderC, 'lock.db'), { recursive: true, mode: 0o700 });
      mkdirSync(targetD, { recursive: true, mode: 0o700 });
      symlinkSync(targetD, linkD);

      writeFileSync(join(folderA, 'marker.txt'), 'keep-a', { mode: 0o600 });
      writeFileSync(join(folderB, 'marker.txt'), 'keep-b', { mode: 0o600 });
      writeFileSync(join(folderC, 'marker.txt'), 'keep-c', { mode: 0o600 });
      writeFileSync(join(targetD, 'marker.txt'), 'keep-d', { mode: 0o600 });

      acquireHostLock(dataDir)();

      onTestFinished(() => {
        try {
          chmodSync(homesDir, 0o700);
        } catch {
          void 0;
        }
        try {
          chmodSync(folderB, 0o700);
        } catch {
          void 0;
        }
      });

      const serverLockModule = new URL('../../server/src/lock.ts', import.meta.url).href;
      const spawnLockHolder = async (targetFolder: string) => {
        const script = `
          const { lockFolder } = await import(${JSON.stringify(serverLockModule)});
          lockFolder(${JSON.stringify(targetFolder)}, ${JSON.stringify(join(targetFolder, 'lock.db'))});
          process.stdout.write('locked\\n');
          setInterval(() => undefined, 1000);
        `;
        const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        onTestFinished(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            proc.kill('SIGKILL');
          }
        });
        await once(proc.stdout, 'data');
        return proc;
      };

      const runCliChild = (args: readonly string[]) =>
        spawnSync(process.execPath, [cliPath, ...args], {
          env: { PATH: process.env['PATH'] ?? '', HOME: root },
          encoding: 'utf8',
        });

      const assertHomeStillPresent = (name: string) => {
        const check = openDirectory(join(dataDir, 'directory.sqlite'));
        try {
          expect(check.home(name)?.name).toBe(name);
          expect(check.retired(name)).toBe(false);
        } finally {
          check.close();
        }
      };

      const holderA = await spawnLockHolder(folderA);
      chmodSync(homesDir, 0o000);
      try {
        const resHomes000 = runCliChild(['remove-home', homeA, '--data', dataDir]);
        expect(resHomes000.status).toBe(1);
        expect(resHomes000.stdout).toBe('');
        expect(resHomes000.stderr).toContain(folderA);
        expect(resHomes000.stderr).toMatch(/EACCES|permission denied|cannot inspect/i);
        assertHomeStillPresent(homeA);
      } finally {
        chmodSync(homesDir, 0o700);
        holderA.kill('SIGKILL');
        await once(holderA, 'exit');
      }
      expect(readFileSync(join(folderA, 'marker.txt'), 'utf8')).toBe('keep-a');

      chmodSync(folderB, 0o000);
      try {
        const resHomeFolder000 = runCliChild(['remove-home', homeB, '--data', dataDir]);
        expect(resHomeFolder000.status).toBe(1);
        expect(resHomeFolder000.stdout).toBe('');
        expect(resHomeFolder000.stderr).toContain(folderB);
        expect(resHomeFolder000.stderr).toMatch(/EACCES|permission denied|cannot inspect|cannot resolve/i);
        assertHomeStillPresent(homeB);
      } finally {
        chmodSync(folderB, 0o700);
      }
      expect(readFileSync(join(folderB, 'marker.txt'), 'utf8')).toBe('keep-b');

      const resLockIsFolder = runCliChild(['remove-home', homeC, '--data', dataDir]);
      expect(resLockIsFolder.status).toBe(1);
      expect(resLockIsFolder.stdout).toBe('');
      expect(resLockIsFolder.stderr).toContain(join(folderC, 'lock.db'));
      expect(resLockIsFolder.stderr).toMatch(/plain file/i);
      assertHomeStillPresent(homeC);
      expect(readFileSync(join(folderC, 'marker.txt'), 'utf8')).toBe('keep-c');

      const holderD = await spawnLockHolder(targetD);
      try {
        const resLinkToLocked = runCliChild(['remove-home', homeD, '--data', dataDir]);
        expect(resLinkToLocked.status).toBe(1);
        expect(resLinkToLocked.stdout).toBe('');
        expect(resLinkToLocked.stderr).toContain(linkD);
        expect(resLinkToLocked.stderr).toMatch(/remove the link by hand.*run remove-home again/i);
        assertHomeStillPresent(homeD);
        expect(lstatSync(linkD).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(targetD, 'marker.txt'), 'utf8')).toBe('keep-d');
      } finally {
        holderD.kill('SIGKILL');
        await once(holderD, 'exit');
      }
    },
  );

  it('awaits async killUnreaped and async hasUnconfirmed before exiting across watchdog, postExitIdle fatal, forced exit, and clean stop', async () => {
    class FakeAsyncStream extends EventEmitter implements ExitStreamLike {
      writableLength = 0;
      readonly written: string[] = [];
      write(chunk: string, cb?: (error?: Error | null) => void): boolean {
        this.written.push(chunk);
        cb?.(null);
        return true;
      }
    }

    const makeAsyncHarness = () => {
      const procEmitter = new EventEmitter();
      const exitedCodes: number[] = [];
      const events: string[] = [];
      const fakeProc: ExitProcessLike = {
        exitCode: undefined,
        on: (ev, listener) => procEmitter.on(ev, listener),
        exit: (code) => {
          events.push(`exit:${code}`);
          exitedCodes.push(code);
        },
      };
      const stdout = new FakeAsyncStream();
      const stderr = new FakeAsyncStream();
      const timers: Array<{ readonly ms: number; readonly run: () => void; cleared: boolean }> = [];
      const pendingKills: Array<() => void> = [];
      let resolveCheck!: (value: boolean) => void;
      const exit = createExit({
        proc: fakeProc,
        stdout,
        stderr,
        setTimer: (runTimer, ms) => {
          const entry = { ms, run: runTimer, cleared: false };
          timers.push(entry);
          return entry as unknown as ExitTimerHandle;
        },
        clearTimer: (handle) => {
          const entry = handle as unknown as { cleared: boolean };
          entry.cleared = true;
        },
        flushTimeoutMs: 2_000,
        killUnreaped: () => {
          events.push('kill-start');
          return new Promise<void>((resolve) => {
            pendingKills.push(() => {
              events.push('kill-done');
              resolve();
            });
          });
        },
        hasUnconfirmed: () => {
          events.push('check-start');
          return new Promise<boolean>((resolve) => {
            resolveCheck = (value) => {
              events.push(`check-done:${String(value)}`);
              resolve(value);
            };
          });
        },
      });
      exit.markStartCommand();
      return {
        procEmitter,
        fakeProc,
        stdout,
        stderr,
        timers,
        events,
        exitedCodes,
        exit,
        pendingKillCount: () => pendingKills.length,
        finishKill: () => {
          const next = pendingKills.shift();
          expect(next).toBeDefined();
          next!();
        },
        finishCheck: (value: boolean) => resolveCheck(value),
      };
    };

    const hWatchdog = makeAsyncHarness();
    void hWatchdog.exit.run(() => new Promise(() => undefined));
    hWatchdog.exit.registerStop(() => undefined);
    hWatchdog.procEmitter.emit('SIGTERM');
    const wdTimer = hWatchdog.timers.find((t) => t.ms === stopWatchdogMs());
    expect(wdTimer).toBeDefined();
    wdTimer!.run();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    expect(hWatchdog.exitedCodes).toEqual([]);
    expect(hWatchdog.events).toEqual(['kill-start']);
    hWatchdog.finishKill();
    await vi.waitFor(() => expect(hWatchdog.events).toEqual(['kill-start', 'kill-done', 'kill-start']), {
      timeout: 5_000,
    });
    expect(hWatchdog.exitedCodes).toEqual([]);
    hWatchdog.finishKill();
    await vi.waitFor(() => expect(hWatchdog.exitedCodes).toEqual([1]), { timeout: 5_000 });
    expect(hWatchdog.stderr.written).toEqual([
      `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    ]);

    const hPostIdle = makeAsyncHarness();
    const idleRun = hPostIdle.exit.run(async () => ({ code: 0, forceExit: false }));
    await vi.waitFor(() => expect(hPostIdle.events).toEqual(['check-start']), { timeout: 5_000 });
    hPostIdle.finishCheck(false);
    await vi.waitFor(
      () => expect(hPostIdle.events).toEqual(['check-start', 'check-done:false', 'check-start']),
      {
        timeout: 5_000,
      },
    );
    hPostIdle.finishCheck(false);
    await idleRun;
    expect(hPostIdle.exitedCodes).toEqual([]);
    hPostIdle.procEmitter.emit('uncaughtException', new Error('idle-fatal'));
    await vi.waitFor(() => expect(hPostIdle.events).toContain('kill-start'), { timeout: 5_000 });
    expect(hPostIdle.exitedCodes).toEqual([]);
    hPostIdle.finishKill();
    await vi.waitFor(() => expect(hPostIdle.exitedCodes).toEqual([1]), { timeout: 5_000 });

    const hForced = makeAsyncHarness();
    const forcedRun = hForced.exit.run(async () => ({ code: 1, forceExit: true }));
    await vi.waitFor(() => expect(hForced.events).toEqual(['check-start']), { timeout: 5_000 });
    hForced.finishCheck(false);
    await vi.waitFor(
      () => expect(hForced.events).toEqual(['check-start', 'check-done:false', 'check-start']),
      {
        timeout: 5_000,
      },
    );
    hForced.finishCheck(false);
    await vi.waitFor(() => expect(hForced.events).toContain('kill-start'), { timeout: 5_000 });
    expect(hForced.exitedCodes).toEqual([]);
    hForced.finishKill();
    await forcedRun;
    expect(hForced.exitedCodes).toEqual([1]);

    const hClean = makeAsyncHarness();
    const cleanRun = hClean.exit.run(async () => ({ code: 0, forceExit: false }));
    await vi.waitFor(() => expect(hClean.events).toEqual(['check-start']), { timeout: 5_000 });
    hClean.finishCheck(false);
    await vi.waitFor(
      () => expect(hClean.events).toEqual(['check-start', 'check-done:false', 'check-start']),
      {
        timeout: 5_000,
      },
    );
    hClean.finishCheck(false);
    await cleanRun;
    expect(hClean.fakeProc.exitCode).toBe(0);
    expect(hClean.exitedCodes).toEqual([]);
    expect(hClean.stderr.written).toEqual([]);

    const hForcedOverlap = makeAsyncHarness();
    const forcedOverlapRun = hForcedOverlap.exit.run(async () => ({ code: 1, forceExit: true }));
    await vi.waitFor(() => expect(hForcedOverlap.events).toEqual(['check-start']), { timeout: 5_000 });
    hForcedOverlap.finishCheck(false);
    await vi.waitFor(
      () => expect(hForcedOverlap.events).toEqual(['check-start', 'check-done:false', 'check-start']),
      { timeout: 5_000 },
    );
    hForcedOverlap.finishCheck(false);
    await vi.waitFor(() => expect(hForcedOverlap.pendingKillCount()).toBe(1), { timeout: 5_000 });
    const forcedWd = hForcedOverlap.timers.find((t) => t.ms === stopWatchdogMs());
    expect(forcedWd).toBeDefined();
    forcedWd!.run();
    expect(hForcedOverlap.pendingKillCount()).toBe(2);
    hForcedOverlap.finishKill();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    expect(hForcedOverlap.exitedCodes).toEqual([]);
    hForcedOverlap.finishKill();
    await vi.waitFor(() => expect(hForcedOverlap.pendingKillCount()).toBe(1), { timeout: 5_000 });
    expect(hForcedOverlap.exitedCodes).toEqual([]);
    hForcedOverlap.finishKill();
    await forcedOverlapRun;
    expect(hForcedOverlap.exitedCodes).toEqual([1]);
    expect(hForcedOverlap.stderr.written).toEqual([
      `Flightdeck host did not stop within ${stopWatchdogMs()} ms.\n`,
    ]);

    const hIdleOverlap = makeAsyncHarness();
    const idleOverlapRun = hIdleOverlap.exit.run(async () => ({ code: 0, forceExit: false }));
    await vi.waitFor(() => expect(hIdleOverlap.events).toEqual(['check-start']), { timeout: 5_000 });
    hIdleOverlap.finishCheck(false);
    await vi.waitFor(
      () => expect(hIdleOverlap.events).toEqual(['check-start', 'check-done:false', 'check-start']),
      { timeout: 5_000 },
    );
    hIdleOverlap.finishCheck(false);
    await idleOverlapRun;
    expect(hIdleOverlap.exitedCodes).toEqual([]);
    hIdleOverlap.procEmitter.emit('uncaughtException', new Error('idle-overlap-fatal'));
    await vi.waitFor(() => expect(hIdleOverlap.pendingKillCount()).toBe(1), { timeout: 5_000 });
    const idleWd = hIdleOverlap.timers.find((t) => t.ms === stopWatchdogMs());
    expect(idleWd).toBeDefined();
    idleWd!.run();
    expect(hIdleOverlap.pendingKillCount()).toBe(2);
    hIdleOverlap.finishKill();
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    expect(hIdleOverlap.exitedCodes).toEqual([]);
    hIdleOverlap.finishKill();
    await vi.waitFor(() => expect(hIdleOverlap.pendingKillCount()).toBe(1), { timeout: 5_000 });
    expect(hIdleOverlap.exitedCodes).toEqual([]);
    hIdleOverlap.finishKill();
    await vi.waitFor(() => expect(hIdleOverlap.exitedCodes).toEqual([1]), { timeout: 5_000 });
    expect(hIdleOverlap.stderr.written).toEqual([
      'Flightdeck host stopped after an unexpected error: idle-overlap-fatal\n',
    ]);
  });

  it('validates --socket-dir and --max-homes pairing, mutual exclusion, path length, and start-only refusal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flightdeck-cli-sock-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const secretFile = join(dir, 'secret.txt');
    writeFileSync(secretFile, 'cli-secret\n', { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    const invoke = (argv: readonly string[]) => {
      let out = '';
      const code = run(argv, {
        out: (text) => {
          out += text;
        },
        env: {},
        now: () => 1_700_000_000_000,
      });
      return { code, out };
    };
    const common = [
      'start',
      '--data',
      join(dir, 'data'),
      '--domain',
      'example.test',
      '--listen',
      '8780',
      '--oidc-issuer',
      'https://login.example.test',
      '--oidc-client-id',
      'cid',
      '--oidc-client-secret-file',
      secretFile,
    ];

    expect(invoke([...common, '--socket-dir', '/tmp/fd-ok', '--max-homes', '2']).out).toBe(
      'Run flightdeck-host start as a process or call startHost().\n',
    );
    expect(invoke([...common, '--socket-dir', '/tmp/fd-ok'])).toEqual({
      code: 1,
      out: 'flightdeck-host start with --socket-dir requires --max-homes <n>.\n',
    });
    expect(invoke([...common, '--max-homes', '2'])).toEqual({
      code: 1,
      out: 'flightdeck-host start with --max-homes requires --socket-dir <dir>.\n',
    });
    expect(
      invoke([...common, '--socket-dir', '/tmp/fd-ok', '--max-homes', '2', '--port-first', '19000']),
    ).toEqual({
      code: 1,
      out: '--socket-dir and --max-homes cannot be combined with --port-first or --port-count.\n',
    });
    expect(invoke([...common, '--socket-dir', '/tmp/fd-ok', '--max-homes', '0']).code).toBe(1);
    expect(invoke([...common, '--socket-dir', `/${'a'.repeat(90)}`, '--max-homes', '2']).out).toContain(
      'too long',
    );
    expect(invoke(['invite', 'a@example.test', '--socket-dir', '/tmp/fd-ok'])).toEqual({
      code: 1,
      out: 'Start options cannot be used with "invite".\n',
    });
    expect(invoke(['homes', '--max-homes', '2'])).toEqual({
      code: 1,
      out: 'Start options cannot be used with "homes".\n',
    });
    expect(invoke(['remove-home', 'k7m2q9xw4d', '--socket-dir', '/tmp/fd-ok'])).toEqual({
      code: 1,
      out: 'Start options cannot be used with "remove-home".\n',
    });

    const overlapBase = mkdtempSync('/tmp/fds-cli-');
    const overlapAlias = mkdtempSync('/tmp/fds-clia-');
    onTestFinished(() => {
      rmSync(overlapAlias, { recursive: true, force: true });
      rmSync(overlapBase, { recursive: true, force: true });
    });
    const overlapData = join(overlapBase, 'data');
    mkdirSync(overlapData, { recursive: true, mode: 0o700 });
    symlinkSync(overlapData, join(overlapAlias, 'data-link'));
    const overlapCommon = [
      'start',
      '--data',
      overlapData,
      '--domain',
      'example.test',
      '--listen',
      '8780',
      '--oidc-issuer',
      'https://login.example.test',
      '--oidc-client-id',
      'cid',
      '--oidc-client-secret-file',
      secretFile,
    ];
    expect(
      invoke([...overlapCommon, '--socket-dir', join(overlapData, 'homes'), '--max-homes', '2']),
    ).toEqual({
      code: 1,
      out: '--socket-dir must not overlap --data.\n',
    });
    expect(
      invoke([
        ...overlapCommon,
        '--socket-dir',
        join(overlapAlias, 'data-link', 'homes'),
        '--max-homes',
        '2',
      ]),
    ).toEqual({
      code: 1,
      out: '--socket-dir must not overlap --data.\n',
    });

    const cfgPath = join(overlapBase, 'home-ctl.json');
    expect(
      invoke([...overlapCommon, '--port-first', '19000', '--port-count', '4', '--home-ctl-config', cfgPath]),
    ).toEqual({
      code: 1,
      out: '--home-ctl-config requires --socket-dir and --max-homes.\n',
    });
    expect(
      invoke([...overlapCommon, '--socket-dir', '/tmp/fd-ok', '--max-homes', '2', '--home-ctl', '/tmp/hc']),
    ).toEqual({
      code: 1,
      out: '--home-ctl and --home-ctl-sudo require --home-ctl-config <path>.\n',
    });
    expect(
      invoke([...overlapCommon, '--socket-dir', '/tmp/fd-ok', '--max-homes', '2', '--home-ctl-sudo']),
    ).toEqual({
      code: 1,
      out: '--home-ctl and --home-ctl-sudo require --home-ctl-config <path>.\n',
    });
    expect(invoke(['invite', 'a@example.test', '--home-ctl-config', cfgPath])).toEqual({
      code: 1,
      out: 'Isolation options can only be used with "start" or "remove-home".\n',
    });
    expect(invoke(['homes', '--home-ctl-sudo'])).toEqual({
      code: 1,
      out: 'Isolation options can only be used with "start" or "remove-home".\n',
    });
    expect(invoke(['remove-home', 'k7m2q9xw4d', '--data', overlapData, '--home-ctl-sudo'])).toEqual({
      code: 1,
      out: '--home-ctl and --home-ctl-sudo require --home-ctl-config <path>.\n',
    });
  });
});
