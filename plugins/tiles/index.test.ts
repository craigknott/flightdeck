import { hostPlugin, type TestAnswer, type TestRequest } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import type { View } from './draw.ts';
import tiles from './index.ts';
import { asNumber, asText, parsePath, readPath } from './path.ts';

const start = '2026-12-25T18:00:00Z';
const at = (path: string, value: unknown) => readPath(value, parsePath(path));

const host = (
  list: Record<string, unknown>[],
  answer: (request: TestRequest) => TestAnswer = () => undefined,
  extra: Partial<Parameters<typeof hostPlugin>[1]> = {},
) => hostPlugin(tiles, { config: { tiles: list }, now: start, answer, ...extra });

const price = { title: 'Coin', address: 'https://example.com/coin.json', path: 'data.amount' };
const views = (plugin: ReturnType<typeof host>) => plugin.items('tile').map(({ data }) => data as View);

describe('the path reader', () => {
  const data = {
    items: [
      { name: 'Total', value: 7, tags: ['a', 'b'] },
      { name: 'Red Line', value: 'Normal Service' },
      { name: 3, value: true },
    ],
    'odd.key': { deep: [[1, 2], [3]] },
  };

  it('follows names, positions, and filters', () => {
    expect(at('items[0].value', data)).toBe(7);
    expect(at('items[-1].value', data)).toBe(true);
    expect(at('items[name=Total].tags[1]', data)).toBe('b');
    expect(at('items[name = "Red Line"].value', data)).toBe('Normal Service');
    expect(at('items[name=3].value', data)).toBe(true);
    expect(at('["odd.key"].deep[0][1]', data)).toBe(2);
    expect(at('$.items[1].name', data)).toBe('Red Line');
    expect(at('', 12)).toBe(12);
  });

  it('gives nothing for a path that leads nowhere', () => {
    expect(at('items[9].value', data)).toBeUndefined();
    expect(at('items[name=Blue].value', data)).toBeUndefined();
    expect(at('items.value', data)).toBeUndefined();
    expect(at('missing.deeper.still', data)).toBeUndefined();
    expect(at('items[0].value.more', data)).toBeUndefined();
    expect(at('a.b', null)).toBeUndefined();
  });

  it('never reaches what the JSON does not hold itself', () => {
    expect(at('constructor', {})).toBeUndefined();
    expect(at('__proto__.polluted', {})).toBeUndefined();
    expect(at('items.length', data)).toBeUndefined();
    expect(at('toString', 'text')).toBeUndefined();
    expect(at('items[constructor=x]', data)).toBeUndefined();
  });

  it('refuses paths that it cannot read, and endless ones', () => {
    expect(() => parsePath('a..b')).toThrow('cannot be read');
    expect(() => parsePath('a[0')).toThrow('cannot be read');
    expect(() => parsePath('a.')).toThrow('cannot be read');
    expect(() => parsePath('a'.repeat(201))).toThrow('longer than 200');
    expect(() => parsePath(Array.from({ length: 30 }, () => 'a').join('.'))).toThrow('cannot be read');
  });

  it('turns answers into numbers and short texts', () => {
    expect(asNumber('49,879.85')).toBe(49_879.85);
    expect(asNumber('about -3.5 degrees')).toBe(-3.5);
    expect(asNumber(true)).toBe(1);
    expect(asNumber('none')).toBeUndefined();
    expect(asNumber(Number.NaN)).toBeUndefined();
    expect(asNumber({ value: 1 })).toBeUndefined();
    expect(asText('  two\n lines ')).toBe('two lines');
    expect(asText(['a'])).toBeUndefined();
    expect(asText('x'.repeat(900))).toHaveLength(300);
  });
});

