import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditPlugin } from '@flightdeck/engine/audit';
import { hostPlugin } from '@flightdeck/engine/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { loadPlugins } from '../packages/engine/src/loader.ts';
import { write } from '../packages/engine/test/plugin-files.ts';
import { root } from './pictures.ts';

const guide = readFileSync(join(root, 'docs/plugins.md'), 'utf8');
const installGuide = readFileSync(join(root, 'docs/install.md'), 'utf8');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const setupPage = readFileSync(join(root, 'firmware/wall/src/page.html'), 'utf8');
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

describe('the install and README guides', () => {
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
