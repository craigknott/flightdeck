import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import sports from './index.ts';

const scoreboard = {
  events: [
    {
      id: '401',
      date: '2026-12-26T00:00:00Z',
      competitions: [
        {
          competitors: [
            {
              homeAway: 'home',
              score: '104',
              records: [{ type: 'total', summary: '18-12' }],
              team: { id: '4', abbreviation: 'CHI', shortDisplayName: 'Bulls', color: 'ce1141' },
            },
            {
              homeAway: 'away',
              score: '102',
              records: [{ type: 'total', summary: '24-6' }],
              team: { id: '2', abbreviation: 'BOS', shortDisplayName: 'Celtics', color: '007a33' },
            },
          ],
          status: {
            clock: 95,
            displayClock: '1:35',
            period: 4,
            type: { name: 'STATUS_IN_PROGRESS', state: 'in', shortDetail: '1:35 - 4th' },
          },
          broadcasts: [{ market: 'national', names: ['ESPN'] }],
        },
      ],
    },
  ],
};

const standingsResponse = {
  children: [
    {
      name: 'Eastern Conference',
      abbreviation: 'EAST',
      standings: {
        entries: [
          {
            team: { id: '4', abbreviation: 'CHI', shortDisplayName: 'Bulls', color: 'ce1141' },
            stats: [
              { name: 'playoffSeed', value: 1 },
              { name: 'overall', displayValue: '18-12' },
              { name: 'gamesBehind', displayValue: '-' },
            ],
          },
        ],
      },
    },
  ],
};

const teamsResponse = {
  sports: [
    {
      leagues: [
        {
          teams: [
            {
              team: {
                id: '4',
                abbreviation: 'CHI',
                shortDisplayName: 'Bulls',
                displayName: 'Chicago Bulls',
              },
            },
          ],
        },
      ],
    },
  ],
};

describe('sports plugin', () => {
  it('searches teams and loads scores, standings, signals, and close-game alerts', async () => {
    const host = hostPlugin(sports, {
      now: '2026-12-26T01:30:00Z',
      config: { teams: ['nba:4'], leagues: ['nba'], closeAlerts: true, spoilerFree: false },
      answer: ({ url }) => {
        if (url.pathname.endsWith('/teams')) return teamsResponse;
        if (url.pathname.endsWith('/scoreboard')) return scoreboard;
        if (url.pathname.endsWith('/standings')) return standingsResponse;
        return undefined;
      },
    });

    expect(await host.search('teams', 'bulls')).toEqual([{ value: 'nba:4', label: 'Chicago Bulls (NBA)' }]);

    await host.run('scores');
    await host.run('standings');
    expect(host.items('games')).toHaveLength(1);
    expect(host.items('around')).toHaveLength(1);
    expect(host.items('standings')).toHaveLength(1);
    expect(host.signal('live')).toBe(true);
    expect(host.signal('my-team-live')).toBe(true);
    expect(host.signal('close-game')).toBe(true);
    expect(host.alerts[0]?.options.id).toBe('close-nba:401');

    host.setNow('2026-12-26T01:35:00Z');
    expect(host.items('games')).toEqual([]);
  });

  it('suppresses close-game alerts when spoiler-free mode is enabled', async () => {
    const host = hostPlugin(sports, {
      now: '2026-12-26T01:30:00Z',
      config: { teams: ['nba:4'], leagues: ['nba'], closeAlerts: true, spoilerFree: true },
      answer: ({ url }) => (url.pathname.endsWith('/scoreboard') ? scoreboard : undefined),
    });
    await host.run('scores');
    expect(host.alerts).toHaveLength(0);
    expect((host.items('games')[0]?.data as { hide: boolean }).hide).toBe(true);
  });
});
