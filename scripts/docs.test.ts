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
const example = /```ts\n(import \{ definePlugin.*?)```/s.exec(guide)?.[1] ?? '';
const folder = mkdtempSync(join(tmpdir(), 'flightdeck-docs-'));

afterAll(() => rmSync(folder, { recursive: true }));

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
