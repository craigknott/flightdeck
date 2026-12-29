import { type ChildProcess, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { destroySocket } from './sockets.ts';
import type { Launch, Launched, Launcher } from './types.ts';

const allowedEnvKeys = ['PATH', 'TZ', 'LANG', 'LC_ALL'] as const;
export const defaultGraceMs = 10_000;
export const defaultPostKillTimeoutMs = 2_000;
const readyLine = 'Flightdeck is running.';
const longestLine = 16_384;

export interface NodeLauncherOptions {
  readonly cli: string;
  readonly command?: typeof homeCommand;
  readonly log?: (home: string, line: string) => void;
  readonly graceMs?: number;
  readonly postKillTimeoutMs?: number;
}

export function homeCommand(launch: Launch, cli: string): { file: string; args: string[] } {
  return {
    file: process.execPath,
    args: [
      cli,
      'start',
      `--data=${launch.dataDir}`,
      `--port=${String(launch.ports.dashboard)}`,
      '--host=127.0.0.1',
      `--wall-port=${String(launch.ports.wall)}`,
      '--wall-host=127.0.0.1',
      '--no-mdns',
      '--hosted',
      '--stop-with-stdin',
      `--origin=${launch.origin}`,
      `--front-door=${launch.frontDoor}`,
      `--ticket-key=${launch.ticketKey}`,
    ],
  };
}

function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedEnvKeys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function writeLog(log: ((home: string, line: string) => void) | undefined, home: string, line: string): void {
  if (!log) return;
  try {
    const out: unknown = log(home, line);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && 'then' in out) {
      const then = (out as { then?: unknown }).then;
      if (typeof then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    }
  } catch {
    void 0;
  }
}

function pipeLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string, whole: boolean) => void,
  active?: () => boolean,
): void {
  if (!stream) return;
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let continued = false;
  const emit = (raw: string, whole: boolean) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    try {
      onLine(line, whole);
    } catch {
      void 0;
    }
  };
  stream.on('data', (chunk: Buffer | string) => {
    if (active && !active()) {
      rest = '';
      continued = false;
      return;
    }
    rest += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newline = rest.indexOf('\n');
    while (newline >= 0) {
      const whole = !continued;
      continued = false;
      emit(rest.slice(0, newline), whole);
      rest = rest.slice(newline + 1);
      newline = rest.indexOf('\n');
    }
    while (rest.length > longestLine) {
      continued = true;
      emit(rest.slice(0, longestLine), false);
      rest = rest.slice(longestLine);
    }
  });
  stream.on('end', () => {
    if (active && !active()) {
      rest = '';
      continued = false;
      return;
    }
    rest += decoder.end();
    while (rest.length > longestLine) {
      continued = true;
      emit(rest.slice(0, longestLine), false);
      rest = rest.slice(longestLine);
    }
    if (rest.length > 0) {
      emit(rest, false);
      rest = '';
    }
    continued = false;
  });
  stream.on('error', () => undefined);
}

export function nodeLauncher(options: NodeLauncherOptions): Launcher {
  const buildCommand = options.command ?? homeCommand;
  const log = options.log;
  const graceMs = Math.max(0, options.graceMs ?? defaultGraceMs);
  const postKillTimeoutMs = Math.max(0, options.postKillTimeoutMs ?? defaultPostKillTimeoutMs);

  return (launch: Launch): Launched => {
    const { file, args } = buildCommand(launch, options.cli);
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        detached: false,
        shell: false,
        stdio: ['pipe', 'pipe', log ? 'pipe' : 'ignore'],
        env: childEnvironment(),
      });
    } catch {
      const done = Promise.resolve();
      const never = new Promise<void>(() => undefined);
      return { ready: never, exited: done, stop: () => done };
    }

    if (child.stdin) {
      child.stdin.on('error', () => undefined);
      if (child.stdin instanceof Socket) child.stdin.unref();
    }

    let ended = false;
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;
    let stopError: Error | undefined;
    let stopOutcomePromise: Promise<void> | undefined;
    let resolveReady: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const markReady = () => {
      if (ended || stopping || !resolveReady) return;
      const settle = resolveReady;
      resolveReady = undefined;
      settle();
    };

    pipeLines(
      child.stdout,
      (line, whole) => {
        if (whole && line === readyLine) {
          markReady();
        }
        writeLog(log, launch.name, line);
      },
      log ? undefined : () => resolveReady !== undefined,
    );
    if (log) {
      pipeLines(child.stderr, (line) => {
        writeLog(log, launch.name, line);
      });
    }

    const finish = () => {
      if (ended) return;
      ended = true;
      resolveReady = undefined;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (postKillTimer !== undefined) {
        clearTimeout(postKillTimer);
        postKillTimer = undefined;
      }
      if (child.stdin) {
        destroySocket(child.stdin);
      }
      resolveExited();
    };

    child.on('error', () => {
      if (child.pid === undefined) {
        finish();
      }
    });
    child.once('exit', () => {
      if (child.stdin) {
        destroySocket(child.stdin);
      }
    });
    child.on('close', finish);

    return {
      ready,
      exited,
      stop(): Promise<void> {
        if (stopOutcomePromise !== undefined) {
          return stopOutcomePromise;
        }
        if (ended) {
          return stopError !== undefined ? Promise.reject(stopError) : exited;
        }
        stopping = true;
        resolveReady = undefined;

        let rejectStop!: (cause: Error) => void;
        stopOutcomePromise = new Promise<void>((resolveStop, rejStop) => {
          rejectStop = rejStop;
          void exited.then(() => {
            if (stopError === undefined) {
              resolveStop();
            }
          });
        });
        stopOutcomePromise.catch(() => undefined);

        const startPostKillTimer = () => {
          postKillTimer = setTimeout(() => {
            postKillTimer = undefined;
            if (ended) return;
            ended = true;
            resolveReady = undefined;
            if (child.stdin) {
              destroySocket(child.stdin);
            }
            if (child.stdout) {
              destroySocket(child.stdout);
            }
            if (child.stderr) {
              destroySocket(child.stderr);
            }
            stopError = new Error(
              `Child stop for home "${launch.name}" timed out ${postKillTimeoutMs}ms after SIGKILL.`,
            );
            rejectStop(stopError);
            resolveExited();
          }, postKillTimeoutMs);
        };

        if (child.pid !== undefined) {
          try {
            child.kill('SIGTERM');
          } catch {
            void 0;
          }
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (ended) return;
            try {
              child.kill('SIGKILL');
            } catch {
              void 0;
            }
            startPostKillTimer();
          }, graceMs);
        } else {
          startPostKillTimer();
        }
        return stopOutcomePromise;
      },
    };
  };
}
