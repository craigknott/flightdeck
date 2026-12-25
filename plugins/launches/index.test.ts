import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import launches from './index.ts';

const launch = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Mission ${id}`,
  provider: { name: 'SpaceX' },
  vehicle: { name: 'Falcon 9' },
  pad: { location: { name: 'Vandenberg SFB', statename: 'California', country: 'United States' } },
  t0: '2026-12-25T19:00Z',
  win_open: null,
  est_date: { month: null },
  ...extra,
});

const host = (list: unknown[], config = {}) =>
  hostPlugin(launches, { config, now: '2026-12-25T18:00:00Z', answer: () => ({ result: list }) });

describe('launches', () => {
  it('shows the next ones and leaves out those without any time', async () => {
    const plugin = host([launch(1), launch(2, { t0: null }), launch(3), launch(4)]);
    await plugin.run();
    expect(plugin.items('next').map(({ id }) => id)).toEqual(['1', '3']);
    expect(plugin.signal('minutes')).toBe(60);
  });

  it('gives an unnamed mission a readable name', async () => {
    const plugin = host([launch(1, { name: 'TBD', vehicle: { name: 'Unconfirmed Vehicle' } })]);
    await plugin.run();
    expect(plugin.items('next')[0]?.data).toMatchObject({ mission: 'SpaceX mission', rocket: 'SpaceX' });
  });

  it('keeps only launches from the wanted places', async () => {
    const other = { location: { name: 'Jiuquan', statename: null, country: 'China' } };
    const plugin = host([launch(1, { pad: other }), launch(2)], { only: 'florida, california' });
    await plugin.run();
    expect(plugin.items('next').map(({ id }) => id)).toEqual(['2']);
  });

  it('announces a launch once its time is close, and drops it after liftoff', async () => {
    const plugin = host([launch(1)]);
    await plugin.run();
    expect(plugin.alerts).toHaveLength(0);
    plugin.setNow('2026-12-25T18:51:00Z');
    await plugin.run('watch');
    expect(plugin.alerts.map(({ options }) => options.id)).toEqual(['1']);
    plugin.setNow('2026-12-25T19:03:00Z');
    expect(plugin.items('next')).toEqual([]);
  });

  it('uses the start of the window when there is no liftoff time', async () => {
    const plugin = host([launch(1, { t0: null, win_open: '2026-12-25T18:05Z' })]);
    await plugin.run();
    expect(plugin.alerts.map(({ options }) => options.id)).toEqual(['1']);
  });

  it('does not announce a launch whose date is an estimate', async () => {
    const plugin = host([launch(1, { t0: '2026-12-25T18:05Z', est_date: { month: 12 } })]);
    await plugin.run();
    expect(plugin.items('next')[0]?.data).toMatchObject({ exact: false });
    expect(plugin.alerts).toHaveLength(0);
  });
});
