import { hostPlugin } from '@flightdeck/engine/testing';
import { isFullDate } from '@flightdeck/sdk';
import { describe, expect, it } from 'vitest';
import holidays from './index.ts';

describe('holidays plugin', () => {
  it('shows holiday greetings, sets the holiday signal, and stays empty on ordinary days', async () => {
    const christmas = hostPlugin(holidays, { now: '2026-12-25T18:00:00Z' });
    await christmas.run('today');
    expect(christmas.items('greeting').map(({ id }) => id)).toContain('holiday-christmas');
    expect(christmas.signal('holiday')).toBe('Merry Christmas');

    const newYear = hostPlugin(holidays, { now: '2027-01-01T12:00:00Z' });
    await newYear.run('today');
    const ids = newYear.items('greeting').map(({ id }) => id);
    expect(ids).toContain('holiday-new-year');
    expect(ids).toContain('holiday-kwanzaa');

    const hanukkahHost = hostPlugin(holidays, { now: '2026-12-06T18:00:00Z' });
    expect(hanukkahHost.items('greeting').map(({ id }) => id)).toContain('holiday-hanukkah');

    const diwaliHost = hostPlugin(holidays, { now: '2026-11-08T18:00:00Z' });
    expect(diwaliHost.items('greeting').map(({ id }) => id)).toContain('holiday-diwali');

    const ordinary = hostPlugin(holidays, { now: '2026-08-12T18:00:00Z' });
    await ordinary.run('today');
    expect(ordinary.items('greeting')).toEqual([]);
    expect(ordinary.signal('holiday')).toBeUndefined();
  });

  it('supports recurring and one-off custom household dates with start years', () => {
    const host = hostPlugin(holidays, {
      now: '2026-08-12T18:00:00Z',
      config: {
        custom: [
          { name: 'Sam', date: '08-12', kind: 'birthday', year: 1995 },
          { name: 'Move-in day', date: '2026-08-12', kind: 'celebration', year: 2020 },
          { name: 'Past event', date: '2025-08-12', kind: 'celebration', year: 0 },
        ],
      },
    });
    const items = host.items('greeting');
    expect(items).toHaveLength(2);
    expect((items[0]?.data as { subtitle: string }).subtitle).toBe('Turning 31');
    expect((items[1]?.data as { subtitle: string }).subtitle).toBe('6 years');
  });

  it('registers valid full-date theme ranges for 2026 through 2030', () => {
    const host = hostPlugin(holidays);
    expect(host.instance.themes.size).toBeGreaterThanOrEqual(18);
    for (const [id, spec] of host.instance.themes) {
      for (const year of [2026, 2027, 2028, 2029, 2030]) {
        const ranges = spec.dates?.(year) ?? [];
        expect(ranges.length, `${id} ${year}`).toBeGreaterThan(0);
        for (const range of ranges) {
          expect(isFullDate(range.from), `${id} from ${range.from}`).toBe(true);
          expect(isFullDate(range.to), `${id} to ${range.to}`).toBe(true);
          expect(Number(range.from.slice(0, 4)), `${id} start year`).toBe(year);
          expect(range.from <= range.to, `${id} ordering`).toBe(true);
        }
      }
    }
  });
});
