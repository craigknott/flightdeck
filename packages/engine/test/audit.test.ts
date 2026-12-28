import { type Canvas, definePlugin, field, type Plugin, type ThemeSpec, z } from '@flightdeck/sdk';
import { describe, expect, it } from 'vitest';
import { auditPlugin } from '../src/audit.ts';

type Definition = Parameters<typeof definePlugin>[0];

const sound = (extra: Partial<Definition> = {}): Plugin =>
  definePlugin({
    sdk: 1,
    id: 'planted',
    name: 'Planted',
    summary: 'A plugin with one planted defect.',
    icon: 'star',
    category: 'tools',
    config: z.object({}),
    setup: () => undefined,
    ...extra,
  });

const drawing = (render: (canvas: Canvas, t: number) => void, name = 'Example'): Plugin =>
  sound({
    setup: (wall) => {
      wall.screen('main', {
        name: 'Main',
        samples: [{ name, data: {} }],
        items: () => [],
        render: (canvas, { t }) => render(canvas, t),
      });
    },
  });

const dressed = (spec: Partial<ThemeSpec>): Plugin =>
  sound({ setup: (wall) => wall.theme('look', { name: 'Look', ...spec }) });

const fine = (canvas: Canvas) => canvas.text('A fine picture', 4, 20);

const found = (plugin: Plugin) => auditPlugin(plugin, { slowMs: 400 }).join('\n');