describe('tiles', () => {
  it('reads a number that the source sends as text, and remembers the readings', async () => {
    let amount = '49,879.85';
    const plugin = host([{ ...price, layout: 'chart', unit: '$', digits: 2 }], () => ({ data: { amount } }));
    await plugin.run('read-coin');
    amount = '50100';
    plugin.setNow('2026-12-25T18:15:00Z');
    await plugin.run('read-coin');
    expect(views(plugin)).toMatchObject([{ title: 'Coin', value: 50_100, history: [49_879.85, 50_100] }]);
    expect(plugin.signal('coin')).toBe(50_100);
    const again = host([{ ...price, layout: 'chart' }], () => undefined, { store: plugin.store });
    again.setNow('2026-12-25T18:20:00Z');
    expect(views(again)[0]?.history).toEqual([49_879.85, 50_100]);
  });

  it('finds a text with a filter', async () => {
    const routes = { CTARoutes: { RouteInfo: [{ Route: 'Red Line', RouteStatus: 'Normal Service' }] } };
    const plugin = host(
      [
        {
          title: 'Red Line',
          address: 'https://example.com/routes',
          path: 'CTARoutes.RouteInfo[Route=Red Line].RouteStatus',
          layout: 'text',
        },
      ],
      () => routes,
    );
    await plugin.run('read-red-line');
    expect(views(plugin)[0]).toMatchObject({ text: 'Normal Service', value: undefined });
    expect(plugin.signal('red-line')).toBe('Normal Service');
  });

  it('uses the whole answer when there is no path', async () => {
    const plugin = host(
      [{ title: 'Tank', address: 'https://example.com/level.txt', unit: '%' }],
      () => ' 81.5 %\n',
    );
    await plugin.run('read-tank');
    expect(views(plugin)[0]?.value).toBe(81.5);
  });

  it('says what is wrong when the value is missing, and shows nothing', async () => {
    const plugin = host([price], () => ({ data: {} }));
    await expect(plugin.run('read-coin')).rejects.toThrow(
      '"Coin" has no value at "data.amount". Check the path in the settings.',
    );
    expect(plugin.items('tile')).toEqual([]);
    expect(plugin.signal('coin')).toBeUndefined();
  });

  it('says so when a number tile finds words, or when the answer is not JSON', async () => {
    const words = host([price], () => ({ data: { amount: 'closed' } }));
    await expect(words.run('read-coin')).rejects.toThrow('"Coin" found "closed", which is not a number.');
    const page = host([price], () => '<html>Sign in</html>');
    await expect(page.run('read-coin')).rejects.toThrow('did not send JSON');
    const huge = host([{ ...price, path: '' }], () => 'x'.repeat(2_000_001));
    await expect(huge.run('read-coin')).rejects.toThrow('more than 2 MB');
  });

  it('names the tile when its source fails, and drops the old value after three missed readings', async () => {
    let up = true;
    const plugin = host([{ ...price, minutes: 10 }], () =>
      up ? { data: { amount: 5 } } : new Response('', { status: 500 }),
    );
    await plugin.run('read-coin');
    up = false;
    plugin.setNow('2026-12-25T18:10:00Z');
    await expect(plugin.run('read-coin')).rejects.toThrow('Coin: example.com answered 500');
    plugin.setNow('2026-12-25T18:31:00Z');
    await plugin.run('expire');
    expect(views(plugin)).toHaveLength(1);
    expect(plugin.signal('coin')).toBe(5);
    plugin.setNow('2026-12-25T18:32:00Z');
    await plugin.run('expire');
    expect(plugin.items('tile')).toEqual([]);
    expect(plugin.signal('coin')).toBeUndefined();
  });

  it('sends the header with the key, and refuses a header it cannot read without repeating it', async () => {
    const plugin = host(
      [{ ...price, header: 'Authorization: Bearer abc123' }],
      () => ({ data: { amount: 1 } }),
      {
        secrets: ['Authorization: Bearer abc123'],
      },
    );
    await plugin.run('read-coin');
    expect(plugin.requests[0]?.headers.get('authorization')).toBe('Bearer abc123');
    const broken = host([{ ...price, header: 'abc123secret' }], () => ({ data: { amount: 1 } }));
    const failure = await broken.run('read-coin').catch((cause: unknown) => String(cause));
    expect(failure).toContain('must look like "Authorization: Bearer abc123"');
    expect(failure).not.toContain('abc123secret');
    expect(broken.requests).toEqual([]);
  });

  it('takes a pushed value, shows its age, and forgets it after a day', async () => {
    const plugin = host([{ title: 'Steps today', layout: 'goal', goal: 10_000 }]);
    expect(plugin.items('tile')).toEqual([]);
    expect(await plugin.act('push', { tile: 'Steps today', value: 8421 }, 'hook')).toEqual({
      tile: 'Steps today',
      value: 8421,
      text: '8421',
    });
    await plugin.act('push', { tile: 'steps-today', text: '9,000 steps' }, 'hook');
    expect(views(plugin)[0]).toMatchObject({ value: 9000, pushed: true, history: [8421, 9000] });
    expect(plugin.signal('steps-today')).toBe(9000);
    plugin.setNow('2026-12-26T17:59:00Z');
    expect(views(plugin)).toHaveLength(1);
    plugin.setNow('2026-12-26T18:00:00Z');
    await plugin.run('expire');
    expect(plugin.items('tile')).toEqual([]);
    expect(plugin.signal('steps-today')).toBeUndefined();
  });

  it('refuses a push that names no tile or carries nothing', async () => {
    const plugin = host([{ title: 'Steps today' }, { title: 'Note', layout: 'text' }]);
    await expect(plugin.act('push', { tile: 'Stairs', value: 1 })).rejects.toThrow(
      'There is no tile named "Stairs". The tiles are "Steps today", "Note".',
    );
    await expect(plugin.act('push', { tile: 'Steps today' })).rejects.toThrow('Send a "value"');
    await expect(plugin.act('push', { tile: 'Steps today', text: 'many' })).rejects.toThrow('not a number');
    await expect(plugin.act('push', { tile: 'Steps today', value: 'x' })).rejects.toThrow();
    await expect(plugin.act('push', { value: 3 })).rejects.toThrow('There is no tile named ""');
    await plugin.act('push', { tile: 'Note', text: 'Dinner at 6' });
    expect(views(plugin)).toMatchObject([{ title: 'Note', text: 'Dinner at 6' }]);
  });

  it('interrupts once when the value crosses the limit, and again only after it came back', async () => {
    const plugin = host([{ title: 'Freezer', alert: 'above', limit: -10, digits: 1 }]);
    for (const value of [-18, -9.5, -4, -12, -3]) await plugin.act('push', { tile: 'Freezer', value });
    expect(plugin.alerts.map(({ options, data }) => [options.id, (data as View).value])).toEqual([
      ['freezer-limit', -9.5],
      ['freezer-limit', -3],
    ]);
    const below = host([{ title: 'Tank', alert: 'below', limit: 20 }]);
    for (const value of [50, 20, 19, 5]) await below.act('push', { tile: 'Tank', value });
    expect(below.alerts.map(({ data }) => (data as View).value)).toEqual([19]);
    const quiet = host([{ title: 'Tank', limit: 20 }]);
    await quiet.act('push', { tile: 'Tank', value: 500 });
    expect(quiet.alerts).toEqual([]);
  });

  it('does not interrupt again after a restart while the value is still beyond the limit', async () => {
    const list = [{ title: 'Freezer', alert: 'above', limit: -10 }];
    const first = host(list);
    await first.act('push', { tile: 'Freezer', value: -2 });
    const second = host(list, () => undefined, { store: first.store });
    await second.act('push', { tile: 'Freezer', value: -1 });
    expect(first.alerts).toHaveLength(1);
    expect(second.alerts).toEqual([]);
  });

  it('gives two tiles with the same title their own names, and a tile without a title a number', () => {
    const plugin = host([{ title: 'Pool' }, { title: 'Pool' }, {}]);
    expect([...plugin.instance.signals.keys()]).toEqual(['pool', 'pool-2', 'tile-3']);
  });

  it('asks for what is missing in the settings', () => {
    expect(host([]).instance.needs).toBe('Add a tile in the settings.');
    expect(host([{ title: 'Pool', address: 'example.com/pool' }]).instance.needs).toBe(
      'The web address of "Pool" must start with https:// or http://.',
    );
    expect(host([{ title: 'Pool', path: 'a..b' }]).instance.needs).toContain(
      'Pool: The path "a..b" cannot be read',
    );
  });

  it('reads at the pace that each tile asks for', () => {
    const plugin = host([price, { title: 'Pushed only' }]);
    expect(plugin.instance.jobNames).toEqual(['read-coin', 'expire']);
  });
});
