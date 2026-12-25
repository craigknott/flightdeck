import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Canvas, definePlugin, type PluginDefinition, type Scene, type Wall, z } from '@flightdeck/sdk';
import { onTestFinished } from 'vitest';
import type { Configuration } from '../src/engine.ts';
import { type Settings, settings } from '../src/settings.ts';

export function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'flightdeck-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

type Setup = (wall: Wall) => void;

export const makePlugin = (id: string, setup: Setup, extra: Partial<PluginDefinition<z.ZodObject>> = {}) =>
  definePlugin({
    sdk: 1,
    id,
    name: id,
    summary: 'A test plugin.',
    icon: 'star',
    category: 'tools',
    config: z.object({}),
    ...extra,
    setup,
  });

export const wordScreen = (items: () => readonly { id: string; data: unknown; seconds?: number }[]) => ({
  name: 'Word',
  samples: [{ name: 'One', data: 'sample' }],
  items,
  render: (canvas: Canvas, { data }: Scene<unknown>) => {
    canvas.text(String(data), 2, 2, { font: 'md', color: 'white' });
  },
});

export const settingsOf = (input: Record<string, unknown>): Settings =>
  settings.parse({
    place: { timezone: 'America/Chicago', latitude: 41.88, longitude: -87.63 },
    ...input,
  });

export const configurationOf = (
  input: Record<string, unknown>,
  extra: Partial<Configuration> = {},
): Configuration => ({ settings: settingsOf(input), secrets: {}, held: {}, ...extra });