describe('auditPlugin', () => {
  it('has no complaints about a sound plugin', () => {
    expect(auditPlugin(drawing(fine))).toEqual([]);
    expect(
      auditPlugin(
        dressed({ background: (canvas) => canvas.gradient(0, 0, 128, 64, ['#101840', '#000000']) }),
      ),
    ).toEqual([]);
  });

  it.each<[string, RegExp, (canvas: Canvas, t: number) => void]>([
    [
      'text past the edge',
      /"A fine picture that is much too long" runs off/,
      (canvas) => canvas.text('A fine picture that is much too long', 4, 20),
    ],
    ['text below the bottom', /"Low" runs off/, (canvas) => canvas.text('Low', 4, 60)],
    [
      'texts on top of each other',
      /"First" and "Second" overlap/,
      (canvas) => {
        canvas.text('First', 4, 20);
        canvas.text('Second', 10, 22);
      },
    ],
    [
      'dark text',
      /"Hidden" is too dark/,
      (canvas) => {
        fine(canvas);
        canvas.text('Hidden', 4, 40, { color: '#101418' });
      },
    ],
    ['an empty picture', /almost nothing is lit/, () => undefined],
    [
      'a strobe',
      /flashes \d+(\.\d)? times in a second/,
      (canvas, t) => {
        canvas.fill(Math.floor(t * 12) % 2 === 0 ? '#ffffff' : '#000000');
        canvas.text('A fine picture', 4, 20, { color: '#ff0000' });
      },
    ],
    [
      'a failing drawing',
      /screen main, sample "Example": broken on purpose/,
      () => {
        throw new Error('broken on purpose');
      },
    ],
  ])('finds %s', (_name, message, render) => {
    expect(found(drawing(render))).toMatch(message);
  });

  it('finds a card that a wall cannot read', () => {
    const plugin = (weekday: string) =>
      sound({
        setup: (wall) => {
          wall.screen('main', {
            name: 'Main',
            samples: [{ name: 'Example', data: {} }],
            items: () => [],
            render: fine,
            card: () => ({ kind: 'clock', until: 0, weekday, date: '', hour12: true, seconds: true }),
          });
        },
      });
    expect(found(plugin('FRIDAY'))).toBe('');
    expect(found(plugin('\u91d1\u66dc\u65e5'))).toMatch(/screen main, sample "Example": .*card.*weekday/);
  });

  it('finds a page that says it stands still and does not', () => {
    const marked = (
      still: boolean | { after: number },
      render: (canvas: Canvas, t: number, now: Date) => void,
      now?: string,
      seconds?: number,
    ) =>
      sound({
        setup: (wall) => {
          wall.screen('main', {
            name: 'Main',
            still,
            ...(seconds === undefined ? {} : { seconds }),
            samples: [{ name: 'Example', data: {}, ...(now === undefined ? {} : { now }) }],
            items: () => [],
            render: (canvas, { t, now }) => render(canvas, t, now),
          });
        },
      });
    const slides = (canvas: Canvas, t: number) => canvas.text('A fine picture', 4 + Math.min(8, t * 8), 20);
    expect(found(marked(true, fine))).toBe('');
    expect(found(marked({ after: 1 }, slides))).toBe('');
    expect(found(marked(true, slides))).toMatch(
      /stands still, but its picture moves between two seconds \(0 s\)/,
    );
    expect(found(marked({ after: 0.5 }, slides))).toMatch(/moves between two seconds \(0.5 s\)/);
    expect(found(marked({ after: 10 }, fine))).toMatch(/"still" needs a time from 0 to under 10 s/);
    expect(found(marked({ after: -1 }, fine))).toMatch(/"still" needs a time/);
    expect(found(marked(true, fine, undefined, Number.POSITIVE_INFINITY))).toMatch(/"still" needs a time/);
    for (const wrong of [
      null,
      {},
      { after: '0' },
      { after: Number.NaN },
      { after: Number.POSITIVE_INFINITY },
      1,
      'yes',
    ])
      expect(found(marked(wrong as unknown as boolean, fine))).toMatch(/"still" needs a time/);
    const ticks = (canvas: Canvas, _t: number, now: Date) => canvas.text(`${now.getUTCSeconds()} s`, 4, 20);
    const late = (canvas: Canvas, t: number) => canvas.text(t < 7.5 ? 'Before' : 'After', 4, 20);
    expect(found(marked(true, ticks))).toBe('');
    expect(found(marked(true, ticks, '2026-12-25T18:00:00.500Z'))).toBe('');
    expect(found(marked(true, ticks, '1969-12-31T23:59:59.916Z'))).toBe('');
    expect(found(marked(true, late, '2026-12-25T18:00:00.500Z'))).toBe('');
    const later = (canvas: Canvas, t: number) => canvas.text(t < 7.75 ? 'Before' : 'After', 4, 20);
    expect(found(marked(true, later, '2026-12-25T18:00:00.500Z'))).toMatch(
      /moves between two seconds \(7.5 s\)/,
    );
    expect(found(marked(true, late))).toMatch(/moves between two seconds \(7 s\)/);
  });

  it('finds a drawing that is not the same twice', () => {
    let calls = 0;
    expect(
      found(
        drawing((canvas) => {
          calls += 1;
          fine(canvas);
          canvas.pixel(calls % 128, 50, 'red');
        }),
      ),
    ).toMatch(/two drawings of the same moment differ/);
  });

  it('finds a drawing that changes its data', () => {
    const plugin = sound({
      setup: (wall) => {
        wall.screen('main', {
          name: 'Main',
          samples: [{ name: 'Example', data: { list: [3, 1, 2] } }],
          items: () => [],
          render: (canvas, { data }) => {
            data.list.sort();
            fine(canvas);
          },
        });
      },
    });
    expect(found(plugin)).toMatch(/read only|not extensible/i);
  });

  it('finds a slow drawing', () => {
    const plugin = drawing((canvas) => {
      const until = performance.now() + 12;
      while (performance.now() < until);
      fine(canvas);
    });
    expect(auditPlugin(plugin, { slowMs: 5 }).join('\n')).toMatch(/takes \d+\.\d ms to draw/);
  });

  it('finds a drawing that needs the clock text', () => {
    const plugin = sound({
      setup: (wall) => {
        wall.screen('main', {
          name: 'Main',
          samples: [{ name: 'Example', data: {} }],
          items: () => [],
          render: (canvas, { clock }) => {
            canvas.text((clock as string).padEnd(9, '.'), 4, 20);
          },
        });
      },
    });
    expect(found(plugin)).toMatch(/null/);
  });

  it('finds work done during setup', () => {
    const plugin = sound({
      network: ['example.com'],
      credits: [{ name: 'Example', url: 'https://example.com' }],
      setup: (wall) => {
        void wall.fetch.text('https://example.com/').catch(() => undefined);
      },
    });
    expect(found(plugin)).toMatch(/setup\(\) only registers things\. Move fetching into a job/);
  });

  it('finds a setup that fails without a location', () => {
    const plugin = sound({
      setup: ({ place }) => {
        if (!place.located) throw new Error('where are you?');
      },
    });
    expect(found(plugin)).toMatch(/setup without a location: .*where are you/);
  });

  it('finds settings without a title, also inside lists', () => {
    const plugin = sound({
      config: z.object({
        plain: z.string().default(''),
        people: field.list('People', z.object({ age: z.int() })),
      }),
    });
    const text = found(plugin);
    expect(text).toMatch(/"plain" has no title/);
    expect(text).toMatch(/"people\.age" has no title/);
  });

  it('finds a source without a credit and a summary that is no sentence', () => {
    expect(found(sound({ network: ['example.com'] }))).toMatch(/names no source/);
    expect(found(sound({ summary: 'No full stop' }))).toMatch(/full stop/);
    expect(found(sound({ network: ['https://example.com/'] }))).toMatch(/is not a host name/);
  });

  it('finds a hook example that its own action refuses', () => {
    const plugin = sound({
      setup: (wall) =>
        wall.action('say', {
          name: 'Say',
          input: z.object({ text: z.string().max(3) }),
          hook: { guide: 'Send a text.', example: { text: 'too long' } },
          run: () => undefined,
        }),
    });
    expect(found(plugin)).toMatch(/hook example does not fit/);
  });

  it.each<[string, RegExp, Partial<ThemeSpec>]>([
    [
      'a busy background',
      /hard to read|too bright/,
      {
        background: (canvas) => canvas.gradient(0, 0, 128, 64, ['#ffffff', '#c0c0c0']),
      },
    ],
    [
      'a decoration over everything',
      /decoration covers \d+%/,
      { decorate: (canvas) => canvas.fill('#404040') },
    ],
    [
      'dates in the wrong year',
      /starts in another year/,
      {
        dates: () => [{ from: '2020-01-01', to: '2020-01-02' }],
      },
    ],
    [
      'dates in the wrong order',
      /is after/,
      {
        dates: (year) => [{ from: `${year}-05-02`, to: `${year}-05-01` }],
      },
    ],
    ['dates without a year', /not two full dates/, { dates: () => [{ from: '05-01', to: '05-02' }] }],
  ])('finds a theme with %s', (_name, message, spec) => {
    expect(found(dressed(spec))).toMatch(message);
  });

  it('finds a transition that jumps', () => {
    const plugin = sound({
      setup: (wall) => {
        wall.transition('jump', { name: 'Jump', seconds: 9, render: (canvas) => canvas.fill('#ff0000') });
      },
    });
    const text = found(plugin);
    expect(text).toMatch(/between 0\.2 and 3 seconds/);
    expect(text).toMatch(/does not start with the old picture/);
    expect(text).toMatch(/does not end with the new picture/);
  });
});
