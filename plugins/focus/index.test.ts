import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import focus from './index.ts';

describe('focus plugin', () => {
  it('runs a focus sprint, pauses and resumes without resetting elapsed time, and records completion with alert', async () => {
    const host = hostPlugin(focus, {
      config: { focusMinutes: 25, shortBreakMinutes: 5, announceDone: true },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act('start', { mode: 'focus', label: 'Refactor API' });
    expect(host.signal('active')).toBe(true);
    expect(host.signal('phase')).toBe('focus');
    expect(host.signal('minutes-left')).toBe(25);
    expect(host.items('timer')).toHaveLength(1);

    host.setNow('2026-12-25T18:10:00Z');
    const noopResume = (await host.act('pause', { state: 'resume' })) as { remainingMs: number };
    expect(noopResume.remainingMs).toBe(15 * 60_000);

    await host.act('pause', { state: 'pause' });
    expect(host.signal('active')).toBe(false);
    expect(host.signal('phase')).toBe('paused');
    expect(host.signal('minutes-left')).toBe(15);

    host.setNow('2026-12-25T18:20:00Z');
    await host.act('pause', { state: 'resume' });
    expect(host.signal('active')).toBe(true);
    expect(host.signal('phase')).toBe('focus');

    host.setNow('2026-12-25T18:36:00Z');
    await host.run('tick');
    expect(host.signal('sessions-today')).toBe(1);
    expect(host.signal('phase')).toBe('idle');
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('focus/finished');

    host.setNow('2026-12-25T18:45:00Z');
    await host.run('tick');
    expect(host.items('timer')).toEqual([]);
  });

  it('rejects zero minutes for timed modes and avoids crediting yesterday sessions today', async () => {
    const host = hostPlugin(focus, {
      config: { focusMinutes: 25, autoAdvance: true, announceDone: true },
      now: '2026-12-25T23:00:00Z',
    });

    await expect(host.act('start', { mode: 'focus', minutes: 0 })).rejects.toThrow(/at least 1 minute/i);
    await expect(host.act('start', { mode: 'short-break', minutes: 0 })).rejects.toThrow(
      /at least 1 minute/i,
    );

    await host.act('start', { mode: 'focus', minutes: 20 });
    host.setNow('2026-12-26T15:00:00Z');
    await host.run('tick');
    expect(host.signal('sessions-today')).toBe(0);
    expect(host.signal('phase')).toBe('idle');
    expect(host.items('timer')).toEqual([]);
    expect(host.alerts).toHaveLength(0);
  });

  it('auto-advances into short or long break and supports untimed On Air mode', async () => {
    const host = hostPlugin(focus, {
      config: {
        focusMinutes: 10,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        roundsBeforeLong: 2,
        autoAdvance: true,
      },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act('start', { mode: 'focus' });
    host.setNow('2026-12-25T18:11:00Z');
    await host.run('tick');
    expect(host.signal('phase')).toBe('break');
    expect(host.signal('sessions-today')).toBe(1);

    await host.act('next');
    expect(host.signal('phase')).toBe('focus');

    await host.act('start', { mode: 'busy', label: 'In a meeting' });
    expect(host.signal('phase')).toBe('busy');
    await expect(host.act('pause', { state: 'pause' })).rejects.toThrow(/untimed/i);

    await host.act('stop');
    expect(host.items('timer')).toEqual([]);
    expect(host.signal('phase')).toBe('idle');
  });

  it('credits a completed focus session if next, start, or stop runs right after the timer ends before tick', async () => {
    for (const action of ['next', 'start', 'stop'] as const) {
      const host = hostPlugin(focus, {
        config: { focusMinutes: 10, announceDone: true, autoAdvance: true },
        now: '2026-12-25T18:00:00Z',
      });
      await host.act('start', { mode: 'focus', label: 'Write tests' });
      host.setNow('2026-12-25T18:10:05Z');
      if (action === 'start') {
        await host.act('start', { mode: 'focus', label: 'Round 2' });
      } else {
        await host.act(action, {});
      }
      expect(host.signal('sessions-today')).toBe(1);
      expect(host.alerts).toHaveLength(1);
      expect(host.alerts[0]?.screen).toBe('focus/finished');
    }

    const pauseHost = hostPlugin(focus, {
      config: { focusMinutes: 10, announceDone: true, autoAdvance: true },
      now: '2026-12-25T18:00:00Z',
    });
    await pauseHost.act('start', { mode: 'focus', label: 'Deep work' });
    pauseHost.setNow('2026-12-25T18:10:05Z');
    await expect(pauseHost.act('pause', { state: 'toggle' })).rejects.toThrow(/already finished/i);
    expect(pauseHost.signal('sessions-today')).toBe(1);
    expect(pauseHost.signal('phase')).toBe('break');
    expect(pauseHost.alerts).toHaveLength(1);
  });
});
