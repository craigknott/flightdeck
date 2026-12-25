import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pluginFolder, root } from './pictures.ts';

const names = process.argv.slice(2);
const unknown = names.filter((name) => !existsSync(join(pluginFolder, name, 'index.ts')));
if (names.length === 0 || unknown.length > 0) {
  console.error(
    unknown.length > 0
      ? `There is no plugin named ${unknown.join(', ')}.`
      : 'Use: node scripts/check.ts <plugin> [plugin...]',
  );
  process.exit(1);
}

const folders = names.map((name) => `plugins/${name}`);
const mine = (line: string) => folders.some((folder) => line.startsWith(`${folder}/`));

interface Step {
  readonly name: string;
  readonly command: readonly string[];
  readonly judge?: (output: string, failed: boolean) => { failed: boolean; output: string };
}

const tool = (path: string) => join('node_modules', path);

const steps: readonly Step[] = [
  { name: 'format', command: [tool('prettier/bin/prettier.cjs'), '--check', ...folders] },
  {
    name: 'types',
    command: [
      tool('typescript/bin/tsc'),
      '-p',
      'tsconfig.json',
      '--incremental',
      'false',
      '--tsBuildInfoFile',
      'null',
    ],
    judge: (output) => {
      const lines = output.split('\n').filter(mine);
      return { failed: lines.length > 0, output: lines.join('\n') };
    },
  },
  { name: 'lint', command: [tool('eslint/bin/eslint.js'), ...folders] },
  {
    name: 'tests',
    command: [
      tool('vitest/vitest.mjs'),
      'run',
      'plugins/contract.test.ts',
      ...folders.map((folder) => `${folder}/`),
    ],
  },
  { name: 'pictures', command: ['scripts/sheet.ts', ...names] },
];

let broken = 0;
for (const { name, command, judge } of steps) {
  const { status, stdout, stderr } = spawnSync(process.execPath, command, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PLUGINS: names.join(','), NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 300_000,
  });
  const text = `${stdout}${stderr}`.trim();
  const result = judge ? judge(text, status !== 0) : { failed: status !== 0, output: text };
  if (result.failed) broken += 1;
  console.log(`${result.failed ? 'FAILED' : 'ok    '} ${name}`);
  if (result.failed || name === 'pictures') console.log(result.output);
}
process.exit(broken === 0 ? 0 : 1);
