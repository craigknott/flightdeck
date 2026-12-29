import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import { root } from './pictures.ts';

const eslint = new ESLint({
  cwd: root,
  overrideConfig: [
    {
      files: ['**/*.ts', '**/*.tsx'],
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

describe('the lint rule for dashboard wall setters', () => {
  it.each([
    ['setWalls', 'setWalls([]);'],
    ['setPairByNumber', 'setPairByNumber(false);'],
    ['setWaitingWalls', 'setWaitingWalls({ total: 0, numbered: 0 });'],
    ['setWallsStart', 'setWallsStart(null);'],
  ])('refuses %s outside applyWallsList and clearSessionState', async (_setter, call) => {
    const code = `export function refreshWalls(setWalls: (v: unknown) => void, setPairByNumber: (v: unknown) => void, setWaitingWalls: (v: unknown) => void, setWallsStart: (v: unknown) => void) { ${call} }\n`;
    expect(await rulesFor(code, 'packages/dashboard/src/App.tsx')).toContain('no-restricted-syntax');
  });

  it('accepts wall setters inside applyWallsList and clearSessionState', async () => {
    const code = [
      'export function App(setWalls: (v: unknown) => void, setPairByNumber: (v: unknown) => void, setWaitingWalls: (v: unknown) => void, setWallsStart: (v: unknown) => void) {',
      '  const applyWallsList = () => { setWallsStart(1); setWalls([]); setPairByNumber(true); setWaitingWalls({ total: 0, numbered: 0 }); };',
      '  const clearSessionState = () => { setWallsStart(null); setWalls([]); setPairByNumber(false); setWaitingWalls({ total: 0, numbered: 0 }); };',
      '  return [applyWallsList, clearSessionState];',
      '}',
      '',
    ].join('\n');
    expect(await rulesFor(code, 'packages/dashboard/src/App.tsx')).toEqual([]);
    expect(await rulesFor(code, 'packages/dashboard/src/views/WallsView.tsx')).toContain(
      'no-restricted-syntax',
    );
  });
});
