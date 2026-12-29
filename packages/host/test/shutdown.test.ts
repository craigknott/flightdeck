import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reserveFreePortRange } from './support/harness.ts';

const hostIndexUrl = pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'index.ts')).href;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'flightdeck-host-shutdown-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectPortRefused(port: number): Promise<void> {
  return new Promise((resolveCheck, rejectCheck) => {
    const socket = tcpConnect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      rejectCheck(new Error(`Expected port ${port} to refuse connections.`));
    });
    socket.once('error', () => {
      resolveCheck();
    });
  });
}

function runNodeScript(
  scriptPath: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  timeoutMs = 20_000,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', (cause) => {
      clearTimeout(timer);
      rejectRun(cause);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectRun(
          new Error(`Child script timed out after ${timeoutMs}ms:\nstdout:\n${stdout}\nstderr:\n${stderr}`),
        );
        return;
      }
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

describe('host abortable listen and shutdown guarantees', { timeout: 60_000 }, () => {
  it('survives late ENOTFOUND, late EADDRINUSE, and late listening events after aborting startHost or serveFrontDoor', async () => {
    const root = makeTempDir();
    const range = await reserveFreePortRange(6);
    const scriptPath = join(root, 'abort-listen-child.mjs');

    writeFileSync(
      scriptPath,
      [
        "import { createServer, Server as NetServer } from 'node:net';",
        "import { join } from 'node:path';",
        `import { createFrontDoor, openDirectory, serveFrontDoor, startHost } from ${JSON.stringify(hostIndexUrl)};`,
        '',
        'const mode = process.argv[2];',
        'const rootDir = process.argv[3];',
        'const portFirst = Number(process.argv[4]);',
        'const origListen = NetServer.prototype.listen;',
        '',
        'function watchLateEvent(server) {',
        '  let settle;',
        '  const occurred = new Promise((resolve) => {',
        '    settle = resolve;',
        '  });',
        '  const origEmit = server.emit;',
        '  server.emit = function (event, ...rest) {',
        '    try {',
        '      return origEmit.apply(this, [event, ...rest]);',
        '    } finally {',
        "      if (event === 'error' || event === 'listening') {",
        '        settle(String(event));',
        '      }',
        '    }',
        '  };',
        '  return occurred;',
        '}',
        '',
        "if (mode === 'router-enotfound') {",
        '  let lateEvent;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        "    if (args[1] === 'bad host') {",
        '      lateEvent = watchLateEvent(this);',
        '      setImmediate(() => controller.abort());',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'enotfound-data'),",
        "      domain: 'example.test',",
        '      listen: 0,',
        "      listenHost: 'bad host',",
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'router-eaddrinuse') {",
        '  const blocker = createServer();',
        "  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));",
        '  const occupiedPort = blocker.address().port;',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === occupiedPort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'eaddrinuse-data'),",
        "      domain: 'example.test',",
        '      listen: occupiedPort,',
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => blocker.close(resolve));',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'front-door-eaddrinuse') {",
        '  const blocker = createServer();',
        "  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));",
        '  const occupiedPort = blocker.address().port;',
        '  const dir = openDirectory(":memory:");',
        '  const door = createFrontDoor({',
        "    origin: 'https://app.example.test',",
        "    domain: 'example.test',",
        "    issuer: 'https://accounts.example.test',",
        "    clientId: 'client-1',",
        "    clientSecret: 'secret-1',",
        '    directory: dir,',
        "    seal: () => 'ticket',",
        '  });',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === occupiedPort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await serveFrontDoor(door, occupiedPort, { signal: controller.signal });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await door.stop();',
        '  dir.close();',
        '  await new Promise((resolve) => blocker.close(resolve));',
        '  await new Promise((resolve) => setImmediate(resolve));',
        "} else if (mode === 'router-late-listening') {",
        '  const latePort = portFirst + 3;',
        '  let lateEvent;',
        '  let releaseListen;',
        '  const controller = new AbortController();',
        '  NetServer.prototype.listen = function (...args) {',
        '    if (args[0] === latePort) {',
        '      lateEvent = watchLateEvent(this);',
        '      releaseListen = () => origListen.apply(this, args);',
        '      setImmediate(() => controller.abort());',
        '      return this;',
        '    }',
        '    return origListen.apply(this, args);',
        '  };',
        '  try {',
        '    await startHost({',
        "      dataDir: join(rootDir, 'late-listening-data'),",
        "      domain: 'example.test',",
        '      listen: latePort,',
        '      ports: { first: portFirst, count: 2 },',
        '      oidc: {',
        "        issuer: 'https://accounts.example.test',",
        "        clientId: 'client-1',",
        "        clientSecret: 'secret-1',",
        '      },',
        '      signal: controller.signal,',
        '    });',
        '  } catch (cause) {',
        '    process.stdout.write(`${cause instanceof Error ? cause.name : String(cause)}\\n`);',
        '  }',
        '  releaseListen();',
        '  const eventName = await lateEvent;',
        '  process.stdout.write(`late:${eventName}\\n`);',
        '  await new Promise((resolve) => setImmediate(resolve));',
        '}',
      ].join('\n'),
    );

    const enotfound = await runNodeScript(scriptPath, ['router-enotfound', root, String(range.first)]);
    expect(enotfound.code).toBe(0);
    expect(enotfound.stderr).toBe('');
    expect(enotfound.stdout).toBe('AbortError\nlate:error\n');

    const eaddrinuse = await runNodeScript(scriptPath, ['router-eaddrinuse', root, String(range.first)]);
    expect(eaddrinuse.code).toBe(0);
    expect(eaddrinuse.stderr).toBe('');
    expect(eaddrinuse.stdout).toBe('AbortError\nlate:error\n');

    const frontDoorLateError = await runNodeScript(scriptPath, [
      'front-door-eaddrinuse',
      root,
      String(range.first),
    ]);
    expect(frontDoorLateError.code).toBe(0);
    expect(frontDoorLateError.stderr).toBe('');
    expect(frontDoorLateError.stdout).toBe('AbortError\nlate:error\n');

    const lateListening = await runNodeScript(scriptPath, [
      'router-late-listening',
      root,
      String(range.first),
    ]);
    expect(lateListening.code).toBe(0);
    expect(lateListening.stderr).toBe('');
    expect(lateListening.stdout).toBe('AbortError\nlate:listening\n');
    await expectPortRefused(range.first + 3);
  });

  it('clears the idle connection head timer and closes every router socket handle before host.close() resolves', async () => {
    const root = makeTempDir();
    const range = await reserveFreePortRange(4);
    const scriptPath = join(root, 'idle-close-child.mjs');

    writeFileSync(
      scriptPath,
      [
        "import { Server as NetServer } from 'node:net';",
        "import { join } from 'node:path';",
        `import { routerOpenConnections, startHost } from ${JSON.stringify(hostIndexUrl)};`,
        '',
        'const rootDir = process.argv[2];',
        'const portFirst = Number(process.argv[3]);',
        'const count = (items, kind) => items.filter((item) => item === kind).length;',
        'let routerRef;',
        'const snapshot = () => {',
        '  const info = process.getActiveResourcesInfo();',
        '  return {',
        "    timeouts: count(info, 'Timeout'),",
        "    sockets: count(info, 'TCPSocketWrap'),",
        "    servers: count(info, 'TCPServerWrap'),",
        '    routerConnections: routerRef ? routerOpenConnections(routerRef) : 0,',
        '  };',
        '};',
        '',
        'let resolveAccepted;',
        'const accepted = new Promise((resolve) => {',
        '  resolveAccepted = resolve;',
        '});',
        'const origListen = NetServer.prototype.listen;',
        'let serverCount = 0;',
        'NetServer.prototype.listen = function (...args) {',
        '  serverCount += 1;',
        '  if (serverCount === 2) {',
        '    routerRef = this;',
        "    this.once('connection', () => resolveAccepted());",
        '  }',
        '  return origListen.apply(this, args);',
        '};',
        '',
        'const before = snapshot();',
        'const host = await startHost({',
        "  dataDir: join(rootDir, 'idle-close-data'),",
        "  domain: 'example.test',",
        '  ports: { first: portFirst, count: 2 },',
        '  oidc: {',
        "    issuer: 'https://accounts.example.test',",
        "    clientId: 'client-1',",
        "    clientSecret: 'secret-1',",
        '  },',
        '});',
        'process.stdout.write(`PORT:${host.port}\\n`);',
        'await accepted;',
        'const during = snapshot();',
        'await host.close();',
        'const after = snapshot();',
        'process.stdout.write(`RESULT:${JSON.stringify({ before, during, after })}\\n`);',
      ].join('\n'),
    );

    const child: ChildProcess = spawn(process.execPath, [scriptPath, root, String(range.first)], {
      env: { PATH: process.env['PATH'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let idleClient: ReturnType<typeof tcpConnect> | undefined;
    onTestFinished(async () => {
      idleClient?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
      }
    });

    let stdout = '';
    let stderr = '';
    let connected = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!connected) {
        const match = /^PORT:(\d+)$/m.exec(stdout);
        if (match?.[1]) {
          connected = true;
          idleClient = tcpConnect({ port: Number(match[1]), host: '127.0.0.1' });
          idleClient.on('error', () => undefined);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error(`Idle close child timed out:\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        15_000,
      );
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    const resultLine = /^RESULT:(.+)$/m.exec(stdout)?.[1];
    expect(resultLine).toBeDefined();
    const parsed = JSON.parse(resultLine ?? '{}') as {
      before: { timeouts: number; sockets: number; servers: number; routerConnections: number };
      during: { timeouts: number; sockets: number; servers: number; routerConnections: number };
      after: { timeouts: number; sockets: number; servers: number; routerConnections: number };
    };
    expect(parsed.during).toEqual({
      timeouts: parsed.before.timeouts + 1,
      sockets: parsed.before.sockets + 1,
      servers: parsed.before.servers + 2,
      routerConnections: 1,
    });
    expect(parsed.after.timeouts).toBe(parsed.before.timeouts);
    expect(parsed.after.sockets).toBe(parsed.before.sockets);
    expect(parsed.after.routerConnections).toBe(0);
  });
});
