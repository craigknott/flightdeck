import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import messages from './index.ts';

describe('messages plugin', () => {
  it('pins messages, raises normal and urgent alerts, expires them, and clears one or all', async () => {
    const host = hostPlugin(messages, {
      now: '2026-12-25T18:00:00Z',
      config: { defaultMinutes: 30, interrupt: true },
    });

    const first = (await host.act('say', {
      text: 'Dinner is ready',
      from: 'Alex',
      minutes: 10,
      color: '#4ea8ff',
      urgent: false,
    })) as { id: string; expiresAt: number };
    expect(host.items('board')).toHaveLength(1);
    expect(host.signal('has-message')).toBe(true);
    expect(host.signal('count')).toBe(1);
    expect(host.alerts[0]).toMatchObject({ screen: 'messages/board', options: { priority: 'normal' } });

    host.setNow('2026-12-25T18:02:00Z');
    await host.act('say', {
      text: 'Storm warning',
      from: 'Home',
      minutes: 60,
      color: '#ff4a3c',
      urgent: true,
    });
    expect(host.items('board')).toHaveLength(2);
    expect(host.signal('count')).toBe(2);
    expect(host.alerts[1]?.options.priority).toBe('urgent');

    host.setNow('2026-12-25T18:11:00Z');
    await host.run('prune');
    expect(host.items('board')).toHaveLength(1);
    expect(host.signal('count')).toBe(1);

    const clearedOne = await host.act('clear', { id: first.id });
    expect(clearedOne).toEqual({ cleared: 0 });
    const clearedAll = await host.act('clear', {});
    expect(clearedAll).toEqual({ cleared: 1 });
    expect(host.items('board')).toEqual([]);
    expect(host.signal('has-message')).toBe(false);
    expect(host.signal('count')).toBe(0);
  });

  it('rejects empty messages', async () => {
    const host = hostPlugin(messages);
    await expect(host.act('say', { text: '   ' })).rejects.toThrow(/message/i);
  });
});
