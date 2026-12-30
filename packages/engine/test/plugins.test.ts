import {
  definePlugin,
  type Fetcher,
  field,
  type Screen,
  type Signal,
  type Storage,
  z,
} from '@flightdeck/sdk';
import { describe, expect, it, vi } from 'vitest';
import { checkPlugin, readConfig } from '../src/plugins.ts';
import { hostPlugin } from '../src/testing.ts';
import { makePlugin, wordScreen } from './helpers.ts';

describe('what counts as a plugin', () => {
  const good = makePlugin('good', () => undefined);

  it('accepts one that definePlugin made', () => {
    expect(checkPlugin(good, 'good')).toBe(good);
  });

  it.each([
    ['nothing', undefined, 'is not a plugin'],
    ['another contract version', { ...good, sdk: 2 }, 'made for another version'],
    ['a bad id', { ...good, id: 'Not OK' }, '(id)'],
    ['no settings', { ...good, config: {} }, '(config)'],
    ['no setup', { ...good, setup: undefined }, '(setup)'],
  ])('explains what is wrong with %s', (_name, value, message) => {
    expect(() => checkPlugin(value, 'the file')).toThrow(message);
  });
});

describe('reading stored settings', () => {
  const plugin = definePlugin({
    ...makePlugin('cal', () => undefined),
    sdk: 1,
    config: z.object({
      name: field.text('Name', { fallback: 'Calendar' }),
      days: field.number('Days', { fallback: 3, min: 1, max: 14 }),
    }),
    upgrade: ({ range, ...rest }) => (range === undefined ? rest : { ...rest, days: range }),
    setup: () => undefined,
  });

  it('fills in defaults', () => {
    expect(readConfig(plugin, {})).toEqual({ config: { name: 'Calendar', days: 3 }, problems: [] });
  });

  it('keeps the good answers when one is not usable, and says so', () => {
    const { config, problems } = readConfig(plugin, { name: 'Mine', days: 99 });
    expect(config).toEqual({ name: 'Mine', days: 3 });
    expect(problems).toEqual([expect.stringContaining('"days" was not usable')]);
  });

  it('upgrades older answers', () => {
    expect(readConfig(plugin, { range: 7 }).config).toEqual({ name: 'Calendar', days: 7 });
  });
});

describe('listing a plugin', () => {
  it.each<[string, Parameters<typeof makePlugin>[1]]>([
    [
      'fetch',
      (wall) => void wall.fetch.text('https://api.test').catch((cause: unknown) => seen.push(String(cause))),
    ],
    ['save', (wall) => wall.storage.set('a', 1)],
    ['set a signal', (wall) => wall.signal('a', { name: 'A', type: 'boolean' }).set(true)],
    [
      'alert',
      (wall) =>
        wall
          .screen(
            'a',
            wordScreen(() => []),
          )
          .alert('x', { id: 'x' }),
    ],
  ])('does not let setup() %s', async (_name, setup) => {
    seen.length = 0;
    let failure = '';
    try {
      hostPlugin(makePlugin('eager', setup, { network: ['api.test'] }));
    } catch (cause) {
      failure = String(cause);
    }
    await Promise.resolve();
    expect(failure + seen.join()).toContain('setup() only registers things');
  });
  const seen: string[] = [];

  it.each<[string, Parameters<typeof makePlugin>[1], string]>([
    [
      'two screens with one name',
      (wall) =>
        [1, 2].forEach(() =>
          wall.screen(
            'a',
            wordScreen(() => []),
          ),
        ),
      'two screens',
    ],
    ['a name with spaces', (wall) => wall.theme('my look', { name: 'Look' }), 'cannot name a theme'],
    [
      'a screen without samples',
      (wall) => wall.screen('a', { ...wordScreen(() => []), samples: [] }),
      'at least one sample',
    ],
  ])('refuses %s', (_name, setup, message) => {
    expect(() => hostPlugin(makePlugin('wrong', setup))).toThrow(message);
  });

  it('refuses things that are registered later', async () => {
    const late = makePlugin('late', (wall) => {
      wall.job('job', { every: '1h' }, () => wall.theme('later', { name: 'Later' }));
    });
    await expect(hostPlugin(late).run()).rejects.toThrow('inside setup()');
  });
});

