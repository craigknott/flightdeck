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

function rangeExpr(min: number, max: number, id = 0): string {
  if (min === max) return String(min);
  const mid = Math.floor((min + max) / 2);
  return `(process.env.V${id} ? ${rangeExpr(min, mid, id * 2 + 1)} : ${rangeExpr(mid + 1, max, id * 2 + 2)})`;
}

function chainedDefaultCode(depth: number): string {
  const params = ['m0: number = 1'];
  for (let i = 1; i <= depth; i += 1) {
    const prev = `m${i - 1}`;
    params.push(`m${i}: number = ${prev} + ${prev} + ${prev} + ${prev}`);
  }
  return `export function f(${params.join(', ')}) { return vi.waitFor(() => true, { timeout: m${depth} }); }`;
}

function chainedCyclicWriteCode(depth: number): string {
  const params = Array.from({ length: depth + 1 }, (_, i) => `m${i}: number`);
  const stmts = ['m0 = m0 + 1;'];
  for (let i = 1; i <= depth; i += 1) {
    const prev = `m${i - 1}`;
    stmts.push(`m${i} = ${prev} + ${prev} + ${prev} + ${prev};`);
  }
  return `export function f(${params.join(', ')}) { ${stmts.join(' ')} return vi.waitFor(() => true, { timeout: m${depth} }); }`;
}

function chainedSccWriteCode(depth: number): string {
  const params = Array.from({ length: depth + 1 }, (_, i) => `m${i}: number`);
  const stmts: string[] = [];
  for (let i = 0; i < depth; i += 1) {
    const next = `m${i + 1}`;
    stmts.push(`m${i} = ${next} + ${next} + ${next} + ${next};`);
  }
  stmts.push(`m${depth} = m0 + 1;`);
  return `export function f(${params.join(', ')}) { ${stmts.join(' ')} return vi.waitFor(() => true, { timeout: m0 }); }`;
}

function chainedEnvSccWriteCode(depth: number): string {
  const params = ['flag: boolean', ...Array.from({ length: depth + 1 }, (_, i) => `m${i}: number`)];
  const stmts = ['const prior = m0;', 'm0 = prior || m1;'];
  for (let i = 1; i < depth; i += 1) {
    const next = `m${i + 1}`;
    stmts.push(`m${i} = ${next} + ${next} + ${next} + ${next};`);
  }
  stmts.push(`m${depth} = m0 + 1;`);
  stmts.push('const k = flag ? 1 : 2;');
  return `export function f(${params.join(', ')}) { ${stmts.join(' ')} return vi.waitFor(() => true, { timeout: k + (prior + k) }); }`;
}

