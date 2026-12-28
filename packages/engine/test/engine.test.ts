import { hash } from 'node:crypto';
import { type Bitmap, fromRgb565, toAscii } from '@flightdeck/canvas';
import {
  type Canvas,
  type ClockCard,
  definePlugin,
  type Plugin,
  type Scene,
  type Screen,
  type Signal,
  z,
} from '@flightdeck/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine } from '../src/engine.ts';
import type { Turn, WallCard } from '../src/show.ts';
import { openStore } from '../src/store.ts';
import { configurationOf, makePlugin, wordScreen } from './helpers.ts';

const start = Date.parse('2026-12-25T18:00:00Z');
const second = 1000;
const engines: Engine[] = [];

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
});

function build(plugins: readonly Plugin[], input: Record<string, unknown>, readTakes = 0) {
  const clock = { now: start };
  const logs: string[] = [];
  const engine = new Engine({
    library: { plugins: plugins.map((plugin) => ({ plugin, folder: '', builtIn: true })), broken: [] },
    store: openStore(':memory:'),
    media: { read: async () => undefined },
    now: () => {
      clock.now += readTakes;
      return clock.now - readTakes;
    },
  });
  engines.push(engine);
  engine.on('log', ({ plugin, level, message }) => logs.push(`${level} ${plugin}: ${message}`));
  engine.configure(configurationOf(input));
  const at = (seconds: number) => {
    clock.now = start + seconds * second;
    return engine.tick() ?? new Uint8Array();
  };
  const showing = (seconds: number) => {
    at(seconds);
    const { kind, screen, item } = engine.state().showing;
    return kind === 'idle' ? 'idle' : `${kind} ${screen ?? ''} ${item ?? ''}`;
  };
  return { engine, at, showing, logs, clock };
}

const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { on: true }]));
const entry = (screen: string, extra: Record<string, unknown> = {}) => ({ id: screen, screen, ...extra });
const isDark = (frame: Uint8Array) => frame.every((value) => value === 0);
const asText = (frame: Uint8Array) => toAscii(fromRgb565(frame, 128, 64));

const words = (id: string, list: string[], extra: { seconds?: number } = {}) =>
  makePlugin(id, (wall) => {
    wall.screen(
      'word',
      wordScreen(() => list.map((word) => ({ id: word, data: word, ...extra }))),
    );
  });

describe('turns', () => {
  it('shows each screen for its time and then moves on', () => {
    const { showing } = build([words('one', ['a']), words('two', ['b'])], {
      plugins: on('one', 'two'),
      playlist: [entry('one/word', { seconds: 5 }), entry('two/word', { seconds: 7 })],
      display: { theme: 'none' },
    });
    expect(showing(0)).toBe('turn one/word a');
    expect(showing(4.9)).toBe('turn one/word a');
    expect(showing(5)).toBe('turn two/word b');
    expect(showing(11.9)).toBe('turn two/word b');
    expect(showing(12)).toBe('turn one/word a');
  });

  it('shows the time and a hint when nothing is ready, and leaves it as soon as something is', () => {
    const list: string[] = [];
    const { showing, at } = build([words('one', list)], {
      plugins: on('one'),
      playlist: [entry('one/word')],
    });
    expect(showing(0)).toBe('idle');
    expect(isDark(at(0.1))).toBe(false);
    list.push('now');
    expect(showing(2)).toBe('turn one/word now');
  });

  it('skips entries whose own conditions do not hold', () => {
    const { showing } = build([words('one', ['a']), words('two', ['b'])], {
      plugins: on('one', 'two'),
      playlist: [
        entry('one/word', { seconds: 5, when: [{ type: 'days', days: [1] }] }),
        entry('two/word', { seconds: 5 }),
      ],
    });
    expect(showing(0)).toBe('turn two/word b');
    expect(showing(5)).toBe('turn two/word b');
  });

  it('ignores a screen whose plugin is off', () => {
    const { showing } = build([words('one', ['a'])], { plugins: {}, playlist: [entry('one/word')] });
    expect(showing(0)).toBe('idle');
  });

  it('draws newer data for the item that is on the wall', () => {
    const data = { word: 'old' };
    const plugin = makePlugin('one', (wall) => {
      wall.screen(
        'word',
        wordScreen(() => [{ id: 'same', data: data.word }]),
      );
    });
    const { at } = build([plugin], {
      plugins: on('one'),
      playlist: [entry('one/word', { seconds: 60 })],
      display: { theme: 'none' },
    });
    const before = asText(at(1));
    data.word = 'new';
    expect(asText(at(3))).not.toBe(before);
  });
});

const alerting = (id: string) => {
  const made: { screen?: Screen<unknown> } = {};
  const plugin = makePlugin(id, (wall) => {
    made.screen = wall.screen(
      'word',
      wordScreen(() => []),
    );
  });
  return {
    plugin,
    ring: (data: string, options: Parameters<Screen<unknown>['alert']>[1]) =>
      made.screen?.alert(data, options),
  };
};

describe('alerts', () => {
  const both = (alarm: Plugin, list = ['a', 'b']) =>
    build([words('one', list), alarm], {
      plugins: on('one', 'bell'),
      playlist: [entry('one/word', { seconds: 20 })],
      display: { theme: 'none' },
    });

  it('interrupts a turn and then gives the turn the rest of its time', () => {
    const { plugin, ring } = alerting('bell');
    const { showing } = both(plugin);
    expect(showing(0)).toBe('turn one/word a');
    expect(showing(5)).toBe('turn one/word a');
    ring('door', { id: 'door', seconds: 4 });
    expect(showing(5.1)).toBe('alert bell/word door');
    expect(showing(9)).toBe('alert bell/word door');
    expect(showing(9.2)).toBe('turn one/word a');
    expect(showing(23)).toBe('turn one/word a');
    expect(showing(24.5)).toBe('turn one/word b');
  });

  it('does not go back to an item that disappeared during the alert', () => {
    const { plugin, ring } = alerting('bell');
    const list = ['a', 'b'];
    const { showing } = both(plugin, list);
    expect(showing(0)).toBe('turn one/word a');
    ring('door', { id: 'door', seconds: 4 });
    expect(showing(1)).toBe('alert bell/word door');
    list.shift();
    expect(showing(5.1)).toBe('turn one/word b');
  });

  it('does not repeat an alert during its cooldown', () => {
    const { plugin, ring } = alerting('bell');
    const { showing } = both(plugin);
    showing(0);
    ring('door', { id: 'door', seconds: 3, cooldown: '1m' });
    expect(showing(1)).toBe('alert bell/word door');
    expect(showing(5)).toBe('turn one/word a');
    ring('door', { id: 'door', seconds: 3, cooldown: '1m' });
    expect(showing(6)).toBe('turn one/word a');
    showing(70);
    ring('door', { id: 'door', seconds: 3, cooldown: '1m' });
    expect(showing(70.1)).toBe('alert bell/word door');
  });

  it('lets an urgent alert interrupt a normal one, but not the other way round', () => {
    const { plugin, ring } = alerting('bell');
    const { showing } = both(plugin);
    showing(0);
    ring('news', { id: 'news', seconds: 10 });
    expect(showing(1)).toBe('alert bell/word news');
    ring('fire', { id: 'fire', seconds: 10, priority: 'urgent' });
    expect(showing(2)).toBe('alert bell/word fire');
    ring('mail', { id: 'mail', seconds: 10 });
    expect(showing(3)).toBe('alert bell/word fire');
    expect(showing(12.1)).toBe('alert bell/word mail');
  });

  it('drops an alert that waited too long', () => {
    const { plugin, ring } = alerting('bell');
    const { showing } = both(plugin);
    showing(0);
    ring('fire', { id: 'fire', seconds: 30, priority: 'urgent' });
    ring('goal', { id: 'goal', seconds: 5, expires: '10s' });
    expect(showing(1)).toBe('alert bell/word fire');
    expect(showing(31.1)).toBe('turn one/word a');
  });

  it('returns to a screen someone asked for', () => {
    const { plugin, ring } = alerting('bell');
    const { engine, showing } = both(plugin);
    showing(0);
    engine.showNow('one/word', { item: 'b', seconds: 60 });
    expect(showing(1)).toBe('asked one/word b');
    ring('door', { id: 'door', seconds: 4 });
    expect(showing(2)).toBe('alert bell/word door');
    expect(showing(6.1)).toBe('asked one/word b');
    expect(showing(64.9)).toBe('turn one/word b');
  });

  it('keeps a page that someone asked for as it was, also when its item is gone', () => {
    const { plugin, ring } = alerting('bell');
    const list = ['a', 'b'];
    const { engine, at, showing } = both(plugin, list);
    at(0);
    engine.showNow('one/word', { item: 'b', seconds: 60 });
    list.pop();
    expect(showing(5)).toBe('asked one/word b');
    ring('door', { id: 'door', seconds: 4 });
    expect(showing(6)).toBe('alert bell/word door');
    expect(showing(11)).toBe('asked one/word b');
  });
});

