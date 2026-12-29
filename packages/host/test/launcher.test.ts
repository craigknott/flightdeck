import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { homeCommand, nodeLauncher } from '../src/index.ts';
import type { Launch } from '../src/types.ts';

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

let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-launcher-'));
});

afterEach(() => {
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
          origin: { type: 'string' },
          'front-door': { type: 'string' },
          'ticket-key': { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
      });

      expect(parsed.positionals).toEqual(['start']);
      expect(parsed.values).toEqual({
        data: launch.dataDir,
        port: String(launch.ports.dashboard),
        host: '127.0.0.1',
        'wall-port': String(launch.ports.wall),
        'wall-host': '127.0.0.1',
        'no-mdns': true,
        hosted: true,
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

    const missingBinary = join(tempDir, 'no-such-executable');
    const launchMissing = nodeLauncher({
      cli: missingBinary,
      command: (_launch, cli) => ({ file: cli, args: [] }),
    });
    const missingRun = launchMissing({ ...sampleLaunch, dataDir: join(tempDir, 'home-c') });
    await expect(missingRun.exited).resolves.toBeUndefined();
    await expect(missingRun.stop()).resolves.toBeUndefined();
  });
});
