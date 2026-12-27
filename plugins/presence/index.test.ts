import { InputError } from '@flightdeck/engine';
import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import presence from './index.ts';

const homePlace = { latitude: 41.881832, longitude: -87.623177 };

describe('presence plugin', () => {
  it('asks for people when unconfigured', () => {
    expect(hostPlugin(presence).instance.needs).toMatch(/one person/i);
  });

  it('reports and restores household occupancy without inventing a person', async () => {
    const config = { household: true };
    const host = hostPlugin(presence, { config, now: '2026-12-25T18:00:00Z' });
    expect(host.instance.needs).toBeNull();
    expect(host.signal('household-home')).toBeUndefined();
    expect(host.items('household')).toEqual([]);

    await expect(host.act('update-household', { state: 'auto' }, 'hook')).rejects.toThrow(InputError);
    await expect(host.act('update-household', { state: 'home' }, 'hook')).resolves.toEqual({
      status: 'home',
    });
    expect(host.signal('household-home')).toBe(true);
    expect(host.signal('anyone-home')).toBeUndefined();
    expect(host.items('board')).toEqual([]);
    expect(host.items('household')).toHaveLength(1);

    await host.act('update-household', { state: 'away' }, 'hook');
    const restarted = hostPlugin(presence, { config, store: host.store });
    await restarted.run('sync');
    expect(restarted.signal('household-home')).toBe(false);
    expect(restarted.signal('home-count')).toBeUndefined();
    expect(restarted.alerts).toEqual([]);
  });

  it('computes home/away from coordinates without ever storing, logging, rendering, or returning coordinates', async () => {
    const host = hostPlugin(presence, {
      now: '2026-12-25T18:00:00Z',
      place: homePlace,
      config: {
        people: [
          { id: 'alex', name: 'Alex', color: '#4ea8ff' },
          { id: 'sam', name: 'Sam', color: '#ff8cb2' },
        ],
        radiusMeters: 150,
        announce: true,
      },
    });

    const nearLat = 41.881923;
    const nearLon = -87.623114;
    const nearResult = await host.act('update', {
      person: 'alex',
      state: 'auto',
      latitude: nearLat,
      longitude: nearLon,
    });
    expect(nearResult).toEqual({ person: 'alex', status: 'home', changed: true });
    expect(host.signal('anyone-home')).toBe(true);
    expect(host.signal('everyone-home')).toBe(false);
    expect(host.signal('home-count')).toBe(1);
    expect(host.signal('person-alex')).toBe(true);
    expect(host.alerts).toHaveLength(1);

    const farLat = 41.891923;
    const farLon = -87.647814;
    const farResult = await host.act('update', {
      person: 'Sam',
      state: 'auto',
      latitude: farLat,
      longitude: farLon,
    });
    expect(farResult).toEqual({ person: 'sam', status: 'away', changed: true });

    const serialized = JSON.stringify({
      store: host.store.read('presence', 'statuses'),
      logs: host.logs,
      board: host.items('board'),
      alerts: host.alerts,
      nearResult,
      farResult,
    });
    for (const forbidden of [
      '41.88',
      '881923',
      '-87.62',
      '623114',
      '41.89',
      '891923',
      '-87.64',
      '647814',
      'latitude',
      'longitude',
      'distance',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('supports explicit state updates and alerts only on transitions', async () => {
    const host = hostPlugin(presence, {
      now: '2026-12-25T18:00:00Z',
      config: {
        people: [{ id: 'alex', name: 'Alex', color: '#4ea8ff' }],
        announce: true,
      },
    });

    await host.act('update', { person: 'alex', state: 'home' });
    expect(host.alerts).toHaveLength(1);
    expect(host.signal('everyone-home')).toBe(true);

    host.setNow('2026-12-25T18:05:00Z');
    const repeated = await host.act('update', { person: 'alex', state: 'home' });
    expect(repeated).toEqual({ person: 'alex', status: 'home', changed: false });
    expect(host.alerts).toHaveLength(1);

    host.setNow('2026-12-25T18:10:00Z');
    const left = await host.act('update', { person: 'alex', state: 'away' });
    expect(left).toEqual({ person: 'alex', status: 'away', changed: true });
    expect(host.signal('anyone-home')).toBe(false);
    expect(host.signal('home-count')).toBe(0);
    expect(host.alerts).toHaveLength(2);
    expect(host.alerts[0]?.options.id).toBe('presence-alex-home');
    expect(host.alerts[1]?.options.id).toBe('presence-alex-away');
  });

  it('rejects blank IDs, blank names, duplicate normalized slugs, and non-ASCII-only keys in config', () => {
    expect(
      presence.config.safeParse({
        people: [{ id: '   ', name: 'Alex', color: '#4ea8ff' }],
      }).success,
    ).toBe(false);
    expect(
      presence.config.safeParse({
        people: [{ id: 'alex', name: '   ', color: '#4ea8ff' }],
      }).success,
    ).toBe(false);
    expect(
      presence.config.safeParse({
        people: [
          { id: 'a.b', name: 'One', color: '#4ea8ff' },
          { id: 'a-b', name: 'Two', color: '#3ce16e' },
        ],
      }).success,
    ).toBe(false);
    expect(
      presence.config.safeParse({
        people: [{ id: '🏠', name: 'Home', color: '#4ea8ff' }],
      }).success,
    ).toBe(false);
  });

  it('prefers exact IDs over names, exact names over slug normalization, rejects ambiguous names, and returns InputError on bad input', async () => {
    const host = hostPlugin(presence, {
      now: '2026-12-25T18:00:00Z',
      place: homePlace,
      config: {
        people: [
          { id: 'first', name: 'Sam', color: '#4ea8ff' },
          { id: 'sam', name: 'Other', color: '#3ce16e' },
          { id: 'mary-jane', name: 'MJ', color: '#c9a2ff' },
          { id: 'second', name: 'Mary Jane', color: '#3ce16e' },
          { id: 'pat-1', name: 'Pat', color: '#ffaa14' },
          { id: 'pat-2', name: 'Pat', color: '#ff8cb2' },
        ],
        announce: true,
      },
    });

    const hit = await host.act('update', { person: 'sam', state: 'home' });
    expect(hit).toEqual({ person: 'sam', status: 'home', changed: true });
    expect(host.signal('person-first')).toBeUndefined();
    expect(host.signal('person-sam')).toBe(true);

    const byName = await host.act('update', { person: 'Mary Jane', state: 'home' });
    expect(byName).toEqual({ person: 'second', status: 'home', changed: true });
    expect(host.signal('person-mary-jane')).toBeUndefined();
    expect(host.signal('person-second')).toBe(true);

    const byExactKey = await host.act('update', { person: 'mary-jane', state: 'home' });
    expect(byExactKey).toEqual({ person: 'mary-jane', status: 'home', changed: true });
    expect(host.signal('person-mary-jane')).toBe(true);

    await expect(host.act('update', { person: 'Pat', state: 'home' })).rejects.toBeInstanceOf(InputError);
    await expect(host.act('update', { person: 'missing', state: 'home' })).rejects.toBeInstanceOf(InputError);
    await expect(
      host.act('update', { person: 'sam', state: 'auto', latitude: 41.88 }),
    ).rejects.toBeInstanceOf(InputError);
  });

  it('uses stable alert IDs for cooldown across boundary oscillation', async () => {
    const host = hostPlugin(presence, {
      now: '2026-12-25T18:00:00Z',
      config: {
        people: [{ id: 'alex', name: 'Alex', color: '#4ea8ff' }],
        announce: true,
      },
    });

    await host.act('update', { person: 'alex', state: 'home' });
    host.setNow('2026-12-25T18:00:02Z');
    await host.act('update', { person: 'alex', state: 'away' });
    host.setNow('2026-12-25T18:00:04Z');
    await host.act('update', { person: 'alex', state: 'home' });
    expect(host.alerts.map((alert) => alert.options.id)).toEqual([
      'presence-alex-home',
      'presence-alex-away',
      'presence-alex-home',
    ]);
  });
});