describe('a wall that is off', () => {
  it('is dark, and shows only urgent alerts', () => {
    const { plugin, ring } = alerting('bell');
    const { at, showing } = build([words('one', ['a']), plugin], {
      plugins: on('one', 'bell'),
      playlist: [entry('one/word')],
      display: { on: false },
    });
    expect(isDark(at(0))).toBe(true);
    ring('mail', { id: 'mail' });
    expect(isDark(at(1))).toBe(true);
    ring('fire', { id: 'fire', seconds: 5, priority: 'urgent' });
    expect(isDark(at(2))).toBe(false);
    expect(showing(3)).toBe('alert bell/word fire');
    expect(isDark(at(7.1))).toBe(true);
    expect(showing(8)).toBe('idle');
  });

  it('follows an automation, and starts with a fresh turn when it comes back', () => {
    const made: { home?: Signal<'boolean'> } = {};
    const presence = makePlugin('home', (wall) => {
      made.home = wall.signal('anyone', { name: 'Someone is home', type: 'boolean' });
    });
    const { at, showing } = build([words('one', ['a']), presence], {
      plugins: on('one', 'home'),
      playlist: [entry('one/word')],
      automations: [
        {
          id: 'away',
          name: 'Off when nobody is home',
          when: [{ type: 'signal', signal: 'home/anyone', test: 'is', value: false }],
          then: [{ type: 'power', on: false }],
        },
      ],
    });
    expect(isDark(at(0))).toBe(false);
    made.home?.set(false);
    expect(isDark(at(2))).toBe(true);
    made.home?.set(undefined);
    expect(isDark(at(4))).toBe(false);
    expect(showing(5)).toBe('turn one/word a');
  });
});

describe('a plugin that fails', () => {
  it('loses its turn, rests after three failures, and never stops the wall', () => {
    let calls = 0;
    const broken = makePlugin('bad', (wall) => {
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'x', data: 'x' }]),
        render: () => {
          calls += 1;
          throw new Error('no such thing');
        },
      });
    });
    const { showing, logs } = build([broken, words('one', ['a'])], {
      plugins: on('bad', 'one'),
      playlist: [entry('bad/word', { seconds: 3 }), entry('one/word', { seconds: 3 })],
    });
    for (let time = 0; time < 30; time += 1) expect(showing(time)).toBe('turn one/word a');
    expect(calls).toBe(3);
    expect(logs).toHaveLength(3);
    expect(logs[2]).toBe('error bad: word: no such thing It rests for 10 minutes.');
  });

  it('shows why setup() failed and keeps the others running', () => {
    const broken = makePlugin('bad', () => {
      throw new Error('cannot start');
    });
    const { engine, showing } = build([broken, words('one', ['a'])], {
      plugins: on('bad', 'one'),
      playlist: [entry('one/word')],
    });
    expect(showing(0)).toBe('turn one/word a');
    const info = engine.catalogue().find(({ id }) => id === 'bad');
    expect(info).toMatchObject({ status: 'broken', message: 'cannot start' });
  });

  it('draws the screen without a theme that fails', () => {
    const look = makePlugin('look', (wall) => {
      wall.theme('broken', {
        name: 'Broken',
        background: () => {
          throw new Error('no paint');
        },
      });
    });
    const { at, logs } = build([look, words('one', ['a'])], {
      plugins: on('look', 'one'),
      playlist: [entry('one/word')],
      display: { theme: 'look/broken' },
    });
    for (let time = 0; time < 10; time += 1) expect(isDark(at(time))).toBe(false);
    expect(logs).toHaveLength(3);
  });
});

function corner(frame: Uint8Array = new Uint8Array()): boolean[] {
  const picture: Bitmap = fromRgb565(frame, 128, 64);
  return [...picture.pixels.slice(-4, -1)].map((value) => value > 40);
}

describe('looks', () => {
  const seasonal = makePlugin('season', (wall) => {
    const fill = (color: string) => (canvas: { fill: (color: string) => unknown }) => void canvas.fill(color);
    wall.theme('winter', {
      name: 'Winter',
      dates: (year) => [{ from: `${year}-12-01`, to: `${year + 1}-02-28` }],
      background: fill('#0000ff'),
    });
    wall.theme('christmas', {
      name: 'Christmas',
      dates: (year) => [{ from: `${year}-12-24`, to: `${year}-12-26` }],
      background: fill('#ff0000'),
    });
  });

  it('uses the most specific theme of the day', () => {
    const { at, clock, engine } = build([seasonal, words('one', ['a'])], {
      plugins: on('season', 'one'),
      playlist: [entry('one/word')],
    });
    expect(corner(at(0))).toEqual([true, false, false]);
    clock.now = Date.parse('2027-01-20T18:00:00Z');
    expect(corner(engine.tick())).toEqual([false, false, true]);
    clock.now = Date.parse('2027-06-20T18:00:00Z');
    expect(corner(engine.tick())).toEqual([false, false, false]);
  });

  it('leaves the background out when the wall is so dim that LEDs lose its colours', () => {
    const { at } = build([seasonal, words('one', ['a'])], {
      plugins: on('season', 'one'),
      playlist: [entry('one/word')],
      display: { brightness: 10 },
    });
    expect(corner(at(0))).toEqual([false, false, false]);
  });

  it('fades from one screen to the next', () => {
    const { at } = build([words('one', ['WWWW']), words('two', ['W'])], {
      plugins: on('one', 'two'),
      playlist: [entry('one/word', { seconds: 5 }), entry('two/word', { seconds: 5 })],
      display: { theme: 'none' },
    });
    at(0);
    const before = at(4);
    expect(Buffer.compare(at(5), before)).toBe(0);
    const during = at(5.15);
    const after = at(6);
    expect(Buffer.compare(during, before)).not.toBe(0);
    expect(Buffer.compare(during, after)).not.toBe(0);
  });
});

