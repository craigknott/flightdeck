import { readdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type Bitmap, Canvas } from '@flightdeck/canvas';
import { hostPlugin, type TestHost } from '@flightdeck/engine/testing';
import { compose, maskOf } from '../packages/engine/src/compositor.ts';
import { activeTheme } from '../packages/engine/src/looks.ts';
import { loadPlugin, pluginFolder, saveSheet, type Tile } from './pictures.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', short: 'o' },
    at: { type: 'string', default: '3' },
    only: { type: 'string' },
    theme: { type: 'string' },
    size: { type: 'string', default: '4' },
    columns: { type: 'string', default: '3' },
    metric: { type: 'boolean', default: false },
  },
});

const names =
  positionals.length > 0
    ? positionals
    : readdirSync(pluginFolder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
        .map(({ name }) => name);
const times = values.at.split(',').map(Number);
const place = values.metric ? ({ units: 'metric', hour12: false, locale: 'en-GB' } as const) : {};

interface Look {
  readonly host: TestHost;
  readonly id: string;
}

function dress(content: Bitmap, look: Look, t: number, now: Date): Bitmap {
  const spec = look.host.instance.themes.get(look.id);
  if (!spec) throw new Error(`There is no theme "${look.id}".`);
  const theme = activeTheme(look.id, spec);
  const scene = { t, now, place: look.host.place, format: look.host.format, theme };
  const [behind, front] = [new Canvas(), new Canvas()];
  spec.background?.(behind, scene);
  spec.decorate?.(front, { ...scene, content: maskOf(content) });
  return compose({ content, background: behind.bitmap, decoration: front.bitmap, strength: 0.55 });
}

async function lookOf(key: string | undefined): Promise<Look | undefined> {
  if (key === undefined) return undefined;
  const [plugin = '', id = ''] = key.split('/');
  return { host: hostPlugin(await loadPlugin(plugin)), id };
}

const look = await lookOf(values.theme);
const tiles: Tile[] = [];

for (const name of names) {
  const host = hostPlugin(await loadPlugin(name), { place });
  for (const [id, spec] of host.instance.screens) {
    if (values.only !== undefined && !values.only.split(',').includes(id)) continue;
    for (const sample of spec.samples) {
      for (const t of times) {
        const start = Date.parse(sample.now ?? '2026-12-25T18:00:00Z');
        const now = new Date(start + t * 1000);
        const content = host.render(id, sample.data, { t, now: now.getTime() });
        const picture = look && spec.background !== 'none' ? dress(content, look, t, now) : content;
        tiles.push({
          label: `${name}/${id} - ${sample.name}${times.length > 1 ? ` (${t} s)` : ''}`,
          picture,
        });
      }
    }
  }
  for (const [id, spec] of host.instance.themes) {
    if (values.only !== undefined && !values.only.split(',').includes(id)) continue;
    for (const t of times) {
      const content = new Canvas();
      content.text('7:42', 64, 14, { font: '3xl', align: 'center' });
      content.text(spec.name, 64, 42, {
        font: 'md',
        align: 'center',
        color: spec.palette?.accent ?? 'sky',
        max: 120,
      });
      tiles.push({
        label: `${name}/${id} (theme, ${t} s)`,
        picture: dress(content.bitmap, { host, id }, t, new Date('2026-12-25T18:00:00Z')),
      });
    }
  }
  for (const [id, spec] of host.instance.transitions) {
    if (values.only !== undefined && !values.only.split(',').includes(id)) continue;
    const [one, two] = [new Canvas(), new Canvas()];
    one.fill('#401808').text('Before', 8, 12, { font: '2xl', color: 'amber' });
    two.fill('#082040').text('After', 60, 34, { font: '2xl', color: 'sky' });
    for (const part of [0.25, 0.5, 0.75]) {
      const canvas = new Canvas();
      spec.render(canvas, { from: one.bitmap, to: two.bitmap, part, t: part * spec.seconds });
      tiles.push({ label: `${name}/${id} (transition, ${part * 100}%)`, picture: canvas.bitmap });
    }
  }
}

const name = names.length > 3 ? 'all' : names.join('-');
const file = await saveSheet(tiles, values.out ?? name, {
  size: Number(values.size),
  columns: Number(values.columns),
});
console.log(`${tiles.length} pictures: ${file}`);
