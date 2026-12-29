import { type ChildProcess, spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { Launch, Launched, Launcher } from './types.ts';

const allowedEnvKeys = ['PATH', 'TZ', 'LANG', 'LC_ALL'] as const;
const defaultGraceMs = 10_000;

export interface NodeLauncherOptions {
  readonly cli: string;
  readonly command?: typeof homeCommand;
  readonly log?: (home: string, line: string) => void;
  readonly graceMs?: number;
}

export function homeCommand(launch: Launch, cli: string): { file: string; args: string[] } {
  return {
    file: process.execPath,
    args: [
      cli,
      'start',
      '--data',
      launch.dataDir,
      '--port',
      String(launch.ports.dashboard),
      '--host',
      '127.0.0.1',
      '--wall-port',
      String(launch.ports.wall),
      '--wall-host',
      '127.0.0.1',
      '--no-mdns',
      '--hosted',
      '--origin',
      launch.origin,
      '--front-door',
      launch.frontDoor,
      '--ticket-key',
      launch.ticketKey,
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

function pipeLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) return;
  const decoder = new StringDecoder('utf8');
  let rest = '';
  const emit = (raw: string) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    try {
      onLine(line);
    } catch {
      void 0;
    }
  };
  stream.on('data', (chunk: Buffer | string) => {
    rest += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newline = rest.indexOf('\n');
    while (newline >= 0) {
      emit(rest.slice(0, newline));
      rest = rest.slice(newline + 1);
      newline = rest.indexOf('\n');
    }
  });
  stream.on('end', () => {
    rest += decoder.end();
    if (rest.length > 0) {
      emit(rest);
      rest = '';
    }
  });
  stream.on('error', () => undefined);
}

export function nodeLauncher(options: NodeLauncherOptions): Launcher {
  const buildCommand = options.command ?? homeCommand;
  const log = options.log;
  const graceMs = Math.max(0, options.graceMs ?? defaultGraceMs);

  return (launch: Launch): Launched => {
    const { file, args } = buildCommand(launch, options.cli);
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        detached: false,
        shell: false,
        stdio: log ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'ignore'],
        env: childEnvironment(),
      });
    } catch {
      const done = Promise.resolve();
      return { exited: done, stop: () => done };
    }

    if (log) {
      const onLine = (line: string) => log(launch.name, line);
      pipeLines(child.stdout, onLine);
      pipeLines(child.stderr, onLine);
    }

    let ended = false;
    let stopping = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveExited!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const finish = () => {
      if (ended) return;
      ended = true;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      resolveExited();
    };

    child.on('error', () => {
      if (child.pid === undefined) {
        finish();
      }
    });
    child.on('close', finish);

    return {
      exited,
      stop(): Promise<void> {
        if (!ended && !stopping) {
          stopping = true;
          if (child.pid !== undefined) {
            child.kill('SIGTERM');
            killTimer = setTimeout(() => {
              if (!ended) {
                child.kill('SIGKILL');
              }
            }, graceMs);
          }
        }
        return exited;
      },
    };
  };
}