describe('what other parts can ask of the engine', () => {
  const inputs: unknown[] = [];
  const talk = definePlugin({
    sdk: 1,
    id: 'talk',
    name: 'Talk',
    summary: 'Says things.',
    icon: 'star',
    category: 'tools',
    config: z.object({ word: z.string().max(5).default('hey').meta({ title: 'Word' }) }),
    setup: (wall) => {
      wall.screen(
        'word',
        wordScreen(() => [{ id: 'x', data: wall.config.word }]),
      );
      wall.action('say', {
        name: 'Say',
        input: z.object({ text: z.string().min(1) }),
        run: ({ text }, { source }) => {
          inputs.push([text, source]);
          return { said: text };
        },
      });
      wall.options('words', (query) => [{ value: query, label: query.toUpperCase() }]);
    },
  });
  const make = () => build([talk], { plugins: { talk: { on: true, config: { word: 'yo' } } } });

  it('runs an action after it checked the input', async () => {
    const { engine } = make();
    await expect(engine.act('talk/say', { text: 'hi' }, 'hook')).resolves.toEqual({ said: 'hi' });
    expect(inputs).toEqual([['hi', 'hook']]);
    await expect(engine.act('talk/say', { text: '' }, 'hook')).rejects.toThrow('text:');
    await expect(engine.act('talk/none', {}, 'hook')).rejects.toThrow('no action "none"');
    await expect(engine.act('nobody/none', {}, 'hook')).rejects.toThrow('no action "nobody/none"');
  });

  it('answers searches, checks settings, and lists everything', async () => {
    const { engine } = make();
    await expect(engine.search('talk', 'words', 'bo')).resolves.toEqual([{ value: 'bo', label: 'BO' }]);
    expect(engine.check('talk', { word: 'far too long' })).toEqual([
      { path: ['word'], message: expect.stringContaining('5') as string },
    ]);
    expect(engine.check('talk', { word: 'ok' })).toEqual([]);
    const [info] = engine.catalogue();
    expect(info).toMatchObject({
      id: 'talk',
      status: 'running',
      form: { properties: { word: { title: 'Word', default: 'hey' } } },
      screens: [{ key: 'talk/word', samples: ['One'] }],
      actions: [{ key: 'talk/say' }],
    });
    expect(() => structuredClone(engine.catalogue())).not.toThrow();
    expect(() => structuredClone(engine.state())).not.toThrow();
  });

  it('draws previews without touching what the wall shows', () => {
    const { engine, showing } = build([words('one', ['a']), talk], {
      plugins: on('one', 'talk'),
      playlist: [entry('one/word')],
    });
    const before = showing(0);
    const strip = engine.preview({ screen: 'talk/word', frames: 3 });
    expect(strip).toHaveLength(3 * 128 * 64 * 2);
    expect(isDark(strip.subarray(0, 128 * 64 * 2))).toBe(false);
    expect(showing(0.1)).toBe(before);
  });
});

describe('changing settings', () => {
  it('restarts only the plugins whose settings changed', () => {
    const starts: string[] = [];
    const counted = (id: string) =>
      makePlugin(
        id,
        (wall) => {
          starts.push(id);
          wall.screen(
            'word',
            wordScreen(() => [{ id: 'x', data: 'x' }]),
          );
        },
        { config: z.object({ word: z.string().default('') }) },
      );
    const { engine } = build([counted('one'), counted('two')], { plugins: on('one', 'two') });
    expect(starts).toEqual(['one', 'two']);
    engine.configure(
      configurationOf({ plugins: { one: { on: true, config: { word: 'x' } }, two: { on: true } } }),
    );
    expect(starts).toEqual(['one', 'two', 'one']);
    engine.configure(
      configurationOf({
        plugins: { one: { on: true, config: { word: 'x' } }, two: { on: true } },
        display: { brightness: 5 },
      }),
    );
    expect(starts).toEqual(['one', 'two', 'one']);
  });

  it('does not run a plugin that is held', () => {
    const { engine, showing } = build([words('one', ['a'])], {
      plugins: on('one'),
      playlist: [entry('one/word')],
    });
    expect(showing(0)).toBe('turn one/word a');
    engine.configure(
      configurationOf({ plugins: on('one'), playlist: [entry('one/word')] }, { held: { one: 'It froze.' } }),
    );
    expect(showing(1)).toBe('idle');
    expect(engine.catalogue()[0]).toMatchObject({ status: 'held', message: 'It froze.' });
  });

  it('leaves idle immediately when configure enables a playable screen', () => {
    const { engine, showing } = build([words('one', ['a'])], {});
    expect(showing(0)).toBe('idle');
    engine.configure(configurationOf({ plugins: on('one'), playlist: [entry('one/word')] }));
    expect(showing(0.1)).toBe('turn one/word a');
  });
});

describe('secrets', () => {
  it('appear in no message, state or error that leaves the engine', async () => {
    const secret = 'https://cal.test/private-abc/basic.ics';
    const leaks = makePlugin('leaks', (wall) => {
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'x', data: 'x' }]),
        render: () => {
          throw new Error(`render ${secret}`);
        },
      });
      wall.action('fail', {
        name: 'Fail',
        input: z.object({}),
        run: () => {
          throw new Error(`act ${secret}`);
        },
      });
    });
    const fails = makePlugin('fails', () => {
      throw new Error(`setup ${secret}`);
    });
    const { engine, logs, at } = build([leaks, fails], {});
    logs.length = 0;
    engine.configure(
      configurationOf(
        { plugins: on('leaks', 'fails'), playlist: [entry('leaks/word')] },
        { secrets: { leaks: [secret], fails: [secret] } },
      ),
    );
    at(0);
    await expect(engine.act('leaks/fail', {}, 'hook')).rejects.toThrow('act ***');
    const everything = JSON.stringify([logs, engine.state(), engine.catalogue()]);
    expect(everything).toContain('render ***');
    expect(everything).toContain('setup ***');
    expect(everything).not.toContain('private-abc');
  });
});