function chainedConstInsideCyclicWriteCode(depth: number): string {
  const decls = ['const c0 = m0;'];
  for (let i = 1; i <= depth; i += 1) {
    const prev = `c${i - 1}`;
    decls.push(`const c${i} = ${prev} + ${prev} + ${prev} + ${prev};`);
  }
  return `export function f(m0: number) { ${decls.join(' ')} m0 = c${depth}; return vi.waitFor(() => true, { timeout: (m0 + (m0 % 0)) ? 0 : 5_000 }); }`;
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

describe('the lint rule for host process control', () => {
  it.each([
    ['process.exit', 'process.exit(1);'],
    ['computed process.exit', "process['exit'](1);"],
    ['optional process.exit', 'process.exit?.(1);'],
    ['globalThis.process.exit', 'globalThis.process.exit(1);'],
    ['process.abort', 'process.abort();'],
    ['process.exitCode assignment', 'process.exitCode = 1;'],
    ['process.on', "process.on('SIGTERM', () => undefined);"],
    ['process.once', "process.once('uncaughtException', () => undefined);"],
    ['process.addListener', "process.addListener('SIGINT', () => undefined);"],
    ['process.prependListener', "process.prependListener('unhandledRejection', () => undefined);"],
    ['process.prependOnceListener', "process.prependOnceListener('exit', () => undefined);"],
    [
      'process.setUncaughtExceptionCaptureCallback',
      'process.setUncaughtExceptionCaptureCallback(() => undefined);',
    ],
    ['named import exit', "import { exit } from 'node:process'; export const x = exit;"],
    ['named default import process exit', "import { default as p } from 'node:process'; p.exit(1);"],
    [
      'default import process handler',
      "import proc from 'node:process'; proc.on('SIGTERM', () => undefined);",
    ],
    ['destructured process exit', 'const { exit } = process; export const x = exit;'],
    ['quoted destructured process exit', 'const { "exit": quit } = process; export const x = quit;'],
    ['destructured globalThis process alias', 'const { process: p } = globalThis; p.exit(1);'],
    ['nested globalThis process exit', 'const { process: { exit } } = globalThis; export const x = exit;'],
    ['array destructured exitCode assignment', '[process.exitCode] = [1];'],
    ['object destructured exitCode assignment', '({ a: process.exitCode } = { a: 1 });'],
    ['for-of exitCode assignment', 'for (process.exitCode of [1]) { void 0; }'],
    [
      'forward-referenced process alias',
      'export function stop() { p.exit(1); } const { process: p } = globalThis;',
    ],
    [
      'forward-referenced destructured process alias',
      'export function stop() { const { exit } = p; return exit; } const { process: p } = globalThis;',
    ],
    [
      'reassigned to process before call',
      'let p: { exit(code?: number): void } = { exit() {} }; if (Object.keys({}).length === 0) { void p; } p = process; p.exit(1);',
    ],
    [
      'conditionally overwritten process alias',
      'let p: { exit(code?: number): void } = process; if (Object.keys({}).length > 0) { p = { exit() {} }; } p.exit(1);',
    ],
    [
      'closure reading process alias overwritten later',
      'let p: { exit(code?: number): void } = process; function stop() { p.exit(1); } stop(); p = { exit() {} }; void p;',
    ],
    [
      'nullish assignment on process alias',
      'let p: { exit(code?: number): void } = process; p ??= { exit() {} }; p.exit(1);',
    ],
    [
      'conditional self-referential process overwrite',
      'let p: { exit(code?: number): void } = process; p = Object.keys({}).length > 0 ? p : { exit() {} }; p.exit(1);',
    ],
    [
      'indirect conditional self-referential process overwrite',
      'let p: { exit(code?: number): void } = process; const q = p; p = Object.keys({}).length > 0 ? q : { exit() {} }; p.exit(1);',
    ],
    [
      'comma expression assigning process before call',
      'let p: { exit(code?: number): void } = { exit() {} }; void p; (p = process, p.exit(1));',
    ],
    [
      'loop reassigning process after call',
      'let p: { exit(code?: number): void } = process; void p; p = { exit() {} }; for (let i = 0; i < 2; i += 1) { p.exit(1); p = process; }',
    ],
    [
      'chained comma process assignment',
      'let p: { exit(code?: number): void } = process; let q: typeof p; void q; (p = q = process, p.exit(1));',
    ],
    [
      'chained loop process assignment',
      'let p: { exit(code?: number): void } = { exit() {} }; let q: typeof p; void p; void q; for (let i = 0; i < 2; i += 1) { p = q = process; p.exit(1); }',
    ],
    [
      'fake overwrite followed by nullish process assignment',
      'let p: { exit(code?: number): void } = process; void p; p = { exit() {} }; p ??= process; p.exit(1);',
    ],
    [
      'fake overwrite followed by for-of process assignment',
      'let p: { exit(code?: number): void } = process; void p; p = { exit() {} }; for (p of [process]) { p.exit(1); }',
    ],
    [
      'fake overwrite followed by array destructured process assignment',
      'let p: { exit(code?: number): void } = process; void p; p = { exit() {} }; [p] = [process]; p.exit(1);',
    ],
    ['aliased process exit', 'const p = process; p.exit(1);'],
  ])('refuses %s outside cli.ts', async (_name, code) => {
    expect(await rulesFor(code, 'packages/host/src/host.ts')).toContain('local/no-host-process-control');
    expect(await rulesFor(code, 'packages/host/src/sockets.ts')).toContain('local/no-host-process-control');
    expect(await rulesFor(code, 'packages/host/src/isolation.ts')).toContain('local/no-host-process-control');
  });

  it('accepts process control in cli.ts and home-ctl.ts', async () => {
    const code = [
      "process.on('SIGTERM', () => undefined);",
      'process.exitCode = 1;',
      'process.exit(1);',
      '',
    ].join('\n');
    expect(await rulesFor(code, 'packages/host/src/cli.ts')).toEqual([]);
    expect(await rulesFor(code, 'packages/host/src/home-ctl.ts')).toEqual([]);
  });

  it('accepts permitted process reads and shadowed parameters outside cli.ts', async () => {
    const code = [
      'export const uid = process.getuid?.();',
      'export const path = process.env.PATH;',
      'export const bin = process.execPath;',
      "export function killChild(pid: number) { process.kill(pid, 'SIGKILL'); }",
      'export const { exitCode } = process;',
      "import { exitCode as importedExitCode } from 'node:process'; export const code = importedExitCode;",
      'export function reassigned() { let p: { exit(): void } = process; void p; p = { exit() {} }; p.exit(); }',
      'export function loopOverwrite() { let p: { exit(): void } = process; void p; for (let i = 0; i < 2; i += 1) { p = { exit() {} }; p.exit(); } }',
      'export function commaOverwrite() { let p: { exit(): void } = process; void p; return (p = { exit() {} }, p.exit()); }',
      'export function fakeThenNullishAssign() { let p: { exit(): void } = process; void p; p = { exit() {} }; p ??= { exit() {} }; p.exit(); }',
      'export function chainedFakeOverwrite() { let p: { exit(): void } = process; let q: typeof p = process; void p; void q; q = p = { exit() {} }; void q; p.exit(); }',
      'export function run(process: { exit(): void }) { process.exit(); }',
      '',
    ].join('\n');
    expect(await rulesFor(code, 'packages/host/src/host.ts')).toEqual([]);
  });

  it('keeps the sockets.ts no-restricted-syntax guard active in host.ts', async () => {
    const code = 'export function close(socket: { destroy(): void }) { socket.destroy(); }\n';
    expect(await rulesFor(code, 'packages/host/src/host.ts')).toContain('no-restricted-syntax');
  });
});

describe('the lint rule for waitForTimeout in e2e tests', () => {
  it.each([
    [
      'direct call',
      'export async function run(page: { waitForTimeout(ms: number): Promise<void> }) { await page.waitForTimeout(100); }',
    ],
    [
      'computed call',
      "export async function run(page: { waitForTimeout(ms: number): Promise<void> }) { await page['waitForTimeout'](100); }",
    ],
    [
      'optional call',
      'export async function run(page?: { waitForTimeout?(ms: number): Promise<void> }) { await page?.waitForTimeout?.(100); }',
    ],
    [
      'destructuring',
      'export function run(page: { waitForTimeout(ms: number): Promise<void> }) { const { waitForTimeout } = page; return waitForTimeout; }',
    ],
    [
      'quoted destructuring',
      'export function run(page: { waitForTimeout(ms: number): Promise<void> }) { const { "waitForTimeout": sleep } = page; return sleep; }',
    ],
  ])('refuses %s in e2e files', async (_name, code) => {
    expect(await rulesFor(code, 'e2e/planted.spec.ts')).toContain('local/no-wait-for-timeout');
  });

  it('accepts observable locator waits in e2e files', async () => {
    const code =
      "export async function run(page: { getByText(t: string): { waitFor(): Promise<void> } }) { await page.getByText('ok').waitFor(); }\n";
    expect(await rulesFor(code, 'e2e/planted.spec.ts')).toEqual([]);
  });
});

describe('the lint rule for explicit vi.waitFor timeouts', () => {
  it.each([
    ['omitted options', 'await vi.waitFor(() => true);'],
    ['missing timeout key', 'await vi.waitFor(() => true, { interval: 25 });'],
    ['undefined timeout', 'await vi.waitFor(() => true, { timeout: undefined });'],
    ['zero timeout', 'await vi.waitFor(() => true, { timeout: 0 });'],
    ['negative timeout', 'await vi.waitFor(() => true, { timeout: -1 });'],
    ['NaN timeout', 'await vi.waitFor(() => true, { timeout: NaN });'],
    ['Number.NaN timeout', 'await vi.waitFor(() => true, { timeout: Number.NaN });'],
    ['Infinity timeout', 'await vi.waitFor(() => true, { timeout: Infinity });'],
    [
      'Number.POSITIVE_INFINITY timeout',
      'await vi.waitFor(() => true, { timeout: Number.POSITIVE_INFINITY });',
    ],
    [
      'Number.MIN_SAFE_INTEGER timeout',
      'await vi.waitFor(() => true, { timeout: Number.MIN_SAFE_INTEGER });',
    ],
    ['zero divided by zero timeout', 'await vi.waitFor(() => true, { timeout: 0 / 0 });'],
    ['const zero timeout', 'const timeout = 0; await vi.waitFor(() => true, { timeout });'],
    [
      'const conditional undefined timeout',
      'const timeout = process.env.CI ? 5_000 : undefined; await vi.waitFor(() => true, { timeout });',
    ],
    ['bigint division by zero timeout', 'await vi.waitFor(() => true, { timeout: 1n / 0n });'],
    ['unary plus bigint timeout', 'await vi.waitFor(() => true, { timeout: +1n });'],
    ['huge bigint exponent timeout', 'await vi.waitFor(() => true, { timeout: 2n ** 1_000_000_000n });'],
    [
      'trailing spread after timeout',
      'const opts = {}; await vi.waitFor(() => true, { timeout: 5_000, ...opts });',
    ],
    ['numeric zero', 'await vi.waitFor(() => true, 0);'],
    ['numeric negative', 'await vi.waitFor(() => true, -5);'],
    ['opaque options variable', 'const opts = { timeout: 5_000 }; await vi.waitFor(() => true, opts);'],
    ['computed waitFor', "await vi['waitFor'](() => true);"],
    ['destructured waitFor', 'const { waitFor } = vi; await waitFor(() => true);'],
    ['quoted destructured waitFor', 'const { "waitFor": wait } = vi; await wait(() => true);'],
    ['aliased vi import', "import { vi as v } from 'vitest'; await v.waitFor(() => true);"],
    [
      'destructured vitest namespace vi',
      "import * as vitest from 'vitest'; const { vi } = vitest; await vi.waitFor(() => true);",
    ],
    [
      'nested destructured vitest namespace waitFor',
      "import * as vitest from 'vitest'; const { vi: { waitFor } } = vitest; await waitFor(() => true);",
    ],
    ['chained waitFor member alias', 'const w1 = vi.waitFor; const w2 = w1; await w2(() => true);'],
    [
      'chained destructured waitFor alias',
      'const { waitFor: w1 } = vi; const w2 = w1; await w2(() => true);',
    ],
    [
      'forward-referenced chained waitFor alias',
      'export function run() { return w2(() => true); } const w2 = w1; const { waitFor: w1 } = vi;',
    ],
    [
      'logical-or assignment on waitFor alias',
      'let w: (cb: () => boolean) => Promise<boolean> = vi.waitFor as unknown as (cb: () => boolean) => Promise<boolean>; w ||= async (cb) => cb(); await w(() => true);',
    ],
    [
      'conditional self-referential waitFor overwrite',
      'let w: (cb: () => boolean) => Promise<boolean> = vi.waitFor as unknown as (cb: () => boolean) => Promise<boolean>; w = Object.keys({}).length > 0 ? w : async (cb) => cb(); await w(() => true);',
    ],
    ['NaN nullish coalescing timeout', 'await vi.waitFor(() => true, { timeout: Number.NaN ?? 5_000 });'],
    [
      'negative logical-or timeout',
      'await vi.waitFor(() => true, { timeout: Number.MIN_SAFE_INTEGER || 5_000 });',
    ],
    [
      'const zero logical-and timeout',
      'const base = 0; await vi.waitFor(() => true, { timeout: base && 5_000 });',
    ],
    ['dynamic logical-and timeout', 'await vi.waitFor(() => true, { timeout: process.env.CI && 5_000 });'],
    [
      'circular binary const timeout',
      'const a: number = b + 1; const b: number = a + 1; await vi.waitFor(() => true, { timeout: a });',
    ],
    [
      'circular nullish const timeout',
      'const a: number = b ?? 5_000; const b: number = a ?? 5_000; await vi.waitFor(() => true, { timeout: a });',
    ],
    [
      'chained comma waitFor assignment',
      'let w: (cb: () => boolean) => Promise<boolean> = vi.waitFor as unknown as (cb: () => boolean) => Promise<boolean>; let u: typeof w; void u; (w = u = vi.waitFor as unknown as typeof w, await w(() => true));',
    ],
    [
      'chained loop waitFor assignment',
      'let w: (cb: () => boolean) => Promise<boolean> = async (cb) => cb(); let u: typeof w; void w; void u; for (let i = 0; i < 2; i += 1) { w = u = vi.waitFor as unknown as typeof w; await w(() => true); }',
    ],
    [
      'nested nullish then logical-or negative timeout',
      'export function nestedBad(ms?: number) { return vi.waitFor(() => true, { timeout: (ms ?? -1) || 5_000 }); }',
    ],
    [
      'nested logical-or then nullish negative timeout',
      'export function nestedOrNullishBad(ms?: number) { return vi.waitFor(() => true, { timeout: (ms || -1) ?? 5_000 }); }',
    ],
    [
      'conditional zero left operand in logical-and timeout',
      'const base = process.env.CI ? 5_000 : 0; await vi.waitFor(() => true, { timeout: base && 5_000 });',
    ],
    [
      'fake overwrite followed by for-of waitFor assignment',
      'let w: (cb: () => boolean) => Promise<boolean> = vi.waitFor as unknown as (cb: () => boolean) => Promise<boolean>; void w; w = async (cb) => cb(); for (w of [vi.waitFor as unknown as typeof w]) { await w(() => true); }',
    ],
    [
      'fake overwrite followed by array destructured waitFor assignment',
      'let w: (cb: () => boolean) => Promise<boolean> = vi.waitFor as unknown as (cb: () => boolean) => Promise<boolean>; void w; w = async (cb) => cb(); [w] = [vi.waitFor as unknown as typeof w]; await w(() => true);',
    ],
    [
      'nullish then logical-or negative timeout',
      'export function nullishThenOrNeg(ms?: number) { return vi.waitFor(() => true, { timeout: (ms ?? 5_000) || -1 }); }',
    ],
    [
      'nullish then logical-and timeout',
      'export function nullishThenAnd(ms?: number) { return vi.waitFor(() => true, { timeout: (ms ?? 5_000) && 10_000 }); }',
    ],
    [
      'negated conditional zero in logical-and timeout',
      'const base = process.env.CI ? 5_000 : 0; await vi.waitFor(() => true, { timeout: -base && 5_000 });',
    ],
    [
      'negated parameter in logical-and timeout',
      'export function negatedParamAnd(ms: number) { return vi.waitFor(() => true, { timeout: -ms && 5_000 }); }',
    ],
    [
      'unary plus string coercion disabled timeout',
      "const raw = process.env.CI ? '0' : '5000'; const disabled = !+raw; const timeout = (disabled && -1) || 5_000; await vi.waitFor(() => true, { timeout });",
    ],
    [
      'unary minus string coercion disabled timeout',
      "const raw = process.env.CI ? '0' : '5000'; const disabled = !-raw; const timeout = (disabled && -1) || 5_000; await vi.waitFor(() => true, { timeout });",
    ],
    [
      'unary plus string coercion in logical-and timeout',
      "const raw = process.env.CI ? '0' : '5000'; await vi.waitFor(() => true, { timeout: +raw && 5_000 });",
    ],
    [
      '17-value overflow multiplied by zero timeout',
      `const x = ${rangeExpr(1, 17)}; await vi.waitFor(() => true, { timeout: x * 0 });`,
    ],
    [
      '65-value overflow multiplied by zero timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x * 0 });`,
    ],
    [
      '65-value interval negative subtraction timeout',
      `const a = ${rangeExpr(1, 65)}; const b = ${rangeExpr(100, 164)}; await vi.waitFor(() => true, { timeout: (a + 0) - (b + 0) });`,
    ],
    [
      '5x4 negative subtraction timeout',
      `const a = ${rangeExpr(1, 5)}; const b = ${rangeExpr(10, 13)}; await vi.waitFor(() => true, { timeout: a - b });`,
    ],
    [
      'signed zero reciprocal comparison timeout',
      'const x = process.env.CI ? -0 : 1; await vi.waitFor(() => true, { timeout: +(1 / x > 0) && 5_000 });',
    ],
    [
      'signed zero versus plus zero reciprocal comparison timeout',
      'const x = process.env.CI ? -0 : 0; await vi.waitFor(() => true, { timeout: +(1 / x > 0) && 5_000 });',
    ],
    [
      'correlated zero difference timeout',
      'const x = process.env.CI ? 10_000 : 5_000; await vi.waitFor(() => true, { timeout: x - x });',
    ],
    [
      '64-value signed zero interval multiplication timeout',
      `const x = ${rangeExpr(1, 64)}; await vi.waitFor(() => true, { timeout: +(1 / (x * -0) > 0) && 5_000 });`,
    ],
    [
      '65-value signed zero interval multiplication timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: +(1 / (x * -0) > 0) && 5_000 });`,
    ],
    [
      '64-value division by negative one timeout',
      `const x = ${rangeExpr(1, 64)}; await vi.waitFor(() => true, { timeout: x / -1 });`,
    ],
    [
      '65-value division by negative one timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x / -1 });`,
    ],
    [
      '64-value remainder by one timeout',
      `const x = ${rangeExpr(1, 64)}; await vi.waitFor(() => true, { timeout: x % 1 });`,
    ],
    [
      '65-value remainder by one timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x % 1 });`,
    ],
    [
      '64-value addition with Infinity timeout',
      `const x = ${rangeExpr(1, 64)}; await vi.waitFor(() => true, { timeout: x + Infinity });`,
    ],
    [
      '65-value addition with Infinity timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x + Infinity });`,
    ],
    [
      '64-value overflowed multiplication addition timeout',
      `const x = ${rangeExpr(1, 64)}; await vi.waitFor(() => true, { timeout: (x * 1e308) + 1 });`,
    ],
    [
      '65-value overflowed multiplication addition timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: (x * 1e308) + 1 });`,
    ],
    [
      '64-value overflowed multiplication plus dynamic operand timeout',
      `export function f(ms: number) { const x = ${rangeExpr(2, 65)}; return vi.waitFor(() => true, { timeout: (x * 1e308) + ms }); }`,
    ],
    [
      '65-value overflowed multiplication plus dynamic operand timeout',
      `export function f(ms: number) { const x = ${rangeExpr(2, 66)}; return vi.waitFor(() => true, { timeout: (x * 1e308) + ms }); }`,
    ],
    [
      '64-value partially overflowed multiplication plus dynamic operand timeout',
      `export function f(ms: number) { const x = ${rangeExpr(1, 64)}; return vi.waitFor(() => true, { timeout: (x * 1e308) + ms }); }`,
    ],
    [
      '65-value partially overflowed multiplication plus dynamic operand timeout',
      `export function f(ms: number) { const x = ${rangeExpr(1, 65)}; return vi.waitFor(() => true, { timeout: (x * 1e308) + ms }); }`,
    ],
    [
      'dynamic remainder by zero addition timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: ms + (ms % 0) }); }',
    ],
    [
      'dynamic division by zero addition timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: ms + (ms / 0) }); }',
    ],
    [
      'conditional unary plus env fallback zero timeout',
      'await vi.waitFor(() => true, { timeout: +(process.env.TEST_TIMEOUT || 5_000) ? 5_000 : 0 });',
    ],
    [
      'unary plus env fallback logical-and timeout',
      'await vi.waitFor(() => true, { timeout: +(process.env.TEST_TIMEOUT || 5_000) && 5_000 });',
    ],
    [
      'conditional zero bigint timeout',
      'const x = 0n; await vi.waitFor(() => true, { timeout: x ? 5_000 : 0 });',
    ],
    [
      'zero bigint logical-and timeout',
      'const x = 0n; await vi.waitFor(() => true, { timeout: x && 5_000 });',
    ],
    [
      'string concatenation with remainder by zero fallback coerced with unary plus',
      'export function f(raw: string, ms: number) { return vi.waitFor(() => true, { timeout: +((raw + (ms % 0)) || 5_000) }); }',
    ],
    [
      'conditional string concatenation with remainder by zero timeout',
      'export function f(raw: string, ms: number) { return vi.waitFor(() => true, { timeout: (raw + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'conditional remainder by zero truthy branch zero timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: (ms % 0) ? 5_000 : 0 }); }',
    ],
    [
      'type-asserted union addition with remainder by zero conditional timeout',
      'export function f(raw: number | string, ms: number) { return vi.waitFor(() => true, { timeout: ((raw as number) + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'optional number logical-and remainder by zero nullish fallback conditional timeout',
      'export function f(x?: number) { return vi.waitFor(() => true, { timeout: ((x && (x % 0)) ?? 5_000) ? 0 : 5_000 }); }',
    ],
    [
      'conditional string or undefined nullish fallback with remainder by zero coerced timeout',
      'export function f(raw: string, ms: number, enabled: boolean) { return vi.waitFor(() => true, { timeout: +((((enabled ? raw : undefined) ?? 1_000) + (ms % 0)) || 5_000) }); }',
    ],
    [
      'type-asserted member receiver nullish fallback with remainder by zero conditional timeout',
      'export function f(raw: { ms: number | string | null }, ms: number) { return vi.waitFor(() => true, { timeout: (((raw as { ms: number | null }).ms ?? 1_000) + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'reassigned parameter via IIFE type assertion with remainder by zero conditional timeout',
      'export function f(raw: number | string, y: number, x?: number) { y = (() => raw as number)(); return vi.waitFor(() => true, { timeout: (x && (y + (y % 0))) ? 0 : 5_000 }); }',
    ],
    [
      'parameter default via IIFE type assertion with remainder by zero conditional timeout',
      'export function f(raw: number | string, y: number = (() => raw as number)(), x?: number) { return vi.waitFor(() => true, { timeout: (x && (y + (y % 0))) ? 0 : 5_000 }); }',
    ],
    [
      'numeric then cast reassigned parameter addition with remainder by zero conditional timeout',
      'export function f(raw: number | string, ms: number) { ms = 1_000; ms = raw as number; return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'mutual cyclic parameter writes with cast write',
      'export function f(raw: number | string, a: number, b: number) { a = b + 1; b = a + 1; b = raw as number; return vi.waitFor(() => true, { timeout: (a + (a % 0)) ? 0 : 5_000 }); }',
    ],
  ])('refuses %s in test and spec files', async (_name, code) => {
    expect(await rulesFor(code, 'packages/host/test/planted.test.ts')).toContain(
      'local/require-waitfor-timeout',
    );
    expect(await rulesFor(code, 'e2e/planted.spec.ts')).toContain('local/require-waitfor-timeout');
  });

  it('accepts explicit positive timeouts and shadowed vi objects', async () => {
    const code = [
      "import { vi } from 'vitest';",
      'const opts = {};',
      'const timeout = 5_000;',
      'await vi.waitFor(() => true, { timeout: 5_000 });',
      'await vi.waitFor(() => true, { "timeout": 500 });',
      'await vi.waitFor(() => true, { ...opts, timeout: 5_000 });',
      'await vi.waitFor(() => true, { timeout, interval: 25 });',
      'let mutableTimeout = 0; if (Object.keys(opts).length === 0) mutableTimeout = 5_000; await vi.waitFor(() => true, { timeout: mutableTimeout });',
      'const ciTimeout = process.env.CI ? 10_000 : 5_000; await vi.waitFor(() => true, { timeout: ciTimeout });',
      'const guaranteed = process.env.CI ? 5_000 : 10_000; await vi.waitFor(() => true, { timeout: guaranteed && 5_000 });',
      'export function nestedGood(ms?: number) { return vi.waitFor(() => true, { timeout: (ms ?? 0) || 5_000 }); }',
      'export function fakeWaitForThenNullish() { let w: (cb: () => void) => void = vi.waitFor as unknown as (cb: () => void) => void; void w; w = (cb) => cb(); w ??= (cb) => cb(); w(() => undefined); }',
      'export function waitWithFallback(ms?: number) { return vi.waitFor(() => true, { timeout: ms ?? 5_000 }); }',
      'export function reassignedWaitFor() { let w: (cb: () => void) => void = vi.waitFor as unknown as (cb: () => void) => void; void w; w = (cb) => cb(); w(() => undefined); }',
      'export function loopOverwriteWaitFor() { let w: (cb: () => void) => void = vi.waitFor as unknown as (cb: () => void) => void; void w; for (let i = 0; i < 2; i += 1) { w = (cb) => cb(); w(() => undefined); } }',
      'export function commaOverwriteWaitFor() { let w: (cb: () => void) => void = vi.waitFor as unknown as (cb: () => void) => void; void w; return (w = (cb) => cb(), w(() => undefined)); }',
      'export function wait(t: number) { return vi.waitFor(() => true, { timeout: t }); }',
      'await vi.waitFor(() => true, 5_000);',
      'export function run() { const vi = { waitFor: (cb: () => void) => cb() }; vi.waitFor(() => undefined); }',
      '',
    ].join('\n');
    expect(await rulesFor(code, 'packages/host/test/planted.test.ts')).toEqual([]);
  });

  it.each([
    [
      'positive nullish coalescing timeout',
      'const positive = 5_000; await vi.waitFor(() => true, { timeout: positive ?? 0 });',
    ],
    [
      'undefined nullish coalescing timeout',
      'await vi.waitFor(() => true, { timeout: undefined ?? 5_000 });',
    ],
    ['zero logical-or timeout', 'await vi.waitFor(() => true, { timeout: 0 || 5_000 });'],
    [
      'guaranteed positive unary plus string in logical-and timeout',
      "const raw = process.env.CI ? '5000' : '10000'; await vi.waitFor(() => true, { timeout: +raw && 5_000 });",
    ],
    [
      'guaranteed positive unary minus negative in logical-and timeout',
      'const neg = process.env.CI ? -5_000 : -10_000; await vi.waitFor(() => true, { timeout: -neg && 5_000 });',
    ],
    [
      'guaranteed positive unary plus string timeout',
      "const raw = process.env.CI ? '5000' : '10000'; await vi.waitFor(() => true, { timeout: +raw });",
    ],
    [
      'guaranteed positive unary minus negative timeout',
      'const neg = process.env.CI ? -5_000 : -10_000; await vi.waitFor(() => true, { timeout: -neg });',
    ],
    [
      'double nullish fallback timeout',
      'export function doubleNullishFallback(ms?: number) { return vi.waitFor(() => true, { timeout: (ms ?? 5_000) ?? 0 }); }',
    ],
    [
      'negated guaranteed positive in logical-and timeout',
      'const pos = process.env.CI ? 5_000 : 10_000; await vi.waitFor(() => true, { timeout: -pos && 5_000 });',
    ],
    [
      'correlated subtraction timeout',
      'const x = process.env.CI ? 10_000 : 5_000; await vi.waitFor(() => true, { timeout: x - x / 2 });',
    ],
    [
      'transitive correlated subtraction timeout',
      'const x = process.env.CI ? 10_000 : 5_000; const half = x / 2; await vi.waitFor(() => true, { timeout: x - half });',
    ],
    [
      '65-value positive overflow addition timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x + 0 });`,
    ],
    [
      '65-value positive interval addition timeout',
      `const a = ${rangeExpr(1, 65)}; const b = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: (a + 0) + (b + 0) });`,
    ],
    [
      '4-value derived binding post-order split timeout',
      `const x = ${rangeExpr(1, 4)}; const y = x / 2; await vi.waitFor(() => true, { timeout: (y + 1) - (x - y) });`,
    ],
    [
      '64-value derived binding post-order split timeout',
      `const x = ${rangeExpr(1, 64)}; const y = x / 2; await vi.waitFor(() => true, { timeout: (y + 1) - (x - y) });`,
    ],
    [
      '65-value positive interval division timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: x / 2 });`,
    ],
    [
      '65-value signed zero fallback timeout',
      `const x = ${rangeExpr(1, 65)}; await vi.waitFor(() => true, { timeout: (x * -0) || 5_000 });`,
    ],
    [
      'dynamic remainder by zero fallback timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: (ms % 0) || 5_000 }); }',
    ],
    [
      'correlated subtraction with four single-valued const deps',
      'const a = 1; const b = 2; const c = 3; const d = 4; const x = process.env.CI ? a + b : c + d; await vi.waitFor(() => true, { timeout: x - x / 2 });',
    ],
    [
      'derived binding subtraction with four single-valued const deps',
      'const a = 1; const b = 2; const c = 3; const d = 4; const x = process.env.CI ? a + b : c + d; const y = x / 2; await vi.waitFor(() => true, { timeout: (y + 1) - (x - y) });',
    ],
    [
      'dynamic addition with remainder by zero fallback timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) || 5_000 }); }',
    ],
    [
      'conditional remainder by zero falsy branch valid timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: (ms % 0) ? 0 : 5_000 }); }',
    ],
    [
      'conditional numeric addition with remainder by zero falsy branch valid timeout',
      'export function f(ms: number) { return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'conditional number or undefined nullish fallback with remainder by zero fallback timeout',
      'export function f(ms: number, enabled: boolean) { return vi.waitFor(() => true, { timeout: (((enabled ? ms : undefined) ?? 1_000) + (ms % 0)) || 5_000 }); }',
    ],
    [
      'optional number logical-and remainder by zero conditional falsy branch timeout',
      'export function f(x?: number) { return vi.waitFor(() => true, { timeout: (x && (x % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'defaulted numeric parameter addition with remainder by zero conditional falsy branch timeout',
      'export function f(ms: number = 1_000) { return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'numeric literal reassigned parameter addition with remainder by zero conditional timeout',
      'export function f(ms: number) { ms = 1_000; return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'self-incrementing numeric parameter addition with remainder by zero conditional timeout',
      'export function f(ms: number) { ms = ms + 1; return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    ['chained parameter defaults without exponential blowup', chainedDefaultCode(16)],
    ['chained cyclic parameter writes without exponential blowup', chainedCyclicWriteCode(16)],
    ['single-SCC cyclic parameter writes without exponential blowup', chainedSccWriteCode(16)],
    ['shared-const env SCC cyclic parameter writes without exponential blowup', chainedEnvSccWriteCode(16)],
    [
      'chained const inside cyclic parameter write without exponential blowup',
      chainedConstInsideCyclicWriteCode(16),
    ],
    [
      'const alias before parameter write with prior wait first',
      'export async function f(ms: number) { const prior = ms; ms = prior + 1; await vi.waitFor(() => true, { timeout: prior % 0 ? 0 : 5_000 }); await vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }',
    ],
    [
      'const alias before parameter write with parameter wait first',
      'export async function f(ms: number) { const prior = ms; ms = prior + 1; await vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); await vi.waitFor(() => true, { timeout: prior % 0 ? 0 : 5_000 }); }',
    ],
  ])('does not refuse %s', async (_name, code) => {
    expect(await rulesFor(code, 'packages/host/test/planted.test.ts')).not.toContain(
      'local/require-waitfor-timeout',
    );
  });

  it('rejects cast-receiver additions and allows strictly-falsy conditionals under type-aware lint', async () => {
    const typeAwareEslint = new ESLint({ cwd: root });
    const [refused] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport function f(raw: { ms: number | string | null }, ms: number) { return vi.waitFor(() => true, { timeout: (((raw as { ms: number | null }).ms ?? 1_000) + (ms % 0)) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(refused?.messages.map(({ ruleId }) => ruleId) ?? []).toContain('local/require-waitfor-timeout');

    const [refusedIife] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport function f(raw: number | string, y: number, x?: number) { y = (() => raw as number)(); return vi.waitFor(() => true, { timeout: (x && (y + (y % 0))) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(refusedIife?.messages.map(({ ruleId }) => ruleId) ?? []).toContain(
      'local/require-waitfor-timeout',
    );

    const [accepted] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport function f(x?: number) { return vi.waitFor(() => true, { timeout: (x && (x % 0)) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(accepted?.messages.map(({ ruleId }) => ruleId) ?? []).not.toContain(
      'local/require-waitfor-timeout',
    );

    const [acceptedDefault] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport function f(ms: number = 1_000) { return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(acceptedDefault?.messages.map(({ ruleId }) => ruleId) ?? []).not.toContain(
      'local/require-waitfor-timeout',
    );

    const [acceptedReassigned] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport function f(ms: number) { ms = 1_000; return vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(acceptedReassigned?.messages.map(({ ruleId }) => ruleId) ?? []).not.toContain(
      'local/require-waitfor-timeout',
    );

    const [acceptedOrder] = await typeAwareEslint.lintText(
      "import { vi } from 'vitest';\nexport async function f(ms: number) { const prior = ms; ms = prior + 1; await vi.waitFor(() => true, { timeout: prior % 0 ? 0 : 5_000 }); await vi.waitFor(() => true, { timeout: (ms + (ms % 0)) ? 0 : 5_000 }); }\n",
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(acceptedOrder?.messages.map(({ ruleId }) => ruleId) ?? []).not.toContain(
      'local/require-waitfor-timeout',
    );

    const [acceptedEnvScc] = await typeAwareEslint.lintText(
      `import { vi } from 'vitest';\n${chainedEnvSccWriteCode(16)}\n`,
      { filePath: 'packages/host/test/host.test.ts' },
    );
    expect(acceptedEnvScc?.messages.map(({ ruleId }) => ruleId) ?? []).not.toContain(
      'local/require-waitfor-timeout',
    );
  }, 15_000);
});
