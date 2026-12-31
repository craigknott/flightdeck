import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { auditPlugin } from '@flightdeck/engine/audit';
import { hostPlugin } from '@flightdeck/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { loadPlugins } from '../packages/engine/src/loader.ts';
import { write } from '../packages/engine/test/plugin-files.ts';
import { run as runHostCli } from '../packages/host/src/cli.ts';
import { root } from './pictures.ts';

const guide = readFileSync(join(root, 'docs/plugins.md'), 'utf8');
const installGuide = readFileSync(join(root, 'docs/install.md'), 'utf8');
const hostGuide = readFileSync(join(root, 'docs/host.md'), 'utf8');
const hostedGuide = readFileSync(join(root, 'docs/hosted.md'), 'utf8');
const agentsGuide = readFileSync(join(root, 'AGENTS.md'), 'utf8');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const setupPage = readFileSync(join(root, 'firmware/wall/src/page.html'), 'utf8');
const wallMain = readFileSync(join(root, 'firmware/wall/src/main.cpp'), 'utf8');
const hostCli = readFileSync(join(root, 'packages/host/src/cli.ts'), 'utf8');
const serverCli = readFileSync(join(root, 'packages/server/src/cli.ts'), 'utf8');
const healthcheck = readFileSync(join(root, 'scripts/healthcheck.ts'), 'utf8');
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
const example = /```ts\n(import \{ definePlugin.*?)```/s.exec(guide)?.[1] ?? '';
const folder = mkdtempSync(join(tmpdir(), 'flightdeck-docs-'));

afterAll(() => rmSync(folder, { recursive: true }));

function sectionOf(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  if (start < 0) return '';
  const body = markdown.slice(start + heading.length);
  const nextHeading = /^#{1,3} /m.exec(body);
  return nextHeading ? body.slice(0, nextHeading.index) : body;
}

function checkboxesBySection(html: string): Map<string, Set<string>> {
  const sections = new Map<string, Set<string>>();
  for (const match of html.matchAll(/<details[^>]*><summary>([^<]+)<\/summary>([\s\S]*?)<\/details>/g)) {
    const summary = match[1]?.trim() ?? '';
    const inner = match[2] ?? '';
    const boxes = new Set<string>();
    for (const box of inner.matchAll(/<label[^>]*><input type="checkbox"[^>]*>([^<]+)<\/label>/g)) {
      const label = box[1]?.trim();
      if (label) boxes.add(label);
    }
    sections.set(summary, boxes);
  }
  return sections;
}

function stripCodeFences(markdown: string): string {
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (fence === undefined) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open?.[1]) {
        fence = open[1];
        continue;
      }
      kept.push(line);
      continue;
    }
    const marker = fence[0] ?? '`';
    const close = new RegExp(`^ {0,3}${marker}{${fence.length},}\\s*$`);
    if (close.test(line)) {
      fence = undefined;
    }
  }
  return kept.join('\n');
}

