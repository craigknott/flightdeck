import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Plugin } from '@flightdeck/sdk';
import { auditPlugin } from '@flightdeck/engine/audit';
import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));
const wanted = process.env.PLUGINS?.split(',');
const folders = readdirSync(here, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
  .map(({ name }) => name)
  .filter((name) => !wanted || wanted.includes(name));

describe.each(folders)('plugin %s', (folder) => {
  it('keeps the plugin contract', async () => {
    const { default: plugin } = (await import(`./${folder}/index.ts`)) as { default: Plugin };
    expect(plugin.id).toBe(folder);
    expect(auditPlugin(plugin)).toEqual([]);
  });

  it('has its own tests', () => {
    const files = readdirSync(`${here}${folder}`, { recursive: true, encoding: 'utf8' });
    expect(files.some((name) => name.endsWith('.test.ts'))).toBe(true);
  });
});
