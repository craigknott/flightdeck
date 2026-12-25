import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { root } from './pictures.ts';

const eslint = new ESLint({
  cwd: root,
  overrideConfig: [
    {
      files: ['**/*.ts'],
      ...tseslint.configs.disableTypeChecked,
      languageOptions: { parserOptions: { projectService: false, program: null } },
    },
  ],
});

async function rulesFor(code: string, filePath: string): Promise<(string | null)[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result?.messages.map(({ ruleId }) => ruleId) ?? [];
}

const planted: [string, string, string][] = [
  ['the clock of the machine', 'export const a = Date.now();', 'no-restricted-properties'],
  ['a date without a value', 'export const a = new Date();', 'no-restricted-syntax'],
  ['chance', 'export const a = Math.random();', 'no-restricted-properties'],
  ['a direct request', "export const a = fetch('https://example.com');", 'no-restricted-globals'],
  ['a timer', 'setInterval(() => undefined, 1000);', 'no-restricted-globals'],
  ['another plugin', "export * from '../clock/index.ts';", 'no-restricted-imports'],
  ['the engine', "export * from '@flightdeck/engine';", 'no-restricted-imports'],
  ['a comment', 'export const a = 1; // one', 'local/no-comments'],
];

describe('the lint rules for plugins', () => {
  it.each(planted)('refuse %s', async (_name, code, rule) => {
    expect(await rulesFor(code, 'plugins/planted/index.ts')).toContain(rule);
  });

  it('accept the same in tests, apart from comments', async () => {
    for (const [name, code, rule] of planted) {
      const rules = await rulesFor(code, 'plugins/planted/index.test.ts');
      if (name === 'a comment') expect(rules).toContain(rule);
      else expect(rules).not.toContain(rule);
    }
  });

  it('accept a sound plugin', async () => {
    const code = "import { ink } from '@flightdeck/sdk';\nexport const a = new Date(ink.white[0]);\n";
    expect(await rulesFor(code, 'plugins/planted/index.ts')).toEqual([]);
  });
});