describe('pages that stand still', () => {
  type Mark = boolean | { after: number } | undefined;

  function still(
    mark: Mark,
    data: { value: unknown } = { value: 'a' },
    others: readonly Plugin[] = [],
    input: Record<string, unknown> = {},
  ) {
    const calls = { render: 0 };
    const items = new Map<unknown, { id: string; data: unknown }>();
    const itemOf = (value: unknown) => {
      const item = items.get(value) ?? { id: 'same', data: value };
      items.set(value, item);
      return item;
    };
    const plugin = makePlugin('calm', (wall) => {
      const word = wordScreen(() => [itemOf(data.value)]);
      wall.screen('word', {
        ...word,
        ...(mark === undefined ? {} : { still: mark }),
        render: (canvas, scene) => {
          calls.render += 1;
          const seen = `${JSON.stringify(scene.data)} ${Math.floor(scene.t)} ${scene.now.getUTCSeconds()}`;
          canvas.text(seen, 2, 2, { font: 'md', color: 'white' });
        },
      });
    });
    const built = build([plugin, ...others], {
      plugins: on('calm', ...others.map(({ id }) => id)),
      playlist: [entry('calm/word', { seconds: 300 })],
      display: { theme: 'none' },
      ...input,
    });
    const run = (from: number, to: number, each: (t: number) => void = () => undefined) => {
      const frames: string[] = [];
      for (let frame = Math.round(from * 12); frame < Math.round(to * 12); frame += 1) {
        each(frame / 12);
        frames.push(asText(built.at(frame / 12)));
      }
      return frames;
    };
    return { ...built, calls, run, data };
  }

  it('are drawn once a second', () => {
    const { calls, run } = still(true);
    run(0, 10);
    expect(calls.render).toBe(10);
    run(10, 60);
    expect(calls.render).toBe(60);
  });

  it('are drawn all the time when the page does not say that it stands still', () => {
    const { calls, run } = still(undefined);
    run(0, 10);
    expect(calls.render).toBe(120);
  });

  it('are drawn all the time while they come in, and then once a second', () => {
    const { calls, run } = still({ after: 1 });
    run(0, 1);
    expect(calls.render).toBe(12);
    run(1, 10);
    expect(calls.render).toBe(21);
  });

  it('are drawn when the second of the clock changes and when the second of the page does', () => {
    const { calls, run } = still(true);
    run(0.5, 10.5);
    expect(calls.render).toBe(20);
  });

  it('look on every tick like a page that is drawn every time, also when the data changes', () => {
    const list = ['c'];
    const scores = (page: ReturnType<typeof still>) =>
      page.run(0.5, 125, (t) => {
        if (t >= 3.5) page.data.value = 'b';
        if (t >= 61.25) page.data.value = list;
        if (t >= 90) page.data.value = 'd';
      });
    const [calm, busy] = [still(true), still(undefined)];
    expect(scores(calm)).toEqual(scores(busy));
    expect(calm.calls.render).toBeLessThan(busy.calls.render / 4);
    const [late, early] = [still({ after: 2 }), still(undefined)];
    expect(scores(late)).toEqual(scores(early));
  });

  it('show a new item on the tick that brought it, also inside a second', () => {
    const ticks = (page: ReturnType<typeof still>) =>
      [0, 1.1, 2.001, 2.101].map((t) => {
        if (t > 2.05) page.data.value = 'b';
        return asText(page.at(t));
      });
    const [calm, busy] = [ticks(still(true)), ticks(still(undefined))];
    expect(calm).toEqual(busy);
    expect(calm[3]).not.toBe(calm[2]);
  });

  it.each(['none', 'paint/plain'])(
    'keep their picture when the plugin draws on the canvas later (theme: %s)',
    (theme) => {
      const held: { canvas?: Canvas } = {};
      const paints = makePlugin('paint', (wall) => {
        wall.theme('plain', { name: 'Plain', palette: { text: [255, 255, 255] } });
        wall.screen('word', {
          ...wordScreen(() => [{ id: 'same', data: 'a' }]),
          still: true,
          render: (canvas) => {
            held.canvas = canvas;
            canvas.fill('#ff0000');
          },
        });
      });
      const { at } = build([paints], {
        plugins: on('paint'),
        playlist: [entry('paint/word', { seconds: 300 })],
        display: { theme },
      });
      expect(Buffer.from(at(0.1)).readUInt16LE(0)).toBe(0xf800);
      held.canvas?.fill('#0000ff');
      expect(Buffer.from(at(0.2)).readUInt16LE(0)).toBe(0xf800);
    },
  );

  it('keep their picture when somebody who listens changes the picture it got, or gives it away', () => {
    const paints = makePlugin('paint', (wall) => {
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'same', data: 'a' }]),
        still: true,
        render: (canvas) => canvas.fill('#ff0000'),
      });
    });
    const { at, engine } = build([paints], {
      plugins: on('paint'),
      playlist: [entry('paint/word', { seconds: 300 })],
      display: { theme: 'none' },
    });
    const heard: Uint8Array[] = [];
    engine.on('frame', (frame) => heard.push(frame));
    at(0.1);
    expect(heard).toHaveLength(1);
    heard[0]?.fill(0);
    expect(Buffer.from(at(0.2)).readUInt16LE(0)).toBe(0xf800);
    structuredClone(heard[0], { transfer: [heard[0]?.buffer as ArrayBuffer] });
    expect(Buffer.from(at(0.3)).readUInt16LE(0)).toBe(0xf800);
    expect(Buffer.from(at(1.1)).readUInt16LE(0)).toBe(0xf800);
    expect(heard).toHaveLength(1);
  });

  it('give the caller and those who listen each a picture of their own', () => {
    const paints = makePlugin('paint', (wall) => {
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'same', data: 'a' }]),
        still: true,
        render: (canvas) => canvas.fill('#ff0000'),
      });
    });
    const { engine } = build([paints], {
      plugins: on('paint'),
      playlist: [entry('paint/word', { seconds: 300 })],
      display: { theme: 'none' },
    });
    const heard: Uint8Array[] = [];
    engine.on('frame', (frame) => heard.push(frame));
    const mine = engine.picture();
    expect(heard).toHaveLength(1);
    mine.fill(0);
    expect(Buffer.from(heard[0] ?? []).readUInt16LE(0)).toBe(0xf800);
    const again = engine.picture();
    structuredClone(heard[0], { transfer: [heard[0]?.buffer as ArrayBuffer] });
    expect(again).toHaveLength(128 * 64 * 2);
    expect(Buffer.from(again).readUInt16LE(0)).toBe(0xf800);
  });

  it('do not stop the show when reading their mark fails', () => {
    let reads = 0;
    const still = {
      get after(): number {
        reads += 1;
        if (reads > 1) throw new Error('no mark today');
        return 0;
      },
    };
    const odd = makePlugin('odd', (wall) => {
      wall.screen('word', { ...wordScreen(() => [{ id: 'same', data: 'a' }]), still });
    });
    const { showing, logs } = build([odd, words('two', ['b'])], {
      plugins: on('odd', 'two'),
      playlist: [entry('odd/word', { seconds: 5 }), entry('two/word', { seconds: 5 })],
    });
    expect(showing(0)).toBe('turn two/word b');
    expect(logs.join('\n')).toContain('no mark today');
  });

  it('keep their picture when the caller draws on the picture it got', () => {
    const held: { canvas?: Canvas } = {};
    const paints = makePlugin('paint', (wall) => {
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'same', data: 'a' }]),
        still: true,
        render: (canvas) => {
          held.canvas = canvas;
          canvas.fill('#ff0000');
        },
      });
    });
    const { at } = build([paints], {
      plugins: on('paint'),
      playlist: [entry('paint/word', { seconds: 300 })],
      display: { theme: 'none' },
    });
    const first = at(0.1);
    expect(Buffer.from(first).readUInt16LE(0)).toBe(0xf800);
    first.fill(0);
    expect(Buffer.from(at(0.2)).readUInt16LE(0)).toBe(0xf800);
    at(0.3).fill(0);
    expect(Buffer.from(at(0.4)).readUInt16LE(0)).toBe(0xf800);
  });

  it('follow a theme whose colour changed in place', () => {
    const palette = { text: [255, 0, 0] as [number, number, number] };
    const looks = makePlugin('look', (wall) => {
      wall.theme('one', { name: 'One', palette });
      wall.screen('word', {
        ...wordScreen(() => [{ id: 'same', data: 'a' }]),
        still: true,
        render: (canvas, { theme }) => void canvas.rect(0, 0, 9, 9, theme.text),
      });
    });
    const { at } = build([looks], {
      plugins: on('look'),
      playlist: [entry('look/word', { seconds: 300 })],
      display: { theme: 'look/one' },
    });
    const before = Buffer.from(at(0.1)).readUInt16LE(0);
    palette.text[1] = 255;
    expect([before, Buffer.from(at(0.2)).readUInt16LE(0)]).toEqual([0xf800, 0xffe0]);
  });

  it('show within a second what a plugin changed in its data without giving a new item', () => {
    const list = ['old'];
    const [calm, busy] = [still(true, { value: list }), still(undefined, { value: ['new'] })];
    const before = calm.run(0, 5.5).at(-1);
    list[0] = 'new';
    expect(calm.run(5.5, 6).at(-1)).toBe(before);
    busy.run(0, 6);
    expect(calm.run(6, 6.1)).toEqual(busy.run(6, 6.1));
  });

  it('are drawn again after a change of settings', () => {
    const { engine, calls, run } = still(true);
    run(0, 0.5);
    engine.configure(
      configurationOf({
        plugins: on('calm'),
        playlist: [entry('calm/word', { seconds: 300 })],
        display: { theme: 'none', clock: false },
      }),
    );
    run(0.5, 1);
    expect(calls.render).toBe(2);
  });

  it('are not changed by a transition that paints on the page it gets', () => {
    const stains = makePlugin('stain', (wall) => {
      wall.screen(
        'word',
        wordScreen(() => [{ id: 'first', data: 'first' }]),
      );
      wall.transition('red', {
        name: 'Red',
        seconds: 0.5,
        render: (canvas, { to }) => {
          to.pixels.fill(255);
          canvas.fill('#ff0000');
        },
      });
    });
    const pages = (mark: Mark) =>
      still(mark, { value: 'a' }, [stains], {
        playlist: [entry('stain/word', { seconds: 3 }), entry('calm/word', { seconds: 300 })],
        display: { theme: 'none', transition: 'stain/red' },
      }).run(0, 7);
    const [calm, busy] = [pages(true), pages(undefined)];
    expect(calm).toEqual(busy);
    expect(new Set(busy).size).toBeGreaterThan(3);
  });
});