function headingAnchors(markdown: string): Set<string> {
  const counts = new Map<string, number>();
  const anchors = new Set<string>();
  const plain = stripCodeFences(markdown);
  for (const match of plain.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const raw = match[1] ?? '';
    const cleaned = raw
      .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replaceAll(/<[^>]+>/g, '')
      .replaceAll(/[`*_~]/g, '')
      .trim()
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
      .replaceAll(' ', '-');
    if (cleaned.length === 0) continue;
    const seen = counts.get(cleaned) ?? 0;
    counts.set(cleaned, seen + 1);
    anchors.add(seen === 0 ? cleaned : `${cleaned}-${seen}`);
  }
  return anchors;
}

function relativeLinks(markdown: string): string[] {
  const plain = stripCodeFences(markdown);
  const targets: string[] = [];
  for (const match of plain.matchAll(/!?\[(?:[^[\]]|\[[^\]]*\])*\]\(([^)]+)\)/g)) {
    const inner = (match[1] ?? '').trim();
    const unwrapped =
      inner.startsWith('<') && inner.endsWith('>')
        ? inner.slice(1, -1).trim()
        : (inner.split(/\s+/)[0] ?? '');
    if (unwrapped.length > 0) targets.push(unwrapped);
  }
  for (const match of plain.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const target = (match[1] ?? '').trim();
    if (target.length > 0) targets.push(target);
  }
  return targets.filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('//'));
}

interface MarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.slice(trimmed.startsWith('|') ? 1 : 0, trimmed.endsWith('|') ? -1 : undefined);
  return inner.split('|').map((cell) => cell.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function markdownTables(markdown: string): MarkdownTable[] {
  const lines = stripCodeFences(markdown).split(/\r?\n/);
  const tables: MarkdownTable[] = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const headerLine = lines[index] ?? '';
    const separatorLine = lines[index + 1] ?? '';
    if (!headerLine.trim().startsWith('|') || !separatorLine.trim().startsWith('|')) continue;
    const headers = splitTableRow(headerLine);
    const separator = splitTableRow(separatorLine);
    if (headers.length !== separator.length || !isSeparatorRow(separator)) continue;
    const rows: string[][] = [];
    index += 2;
    while (index < lines.length && (lines[index] ?? '').trim().startsWith('|')) {
      rows.push(splitTableRow(lines[index] ?? ''));
      index += 1;
    }
    index -= 1;
    tables.push({ headers, rows });
  }
  return tables;
}

function cppStrings(source: string): Set<string> {
  const strings = new Set<string>();
  for (const match of source.matchAll(
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'[^'\\\r\n]*(?:\\.[^'\\\r\n]*)*'|"([^"\\\r\n]*(?:\\.[^"\\\r\n]*)*)"/g,
  )) {
    if (match[1] !== undefined) {
      strings.add(match[1]);
    }
  }
  return strings;
}

describe('the install and README guides', () => {
  it('name the current wall firmware version', () => {
    const version = readFileSync(join(root, 'firmware/wall/VERSION'), 'utf8').trim();
    expect(readme).toContain(`Thin MIT firmware ${version} in`);
    expect(agentsGuide).toContain(`ESP32-S3 firmware ${version},`);
    const firmware = readFileSync(join(root, 'firmware/README.md'), 'utf8');
    expect(firmware).toContain(`(\`firmware/wall\`, version ${version},`);
    expect(firmware).toContain(`**Update to ${version}**`);
    const source = readFileSync(join(root, 'firmware/wall/SOURCE.md'), 'utf8');
    expect(source).toContain(`## What Flightdeck changed (version ${version})`);
  });

  it('name the exact setup-page checkbox and section from the wall firmware', () => {
    const sections = checkboxesBySection(setupPage);
    const allCheckboxes = new Set(
      [...setupPage.matchAll(/<label[^>]*><input type="checkbox"[^>]*>([^<]+)<\/label>/g)].map(
        (match) => match[1]?.trim() ?? '',
      ),
    );
    for (const [docName, text, heading] of [
      ['docs/install.md', installGuide, '## One home behind a TLS front end'],
      ['README.md', readme, '### One home behind a TLS front end'],
    ] as const) {
      const section = sectionOf(text, heading);
      const match = /\btick \*\*([^*]+)\*\* under \*\*([^*]+)\*\*/.exec(section);
      expect(match, `${docName} should name the checkbox and its section`).not.toBeNull();
      const box = match?.[1] ?? '';
      const place = match?.[2] ?? '';
      expect(sections.get(place)?.has(box)).toBe(true);
      for (const ticked of text.matchAll(/\btick \*\*([^*]+)\*\*/g)) {
        expect(allCheckboxes.has(ticked[1] ?? '')).toBe(true);
      }
    }
  });
});

