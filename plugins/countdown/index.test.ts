import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import countdown from './index.ts';

describe('countdown plugin', () => {
  it('asks for events when unconfigured', () => {
    expect(hostPlugin(countdown).instance.needs).toMatch(/event date/i);
  });

  it('sorts upcoming events, rolls recurring dates, filters past and far dates, and sets next-days', async () => {
    const host = hostPlugin(countdown, {
      now: '2026-12-25T18:00:00Z',
      config: {
        windowDays: 100,
        events: [
          { name: 'Past trip', date: '2026-12-01', color: '#4ea8ff', icon: 'plane' },
          { name: 'Birthday', date: '01-10', color: '#ff8cb2', icon: 'cake' },
          { name: 'Today party', date: '2026-12-25', color: '#3ce16e', icon: 'star' },
          { name: 'Too far', date: '2028-01-01', color: '#ffd76a', icon: 'calendar' },
        ],
      },
    });
    await host.run('watch');
    const items = host.items('countdown').map(({ data }) => {
      const item = data as { name: string; target: string; days: number; color: string; icon: string };
      return { name: item.name, target: item.target, days: item.days, color: item.color, icon: item.icon };
    });
    expect(items).toEqual([
      { name: 'Today party', target: '2026-12-25', days: 0, color: '#3ce16e', icon: 'star' },
      { name: 'Birthday', target: '2027-01-10', days: 16, color: '#ff8cb2', icon: 'cake' },
    ]);
    expect(host.signal('next-days')).toBe(0);

    host.setNow('2026-12-26T18:00:00Z');
    await host.run('watch');
    expect(host.items('countdown')).toHaveLength(1);
    expect(host.signal('next-days')).toBe(15);
  });
});