describe('a stopped plugin', () => {
  interface Handles {
    fetch?: Fetcher;
    storage?: Storage;
    signal?: Signal<'boolean'>;
    screen?: Screen<unknown>;
  }

  it('can no longer publish, save or fetch', async () => {
    const got: Handles = {};
    const gate = Promise.withResolvers<void>();
    const reached = vi.fn();
    const plugin = makePlugin(
      'slow',
      (wall) => {
        got.fetch = wall.fetch;
        got.storage = wall.storage;
        got.signal = wall.signal('on', { name: 'On', type: 'boolean' });
        got.screen = wall.screen(
          'word',
          wordScreen(() => []),
        );
        wall.job('job', { every: '1h' }, async () => {
          await gate.promise;
          reached();
          got.signal?.set(true);
          got.storage?.set('late', 1);
          got.screen?.alert('late', { id: 'late' });
        });
      },
      { network: ['api.test'] },
    );
    const host = hostPlugin(plugin, { answer: () => 'x' });
    const run = host.run().catch((cause: unknown) => String(cause));
    const stopped = host.stop();
    gate.resolve();
    await stopped;
    expect(await run).toContain('was stopped');
    await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 5_000 });
    expect(host.signal('on')).toBeUndefined();
    expect(host.store.read('slow', 'late')).toBeUndefined();
    expect(host.alerts).toHaveLength(0);
    await expect(got.fetch?.text('https://api.test/x')).rejects.toThrow('was stopped');
    expect(host.requests).toHaveLength(0);
  });

  it('runs its clean-up once, also when one part of it fails', async () => {
    const calls: string[] = [];
    const plugin = makePlugin('tidy', (wall) => {
      wall.onStop(() => {
        calls.push('first');
        throw new Error('oops');
      });
      wall.onStop(() => calls.push('second'));
    });
    const host = hostPlugin(plugin);
    await host.stop();
    await host.stop();
    expect(calls).toEqual(['first', 'second']);
    expect(host.logs).toEqual([{ level: 'warn', message: 'Stopping: oops' }]);
  });
});

describe('a run that ends too late', () => {
  it('cannot use the network after its time is over', async () => {
    const after = Promise.withResolvers<string>();
    const plugin = makePlugin(
      'late',
      (wall) => {
        wall.job('job', { every: '1h', timeout: 20 }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          await wall.fetch
            .text('https://api.test/x')
            .then(after.resolve, (cause: unknown) => after.resolve(String(cause)));
        });
      },
      { network: ['api.test'] },
    );
    const host = hostPlugin(plugin, { answer: () => 'x' });
    await expect(host.run()).rejects.toThrow('took longer than');
    expect(await after.promise).toContain('took longer than');
    expect(host.requests).toHaveLength(0);
  });
});

describe('signals', () => {
  it('only take the type they were made for', async () => {
    const plugin = makePlugin('sig', (wall) => {
      const count = wall.signal('count', { name: 'Count', type: 'number' });
      wall.action('set', {
        name: 'Set',
        input: z.object({ value: z.any().optional() }),
        run: ({ value }) => count.set(value as number),
      });
    });
    const host = hostPlugin(plugin);
    await host.act('set', { value: 4 });
    expect(host.signal('count')).toBe(4);
    await expect(host.act('set', { value: 'four' })).rejects.toThrow('takes a number');
    await expect(host.act('set', { value: Number.NaN })).rejects.toThrow('takes a number');
    await host.act('set', {});
    expect(host.signal('count')).toBeUndefined();
  });
});

describe('messages', () => {
  it('never show a secret', () => {
    const secret = 'https://cal.test/private-abc 123/basic.ics';
    const plugin = makePlugin('talky', (wall) => {
      wall.action('fail', {
        name: 'Fail',
        input: z.object({}),
        run: () => wall.log.warn(`Could not read ${secret} or ${encodeURIComponent(secret)}`),
      });
    });
    const host = hostPlugin(plugin, { secrets: [secret] });
    return host.act('fail').then(() => {
      expect(host.logs).toEqual([{ level: 'warn', message: 'Could not read *** or ***' }]);
    });
  });
});

describe('a plugin that needs settings first', () => {
  it('lists its screens but does not run', () => {
    const plugin = makePlugin('needy', (wall) => {
      wall.needs('Add a calendar link.');
      wall.screen(
        'word',
        wordScreen(() => [{ id: 'a', data: 'a' }]),
      );
      wall.job('job', { every: '1h' }, () => undefined);
    });
    const host = hostPlugin(plugin);
    expect(host.instance.needs).toBe('Add a calendar link.');
    expect(host.instance.screens.size).toBe(1);
    expect(host.items('word')).toEqual([]);
    expect(host.instance.jobStates).toEqual([]);
  });
});