describe('the host and hosted guides', () => {
  it('keep every flightdeck-host command and option table entry in sync with packages/host/src/cli.ts usage', () => {
    const flagPattern = /(?<![A-Za-z0-9-])(?:--[a-z][a-z0-9-]*|-[a-z])\b/g;
    const usage = /const usage = `([\s\S]*?)`;/.exec(hostCli)?.[1] ?? '';
    const commandsBlock = /Commands:\n([\s\S]*?)\n\nOptions:/.exec(usage)?.[1] ?? '';
    const optionsBlock = /\nOptions:\n([\s\S]*)$/.exec(usage)?.[1] ?? '';
    const usageCommands = [...commandsBlock.matchAll(/^ {2}([a-z][a-z0-9-]*)\b/gm)]
      .map((match) => match[1] ?? '')
      .toSorted();
    const usageOptions = [
      ...new Set([...optionsBlock.matchAll(flagPattern)].map((match) => match[0])),
    ].toSorted();

    const optionsSection = sectionOf(hostGuide, '### Options and environment variables');
    const optionsTable = markdownTables(optionsSection)[0];
    expect(optionsTable).toBeDefined();
    const optionColumn = optionsTable?.headers.indexOf('Option') ?? -1;
    expect(optionColumn).toBe(0);
    const tableOptions = [
      ...new Set(
        (optionsTable?.rows ?? []).flatMap((row) =>
          [...(row[optionColumn] ?? '').matchAll(flagPattern)].map((match) => match[0]),
        ),
      ),
    ].toSorted();
    const guideCommands = [
      ...new Set(
        [
          ...hostGuide.matchAll(/(?:flightdeck-host|packages\/host\/src\/cli\.ts)\s+([a-z][a-z0-9-]*)\b/g),
        ].map((match) => match[1] ?? ''),
      ),
    ].toSorted();

    expect(tableOptions).toEqual(usageOptions);
    expect(guideCommands).toEqual(usageCommands);

    const parseArgsBlock = /parseArgs\(\{[\s\S]*?options:\s*\{([\s\S]*?)\n {6}\},/.exec(hostCli)?.[1] ?? '';
    const parserOptions = new Set<string>();
    for (const entry of parseArgsBlock.matchAll(
      /^ {8}(?:'([a-z][a-z0-9-]*)'|([a-z][a-z0-9-]*)):\s*\{([^}]*)\}/gm,
    )) {
      const longName = entry[1] ?? entry[2] ?? '';
      if (longName.length > 0) {
        parserOptions.add(`--${longName}`);
      }
      const shortMatch = /\bshort:\s*'([a-z])'/.exec(entry[3] ?? '');
      if (shortMatch?.[1]) {
        parserOptions.add(`-${shortMatch[1]}`);
      }
    }
    expect(tableOptions).toEqual([...parserOptions].toSorted());

    const cliCheckDir = mkdtempSync(join(folder, 'host-cli-check-'));
    const fallbackHome = join(cliCheckDir, 'fallback-home');
    const explicitDataDir = join(cliCheckDir, 'explicit-data');
    const secretFile = join(cliCheckDir, 'oidc-secret.txt');
    writeFileSync(secretFile, 'docs-check-secret\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const invokeHostCli = (
      argv: readonly string[],
      env: Record<string, string | undefined> = { HOME: fallbackHome },
    ): { readonly code: number; readonly out: string } => {
      let out = '';
      const code = runHostCli(argv, {
        out: (text) => {
          out += text;
        },
        env,
        now: () => 1_700_000_000_000,
      });
      return { code, out };
    };

    const shortSocketDir = process.platform === 'win32' ? 'C:\\fd-sock' : '/tmp/fd-sock';
    const homeCtlConfig = join(cliCheckDir, 'home-ctl.json');
    const homeCtlBin = join(cliCheckDir, 'flightdeck-home-ctl');
    const startOptionValues = new Map<string, string | undefined>([
      ['--data', explicitDataDir],
      ['--domain', 'example.test'],
      ['--listen', '8780'],
      ['--listen-host', '127.0.0.1'],
      ['--proxy-protocol', undefined],
      ['--health-listen', '8781'],
      ['--health-listen-host', '127.0.0.1'],
      ['--drain-ms', '0'],
      ['--port-first', '19000'],
      ['--port-count', '4'],
      ['--socket-dir', shortSocketDir],
      ['--max-homes', '4'],
      ['--home-ctl-config', homeCtlConfig],
      ['--home-ctl', homeCtlBin],
      ['--home-ctl-sudo', undefined],
      ['--oidc-issuer', 'https://login.example.test'],
      ['--oidc-client-id', 'docs-client'],
      ...(process.platform === 'win32' ? [] : ([['--oidc-client-secret-file', secretFile]] as const)),
    ]);

    for (const opt of tableOptions) {
      if (opt === '-h' || opt === '--help') {
        const helpRun = invokeHostCli([opt]);
        expect(helpRun.code).toBe(0);
        expect(helpRun.out).toContain('Usage: flightdeck-host');
      } else if (process.platform !== 'win32' || opt !== '--oidc-client-secret-file') {
        expect(startOptionValues.has(opt), `missing test sample for ${opt}`).toBe(true);
      }
    }

    const tcpOnlyFlags = new Set(['--port-first', '--port-count']);
    const socketOnlyFlags = new Set(['--socket-dir', '--max-homes']);
    const isolationOnlyFlags = new Set(['--home-ctl-config', '--home-ctl', '--home-ctl-sudo']);
    const fullStartArgs = [
      'start',
      ...[...startOptionValues.entries()]
        .filter(([flag]) => !socketOnlyFlags.has(flag) && !isolationOnlyFlags.has(flag))
        .flatMap(([flag, value]) => (value === undefined ? [flag] : [flag, value])),
    ];
    const startEnv: Record<string, string | undefined> =
      process.platform === 'win32'
        ? { HOME: fallbackHome, FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: 'win-secret' }
        : { HOME: fallbackHome };
    const fullStartRun = invokeHostCli(fullStartArgs, startEnv);
    expect(fullStartRun.out).toBe('Run flightdeck-host start as a process or call startHost().\n');

    const socketStartArgs = [
      'start',
      ...[...startOptionValues.entries()]
        .filter(([flag]) => !tcpOnlyFlags.has(flag))
        .flatMap(([flag, value]) => (value === undefined ? [flag] : [flag, value])),
    ];
    const socketStartRun = invokeHostCli(socketStartArgs, startEnv);
    expect(socketStartRun.out).toBe('Run flightdeck-host start as a process or call startHost().\n');

    const undocumentedRun = invokeHostCli(['start', '--undocumented-flag']);
    expect(undocumentedRun.code).toBe(1);
    expect(undocumentedRun.out).toMatch(/unknown option/i);

    const envColumn = optionsTable?.headers.indexOf('Environment variable') ?? -1;
    expect(envColumn).toBe(1);
    const tableEnvVars = [
      ...new Set(
        (optionsTable?.rows ?? []).flatMap((row) =>
          [...(row[envColumn] ?? '').matchAll(/\bFLIGHTDECK_[A-Z0-9_]+\b/g)].map((match) => match[0]),
        ),
      ),
    ].toSorted();

    const exercisedEnvVars = new Set<string>();

    const envDataDir = join(cliCheckDir, 'env-configured-data');
    const inviteViaEnv = invokeHostCli(['invite', 'docs-env@example.test'], {
      HOME: fallbackHome,
      FLIGHTDECK_HOST_DATA: envDataDir,
    });
    expect(inviteViaEnv.code).toBe(0);
    expect(existsSync(join(envDataDir, 'directory.sqlite'))).toBe(true);
    expect(existsSync(join(fallbackHome, '.flightdeck-host'))).toBe(false);
    const listViaEnv = invokeHostCli(['invitations'], {
      HOME: fallbackHome,
      FLIGHTDECK_HOST_DATA: envDataDir,
    });
    expect(listViaEnv.code).toBe(0);
    expect(listViaEnv.out).toBe('docs-env@example.test\n');
    exercisedEnvVars.add('FLIGHTDECK_HOST_DATA');

    const startArgsWithoutSecretFile = [
      'start',
      '--data',
      envDataDir,
      '--domain',
      'example.test',
      '--listen',
      '8780',
      '--port-first',
      '19000',
      '--port-count',
      '4',
      '--oidc-issuer',
      'https://login.example.test',
      '--oidc-client-id',
      'docs-client',
    ];
    const withoutSecretEnv = invokeHostCli(startArgsWithoutSecretFile, { HOME: fallbackHome });
    expect(withoutSecretEnv.code).toBe(1);
    expect(withoutSecretEnv.out).toContain('FLIGHTDECK_HOST_OIDC_CLIENT_SECRET');

    const withSecretEnv = invokeHostCli(startArgsWithoutSecretFile, {
      HOME: fallbackHome,
      FLIGHTDECK_HOST_OIDC_CLIENT_SECRET: 'secret-from-documented-env',
    });
    expect(withSecretEnv.out).toBe('Run flightdeck-host start as a process or call startHost().\n');
    exercisedEnvVars.add('FLIGHTDECK_HOST_OIDC_CLIENT_SECRET');

    expect([...exercisedEnvVars].toSorted()).toEqual(tableEnvVars);
  });

  it('quote only wall status texts in docs/host.md that occur as strings in firmware/wall/src/main.cpp', () => {
    const statusHeader = /^What a wall\b.*\bshows$/;
    const wallTable = markdownTables(hostGuide).find((table) =>
      table.headers.some((header) => statusHeader.test(header)),
    );
    expect(wallTable).toBeDefined();
    const statusColumns = (wallTable?.headers ?? []).flatMap((header, index) =>
      statusHeader.test(header) ? [index] : [],
    );
    expect(statusColumns.length).toBeGreaterThanOrEqual(2);
    const quotedStatuses = [
      ...new Set(
        (wallTable?.rows ?? []).flatMap((row) =>
          statusColumns.flatMap((column) =>
            [...(row[column] ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ''),
          ),
        ),
      ),
    ];
    expect(quotedStatuses.length).toBeGreaterThan(0);
    const mainStrings = cppStrings(wallMain);
    const missing = quotedStatuses.filter((status) => !mainStrings.has(status));
    expect(missing).toEqual([]);
  });

  it('keep --stop-with-stdin in packages/server/src/cli.ts usage and AGENTS.md', () => {
    const serverUsage = /const usage = `([\s\S]*?)`;/.exec(serverCli)?.[1] ?? '';
    const serverOptionsBlock = /\nOptions:\n([\s\S]*)$/.exec(serverUsage)?.[1] ?? '';
    const serverUsageOptions = new Set(
      [...serverOptionsBlock.matchAll(/(?<![A-Za-z0-9-])--[a-z][a-z0-9-]*/g)].map((match) => match[0]),
    );
    const agentsOptions = new Set(
      [...agentsGuide.matchAll(/(?<![A-Za-z0-9-])--[a-z][a-z0-9-]*/g)].map((match) => match[0]),
    );
    expect(serverUsageOptions.has('--stop-with-stdin')).toBe(true);
    expect(agentsOptions.has('--stop-with-stdin')).toBe(true);
  });

  it('name only FLIGHTDECK_ variables defined in the server CLI, host CLI, health check, or Dockerfile', () => {
    const known = new Set<string>();
    for (const source of [serverCli, hostCli, healthcheck, dockerfile]) {
      for (const match of source.matchAll(/\bFLIGHTDECK_[A-Z0-9_]+\b/g)) {
        known.add(match[0]);
      }
    }
    const unknown: string[] = [];
    for (const [docName, text] of [
      ['docs/host.md', hostGuide],
      ['docs/install.md', installGuide],
      ['docs/hosted.md', hostedGuide],
    ] as const) {
      for (const match of text.matchAll(/\bFLIGHTDECK_[A-Za-z0-9_]*\b/g)) {
        if (!known.has(match[0])) {
          unknown.push(`${docName}: ${match[0]}`);
        }
      }
    }
    expect(unknown).toEqual([]);
  });

  it('have valid target files and heading anchors for every relative link', () => {
    const anchorCache = new Map<string, Set<string>>();
    const anchorsFor = (filePath: string): Set<string> => {
      const cached = anchorCache.get(filePath);
      if (cached) return cached;
      const computed = headingAnchors(readFileSync(filePath, 'utf8'));
      anchorCache.set(filePath, computed);
      return computed;
    };

    const broken: string[] = [];
    for (const [docName, text] of [
      ['README.md', readme],
      ['docs/host.md', hostGuide],
      ['docs/hosted.md', hostedGuide],
      ['docs/install.md', installGuide],
    ] as const) {
      const sourcePath = join(root, docName);
      for (const link of relativeLinks(text)) {
        const hashIndex = link.indexOf('#');
        const filePart = hashIndex >= 0 ? link.slice(0, hashIndex) : link;
        const anchorPart = hashIndex >= 0 ? link.slice(hashIndex + 1) : undefined;
        const targetPath =
          filePart.length === 0 ? sourcePath : resolve(dirname(sourcePath), decodeURIComponent(filePart));
        if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
          broken.push(`${docName}: missing file for "${link}"`);
          continue;
        }
        if (anchorPart !== undefined) {
          const decodedAnchor = decodeURIComponent(anchorPart);
          if (decodedAnchor.length === 0 || !anchorsFor(targetPath).has(decodedAnchor)) {
            broken.push(`${docName}: missing anchor "#${anchorPart}" in "${link}"`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });
});

describe('the plugin guide', () => {
  it('shows an example that works as an external plugin', async () => {
    write(folder, 'astronauts', example);
    const { plugins, broken } = await loadPlugins([{ path: folder, builtIn: false }]);
    expect(broken).toEqual([]);
    const plugin = plugins[0]?.plugin;
    if (!plugin) throw new Error('The example was not loaded.');
    expect(auditPlugin(plugin)).toEqual([]);
    const host = hostPlugin(plugin, {
      config: { most: 1 },
      answer: () => ({ people: ['Ada', 'Grace'].map((name) => ({ name, craft: 'ISS' })) }),
    });
    await host.run('people');
    expect(host.items('now')).toEqual([{ id: 'now', data: ['Ada'] }]);
  });
});
