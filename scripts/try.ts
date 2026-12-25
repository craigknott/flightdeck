import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createRequester } from '../packages/engine/src/network.ts';
import { hostPlugin } from '../packages/engine/src/testing.ts';
import { loadPlugin, saveSheet, type Tile } from './pictures.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', short: 'c' },
    place: { type: 'string', default: '41.8819,-87.6278' },
    job: { type: 'string', multiple: true },
    rounds: { type: 'string', default: '1' },
    metric: { type: 'boolean', default: false },
  },
});

const [id] = positionals;
if (id === undefined) {
  throw new Error(
    'Use: node scripts/try.ts <plugin> [-c settings.json] [--place latitude,longitude] [--job name]',
  );
}
const readConfig = (source: string) =>
  JSON.parse(source.trimStart().startsWith('{') ? source : readFileSync(source, 'utf8')) as Record<
    string,
    unknown
  >;
const [latitude = 0, longitude = 0] = values.place.split(',').map(Number);
const plugin = await loadPlugin(id);
const host = hostPlugin(plugin, {
  config: values.config === undefined ? {} : readConfig(values.config),
  place: { latitude, longitude, ...(values.metric ? { units: 'metric', hour12: false } : {}) },
  network: createRequester(),
  now: Date.now(),
});
const brief = (value: unknown) => {
  const text = JSON.stringify(value, (_key, inner: unknown) =>
    ArrayBuffer.isView(inner) ? `<${inner.byteLength} bytes>` : inner,
  );
  return text.length > 600 ? `${text.slice(0, 600)}...` : text;
};

if (host.instance.needs !== null) console.log(`This plugin still needs: ${host.instance.needs}`);
const jobs = values.job ?? (host.instance.needs === null ? host.instance.jobNames : []);
for (let round = 0; round < Number(values.rounds); round += 1) {
  for (const job of jobs) {
    const began = performance.now();
    host.setNow(Date.now());
    const outcome = await host.run(job).then(
      () => 'done',
      (cause: unknown) => `FAILED: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    console.log(`job ${job}: ${outcome} in ${Math.round(performance.now() - began)} ms`);
  }
}

for (const { method, url } of host.requests) console.log(`request ${method} ${url.href.slice(0, 200)}`);
for (const { level, message } of host.logs) console.log(`log ${level}: ${message}`);
for (const { screen, data, options } of host.alerts)
  console.log(`alert ${screen} ${options.id}: ${brief(data)}`);
for (const signal of host.instance.signals.keys())
  console.log(`signal ${signal} = ${String(host.signal(signal))}`);

const tiles: Tile[] = [];
for (const [screen, spec] of host.instance.screens) {
  const items = host.items(screen);
  console.log(`screen ${screen}: ${items.length} item${items.length === 1 ? '' : 's'}`);
  for (const item of items.slice(0, 12)) {
    console.log(`  ${item.id}: ${brief(item.data)}`);
    tiles.push({
      label: `${spec.name} - ${item.id}`,
      picture: host.render(screen, item.data, { now: Date.now() }),
    });
  }
}
if (tiles.length > 0) {
  console.log(`pictures: ${await saveSheet(tiles, `try-${id}`, { size: 4, columns: 3 })}`);
}
await host.stop();
process.exit(0);
