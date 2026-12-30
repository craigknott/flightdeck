import { type ChildProcess, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { destroySocket, toCloseError } from './sockets.ts';
import type { Launch, Launched, Launcher } from './types.ts';

const unconfirmedChildren = new Set<ChildProcess>();

function isChildProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function yieldPastChildExitBatch(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export function hasUnconfirmedChildren(): boolean {
  for (const child of [...unconfirmedChildren]) {
    if (isChildProcessExited(child)) {
      unconfirmedChildren.delete(child);
    }
  }
  return unconfirmedChildren.size > 0;
}

export function hasUnconfirmedChildrenAfterBatch(): boolean | Promise<boolean> {
  if (!hasUnconfirmedChildren()) {
    return false;
  }
  return yieldPastChildExitBatch().then(() => hasUnconfirmedChildren());
}

export async function killUnreapedChildren(): Promise<void> {
  if (!hasUnconfirmedChildren()) {
    return;
  }
  await yieldPastChildExitBatch();
  for (const child of [...unconfirmedChildren]) {
    if (isChildProcessExited(child)) {
      unconfirmedChildren.delete(child);
      continue;
    }
    const pid = child.pid;
    if (pid === undefined) {
      unconfirmedChildren.delete(child);
      continue;
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      void 0;
    }
    if (isChildProcessExited(child)) {
      unconfirmedChildren.delete(child);
    }
  }
}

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
  const listenArgs =
    launch.sockets !== undefined
      ? [`--socket=${launch.sockets.dashboard}`, `--wall-socket=${launch.sockets.wall}`]
      : [
          `--port=${String(launch.ports.dashboard)}`,
          '--host=127.0.0.1',
          `--wall-port=${String(launch.ports.wall)}`,
          '--wall-host=127.0.0.1',
        ];
  return {
    file: process.execPath,
    args: [
      cli,
      'start',
      `--data=${launch.dataDir}`,
      ...listenArgs,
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
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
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
    rest += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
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
    rest += decoder.decode();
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

    const childPid = child.pid;
    if (childPid !== undefined) {
      unconfirmedChildren.add(child);
    }

    if (child.stdin) {
      child.stdin.on('error', () => undefined);
      if (child.stdin instanceof Socket) child.stdin.unref();
    }

    let ended = false;
    let closeObserved = false;
    let exitListenerRan = false;
    const isExitConfirmed = (): boolean => {
      if (exitListenerRan || isChildProcessExited(child)) {
        unconfirmedChildren.delete(child);
        return true;
      }
      return false;
    };
    let stopping = false;
    let pendingSignalImmediate: ReturnType<typeof setImmediate> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillTimer: ReturnType<typeof setTimeout> | undefined;
    let killError: Error | undefined;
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
      if (pendingSignalImmediate !== undefined) {
        clearImmediate(pendingSignalImmediate);
        pendingSignalImmediate = undefined;
      }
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
      exitListenerRan = true;
      unconfirmedChildren.delete(child);
      if (child.stdin) {
        destroySocket(child.stdin);
      }
      if (closeObserved) {
        finish();
      }
    });
    child.on('close', () => {
      closeObserved = true;
      if (childPid === undefined || isExitConfirmed()) {
        finish();
      }
    });

    return {
      ready,
      exited,
      stop(): Promise<void> {
        if (ended) {
          return exited;
        }
        if (stopOutcomePromise !== undefined) {
          return stopOutcomePromise;
        }
        stopping = true;
        resolveReady = undefined;

        let rejectStop!: (cause: Error) => void;
        stopOutcomePromise = new Promise<void>((resolveStop, rejStop) => {
          rejectStop = rejStop;
          void exited.then(() => {
            if (stopError !== undefined) {
              return;
            }
            if (killError !== undefined) {
              rejStop(killError);
              return;
            }
            resolveStop();
          });
        });
        stopOutcomePromise.catch(() => undefined);

        const sendSignal = (signal: NodeJS.Signals) => {
          if (ended || isExitConfirmed() || childPid === undefined) return;
          let delivered = false;
          try {
            delivered = child.kill(signal);
          } catch (cause) {
            if (!isExitConfirmed()) {
              killError ??= toCloseError(cause);
            }
          }
          if (!delivered && !ended && !isExitConfirmed()) {
            try {
              process.kill(childPid, signal);
            } catch (fallbackCause) {
              if (!isExitConfirmed()) {
                killError ??= toCloseError(fallbackCause);
              }
            }
          }
        };

        const startPostKillTimer = () => {
          postKillTimer = setTimeout(() => {
            postKillTimer = undefined;
            if (ended) return;
            if (closeObserved && isExitConfirmed()) {
              finish();
              return;
            }
            resolveReady = undefined;
            if (child.stdin) {
              destroySocket(child.stdin);
            }
            stopError = new Error(
              `Child stop for home "${launch.name}" timed out ${postKillTimeoutMs}ms after SIGKILL.`,
            );
            rejectStop(stopError);
          }, postKillTimeoutMs);
        };

        if (childPid !== undefined) {
          pendingSignalImmediate = setImmediate(() => {
            pendingSignalImmediate = undefined;
            if (ended) return;
            if (closeObserved && isExitConfirmed()) {
              finish();
              return;
            }
            sendSignal('SIGTERM');
            killTimer = setTimeout(() => {
              killTimer = undefined;
              if (ended) return;
              if (closeObserved && isExitConfirmed()) {
                finish();
                return;
              }
              sendSignal('SIGKILL');
              startPostKillTimer();
            }, graceMs);
          });
        } else {
          startPostKillTimer();
        }
        return stopOutcomePromise;
      },
    };
  };
}
