import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from '@flightdeck/sdk';
import { checkPlugin } from './plugins.ts';
import { quietWatch, type Watch } from './watch.ts';
import { messageOf } from './work.ts';

export interface PluginFolder {
  readonly path: string;
  readonly builtIn: boolean;
}

export interface LoadedPlugin {
  readonly plugin: Plugin;
  readonly folder: string;
  readonly builtIn: boolean;
}

export interface BrokenPlugin {
  readonly id: string;
  readonly folder: string;
  readonly error: string;
  readonly held: boolean;
}

export interface Library {
  readonly plugins: readonly LoadedPlugin[];
  readonly broken: readonly BrokenPlugin[];
}

const entryNames = ['index.ts', 'index.js', 'index.mjs'];
const provided = ['@flightdeck/sdk', '@flightdeck/canvas', 'zod'];
const homes = new Set<string>();
let hooked = false;

function shareModules(): void {
  if (hooked) return;
  hooked = true;
  const shared = new Map(provided.map((name) => [name, import.meta.resolve(name)]));
  registerHooks({
    resolve: (specifier, context, nextResolve) => {
      const parent = context.parentURL ?? '';
      const url = [...homes].some((home) => parent.startsWith(home)) ? shared.get(specifier) : undefined;
      return url === undefined ? nextResolve(specifier, context) : { url, shortCircuit: true };
    },
  });
}

async function loadOne(folder: string, id: string, builtIn: boolean): Promise<LoadedPlugin | undefined> {
  const file = entryNames.map((name) => join(folder, name)).find((path) => existsSync(path));
  if (file === undefined) return undefined;
  const module = (await import(pathToFileURL(file).href)) as { default?: unknown };
  const plugin = checkPlugin(module.default, `${id}/${file.slice(folder.length + 1)}`);
  if (plugin.id !== id)
    throw new Error(`The folder is named "${id}" but the plugin calls itself "${plugin.id}".`);
  return { plugin, folder, builtIn };
}

export interface LoadOptions {
  readonly held?: Readonly<Record<string, string>>;
  readonly watch?: Watch;
}

export async function loadPlugins(
  folders: readonly PluginFolder[],
  { held = {}, watch = quietWatch }: LoadOptions = {},
): Promise<Library> {
  shareModules();
  const plugins = new Map<string, LoadedPlugin>();
  const broken: BrokenPlugin[] = [];
  for (const { path, builtIn } of folders) {
    if (!existsSync(path)) continue;
    homes.add(pathToFileURL(realpathSync(path) + sep).href);
    const names = readdirSync(path, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && /^[a-z]/.test(entry.name))
      .map(({ name }) => name)
      .filter((name) => name !== 'node_modules')
      .sort();
    for (const id of names) {
      const folder = join(path, id);
      const reason = held[id];
      if (reason !== undefined) {
        broken.push({ id, folder, error: reason, held: true });
        continue;
      }
      try {
        watch.resumed(id);
        const loaded = await loadOne(folder, id, builtIn);
        if (loaded) plugins.set(id, loaded);
      } catch (cause) {
        broken.push({ id, folder, error: messageOf(cause), held: false });
      } finally {
        watch.idle();
      }
    }
  }
  return { plugins: [...plugins.values()], broken };
}
