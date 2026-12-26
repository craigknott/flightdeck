import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import presence from './index.ts';

const homePlace = { latitude: 41.881832, longitude: -87.623177 };

describe('presence plugin', () => {
  it('asks for people when unconfigured', () => {
    expect(hostPlugin(presence).instance.needs).toMatch(/one person/i);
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
  });
});
