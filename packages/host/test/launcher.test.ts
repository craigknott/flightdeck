import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ticketKeyText } from '@flightdeck/server';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { homeCommand, nodeLauncher } from '../src/index.ts';
import type { Launch } from '../src/types.ts';
import { isConfirmedFixturePid, isPidAlive } from './support/harness.ts';

const sampleLaunch: Launch = {
  name: 'k7m2q9xw4d',
  dataDir: '/srv/flightdeck/homes/k7m2q9xw4d',
  origin: 'https://k7m2q9xw4d.example.com',
  frontDoor: 'https://app.example.com',
  ticketKey: 'ed25519-public-ticket-key',
  ports: {
    wall: 29_000,
    dashboard: 29_001,
  },
};

const trackedPids = new Map<number, string>();
let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-launcher-'));
});

afterEach(() => {
  for (const [pid, marker] of trackedPids) {
    if (isConfirmedFixturePid(pid, marker)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        void 0;
      }
    }
  }
  trackedPids.clear();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('homeCommand and nodeLauncher', () => {
  it('builds the exact node command and hosted switches in homeCommand', () => {
    const built = homeCommand(sampleLaunch, '/opt/flightdeck/cli.ts');
    expect(built).toEqual({
      file: process.execPath,
      args: [
        '/opt/flightdeck/cli.ts',
        'start',
        '--data=/srv/flightdeck/homes/k7m2q9xw4d',
        '--port=29001',
        '--host=127.0.0.1',
        '--wall-port=29000',
        '--wall-host=127.0.0.1',
        '--no-mdns',
        '--hosted',
        '--stop-with-stdin',
        '--origin=https://k7m2q9xw4d.example.com',
        '--front-door=https://app.example.com',
        '--ticket-key=ed25519-public-ticket-key',
      ],
    });
  });

  it('preserves option values that begin with a hyphen when parsed with server parseArgs options', () => {
    const cases: Launch[] = [
      {
        ...sampleLaunch,
        ticketKey: '-_9A8b7C6d5E4f3G2h1I0jK-LmNoPqRsTuVwXyZ0123',
      },
      {
        ...sampleLaunch,
        dataDir: '-homes/k7m2q9xw4d',
        origin: '-https://k7m2q9xw4d.example.com',
        frontDoor: '-https://app.example.com',
        ticketKey: '--ticket-key-with-leading-hyphens',
      },
    ];

    for (const launch of cases) {
      const built = homeCommand(launch, '/opt/flightdeck/cli.ts');
      expect(built.file).toBe(process.execPath);
      expect(built.args[0]).toBe('/opt/flightdeck/cli.ts');

      const parsed = parseArgs({
        args: built.args.slice(1),
        allowPositionals: true,
        options: {
          data: { type: 'string' },
          port: { type: 'string' },
          host: { type: 'string' },
          'wall-port': { type: 'string' },
          'wall-host': { type: 'string' },
          'no-mdns': { type: 'boolean' },
          'allow-host': { type: 'string', multiple: true },
          dashboard: { type: 'string' },
          plugins: { type: 'string' },
          'stream-only': { type: 'boolean' },
          hosted: { type: 'boolean' },
          'stop-with-stdin': { type: 'boolean' },
          origin: { type: 'string' },
          'front-door': { type: 'string' },
          'ticket-key': { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
      });

      expect(parsed.positionals).toEqual(['start']);
      expect(parsed.values).toEqual({
        data: launch.dataDir,
        port: String(launch.ports!.dashboard),
        host: '127.0.0.1',
        'wall-port': String(launch.ports!.wall),
        'wall-host': '127.0.0.1',
        'no-mdns': true,
        hosted: true,
        'stop-with-stdin': true,
        origin: launch.origin,
        'front-door': launch.frontDoor,
        'ticket-key': launch.ticketKey,
      });
    }
  });

  it('passes only PATH, TZ, LANG, and LC_ALL to the child, logs lines, kills after graceMs, and resolves missing commands', async () => {
    const envOutFile = join(tempDir, 'env.json');
    const envScript = join(tempDir, 'dump-env.mjs');
    writeFileSync(
      envScript,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(envOutFile)}, JSON.stringify(process.env));`,
        "process.stdout.write('first-out\\r\\nsecond-out\\n');",
        "process.stderr.write('err-tail');",
      ].join('\n'),
    );

    const previousSecret = process.env['FLIGHTDECK_HOST_SECRET'];
    const previousEncoding = process.env['__CF_USER_TEXT_ENCODING'];
    const previousTz = process.env['TZ'];
    const previousLang = process.env['LANG'];
    const previousLcAll = process.env['LC_ALL'];
    process.env['FLIGHTDECK_HOST_SECRET'] = 'super-secret-host-token';
    process.env['__CF_USER_TEXT_ENCODING'] = 'parent-encoding-must-not-leak';
    process.env['TZ'] = 'UTC';
    process.env['LANG'] = 'en_US.UTF-8';
    process.env['LC_ALL'] = 'C';

    try {
      const logged: Array<{ home: string; line: string }> = [];
      const launchEnv = nodeLauncher({
        cli: envScript,
        command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
        log: (home, line) => logged.push({ home, line }),
      });

      const firstRun = launchEnv({ ...sampleLaunch, dataDir: join(tempDir, 'home-a') });
      onTestFinished(() => firstRun.stop());
      await firstRun.exited;

      const childEnv = JSON.parse(readFileSync(envOutFile, 'utf8')) as Record<string, string>;
      const allowed = new Set(['PATH', 'TZ', 'LANG', 'LC_ALL']);
      expect('FLIGHTDECK_HOST_SECRET' in childEnv).toBe(false);
      expect('HOME' in childEnv).toBe(false);
      expect(childEnv['__CF_USER_TEXT_ENCODING']).not.toBe('parent-encoding-must-not-leak');
      const unexpectedKeys = Object.keys(childEnv).filter(
        (key) => !allowed.has(key) && !(process.platform === 'darwin' && key === '__CF_USER_TEXT_ENCODING'),
      );
      expect(unexpectedKeys).toEqual([]);
      expect(childEnv['TZ']).toBe('UTC');
      expect(childEnv['LANG']).toBe('en_US.UTF-8');
      expect(childEnv['LC_ALL']).toBe('C');
      if (process.env['PATH'] !== undefined) {
        expect(childEnv['PATH']).toBe(process.env['PATH']);
      }
      expect(logged).toEqual([
        { home: 'k7m2q9xw4d', line: 'first-out' },
        { home: 'k7m2q9xw4d', line: 'second-out' },
        { home: 'k7m2q9xw4d', line: 'err-tail' },
      ]);
    } finally {
      if (previousSecret === undefined) delete process.env['FLIGHTDECK_HOST_SECRET'];
      else process.env['FLIGHTDECK_HOST_SECRET'] = previousSecret;
      if (previousEncoding === undefined) delete process.env['__CF_USER_TEXT_ENCODING'];
      else process.env['__CF_USER_TEXT_ENCODING'] = previousEncoding;
      if (previousTz === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previousTz;
      if (previousLang === undefined) delete process.env['LANG'];
      else process.env['LANG'] = previousLang;
      if (previousLcAll === undefined) delete process.env['LC_ALL'];
      else process.env['LC_ALL'] = previousLcAll;
    }

    const stubbornScript = join(tempDir, 'ignore-sigterm.mjs');
    writeFileSync(
      stubbornScript,
      [
        "process.stdin.on('data', () => undefined);",
        "process.stdin.on('end', () => { process.stdout.write('stdin-ended-before-kill\\n'); });",
        'process.stdin.resume();',
        "process.on('SIGTERM', () => { process.stdout.write('ignored-sigterm\\n'); });",
        "process.stdout.write('ready\\n');",
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );

    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const stubbornLines: string[] = [];
    const launchStubborn = nodeLauncher({
      cli: stubbornScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      graceMs: 60,
      log: (_home, line) => {
        stubbornLines.push(line);
        if (line === 'ready') markReady();
      },
    });

    const stubbornRun = launchStubborn({ ...sampleLaunch, dataDir: join(tempDir, 'home-b') });
    onTestFinished(() => stubbornRun.stop());
    await ready;
    await stubbornRun.stop();
    await stubbornRun.exited;
    expect(stubbornLines).toContain('ignored-sigterm');
    expect(stubbornLines).not.toContain('stdin-ended-before-kill');

    const missingBinary = join(tempDir, 'no-such-executable');
    const launchMissing = nodeLauncher({
      cli: missingBinary,
      command: (_launch, cli) => ({ file: cli, args: [] }),
    });
    const missingRun = launchMissing({ ...sampleLaunch, dataDir: join(tempDir, 'home-c') });
    await expect(missingRun.exited).resolves.toBeUndefined();
    await expect(missingRun.stop()).resolves.toBeUndefined();

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const publicText = ticketKeyText(publicKey);
    const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' });
    const privateRaw = privateDer.subarray(privateDer.byteLength - 32);
    const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const oidcSecret = 'oidc-client-secret-9b7d5e3a1f';
    const cookieKey = randomBytes(32);

    const inspectOutFile = join(tempDir, 'default-cmd-child.json');
    const inspectScript = join(tempDir, 'inspect-default-cmd.mjs');
    writeFileSync(
      inspectScript,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(inspectOutFile)}, JSON.stringify({ argv: process.argv, env: process.env }));`,
        "process.stdout.write('Flightdeck is running.\\n');",
      ].join('\n'),
    );

    const prevOidcSecret = process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'];
    const prevPrivateKey = process.env['FLIGHTDECK_TICKET_PRIVATE_KEY'];
    const prevCookieKey = process.env['FLIGHTDECK_DOOR_COOKIE_KEY'];
    process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'] = oidcSecret;
    process.env['FLIGHTDECK_TICKET_PRIVATE_KEY'] = privateRaw.toString('base64url');
    process.env['FLIGHTDECK_DOOR_COOKIE_KEY'] = cookieKey.toString('base64url');

    try {
      const launchDefault = nodeLauncher({ cli: inspectScript });
      const defaultRun = launchDefault({
        ...sampleLaunch,
        origin: 'https://k7m2q9xw4d.example.test',
        frontDoor: 'https://app.example.test',
        ticketKey: publicText,
        dataDir: join(tempDir, 'home-default-secrets'),
      });
      onTestFinished(() => defaultRun.stop());
      await defaultRun.exited;

      const recorded = JSON.parse(readFileSync(inspectOutFile, 'utf8')) as {
        argv: string[];
        env: Record<string, string>;
      };
      expect(recorded.argv).toContain(`--ticket-key=${publicText}`);
      const serialized = JSON.stringify(recorded);
      for (const secretText of [
        oidcSecret,
        privatePem.trim(),
        privateDer.toString('base64'),
        privateDer.toString('base64url'),
        privateDer.toString('hex'),
        privateRaw.toString('base64'),
        privateRaw.toString('base64url'),
        privateRaw.toString('hex'),
        cookieKey.toString('base64'),
        cookieKey.toString('base64url'),
        cookieKey.toString('hex'),
      ]) {
        expect(serialized).not.toContain(secretText);
      }
      expect('FLIGHTDECK_HOST_OIDC_CLIENT_SECRET' in recorded.env).toBe(false);
      expect('FLIGHTDECK_TICKET_PRIVATE_KEY' in recorded.env).toBe(false);
      expect('FLIGHTDECK_DOOR_COOKIE_KEY' in recorded.env).toBe(false);
    } finally {
      if (prevOidcSecret === undefined) delete process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'];
      else process.env['FLIGHTDECK_HOST_OIDC_CLIENT_SECRET'] = prevOidcSecret;
      if (prevPrivateKey === undefined) delete process.env['FLIGHTDECK_TICKET_PRIVATE_KEY'];
      else process.env['FLIGHTDECK_TICKET_PRIVATE_KEY'] = prevPrivateKey;
      if (prevCookieKey === undefined) delete process.env['FLIGHTDECK_DOOR_COOKIE_KEY'];
      else process.env['FLIGHTDECK_DOOR_COOKIE_KEY'] = prevCookieKey;
    }
  });

  it('resolves ready only on the exact stdout line, including split chunks and multi-line writes', async () => {
    const gateFile = join(tempDir, 'allow-second-chunk');
    const splitScript = join(tempDir, 'split-ready.mjs');
    writeFileSync(
      splitScript,
      [
        "import { existsSync } from 'node:fs';",
        "process.stdout.write('xFlightdeck is running.\\n');",
        "process.stdout.write('Flightdeck is running. \\n');",
        "process.stdout.write(' Flightdeck is running.\\n');",
        "process.stdout.write('Flightdeck is running.extra\\n');",
        "process.stderr.write('Flightdeck is running.\\n');",
        "process.stdout.write('chunk-one-done\\nFlightdeck is ');",
        'const poll = setInterval(() => {',
        `  if (existsSync(${JSON.stringify(gateFile)})) {`,
        '    clearInterval(poll);',
        "    process.stdout.write('running.\\nafter-ready\\n');",
        '  }',
        '}, 5);',
      ].join('\n'),
    );

    const seenLines: string[] = [];
    let phaseOneLogged!: () => void;
    const phaseOneDone = new Promise<void>((resolve) => {
      phaseOneLogged = resolve;
    });

    const launchSplit = nodeLauncher({
      cli: splitScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      log: (_home, line) => {
        seenLines.push(line);
        if (seenLines.includes('Flightdeck is running.') && seenLines.includes('chunk-one-done')) {
          phaseOneLogged();
        }
      },
    });

    const splitRun = launchSplit({ ...sampleLaunch, dataDir: join(tempDir, 'home-split') });
    onTestFinished(() => splitRun.stop());

    let splitReady = false;
    void splitRun.ready.then(() => {
      splitReady = true;
    });

    await phaseOneDone;
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(splitReady).toBe(false);

    writeFileSync(gateFile, 'go');
    await splitRun.ready;
    expect(splitReady).toBe(true);
    await splitRun.exited;
    expect(seenLines).toContain('after-ready');

    const multiLineScript = join(tempDir, 'multi-line-ready.mjs');
    writeFileSync(
      multiLineScript,
      ["process.stdout.write('before-ready\\r\\nFlightdeck is running.\\r\\nafter-ready\\n');"].join('\n'),
    );

    const launchMulti = nodeLauncher({
      cli: multiLineScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
    });
    const multiRun = launchMulti({ ...sampleLaunch, dataDir: join(tempDir, 'home-multi') });
    onTestFinished(() => multiRun.stop());

    await expect(multiRun.ready).resolves.toBeUndefined();
    await expect(multiRun.exited).resolves.toBeUndefined();
  });

  it('hands on a line without an end in pieces of 16384 signs, and takes none of them for the ready line', async () => {
    const script = join(tempDir, 'endless-line.mjs');
    writeFileSync(
      script,
      [
        "process.stdout.write('a'.repeat(40_000));",
        "process.stdout.write('Flightdeck is running.');",
        'setTimeout(() => process.exit(0), 20);',
      ].join('\n'),
    );
    const lengths: number[] = [];
    const launch = nodeLauncher({
      cli: script,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      log: (_home, line) => lengths.push(line.length),
    });
    const run = launch({ ...sampleLaunch, dataDir: join(tempDir, 'home-endless') });
    onTestFinished(() => run.stop());
    let isReady = false;
    void run.ready.then(() => {
      isReady = true;
    });
    await run.exited;
    expect(lengths).toEqual([16_384, 16_384, 40_000 - 2 * 16_384 + 'Flightdeck is running.'.length]);
    expect(isReady).toBe(false);
  });

  it('does not resolve ready from the remainder of a split oversized line, even on an exact piece boundary', async () => {
    const gateOne = join(tempDir, 'split-gate-1');
    const gateTwo = join(tempDir, 'split-gate-2');
    const gateThree = join(tempDir, 'split-gate-3');
    const gateFour = join(tempDir, 'split-gate-4');
    const script = join(tempDir, 'split-oversized.mjs');
    writeFileSync(
      script,
      [
        "import { existsSync } from 'node:fs';",
        "process.stdout.write('x'.repeat(16_384) + 'Flightdeck is ');",
        'let step = 1;',
        'const poll = setInterval(() => {',
        `  if (step === 1 && existsSync(${JSON.stringify(gateOne)})) {`,
        '    step = 2;',
        "    process.stdout.write('running.\\nafter-partial-tail\\n');",
        `  } else if (step === 2 && existsSync(${JSON.stringify(gateTwo)})) {`,
        '    step = 3;',
        "    process.stdout.write('x'.repeat(16_384) + 'Flightdeck is running.');",
        `  } else if (step === 3 && existsSync(${JSON.stringify(gateThree)})) {`,
        '    step = 4;',
        "    process.stdout.write('\\nafter-exact-tail\\n');",
        `  } else if (step === 4 && existsSync(${JSON.stringify(gateFour)})) {`,
        '    clearInterval(poll);',
        "    process.stdout.write('Flightdeck is running.\\ndone\\n');",
        '  }',
        '}, 5);',
      ].join('\n'),
    );

    const lines: string[] = [];
    const waiters: Array<() => void> = [];
    const waitForLine = (predicate: () => boolean): Promise<void> => {
      if (predicate()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (predicate()) {
            resolve();
          } else {
            waiters.push(check);
          }
        };
        waiters.push(check);
      });
    };

    const launch = nodeLauncher({
      cli: script,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      log: (_home, line) => {
        lines.push(line);
        const pending = waiters.splice(0, waiters.length);
        for (const wake of pending) wake();
      },
    });

    const run = launch({ ...sampleLaunch, dataDir: join(tempDir, 'home-oversized-split') });
    onTestFinished(() => run.stop());

    let readyResolved = false;
    void run.ready.then(() => {
      readyResolved = true;
    });

    await waitForLine(() => lines.filter((line) => line.length === 16_384).length === 1);
    writeFileSync(gateOne, 'go');
    await waitForLine(() => lines.includes('after-partial-tail'));
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(readyResolved).toBe(false);

    writeFileSync(gateTwo, 'go');
    await waitForLine(() => lines.filter((line) => line.length === 16_384).length === 2);
    writeFileSync(gateThree, 'go');
    await waitForLine(() => lines.includes('after-exact-tail'));
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(readyResolved).toBe(false);

    writeFileSync(gateFour, 'go');
    await run.ready;
    expect(readyResolved).toBe(true);
    await run.exited;
  });

  it('emits no unhandled rejection when the launcher log callback returns a rejected promise', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const script = join(tempDir, 'rejecting-log-child.mjs');
    writeFileSync(
      script,
      [
        "process.on('SIGTERM', () => {",
        "  process.stderr.write('stopping\\n', () => process.exit(0));",
        '});',
        "process.stdout.write('booting\\nFlightdeck is running.\\n');",
        "process.stderr.write('warn-line\\n');",
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );

    let logCalls = 0;
    const rejectingLog: (home: string, line: string) => unknown = async () => {
      logCalls += 1;
      if (logCalls % 2 === 0) {
        await Promise.resolve();
      }
      throw new Error(`launcher async log failure ${logCalls}`);
    };

    const launch = nodeLauncher({
      cli: script,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      log: rejectingLog,
    });

    const first = launch({ ...sampleLaunch, dataDir: join(tempDir, 'home-async-log-1') });
    onTestFinished(() => first.stop());
    await first.ready;
    await first.stop();
    await first.exited;

    const second = launch({ ...sampleLaunch, dataDir: join(tempDir, 'home-async-log-2') });
    onTestFinished(() => second.stop());
    await second.ready;
    await second.stop();
    await second.exited;

    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(logCalls).toBeGreaterThanOrEqual(6);
    expect(unhandled).toEqual([]);
  });

  it('keeps ready unresolved when the child exits or stops first without leaving rejections or timers', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const exitFirstScript = join(tempDir, 'exit-before-ready.mjs');
    writeFileSync(
      exitFirstScript,
      ["process.stdout.write('booting\\nFlightdeck is running.');", 'process.exit(1);'].join('\n'),
    );

    const launchExitFirst = nodeLauncher({
      cli: exitFirstScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
    });
    const exitFirstRun = launchExitFirst({ ...sampleLaunch, dataDir: join(tempDir, 'home-exit-first') });
    onTestFinished(() => exitFirstRun.stop());

    let exitFirstSettled = false;
    exitFirstRun.ready.then(
      () => {
        exitFirstSettled = true;
      },
      () => {
        exitFirstSettled = true;
      },
    );

    await exitFirstRun.exited;
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));
    expect(exitFirstSettled).toBe(false);
    expect(unhandled).toEqual([]);

    const stopFirstScript = join(tempDir, 'stop-before-ready.mjs');
    writeFileSync(
      stopFirstScript,
      [
        "process.on('SIGTERM', () => {",
        "  process.stdout.write('Flightdeck is running.\\n', () => process.exit(0));",
        '});',
        "process.stdout.write('waiting-for-stop\\n');",
        'setInterval(() => undefined, 1000);',
      ].join('\n'),
    );

    let childWaiting!: () => void;
    const waitingPromise = new Promise<void>((resolve) => {
      childWaiting = resolve;
    });

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    onTestFinished(() => {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    });

    const launchStopFirst = nodeLauncher({
      cli: stopFirstScript,
      command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),
      graceMs: 60_000,
      log: (_home, line) => {
        if (line === 'waiting-for-stop') childWaiting();
      },
    });
    const stopFirstRun = launchStopFirst({ ...sampleLaunch, dataDir: join(tempDir, 'home-stop-first') });
    onTestFinished(() => stopFirstRun.stop());

    let stopFirstSettled = false;
    stopFirstRun.ready.then(
      () => {
        stopFirstSettled = true;
      },
      () => {
        stopFirstSettled = true;
      },
    );

    await waitingPromise;
    setTimeoutSpy.mockClear();
    clearTimeoutSpy.mockClear();

    await stopFirstRun.stop();
    await stopFirstRun.exited;
    await new Promise<void>((resolveMacro) => setImmediate(resolveMacro));

    const createdTimers = setTimeoutSpy.mock.results
      .filter((entry) => entry.type === 'return')
      .map((entry) => entry.value);
    const clearedTimers = new Set(clearTimeoutSpy.mock.calls.map((call) => call[0]));
    for (const timer of createdTimers) {
      expect(clearedTimers.has(timer)).toBe(true);
    }

    expect(stopFirstSettled).toBe(false);
    expect(unhandled).toEqual([]);
  });

  it('gives a launched child a live stdin pipe that ends and stops the child when the launching process dies by SIGKILL', async () => {
    const launcherUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'launcher.ts')).href;
    const childScript = join(tempDir, 'stdin-child.mjs');
    const parentScript = join(tempDir, 'stdin-parent.mjs');

    writeFileSync(
      childScript,
      [
        "process.stdin.on('data', () => undefined);",
        "process.stdin.on('end', () => process.exit(0));",
        "process.stdin.on('close', () => process.exit(0));",
        "process.stdin.on('error', () => process.exit(0));",
        'process.stdin.resume();',
        'setTimeout(() => {',
        '  process.stdout.write(`CHILD_PID=${process.pid}\\n`);',
        '}, 30);',
        'setInterval(() => undefined, 60_000);',
      ].join('\n'),
    );

    writeFileSync(
      parentScript,
      [
        `import { nodeLauncher } from ${JSON.stringify(launcherUrl)};`,
        'const launch = nodeLauncher({',
        `  cli: ${JSON.stringify(childScript)},`,
        '  command: (_launch, cli) => ({ file: process.execPath, args: [cli] }),',
        '  log: (_home, line) => {',
        "    if (line.startsWith('CHILD_PID=')) {",
        '      process.stdout.write(`${line}\\n`);',
        '    }',
        '  },',
        '});',
        'const run = launch({',
        "  name: 'k7m2q9xw4d',",
        `  dataDir: ${JSON.stringify(join(tempDir, 'home-sigkill'))},`,
        "  origin: 'https://k7m2q9xw4d.example.com',",
        "  frontDoor: 'https://app.example.com',",
        "  ticketKey: 'ed25519-public-ticket-key',",
        '  ports: { wall: 29000, dashboard: 29001 },',
        '});',
        'void run.exited.then(() => {',
        '  process.exit(1);',
        '});',
        'setInterval(() => undefined, 60_000);',
      ].join('\n'),
    );

    const parent = spawn(process.execPath, [parentScript], {
      env: { PATH: process.env['PATH'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (parent.pid !== undefined) {
      trackedPids.set(parent.pid, parentScript);
    }

    let parentOut = '';
    let parentErr = '';
    const childPid = await new Promise<number>((resolvePid, rejectPid) => {
      const timer = setTimeout(
        () => rejectPid(new Error(`Timed out waiting for CHILD_PID:\n${parentOut}\n${parentErr}`)),
        5_000,
      );
      parent.stderr?.on('data', (chunk: Buffer) => {
        parentErr += chunk.toString('utf8');
      });
      parent.stdout?.on('data', (chunk: Buffer) => {
        parentOut += chunk.toString('utf8');
        const match = /CHILD_PID=(\d+)/.exec(parentOut);
        if (match?.[1]) {
          clearTimeout(timer);
          resolvePid(Number(match[1]));
        }
      });
      parent.once('exit', (code, signal) => {
        clearTimeout(timer);
        rejectPid(
          new Error(
            `Parent exited before CHILD_PID (${String(code)}, ${String(signal)}):\n${parentOut}\n${parentErr}`,
          ),
        );
      });
    });

    trackedPids.set(childPid, childScript);
    expect(isPidAlive(childPid)).toBe(true);

    await new Promise<void>((resolveParentExit) => {
      parent.once('exit', () => resolveParentExit());
      parent.kill('SIGKILL');
    });

    await vi.waitFor(() => expect(isPidAlive(childPid)).toBe(false), { timeout: 5_000, interval: 15 });
    trackedPids.delete(childPid);
    if (parent.pid !== undefined) {
      trackedPids.delete(parent.pid);
    }
  });

  it('builds --socket and --wall-socket args without TCP flags when launch.sockets is set', () => {
    const socketLaunch: Launch = {
      name: 'k7m2q9xw4d',
      dataDir: '/srv/flightdeck/homes/k7m2q9xw4d',
      origin: 'https://k7m2q9xw4d.example.com',
      frontDoor: 'https://app.example.com',
      ticketKey: 'ed25519-public-ticket-key',
      sockets: {
        wall: '/tmp/fd-sock/k7m2q9xw4d/wall.sock',
        dashboard: '/tmp/fd-sock/k7m2q9xw4d/dashboard.sock',
      },
    };
    const built = homeCommand(socketLaunch, '/opt/flightdeck/cli.ts');
    expect(built.file).toBe(process.execPath);
    expect(built.args).toContain('--socket=/tmp/fd-sock/k7m2q9xw4d/dashboard.sock');
    expect(built.args).toContain('--wall-socket=/tmp/fd-sock/k7m2q9xw4d/wall.sock');
    expect(built.args.some((arg) => arg.startsWith('--port='))).toBe(false);
    expect(built.args.some((arg) => arg.startsWith('--host='))).toBe(false);
    expect(built.args.some((arg) => arg.startsWith('--wall-port='))).toBe(false);
    expect(built.args.some((arg) => arg.startsWith('--wall-host='))).toBe(false);
    expect(built.args).toContain('--hosted');
    expect(built.args).toContain('--stop-with-stdin');
  });
});
