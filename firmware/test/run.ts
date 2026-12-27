import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';

type Input = Uint8Array | string;

const limits = { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 };

function fed<Result>(program: string, input: Input, use: (stdin: number) => Result): Result {
  const file = `${program}.input`;
  writeFileSync(file, input);
  const stdin = openSync(file, 'r');
  try {
    return use(stdin);
  } finally {
    closeSync(stdin);
  }
}

export function runWith(
  input: Input,
  program: string,
  words: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Buffer {
  return fed(program, input, (stdin) =>
    execFileSync(program, words, {
      ...limits,
      stdio: [stdin, 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    }),
  );
}

export function tryWith(input: Input, program: string, words: readonly string[]) {
  return fed(program, input, (stdin) =>
    spawnSync(program, words, { ...limits, stdio: [stdin, 'pipe', 'pipe'] }),
  );
}
