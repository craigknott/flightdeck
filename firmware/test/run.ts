import { execFileSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';

export function runWith(
  input: Uint8Array | string,
  program: string,
  words: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Buffer {
  const file = `${program}.input`;
  writeFileSync(file, input);
  const stdin = openSync(file, 'r');
  try {
    return execFileSync(program, words, {
      stdio: [stdin, 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
  } finally {
    closeSync(stdin);
  }
}
