#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDirectory } from './directory.ts';

export interface CliIo {
  readonly out: (text: string) => void;
  readonly env: Record<string, string | undefined>;
  readonly now: () => number;
}

const usage = `Usage: flightdeck-host <command> [options]

Commands:
  invite <e-mail>    Allow an e-mail address to create a home
  uninvite <e-mail>  Remove an unused invitation
  invitations        List pending invitations
  homes              List homes, their dates, and their members

Options:
  --data <dir>       Data folder (default: ~/.flightdeck-host, env: FLIGHTDECK_HOST_DATA)
  -h, --help         Show this help
`;

function resolveDataDir(flag: string | undefined, env: Record<string, string | undefined>): string {
  if (flag !== undefined) {
    if (flag.trim().length === 0) throw new Error('Data folder cannot be empty.');
    return resolve(flag);
  }
  const fromEnv = env['FLIGHTDECK_HOST_DATA'];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return resolve(fromEnv);
  }
  const home = env['HOME'] && env['HOME'].trim().length > 0 ? env['HOME'] : homedir();
  return resolve(join(home, '.flightdeck-host'));
}

export function run(argv: readonly string[], io: CliIo): number {
  let values: { data?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        data: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (cause) {
    io.out(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }

  if (values.help) {
    io.out(usage);
    return 0;
  }

  const command = positionals[0];
  if (command === undefined) {
    io.out(usage);
    return 1;
  }

  if (command === 'start') {
    io.out('The start command is not built yet.\n');
    return 1;
  }

  if (command !== 'invite' && command !== 'uninvite' && command !== 'invitations' && command !== 'homes') {
    io.out(`Unknown command "${command}". Run with --help for usage.\n`);
    return 1;
  }

  if (command === 'invite' || command === 'uninvite') {
    if (positionals.length !== 2) {
      io.out(`Usage: flightdeck-host ${command} <e-mail>\n`);
      return 1;
    }
  } else if (positionals.length !== 1) {
    io.out(`Usage: flightdeck-host ${command}\n`);
    return 1;
  }

  let dataDir: string;
  try {
    dataDir = resolveDataDir(values.data, io.env);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    io.out(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }

  let directory: ReturnType<typeof openDirectory>;
  try {
    directory = openDirectory(join(dataDir, 'directory.sqlite'));
  } catch (cause) {
    io.out(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  }

  try {
    if (command === 'invite') {
      const raw = positionals[1] ?? '';
      const email = raw.trim().toLowerCase();
      const added = directory.invite(raw, io.now());
      io.out(added ? `Invited ${email}.\n` : `${email} is already invited.\n`);
      return 0;
    }

    if (command === 'uninvite') {
      const raw = positionals[1] ?? '';
      const email = raw.trim().toLowerCase();
      const removed = directory.uninvite(raw);
      io.out(removed ? `Removed invitation for ${email}.\n` : `No invitation for ${email}.\n`);
      return 0;
    }

    if (command === 'invitations') {
      const list = directory.invitations();
      if (list.length === 0) {
        io.out('No invitations.\n');
      } else {
        for (const email of list) {
          io.out(`${email}\n`);
        }
      }
      return 0;
    }

    const list = directory.homes();
    if (list.length === 0) {
      io.out('No homes.\n');
    } else {
      for (const home of list) {
        const members = directory.membersOf(home.name).map((member) => member.email);
        const date = new Date(home.createdAt).toISOString();
        io.out(`${home.name}\t${date}\t${members.join(', ')}\n`);
      }
    }
    return 0;
  } catch (cause) {
    io.out(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return 1;
  } finally {
    directory.close();
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const resolved = resolve(entry);
  if (!existsSync(resolved)) return false;
  return realpathSync(resolved) === realpathSync(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) {
  process.exitCode = run(process.argv.slice(2), {
    out: (text) => {
      process.stdout.write(text);
    },
    env: process.env,
    now: () => Date.now(),
  });
}
