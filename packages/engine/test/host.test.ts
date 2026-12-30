import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogEntry } from '../src/engine.ts';
import { type HostEvents, type HostOptions, PluginHost } from '../src/host.ts';
import { settingsOf, temporaryFolder } from './helpers.ts';
import { source, write } from './plugin-files.ts';

const hosts: PluginHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});

const word = (text: string) => `
  wall.screen('word', {
    name: 'Word', samples: [{ name: 'One', data: 1 }], items: () => [{ id: 'a', data: 1 }],
    render: (canvas) => { canvas.text('${text}', 2, 2); },
  });
`;

const configured = (...ids: string[]) => ({
  settings: settingsOf({
    plugins: Object.fromEntries(ids.map((id) => [id, { on: true }])),
    playlist: ids.map((id) => ({ id, screen: `${id}/word`, seconds: 3 })),
    display: { theme: 'none' },
  }),
  secrets: {},
});

function make(plugins: Record<string, string>, options: Partial<HostOptions> = {}) {
  const data = temporaryFolder();
  const folder = temporaryFolder();
  for (const [id, text] of Object.entries(plugins)) write(folder, id, text);
  const host = new PluginHost({
    folders: [{ path: folder, builtIn: false }],
    store: join(data, 'store.db'),
    media: data,
    checkMs: 100,
    patience: 8,
    ...options,
  });
  hosts.push(host);
  const restarts: HostEvents['restart'][0][] = [];
  const logs: LogEntry[] = [];
  let frames = 0;
  host.on('restart', (cause) => restarts.push(cause));
  host.on('log', (entry) => logs.push(entry));
  host.on('frame', () => {
    frames += 1;
  });
  return { host, restarts, logs, folder, frames: () => frames };
}

const statusOf = async (host: PluginHost, id: string) => {
  const info = (await host.call('catalogue')).find((plugin) => plugin.id === id);
  return `${info?.status}: ${info?.message ?? ''}`;
};