describe('the fade that walls do themselves', () => {
  const fading = { pictures: true, cards: false, fades: true };
  const blending = { pictures: true, cards: false };

  function pages(input: Record<string, unknown> = {}, second: readonly string[] = ['b']) {
    const built = build([words('one', ['a']), words('two', [...second])], {
      plugins: on('one', 'two'),
      playlist: [entry('one/word', { seconds: 5 }), entry('two/word', { seconds: 5 })],
      display: { theme: 'none' },
      ...input,
    });
    const heard: { readonly at: number; readonly text: string; readonly turn: Turn | undefined }[] = [];
    built.engine.on('frame', (frame, turn) =>
      heard.push({ at: (built.clock.now - start) / 1000, text: asText(frame), turn }),
    );
    const run = (from: number, to: number) => {
      for (let frame = Math.round(from * 12); frame < Math.round(to * 12); frame += 1) built.at(frame / 12);
    };
    return { ...built, heard, run };
  }

  it('costs one picture for a change of page, marked with the length of the fade', () => {
    const { engine, heard, run } = pages();
    engine.setAudience(fading);
    run(0, 4.9);
    heard.length = 0;
    run(4.9, 9.9);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ at: 5, turn: { fade: 0.45 } });
    run(9.9, 14.9);
    expect(heard.map(({ turn }) => turn?.fade)).toEqual([0.45, 0.45]);
    expect((heard[1]?.turn?.turn ?? 0) - (heard[0]?.turn?.turn ?? 0)).toBe(1);
  });

  it.each([
    ['at once', 2, 0.45],
    ['after the time of the fade', 5, undefined],
  ])('is asked for when the first picture of the page comes %s', (_name, next, fade) => {
    const { engine, heard, run, at } = pages();
    engine.setAudience(fading);
    run(0, 2);
    heard.length = 0;
    engine.skip();
    at(next);
    expect(heard).toHaveLength(1);
    expect(heard[0]?.turn).toBeDefined();
    expect(heard[0]?.turn?.fade).toBe(fade);
    expect(engine.state().showing.screen).toBe('two/word');
  });

  it('is done by the server for an audience that cannot fade', () => {
    const { engine, heard, run } = pages();
    engine.setAudience(blending);
    run(0, 4.9);
    heard.length = 0;
    run(4.9, 9.9);
    expect(heard.length).toBeGreaterThan(3);
    expect(heard.every(({ turn }) => turn !== undefined && turn.fade === undefined)).toBe(true);
    expect(new Set(heard.map(({ turn }) => turn?.turn)).size).toBe(1);
  });

  it('is left out when the pages change without a transition', () => {
    const { engine, heard, run } = pages({ display: { theme: 'none', transition: 'none' } });
    engine.setAudience(fading);
    run(0, 4.9);
    heard.length = 0;
    run(4.9, 9.9);
    expect(heard).toHaveLength(1);
    expect(heard[0]?.turn?.fade).toBeUndefined();
  });

  it('sends nothing at all when the next page looks the same', () => {
    const { engine, heard, run } = pages({}, ['a']);
    engine.setAudience(fading);
    run(0, 4.9);
    heard.length = 0;
    run(4.9, 9.9);
    expect(heard).toHaveLength(0);
    run(9.9, 14.9);
    expect(heard).toHaveLength(0);
  });

  it('is chosen once for a change of page, whatever the audience does after it', () => {
    const { engine, heard, run } = pages();
    engine.setAudience(fading);
    run(0, 4.9);
    heard.length = 0;
    run(4.9, 5.05);
    engine.setAudience(blending);
    run(5.05, 9.9);
    expect(heard.map(({ turn }) => turn?.fade)).toEqual([0.45, undefined]);
    expect(new Set(heard.map(({ text }) => text)).size).toBe(1);
    heard.length = 0;
    run(9.9, 10.2);
    engine.setAudience(fading);
    run(10.2, 14.9);
    expect(heard.length).toBeGreaterThan(3);
    expect(heard.every(({ turn }) => turn?.fade === undefined)).toBe(true);
    expect(new Set(heard.map(({ text }) => text)).size).toBeGreaterThan(2);
  });

  it.each([
    ['skips', (engine: Engine) => engine.skip()],
    [
      'is asked for a page',
      (engine: Engine) => {
        const other = engine.state().showing.screen === 'one/word' ? 'two/word' : 'one/word';
        engine.showNow(other, { seconds: 5 });
      },
    ],
  ])('goes by the audience of the moment when somebody %s', (_name, change) => {
    const { engine, heard, run } = pages();
    engine.setAudience(fading);
    run(0, 2);
    heard.length = 0;
    engine.setAudience(blending);
    change(engine);
    run(2, 4);
    expect(heard.length).toBeGreaterThan(3);
    expect(heard.every(({ turn }) => turn?.fade === undefined)).toBe(true);
    run(4, 4.9);
    heard.length = 0;
    engine.setAudience(fading);
    change(engine);
    run(4.9, 5.9);
    expect(heard.map(({ turn }) => turn?.fade)).toEqual([0.45]);
  });

  it.each([
    ['chosen for the display', { theme: 'none', transition: 'moves/slide' }],
    ['of the theme', { theme: 'moves/sliding', transition: 'auto' }],
  ])('is left to the server when the transition %s is not the plain fade', (_name, display) => {
    const drawn: number[] = [];
    const moves = makePlugin('moves', (wall) => {
      wall.theme('sliding', { name: 'Sliding', transition: 'moves/slide' });
      wall.transition('slide', {
        name: 'Slide',
        seconds: 2,
        render: (canvas, { from, to, part }) => {
          drawn.push(part);
          canvas.draw(from, Math.round(-128 * part), 0);
          canvas.draw(to, Math.round(128 - 128 * part), 0);
        },
      });
    });
    const built = build([moves, words('one', ['a']), words('two', ['b'])], {
      plugins: on('moves', 'one', 'two'),
      playlist: [entry('one/word', { seconds: 5 }), entry('two/word', { seconds: 5 })],
      display,
    });
    const turns: (Turn | undefined)[] = [];
    built.engine.on('frame', (_frame, turn) => turns.push(turn));
    built.engine.setAudience(fading);
    for (let frame = 0; frame < 4.9 * 12; frame += 1) built.at(frame / 12);
    turns.length = drawn.length = 0;
    for (let frame = Math.round(4.9 * 12); frame < 9.9 * 12; frame += 1) built.at(frame / 12);
    expect(drawn.length).toBeGreaterThan(20);
    expect(turns.length).toBeGreaterThan(10);
    expect(turns.every((turn) => turn !== undefined && turn.fade === undefined)).toBe(true);
  });

  it.each([
    ['skips', (engine: Engine) => engine.skip()],
    ['is asked for a page', (engine: Engine) => engine.showNow('two/word', { seconds: 5 })],
  ])(
    'is left to the server when a theme with its own transition comes and somebody %s at once',
    (_name, act) => {
      const drawn: number[] = [];
      const moves = makePlugin('moves', (wall) => {
        wall.theme('sliding', { name: 'Sliding', transition: 'moves/slide' });
        wall.transition('slide', {
          name: 'Slide',
          seconds: 2,
          render: (canvas, { from, to, part }) => {
            drawn.push(part);
            canvas.draw(from, Math.round(-128 * part), 0);
            canvas.draw(to, Math.round(128 - 128 * part), 0);
          },
        });
      });
      const settings = (theme: string) => ({
        plugins: on('moves', 'one', 'two'),
        playlist: [entry('one/word', { seconds: 60 }), entry('two/word', { seconds: 60 })],
        display: { theme, transition: 'auto' },
      });
      const built = build([moves, words('one', ['a']), words('two', ['b'])], settings('none'));
      const turns: (Turn | undefined)[] = [];
      built.engine.on('frame', (_frame, turn) => turns.push(turn));
      built.engine.setAudience(fading);
      for (let frame = 0; frame < 24; frame += 1) built.at(frame / 12);
      turns.length = 0;
      built.engine.configure(configurationOf(settings('moves/sliding')));
      act(built.engine);
      for (let frame = 24; frame < 60; frame += 1) built.at(frame / 12);
      expect(drawn.length).toBeGreaterThan(15);
      expect(turns.length).toBeGreaterThan(10);
      expect(turns.every((turn) => turn !== undefined && turn.fade === undefined)).toBe(true);
    },
  );

  it('is left to the server when an automation brings such a theme and a page, and the clock moves between the two', () => {
    const drawn: number[] = [];
    const made: { home?: Signal<'boolean'> } = {};
    const moves = makePlugin('moves', (wall) => {
      made.home = wall.signal('anyone', { name: 'Someone is home', type: 'boolean' });
      wall.theme('sliding', { name: 'Sliding', transition: 'moves/slide' });
      wall.transition('slide', {
        name: 'Slide',
        seconds: 2,
        render: (canvas, { from, to, part }) => {
          drawn.push(part);
          canvas.draw(from, Math.round(-128 * part), 0);
          canvas.draw(to, Math.round(128 - 128 * part), 0);
        },
      });
    });
    const built = build(
      [moves, words('one', ['a']), words('two', ['b'])],
      {
        plugins: on('moves', 'one', 'two'),
        playlist: [entry('one/word', { seconds: 60 })],
        display: { theme: 'none', transition: 'auto' },
        automations: [
          {
            id: 'home',
            name: 'Slide in when somebody comes home',
            when: [{ type: 'signal', signal: 'moves/anyone', test: 'is', value: true }],
            then: [
              { type: 'theme', theme: 'moves/sliding' },
              { type: 'show', screen: 'two/word', seconds: 20 },
            ],
          },
        ],
      },
      1,
    );
    const turns: (Turn | undefined)[] = [];
    built.engine.on('frame', (_frame, turn) => turns.push(turn));
    built.engine.setAudience(fading);
    for (let frame = 0; frame < 24; frame += 1) built.at(frame / 12);
    turns.length = 0;
    made.home?.set(true);
    for (let frame = 24; frame < 72; frame += 1) built.at(frame / 12);
    expect(built.engine.state().showing.screen).toBe('two/word');
    expect(drawn.length).toBeGreaterThan(15);
    expect(turns.length).toBeGreaterThan(10);
    expect(turns.every((turn) => turn !== undefined && turn.fade === undefined)).toBe(true);
  });

  it('numbers the pages of an engine that started again apart from those before', () => {
    const turnsOf = (life: number) => {
      const clock = { now: start };
      const plugins = [words('one', ['a']), words('two', ['b'])];
      const engine = new Engine({
        library: { plugins: plugins.map((plugin) => ({ plugin, folder: '', builtIn: true })), broken: [] },
        store: openStore(':memory:'),
        media: { read: async () => undefined },
        now: () => clock.now,
        life,
      });
      engines.push(engine);
      const turns: number[] = [];
      engine.on('frame', (_frame, turn) => turns.push(turn?.turn ?? -1));
      engine.configure(
        configurationOf({
          plugins: on('one', 'two'),
          playlist: [entry('one/word', { seconds: 5 }), entry('two/word', { seconds: 5 })],
          display: { theme: 'none', transition: 'none' },
        }),
      );
      for (let at = 0; at < 60; at += 1) {
        clock.now = start + at * second;
        engine.tick();
      }
      return turns;
    };
    const [first, again, later] = [turnsOf(1), turnsOf(2), turnsOf(3)];
    expect(first.length).toBeGreaterThan(10);
    expect(new Set(first).size).toBe(first.length);
    expect(first.filter((turn) => again.includes(turn) || later.includes(turn))).toEqual([]);
    expect(again.filter((turn) => later.includes(turn))).toEqual([]);
  });

  it('is not asked for after a page that the walls drew themselves, or when such a page ends early', () => {
    const made = makePlugin('face', (wall) => {
      const word = wordScreen(() => [{ id: 'now', data: 'server' }]);
      wall.screen('clock', {
        ...word,
        card: () => ({
          kind: 'clock',
          until: start + 7_000,
          weekday: 'FRIDAY',
          date: 'DEC 25',
          hour12: true,
          seconds: true,
        }),
      });
    });
    const built = build([made, words('one', ['a'])], {
      plugins: on('face', 'one'),
      playlist: [entry('one/word', { seconds: 5 }), entry('face/clock', { seconds: 5 })],
      display: { theme: 'none' },
    });
    const heard: string[] = [];
    built.engine.on('card', (card) => heard.push(card ? 'card' : 'no card'));
    built.engine.on('frame', (_frame, turn) =>
      heard.push(turn?.fade === undefined ? 'picture' : 'faded picture'),
    );
    built.engine.setAudience({ pictures: false, cards: true, fades: true });
    for (let frame = 0; frame < 9.9 * 12; frame += 1) built.at(frame / 12);
    expect(heard).toEqual(['no card', 'picture', 'card', 'no card', 'picture']);
  });
});

