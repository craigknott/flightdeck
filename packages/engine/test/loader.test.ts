import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPlugins } from '../src/loader.ts';
import { temporaryFolder } from './helpers.ts';
import { source, write } from './plugin-files.ts';

describe('loading plugins from a folder', () => {
  it('loads good ones and explains bad ones', async () => {
    const folder = temporaryFolder();
    write(folder, 'good', source('good'));
    write(folder, 'other-name', source('wrong-name'));
    write(folder, 'broken', 'export default {');
    write(folder, 'empty', 'export const x = 1;');
    mkdirSync(join(folder, 'no-code'));
    mkdirSync(join(folder, '.hidden'));
    const { plugins, broken } = await loadPlugins([{ path: folder, builtIn: false }]);
    expect(plugins.map(({ plugin }) => plugin.id)).toEqual(['good']);
    expect(broken.map(({ id }) => id)).toEqual(['broken', 'empty', 'other-name']);
    expect(broken[2]?.error).toContain('calls itself "wrong-name"');
  });

  it("prefers the owner's version of a plugin, and skips held ones without running their code", async () => {
    const [builtIn, own] = [temporaryFolder(), temporaryFolder()];
    write(builtIn, 'clock', source('clock').replace('Test', 'Built in'));
    write(own, 'clock', source('clock').replace('Test', 'My own'));
    write(own, 'bad', source('bad', '', 'globalThis.loadedBad = true;'));
    const { plugins, broken } = await loadPlugins(
      [
        { path: builtIn, builtIn: true },
        { path: own, builtIn: false },
      ],
      { held: { bad: 'It froze.' } },
    );
    expect(plugins.map(({ plugin }) => plugin.summary)).toEqual(['My own']);
    expect(broken).toMatchObject([{ id: 'bad', error: 'It froze.', held: true }]);
    expect('loadedBad' in globalThis).toBe(false);
  });

  it('answers nothing for a folder that does not exist', async () => {
    expect(await loadPlugins([{ path: '/no/such/folder', builtIn: false }])).toEqual({
      plugins: [],
      broken: [],
    });
  });
});