describe('plugins in their own thread', () => {
  it('draws, answers calls and passes errors on', async () => {
    const { host, frames } = make({ one: source('one', word('hello')) });
    await host.start(configured('one'));
    await vi.waitFor(() => expect(frames()).toBeGreaterThan(0), { timeout: 10_000 });
    expect((await host.call('state')).showing.screen).toBe('one/word');
    expect(await host.call('preview', { screen: 'one/word' })).toHaveLength(128 * 64 * 2);
    await expect(host.call('act', 'one/none', {}, 'dashboard')).rejects.toMatchObject({ name: 'InputError' });
  });

  it('numbers the pages of each start of the plugins apart', async () => {
    const { host } = make({ one: source('one', word('hello')) });
    const lives: number[] = [];
    host.on('frame', (_frame, turn) => lives.push(Math.floor((turn?.turn ?? 0) / 2 ** 32)));
    await host.start(configured('one'));
    await vi.waitFor(() => expect(lives).toContain(1), { timeout: 10_000 });
    await host.reload();
    await vi.waitFor(() => expect(lives).toContain(2), { timeout: 10_000 });
    expect([...new Set(lives)]).toEqual([1, 2]);
  });

  it('turns off a plugin that never returns from drawing, and keeps the others on the wall', async () => {
    const { host, restarts, frames } = make({
      frozen: source('frozen', word('x').replace("canvas.text('x', 2, 2);", 'while (true) {}')),
      good: source('good', word('fine')),
    });
    await host.start(configured('good', 'frozen'));
    await vi.waitFor(() => expect(restarts).toHaveLength(1), { timeout: 15_000, interval: 50 });
    expect(restarts[0]).toEqual({ plugin: 'frozen', reason: 'did not answer for 1 seconds' });
    const before = frames();
    await vi.waitFor(() => expect(frames()).toBeGreaterThan(before), { timeout: 5000 });
    expect(await statusOf(host, 'frozen')).toBe(
      'held: It did not answer for 1 seconds, so it was turned off.',
    );
    expect(await statusOf(host, 'good')).toBe('running: ');
  }, 30_000);

  it('finds the plugin that froze after an answer from the network came in', async () => {
    const { host, restarts } = make({
      late: source(
        'late',
        `${word('x')} wall.job('job', { every: '1h' }, async () => {
          await wall.fetch.text('http://127.0.0.1:9/').catch(() => undefined);
          while (true) {}
        });`,
      ).replace('config:', "network: ['127.0.0.1'], config:"),
      good: source('good', word('fine')),
    });
    await host.start(configured('good', 'late'));
    await vi.waitFor(() => expect(restarts).toHaveLength(1), { timeout: 15_000, interval: 50 });
    expect(restarts[0]?.plugin).toBe('late');
  }, 30_000);

  it('does not load a plugin again that froze while it was loading, until the owner says so', async () => {
    const { host, restarts, folder } = make({
      top: source('top', word('x'), 'while (true) {}'),
      good: source('good', word('fine')),
    });
    await host.start(configured('good', 'top'));
    expect(restarts).toEqual([{ plugin: 'top', reason: 'did not answer for 1 seconds' }]);
    expect(await statusOf(host, 'top')).toContain('held');
    write(folder, 'top', source('top', word('better')));
    await host.release('top');
    expect(await statusOf(host, 'top')).toBe('running: ');
  }, 30_000);

  it('restarts when a plugin ends the thread or uses all memory', async () => {
    const { host, restarts } = make(
      {
        quits: source('quits', word('x').replace("canvas.text('x', 2, 2);", 'process.exit(1);')),
        hungry: source(
          'hungry',
          word('x').replace(
            "canvas.text('x', 2, 2);",
            'const all = []; while (true) all.push(new Array(100000).fill(1.5));',
          ),
        ),
        good: source('good', word('fine')),
      },
      { memoryMb: 96, patience: 100 },
    );
    await host.start(configured('quits', 'hungry', 'good'));
    await vi.waitFor(() => expect(restarts).toHaveLength(2), { timeout: 25_000, interval: 50 });
    expect(restarts).toEqual([
      { plugin: 'quits', reason: 'stopped the plugins' },
      { plugin: 'hungry', reason: 'used too much memory' },
    ]);
    expect(await statusOf(host, 'good')).toBe('running: ');
  }, 40_000);

  it('logs a failure in a stray timer or promise, with the name of the plugin, and goes on', async () => {
    const { host, logs, restarts } = make({
      stray: source(
        'stray',
        `${word('x')} wall.job('job', { every: '1h' }, () => {
          setTimeout(() => { throw new Error('from a timer'); }, 5);
          void Promise.reject(new Error('from a promise'));
        });`,
      ),
    });
    await host.start(configured('stray'));
    await vi.waitFor(() => expect(logs).toHaveLength(2), { timeout: 5000 });
    expect(logs.map(({ plugin, message }) => `${plugin}: ${message}`).sort()).toEqual([
      'stray: A task failed without being handled: from a promise',
      'stray: A timer or callback failed: from a timer',
    ]);
    expect(restarts).toHaveLength(0);
  });

  it('remembers who is watching when the plugins restart', async () => {
    const drawn = word('x').replace(
      'render:',
      `card: ({ now }) => ({
        kind: 'clock', until: now.getTime() + 3_600_000, weekday: 'FRI', date: 'DEC 25', hour12: true, seconds: true,
      }), render:`,
    );
    const quit = `wall.action('quit', { name: 'Quit', input: z.object({}), run: () => process.exit(1) });`;
    const { host, restarts, frames } = make({ one: source('one', drawn + quit) });
    let cards = 0;
    host.on('card', (card) => {
      if (card) cards += 1;
    });
    host.setAudience({ pictures: false, cards: true });
    await host.start(configured('one'));
    await vi.waitFor(() => expect(cards).toBeGreaterThan(0), { timeout: 10_000 });
    const before = cards;
    await expect(host.call('act', 'one/quit', {}, 'dashboard')).rejects.toThrow('restarted');
    await host.release('one').catch(() => undefined);
    await vi.waitFor(() => expect(restarts).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(host.holding).toEqual({}), { timeout: 5_000 });
    await vi.waitFor(() => expect(cards).toBeGreaterThan(before), { timeout: 5_000 });
    expect(host.audience).toEqual({ pictures: false, cards: true });
    expect(frames()).toBeLessThan(20);
  });

  it('answers calls that arrive during a restart as soon as the plugins are back', async () => {
    const { host } = make({ one: source('one', word('hello')) });
    await host.start(configured('one'));
    const reload = host.reload();
    const state = host.call('state');
    await reload;
    expect((await state).display.on).toBe(true);
  });

  it('refuses calls after it stopped', async () => {
    const { host } = make({ one: source('one', word('hello')) });
    await host.start(configured('one'));
    await host.stop();
    await expect(host.call('state')).rejects.toThrow('stopping');
  });

  it('prevents orphan workers when automatic recovery overlaps manual reload', async () => {
    const workersBefore = () =>
      process.getActiveResourcesInfo().filter((name) => name === 'Worker' || name === 'MessagePort').length;
    const base = workersBefore();
    const { host } = make({
      crasher: source('crasher', word('x').replace("canvas.text('x', 2, 2);", 'process.exit(1);')),
    });
    await host.start(configured('crasher'));
    await Promise.allSettled([host.reload(), host.reload()]);
    await host.stop();
    expect(workersBefore()).toBeLessThanOrEqual(base);
  }, 15_000);

  it('unblocks stop promptly when a plugin hangs during reload readiness', async () => {
    const { host, folder } = make({ one: source('one', word('hello')) });
    await host.start(configured('one'));
    write(folder, 'one', source('one', word('hello'), 'await new Promise(() => undefined);'));
    const reloading = host.reload();
    const reloadCheck = expect(reloading).rejects.toThrow(/stopping|restarted/i);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const began = Date.now();
    await host.stop();
    await reloadCheck;
    expect(Date.now() - began).toBeLessThan(3000);
  }, 15_000);

  it('cancels recovery cleanly when a restart listener calls stop synchronously', async () => {
    const { host, restarts } = make({
      crasher: source('crasher', word('x').replace("canvas.text('x', 2, 2);", 'process.exit(1);')),
    });
    let stopping: Promise<void> | undefined;
    host.on('restart', () => {
      stopping = host.stop();
    });
    try {
      await host.start(configured('crasher'));
    } catch (cause) {
      expect(cause).toMatchObject({ name: 'RestartError' });
    }
    await vi.waitFor(() => expect(restarts).toHaveLength(1), { timeout: 10_000, interval: 25 });
    await stopping;
    await expect(host.call('state')).rejects.toThrow('stopping');
  }, 15_000);
});