describe('pages that the wall draws itself', () => {
  const cardsOnly = { pictures: false, cards: true };
  const pictures = { pictures: true, cards: false };
  const both = { pictures: true, cards: true };
  const looks = makePlugin('look', (wall) => {
    const palette = { accent: [1, 2, 3] as const };
    wall.theme('plain', { name: 'Plain', palette });
    wall.theme('behind', { name: 'Behind', palette, background: (canvas) => void canvas.fill('#0000ff') });
    wall.theme('front', {
      name: 'Front',
      palette,
      decorate: (canvas) => void canvas.pixel(127, 63, '#ff0000'),
    });
  });

  function clockPlugin(change: (scene: Scene<unknown>) => Partial<ClockCard> = () => ({})) {
    const calls = { render: 0 };
    const plugin = makePlugin('face', (wall) => {
      const word = wordScreen(() => [{ id: 'now', data: 'server' }]);
      wall.screen('clock', {
        ...word,
        render: (canvas, scene) => {
          calls.render += 1;
          word.render(canvas, scene);
        },
        card: (scene) => {
          const card = {
            kind: 'clock',
            until: start + 3_600_000,
            weekday: 'FRIDAY',
            date: 'DEC 25',
            hour12: true,
            seconds: true,
          } as const;
          return Object.defineProperties({ ...card }, Object.getOwnPropertyDescriptors(change(scene)));
        },
      });
    });
    return { plugin, calls };
  }

  function play(
    made: ReturnType<typeof clockPlugin>,
    input: Record<string, unknown> = {},
    others: readonly Plugin[] = [],
  ) {
    const built = build([made.plugin, words('one', ['a']), ...others], {
      plugins: on('face', 'one', ...others.map(({ id }) => id)),
      playlist: [entry('face/clock', { seconds: 5 }), entry('one/word', { seconds: 5 })],
      display: { theme: 'none' },
      ...input,
    });
    const heard: (WallCard | 'nothing' | 'picture')[] = [];
    built.engine.on('card', (card) => heard.push(card ?? 'nothing'));
    built.engine.on('frame', () => heard.push('picture'));
    return { ...built, heard, calls: made.calls };
  }

  const kinds = (heard: readonly (WallCard | string)[]) =>
    heard.map((entry) => (typeof entry === 'string' ? entry : 'card'));

  it('cost the server no drawing when every wall can draw them', () => {
    const { engine, at, heard, calls } = play(clockPlugin());
    engine.setAudience(cardsOnly);
    for (let time = 0; time < 5; time += 0.25) expect(at(time)).toHaveLength(0);
    expect(calls.render).toBe(0);
    expect(kinds(heard)).toEqual(['card']);
    expect(heard[0]).toMatchObject({
      card: { kind: 'clock', weekday: 'FRIDAY' },
      palette: { text: [255, 255, 255] },
    });
    expect(asText(at(5))).toContain('#');
    expect(kinds(heard)).toEqual(['card', 'nothing', 'picture']);
    at(10);
    at(15);
    expect(kinds(heard)).toEqual(['card', 'nothing', 'picture', 'card', 'nothing', 'picture']);
    expect(calls.render).toBe(0);
  });

  it('are still drawn for a viewer, and change without a fade when nobody else looks', () => {
    const { engine, at, heard, calls } = play(clockPlugin());
    engine.setAudience(both);
    at(0);
    expect(kinds(heard)).toEqual(['card', 'picture']);
    expect(calls.render).toBe(1);
    engine.setAudience(cardsOnly);
    at(1);
    const next = asText(at(5));
    expect(asText(at(5.2))).toBe(next);
  });

  it('are followed without a fade when the last viewer leaves right before the page changes', () => {
    const { engine, at } = play(clockPlugin());
    engine.setAudience(both);
    at(0);
    at(4.9);
    engine.setAudience(cardsOnly);
    const next = asText(at(5));
    expect(asText(at(5.2))).toBe(next);
    expect(asText(at(7))).toBe(next);
  });

  it.each(['none', 'look/behind', 'look/front'])(
    'do not change a single picture for a wall that cannot draw them (theme %s)',
    (theme) => {
      const film = (audience: typeof both) => {
        const { engine, at } = play(clockPlugin(), { display: { theme } }, [looks]);
        const pictures: string[] = [];
        engine.on('frame', (frame) => {
          const picture = hash('sha1', frame);
          if (pictures.at(-1) !== picture) pictures.push(picture);
        });
        engine.setAudience(audience);
        for (let time = 0; time < 21; time += 1 / 12) at(time);
        return pictures;
      };
      const before = film({ pictures: true, cards: false });
      expect(before.length).toBeGreaterThan(4);
      expect(film(both)).toEqual(before);
    },
  );

  it('stay pictures while no wall can draw them', () => {
    const { at, heard, calls } = play(clockPlugin());
    at(0);
    at(1);
    expect(kinds(heard)).toEqual(['nothing', 'picture']);
    expect(calls.render).toBe(2);
  });

  it('are drawn again as soon as somebody needs pictures', () => {
    const { engine, at, heard } = play(clockPlugin());
    engine.setAudience(cardsOnly);
    at(0);
    engine.setAudience(both);
    at(0.1);
    engine.setAudience(cardsOnly);
    at(0.2);
    engine.setAudience(both);
    at(0.3);
    expect(kinds(heard)).toEqual(['card', 'picture', 'picture']);
  });

  it('can be looked at once without drawing them all the time', () => {
    const { engine, at, calls } = play(clockPlugin());
    engine.setAudience(cardsOnly);
    at(0);
    expect(asText(engine.picture())).toContain('#');
    at(1);
    expect(calls.render).toBe(1);
  });

  it.each(['plain', 'behind', 'front'])('take only the colours of a theme (%s)', (theme) => {
    const { engine, at, heard, calls } = play(clockPlugin(), { display: { theme: `look/${theme}` } }, [
      looks,
    ]);
    engine.setAudience(cardsOnly);
    at(0);
    at(1);
    expect(kinds(heard)).toEqual(['card']);
    expect(heard[0]).toMatchObject({ palette: { text: [255, 255, 255], accent: [1, 2, 3] } });
    expect(calls.render).toBe(0);
  });

  it.each([
    ['nobody else is there', { pictures: true, cards: false }],
    ['another wall draws the page itself', both],
  ])('keep the whole theme on a wall that needs pictures when %s', (_who, audience) => {
    const first = (theme: string) => {
      const { engine, at } = play(clockPlugin(), { display: { theme } }, [looks]);
      engine.setAudience(audience);
      return corner(at(0));
    };
    expect(first('look/plain')).toEqual([false, false, false]);
    expect(first('look/behind')).toEqual([false, false, true]);
    expect(first('look/front')).toEqual([true, false, false]);
  });

  it('leave the theme on the pages that are pictures', () => {
    const { engine, at } = play(clockPlugin(), { display: { theme: 'look/front' } }, [looks]);
    engine.setAudience(cardsOnly);
    expect(at(0)).toHaveLength(0);
    expect(corner(at(5))).toEqual([true, false, false]);
  });

  it.each([
    ['letters that the wall does not have', { date: '25 D\u00c9C.' }],
    ['a text that is too long for a card', { weekday: 'W'.repeat(25) }],
    ['a number that is not one', { until: Number.NaN }],
    ['facts that ran out', { until: start }],
  ])('are pictures when they have %s', (_reason, change) => {
    const { engine, at, heard, calls } = play(clockPlugin(() => change));
    engine.setAudience(cardsOnly);
    at(0);
    expect(kinds(heard)).toEqual(['nothing', 'picture']);
    expect(calls.render).toBe(1);
  });

  it('say once why the wall cannot draw them, and again only after it could', () => {
    const date = { now: '25 D\u00c9C.' };
    const { engine, at, logs, heard } = play(
      clockPlugin(() => ({ date: date.now })),
      { playlist: [entry('face/clock', { seconds: 5 })] },
    );
    engine.setAudience(cardsOnly);
    for (let time = 0; time < 1000; time += 5) at(time);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn face: clock: The wall cannot draw this page itself \(date: .+\)\. /);
    date.now = 'DEC 25';
    at(1000);
    expect(heard.at(-1)).toMatchObject({ card: { date: 'DEC 25' } });
    date.now = 'F\u00c9VR.';
    at(1005);
    at(1010);
    expect(logs).toHaveLength(2);
  });

  it('do not say it again after a page without a card, or with one that ran out', () => {
    const wrong = { date: '25 D\u00c9C.' };
    const next: { now: Partial<ClockCard> | undefined } = { now: wrong };
    const face = makePlugin('face', (wall) => {
      wall.screen('clock', {
        ...wordScreen(() => [{ id: 'now', data: 'server' }]),
        card: () =>
          next.now && {
            kind: 'clock',
            until: start + 3_600_000,
            weekday: 'FRIDAY',
            date: 'DEC 25',
            hour12: true,
            seconds: true,
            ...next.now,
          },
      });
    });
    const { engine, at, logs } = build([face], {
      plugins: on('face'),
      playlist: [entry('face/clock', { seconds: 5 })],
      display: { theme: 'none' },
    });
    engine.setAudience(cardsOnly);
    [wrong, undefined, wrong, { until: start }, wrong].forEach((change, step) => {
      next.now = change;
      at(step);
    });
    expect(logs).toHaveLength(1);
    next.now = {};
    at(6);
    next.now = wrong;
    at(7);
    expect(logs).toHaveLength(2);
  });

  it.each([
    ['walls draw it themselves', cardsOnly],
    ['somebody gets pictures', both],
  ])('end when their facts are gone, not at the end of their turn, while %s', (_who, audience) => {
    const facts = { left: [{ id: 'now', data: 'server' }] };
    const face = makePlugin('face', (wall) => {
      wall.screen('clock', {
        ...wordScreen(() => facts.left),
        card: () => ({
          kind: 'clock',
          until: start + 100_000,
          weekday: 'FRIDAY',
          date: 'DEC 25',
          hour12: true,
          seconds: true,
        }),
      });
    });
    const { engine, showing } = build([face, words('one', ['a'])], {
      plugins: on('face', 'one'),
      playlist: [entry('face/clock', { seconds: 300 }), entry('one/word', { seconds: 5 })],
      display: { theme: 'none' },
    });
    engine.setAudience(audience);
    expect(showing(0)).toBe('turn face/clock now');
    expect(showing(98)).toBe('turn face/clock now');
    facts.left = [];
    expect(showing(99)).toBe('turn one/word a');
    expect(showing(110)).toBe('turn one/word a');
  });

  it('stay cards until the second that they run out', () => {
    const { engine, at, heard } = play(clockPlugin(() => ({ until: start + 4000 })));
    engine.setAudience(cardsOnly);
    at(3.99);
    expect(kinds(heard)).toEqual(['card']);
    at(4);
    expect(kinds(heard)).toEqual(['card', 'nothing', 'picture']);
  });

  function dayPlugin(turnOver: number, ends = Number.POSITIVE_INFINITY) {
    const clock = { now: () => 0 };
    const reading = { takes: 0 };
    const facts = () => ({ day: clock.now() < turnOver ? 'MONDAY' : 'TUESDAY', until: turnOver });
    const plugin = makePlugin('face', (wall) => {
      wall.screen('clock', {
        ...wordScreen(() => []),
        samples: [{ name: 'Default', data: { day: 'SAMPLE', until: 0 } }],
        items: () => {
          const found = clock.now() < ends ? [{ id: 'now', data: facts() }] : [];
          built.clock.now += reading.takes;
          return found;
        },
        render: (canvas, { data }: Scene<ReturnType<typeof facts>>) =>
          void canvas.text(data.day, 2, 2, { color: '#ffffff' }),
        card: ({ data }: Scene<ReturnType<typeof facts>>) => ({
          kind: 'clock',
          until: Math.min(ends, data.day === 'MONDAY' ? data.until : start + 3_600_000),
          weekday: data.day,
          date: 'DEC 25',
          hour12: true,
          seconds: true,
        }),
      });
    });
    const built = build([plugin, words('one', ['a']), ringing.plugin], {
      plugins: on('face', 'one', 'bell'),
      playlist: [entry('one/word', { seconds: 5 })],
      display: { theme: 'none', transition: 'none' },
    });
    clock.now = () => built.clock.now;
    const heard: string[] = [];
    built.engine.on('card', (card) =>
      heard.push(card?.card.kind === 'clock' ? card.card.weekday : 'no card'),
    );
    return { ...built, heard, reading };
  }
  const ringing = alerting('bell');

  it('go from one day to the next in one step when they were asked for', () => {
    const { engine, at, heard, showing } = dayPlugin(start + 60_000);
    engine.setAudience(cardsOnly);
    at(0);
    engine.showNow('face/clock', { seconds: 300 });
    for (let time = 0.1; time < 120; time += 0.3) expect(at(time)).toHaveLength(0);
    expect(heard).toEqual(['no card', 'MONDAY', 'TUESDAY']);
    expect(showing(120)).toBe('asked face/clock now');
  });

  it.each([
    ['somebody asks for them right before', cardsOnly],
    ['the first wall that draws them arrives', pictures],
  ])('are never those of the day before when %s', (_when, before) => {
    const { engine, at, heard } = dayPlugin(start + 60_000);
    engine.setAudience(before);
    at(0);
    if (before === pictures) {
      engine.showNow('face/clock', { seconds: 300 });
      at(59.1);
    }
    at(59.95);
    if (before === cardsOnly) engine.showNow('face/clock', { seconds: 300 });
    engine.setAudience(cardsOnly);
    heard.length = 0;
    expect(at(60)).toHaveLength(0);
    expect(heard).toEqual(['TUESDAY']);
  });

  it('are never those of the day before when the day ends while their facts are read', () => {
    const { engine, at, heard, reading, clock } = dayPlugin(start + 60_000);
    engine.setAudience(cardsOnly);
    at(0);
    clock.now = start + 59_950;
    reading.takes = 100;
    engine.showNow('face/clock', { seconds: 300 });
    reading.takes = 0;
    heard.length = 0;
    expect(at(60.1)).toHaveLength(0);
    expect(heard).toEqual(['TUESDAY']);
  });

  it('end at once when they are asked for right before their facts are gone', () => {
    const { engine, at, heard, showing, clock } = dayPlugin(start + 3_600_000, start + 60_000);
    engine.setAudience(cardsOnly);
    at(0);
    heard.length = 0;
    clock.now = start + 59_950;
    engine.showNow('face/clock', { seconds: 300 });
    expect(showing(60)).toBe('turn one/word a');
    expect(heard).toEqual([]);
  });

  it('are pictures when they always say a time in the past, and are not asked for more often', () => {
    let asked = 0;
    const face = makePlugin('face', (wall) => {
      wall.screen('clock', {
        ...wordScreen(() => {
          asked += 1;
          return [{ id: 'now', data: 'server' }];
        }),
        card: () => ({
          kind: 'clock',
          until: start - 1000,
          weekday: 'FRIDAY',
          date: 'DEC 25',
          hour12: true,
          seconds: true,
        }),
      });
    });
    const { engine, at } = build([face], {
      plugins: on('face'),
      playlist: [entry('face/clock', { seconds: 100 })],
      display: { theme: 'none' },
    });
    engine.setAudience(cardsOnly);
    for (let time = 0; time < 10; time += 0.1) expect(asText(at(time))).toContain('#');
    expect(asked).toBeLessThanOrEqual(12);
  });

  it('draw the new day at once for a viewer', () => {
    const { engine, at } = dayPlugin(start + 60_500);
    engine.setAudience(both);
    engine.showNow('face/clock', { seconds: 300 });
    at(59.9);
    const before = asText(at(60.4));
    expect(asText(at(60.5))).not.toBe(before);
  });

  it('end when they were asked for and their facts are gone, also behind an alert', () => {
    const { engine, showing } = dayPlugin(start + 3_600_000, start + 60_000);
    engine.setAudience(cardsOnly);
    engine.showNow('face/clock', { seconds: 300 });
    expect(showing(59.9)).toBe('asked face/clock now');
    expect(showing(60)).toBe('turn one/word a');

    const other = dayPlugin(start + 3_600_000, start + 60_000);
    other.engine.setAudience(cardsOnly);
    other.engine.showNow('face/clock', { seconds: 300 });
    expect(other.showing(50)).toBe('asked face/clock now');
    ringing.ring('door', { id: 'door', seconds: 12 });
    expect(other.showing(51)).toBe('alert bell/word door');
    expect(other.showing(63)).toBe('turn one/word a');
  });

  it('stay up as a sample for as long as they were asked for', () => {
    const { engine, showing } = dayPlugin(start + 60_000, start + 60_000);
    engine.setAudience(cardsOnly);
    engine.showNow('face/clock', { sample: 0, seconds: 300 });
    expect(showing(200)).toBe('asked face/clock sample-0');
  });

  it.each([
    [
      'made',
      (): Partial<ClockCard> => {
        throw new Error('no card today');
      },
    ],
    [
      'read',
      (): Partial<ClockCard> => ({
        get until(): number {
          throw new Error('no card today');
        },
      }),
    ],
  ])('are pictures for ten minutes when their values cannot be %s', (_step, fail) => {
    const broken = { now: true };
    const { engine, at, logs, heard, showing } = play(
      clockPlugin(() => (broken.now ? fail() : {})),
      { playlist: [entry('face/clock', { seconds: 5 })] },
    );
    engine.setAudience(cardsOnly);
    for (let time = 0; time < 590; time += 5) expect(showing(time)).toBe('turn face/clock now');
    expect(kinds(heard)).toEqual(['nothing', 'picture']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('no card today The page is streamed for 10 minutes.');
    broken.now = false;
    at(601);
    expect(kinds(heard)).toEqual(['nothing', 'picture', 'card']);
  });

  it('make way for an alert and for the dark', () => {
    const { plugin, ring } = alerting('bell');
    const { engine, at, heard } = play(clockPlugin(), {}, [plugin]);
    engine.setAudience(cardsOnly);
    at(0);
    ring('door', { id: 'door', seconds: 2 });
    expect(isDark(at(1))).toBe(false);
    at(3);
    expect(kinds(heard)).toEqual(['card', 'nothing', 'picture', 'card']);
    engine.configure(
      configurationOf({
        plugins: on('face', 'one', 'bell'),
        playlist: [entry('face/clock', { seconds: 5 })],
        display: { theme: 'none', on: false },
      }),
    );
    expect(isDark(at(4))).toBe(true);
    expect(kinds(heard)).toEqual(['card', 'nothing', 'picture', 'card', 'nothing', 'picture']);
  });
});
