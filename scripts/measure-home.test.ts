import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  type HomeMeasurement,
  measureHomes,
  parseLinuxProcStatusMemory,
  parseLinuxSmapsRollup,
  sendMeasureRequest,
  summarizeMeasurements,
} from './measure-home.ts';

describe('measure-home', () => {
  it('parses Linux proc status and smaps_rollup memory fields into bytes', () => {
    expect(
      parseLinuxProcStatusMemory(['Name:\tnode', 'VmHWM:\t  142336 kB', 'VmRSS:\t  129024 kB'].join('\n')),
    ).toEqual({
      rssBytes: 129_024 * 1024,
      peakRssBytes: 142_336 * 1024,
    });
    expect(parseLinuxProcStatusMemory('Name:\tnode\n')).toEqual({
      rssBytes: null,
      peakRssBytes: null,
    });

    expect(
      parseLinuxSmapsRollup(
        ['Rss:              131072 kB', 'Pss:               98304 kB', 'Private_Dirty:     65536 kB'].join(
          '\n',
        ),
      ),
    ).toEqual({
      rssBytes: 131_072 * 1024,
      pssBytes: 98_304 * 1024,
      privateDirtyBytes: 65_536 * 1024,
    });
    expect(parseLinuxSmapsRollup('')).toEqual({
      rssBytes: null,
      pssBytes: null,
      privateDirtyBytes: null,
    });
  });

  it('summarizes RSS, PSS, peak RSS, and startup time accurately', () => {
    const withPss: HomeMeasurement[] = [
      {
        name: 'home00',
        pid: 100,
        startupMs: 400,
        pluginCount: 29,
        wallBytesReceived: 0,
        transport: 'unix',
        memory: {
          source: 'linux-proc',
          rssBytes: 100,
          pssBytes: 70,
          peakRssBytes: 150,
          privateDirtyBytes: 50,
        },
      },
      {
        name: 'home01',
        pid: 101,
        startupMs: 600,
        pluginCount: 29,
        wallBytesReceived: 0,
        transport: 'unix',
        memory: {
          source: 'linux-proc',
          rssBytes: 200,
          pssBytes: 90,
          peakRssBytes: 180,
          privateDirtyBytes: 60,
        },
      },
    ];
    expect(summarizeMeasurements(withPss)).toEqual({
      totalRssBytes: 300,
      totalPssBytes: 160,
      perHomeAvgRssBytes: 150,
      perHomeAvgPssBytes: 80,
      maxHomePeakRssBytes: 180,
      avgStartupMs: 500,
    });

    const withoutPss: HomeMeasurement[] = [
      {
        name: 'home00',
        pid: 100,
        startupMs: 300,
        pluginCount: 29,
        wallBytesReceived: 0,
        transport: 'unix',
        memory: {
          source: 'ps',
          rssBytes: 120,
          pssBytes: null,
          peakRssBytes: null,
          privateDirtyBytes: null,
        },
      },
    ];
    expect(summarizeMeasurements(withoutPss)).toEqual({
      totalRssBytes: 120,
      totalPssBytes: null,
      perHomeAvgRssBytes: 120,
      perHomeAvgPssBytes: null,
      maxHomePeakRssBytes: null,
      avgStartupMs: 300,
    });
    expect(summarizeMeasurements([])).toEqual({
      totalRssBytes: 0,
      totalPssBytes: null,
      perHomeAvgRssBytes: 0,
      perHomeAvgPssBytes: null,
      maxHomePeakRssBytes: null,
      avgStartupMs: 0,
    });
  });

  it('rejects invalid CLI options cleanly', () => {
    const scriptPath = resolve(process.cwd(), 'scripts', 'measure-home.ts');
    for (const args of [
      ['--homes', '0'],
      ['--homes', '33'],
      ['--workload', 'invalid'],
      ['--settle-ms', '-1'],
    ]) {
      const result = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr.length).toBeGreaterThan(0);
    }
  });

  it(
    'measures one active hosted home and leaves no surviving child process',
    { timeout: 30_000 },
    async () => {
      const report = await measureHomes({ homes: 1, workload: 'active', settleMs: 100 });
      expect(report.homes).toHaveLength(1);
      const home = report.homes[0]!;
      expect(home.pluginCount).toBeGreaterThanOrEqual(20);
      expect(home.wallBytesReceived).toBe(0);
      expect(home.memory.rssBytes).toBeGreaterThan(0);
      expect(home.startupMs).toBeGreaterThan(0);
      expect(report.summary.totalRssBytes).toBe(home.memory.rssBytes);

      let alive = false;
      try {
        process.kill(home.pid, 0);
        alive = true;
      } catch (cause) {
        expect((cause as NodeJS.ErrnoException).code).toBe('ESRCH');
      }
      expect(alive).toBe(false);
    },
  );

  it('opens a real wall stream during burst workload and exits cleanly', { timeout: 30_000 }, async () => {
    const report = await measureHomes({ homes: 1, workload: 'burst', settleMs: 100 });
    expect(report.homes).toHaveLength(1);
    const home = report.homes[0]!;
    expect(home.pluginCount).toBeGreaterThanOrEqual(20);
    expect(home.wallBytesReceived).toBeGreaterThan(0);
    expect(home.memory.rssBytes).toBeGreaterThan(0);

    let alive = false;
    try {
      process.kill(home.pid, 0);
      alive = true;
    } catch (cause) {
      expect((cause as NodeJS.ErrnoException).code).toBe('ESRCH');
    }
    expect(alive).toBe(false);
  });

  it(
    'times out stalled HTTP requests and cleans up unresponsive home processes',
    { timeout: 15_000 },
    async () => {
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      });
      const port = (server.address() as AddressInfo).port;
      const sentinel = 'SECRET-TICKET-SENTINEL-999';
      let timeoutMessage = '';
      try {
        await sendMeasureRequest({ port }, 'home00.example.test', `/auth/ticket?t=${sentinel}`, {}, 150);
      } catch (cause) {
        timeoutMessage = cause instanceof Error ? cause.message : String(cause);
      }
      expect(timeoutMessage).toMatch(/Request to \/auth\/ticket timed out/i);
      expect(timeoutMessage).not.toContain(sentinel);

      const earlySockets = new Set<Socket>();
      const earlyCloseServer = createServer((socket) => {
        earlySockets.add(socket);
        socket.on('close', () => earlySockets.delete(socket));
        socket.once('data', () => {
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhi', () => {
            socket.destroy();
          });
        });
      });
      await new Promise<void>((resolveListen) => earlyCloseServer.listen(0, '127.0.0.1', resolveListen));
      onTestFinished(async () => {
        for (const socket of earlySockets) socket.destroy();
        await new Promise<void>((resolveClose) => earlyCloseServer.close(() => resolveClose()));
      });
      const earlyClosePort = (earlyCloseServer.address() as AddressInfo).port;
      let earlyMessage = '';
      try {
        await sendMeasureRequest(
          { port: earlyClosePort },
          'home00.example.test',
          `/auth/ticket?t=${sentinel}`,
          {},
          2_000,
        );
      } catch (cause) {
        earlyMessage = cause instanceof Error ? cause.message : String(cause);
      }
      expect(earlyMessage).toMatch(/Response closed early for \/auth\/ticket|aborted/i);
      expect(earlyMessage).not.toContain(sentinel);

      const dir = mkdtempSync(join(tmpdir(), 'fd-stall-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const pidFile = join(dir, 'pid');
      const stalledCli = join(dir, 'stalled.mjs');
      writeFileSync(
        stalledCli,
        [
          `import { writeFileSync } from 'node:fs';`,
          `import { createServer } from 'node:net';`,
          `const sockArg = process.argv.find((a) => a.startsWith('--socket='));`,
          `const sockPath = sockArg.slice('--socket='.length);`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          `const sockets = new Set();`,
          `const server = createServer((s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });`,
          `server.listen(sockPath, () => process.stdout.write('Flightdeck is running.\\n'));`,
          `process.stdin.on('end', () => { for (const s of sockets) s.destroy(); server.close(() => process.exit(0)); });`,
          `process.stdin.resume();`,
        ].join('\n'),
      );
      await expect(
        measureHomes({ homes: 1, serverCli: stalledCli, requestTimeoutMs: 250, settleMs: 0 }),
      ).rejects.toThrow(/timed out/i);
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (cause) {
        expect((cause as NodeJS.ErrnoException).code).toBe('ESRCH');
      }
      expect(alive).toBe(false);
    },
  );

  it('rejects missing node binary cleanly without uncaughtException', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (cause: unknown) => {
      uncaught.push(cause);
    };
    process.on('uncaughtException', onUncaught);
    try {
      await expect(
        measureHomes({ homes: 1, nodeBin: '/nonexistent/flightdeck-missing-node-bin' }),
      ).rejects.toThrow(/Failed to spawn/i);
      await new Promise((done) => setTimeout(done, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
