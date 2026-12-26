import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import flights from './index.ts';

const adsbFixture = {
  ac: [
    {
      hex: 'a0b802',
      flight: 'UAL2481 ',
      r: 'N2481U',
      t: 'A21N',
      alt_baro: 6400,
      gs: 255,
      track: 88,
      baro_rate: -1200,
      squawk: '7700',
      lat: 41.89,
      lon: -87.64,
      seen_pos: 2,
    },
    {
      hex: 'abeb7c',
      flight: 'SWA1178',
      r: 'N1178W',
      t: 'B738',
      alt_baro: 4400,
      gs: 280,
      track: 57,
      baro_rate: -900,
      lat: 41.86,
      lon: -87.6,
      seen_pos: 3,
    },
    {
      hex: 'c00001',
      category: 'C2',
      alt_baro: 'ground',
      gs: 12,
      lat: 41.88,
      lon: -87.62,
      seen_pos: 1,
    },
  ],
};

const routeFixture = {
  response: {
    flightroute: {
      callsign_iata: 'UA2481',
      airline: { name: 'United' },
      origin: {
        iata_code: 'ORD',
        municipality: 'Chicago',
        latitude: 41.9742,
        longitude: -87.9073,
      },
      destination: {
        iata_code: 'DEN',
        municipality: 'Denver',
        latitude: 39.8561,
        longitude: -104.6737,
      },
    },
  },
};

describe('flights plugin', () => {
  it('asks for a location before fetching', () => {
    const host = hostPlugin(flights, { place: { located: false } });
    expect(host.instance.needs).toMatch(/Settings/);
  });

  it('reads ADSB.fi, enriches routes, tracks daily tally, sets signals, and raises urgent alerts', async () => {
    const host = hostPlugin(flights, {
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.hostname === 'opendata.adsb.fi') return adsbFixture;
        if (url.hostname === 'api.adsbdb.com' && url.pathname.includes('UAL2481')) return routeFixture;
        return undefined;
      },
    });
    await host.run('sky');
    const overhead = host.items('overhead');
    expect(overhead).toHaveLength(2);
    expect(overhead[0]?.id).toBe('a0b802');
    expect(host.items('radar')).toHaveLength(1);
    expect(host.items('today')).toHaveLength(1);
    expect(host.signal('overhead')).toBe(2);
    expect(host.signal('emergency')).toBe(true);
    expect(host.alerts[0]).toMatchObject({ screen: 'flights/overhead', options: { priority: 'urgent' } });

    host.setNow('2026-12-25T18:03:00Z');
    expect(host.items('overhead')).toEqual([]);
    expect(host.items('radar')).toEqual([]);

    host.setNow('2026-12-26T12:00:00Z');
    expect(host.items('today')).toEqual([]);
  });

  it('falls back to ADSB.lol when ADSB.fi fails and raises watch-list alerts', async () => {
    const seenHosts: string[] = [];
    const host = hostPlugin(flights, {
      now: '2026-12-25T18:00:00Z',
      config: { highlights: ['SWA'] },
      answer: ({ url }) => {
        seenHosts.push(url.hostname);
        if (url.hostname === 'opendata.adsb.fi') return new Response('down', { status: 503 });
        if (url.hostname === 'api.adsb.lol') return { ac: [adsbFixture.ac[1]] };
        return undefined;
      },
    });
    await host.run('sky');
    expect(seenHosts).toContain('opendata.adsb.fi');
    expect(seenHosts).toContain('api.adsb.lol');
    expect(host.items('overhead')).toHaveLength(1);
    expect(host.alerts[0]).toMatchObject({ options: { id: 'watch-abeb7c' } });
  });
});
