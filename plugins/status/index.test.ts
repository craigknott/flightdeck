import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import { statuspageEndpoint } from './api.ts';
import statusPlugin from './index.ts';

describe('status plugin', () => {
  it('normalizes statuspage URLs and validates bad configuration', () => {
    expect(statuspageEndpoint('https://www.githubstatus.com')).toBe(
      'https://www.githubstatus.com/api/v2/summary.json',
    );
    expect(statuspageEndpoint('https://status.claude.com/api/v2/summary.json')).toBe(
      'https://status.claude.com/api/v2/summary.json',
    );
    expect(hostPlugin(statusPlugin, { config: { services: [] } }).instance.needs).toMatch(/at least one/i);
    expect(
      hostPlugin(statusPlugin, {
        config: { services: [{ name: 'Bad', kind: 'statuspage', url: 'ftp://example.com' }] },
      }).instance.needs,
    ).toMatch(/https:\/\//i);
  });

  it('tracks Statuspage and incident.io feeds, detects outages, and alerts on worsening status', async () => {
    let claudeDown = false;
    const host = hostPlugin(statusPlugin, {
      config: {
        services: [
          { name: 'Claude', kind: 'statuspage', url: 'https://status.claude.com' },
          { name: 'OpenAI', kind: 'statuspage', url: 'https://status.openai.com' },
          { name: 'Homelab', kind: 'http', url: 'http://nas.local/health' },
        ],
        onlyWhenDegraded: false,
        announce: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.hostname === 'status.claude.com') {
          return claudeDown
            ? {
                page: { name: 'Claude' },
                status: { indicator: 'major', description: 'API outage' },
                incidents: [
                  {
                    id: 'inc-1',
                    name: 'Elevated API 5xx errors',
                    status: 'investigating',
                    impact: 'major',
                    created_at: '2026-12-25T17:55:00Z',
                  },
                ],
                components: [{ name: 'Claude API', status: 'major_outage', group: false }],
              }
            : {
                page: { name: 'Claude' },
                status: { indicator: 'none', description: 'All Systems Operational' },
                incidents: [],
                components: [{ name: 'Claude API', status: 'operational', group: false }],
              };
        }
        if (url.hostname === 'status.openai.com') {
          return {
            page: { name: 'OpenAI' },
            status: { indicator: 'none', description: 'All Systems Operational' },
            components: [{ name: 'API', status: 'operational' }],
          };
        }
        if (url.hostname === 'nas.local') {
          return new Response('ok', { status: 200 });
        }
        return undefined;
      },
    });

    await host.run('check');
    expect(host.signal('all-operational')).toBe(true);
    expect(host.signal('degraded-count')).toBe(0);
    expect(host.signal('worst-status')).toBe('none');
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('incident')).toEqual([]);
    expect(host.alerts).toHaveLength(0);

    claudeDown = true;
    host.setNow('2026-12-25T18:05:00Z');
    await host.run('check');
    expect(host.signal('all-operational')).toBe(false);
    expect(host.signal('degraded-count')).toBe(1);
    expect(host.signal('worst-status')).toBe('major');
    expect(host.items('incident')).toHaveLength(1);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('status/incident');
  });

  it('never reports all-operational when a feed fails and assigns unique IDs to colliding names', async () => {
    const host = hostPlugin(statusPlugin, {
      config: {
        services: [
          { name: 'x-3', kind: 'statuspage', url: 'https://one.example.com' },
          { name: 'x', kind: 'statuspage', url: 'https://two.example.com' },
          { name: 'x', kind: 'statuspage', url: 'https://three.example.com' },
        ],
        announce: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.hostname === 'one.example.com') {
          return {
            page: { name: 'One' },
            status: { indicator: 'major', description: 'Down' },
            incidents: [{ id: '1', name: 'Major outage', status: 'investigating', impact: 'major' }],
          };
        }
        if (url.hostname === 'two.example.com') {
          return new Response('not-json', { status: 200 });
        }
        return {
          page: { name: 'Three' },
          status: { indicator: 'none', description: 'OK' },
        };
      },
    });

    await host.run('check');
    const [board] = host.items('board') as readonly {
      data: { services: readonly { id: string; indicator: string }[]; unknown: number; degraded: number };
    }[];
    expect(board?.data.services).toHaveLength(3);
    expect(new Set(board?.data.services.map(({ id }) => id)).size).toBe(3);
    expect(board?.data.degraded).toBe(1);
    expect(board?.data.unknown).toBe(1);
    expect(host.signal('all-operational')).toBe(false);
    expect(host.items('incident')).toHaveLength(1);

    const partialHost = hostPlugin(statusPlugin, {
      config: {
        services: [
          { name: 'Healthy', kind: 'statuspage', url: 'https://ok.example.com' },
          { name: 'Broken', kind: 'statuspage', url: 'https://bad.example.com' },
        ],
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) =>
        url.hostname === 'ok.example.com'
          ? { page: { name: 'Healthy' }, status: { indicator: 'none', description: 'OK' } }
          : new Response('not-json', { status: 200 }),
    });
    await partialHost.run('check');
    expect(partialHost.signal('all-operational')).toBeUndefined();
    expect(partialHost.signal('worst-status')).toBeUndefined();
  });

  it('expires operational status after lifetime under repeated 503s and renders ERR rows on all-failed checks', async () => {
    let failing = false;
    const host = hostPlugin(statusPlugin, {
      config: {
        services: [{ name: 'GitHub', kind: 'statuspage', url: 'https://www.githubstatus.com' }],
        minutes: 3,
      },
      now: '2026-12-25T18:00:00Z',
      answer: () =>
        failing
          ? new Response('unavailable', { status: 503 })
          : { page: { name: 'GitHub' }, status: { indicator: 'none', description: 'OK' } },
    });

    await host.run('check');
    expect(host.signal('all-operational')).toBe(true);

    failing = true;
    host.setNow('2026-12-25T18:10:00Z');
    await expect(host.run('check')).rejects.toThrow(/None of the configured status pages answered/i);
    expect(host.signal('all-operational')).toBe(true);

    host.setNow('2026-12-25T18:16:00Z');
    await expect(host.run('check')).rejects.toThrow(/None of the configured status pages answered/i);
    expect(host.signal('all-operational')).toBeUndefined();
    expect(host.signal('worst-status')).toBeUndefined();
    const [board] = host.items('board') as readonly {
      data: { services: readonly { indicator: string }[]; unknown: number };
    }[];
    expect(board?.data.unknown).toBe(1);
    expect(board?.data.services[0]?.indicator).toBe('unknown');

    const coldFail = hostPlugin(statusPlugin, {
      config: {
        services: [{ name: 'Claude', kind: 'statuspage', url: 'https://status.claude.com' }],
      },
      now: '2026-12-25T18:00:00Z',
      answer: () => new Response('down', { status: 503 }),
    });
    await expect(coldFail.run('check')).rejects.toThrow(/None of the configured status pages answered/i);
    expect(coldFail.items('board')).toHaveLength(1);
    expect(coldFail.signal('all-operational')).toBeUndefined();
  });

  it('hides the board when onlyWhenDegraded is enabled and marks failing HTTP checks down', async () => {
    const host = hostPlugin(statusPlugin, {
      config: {
        services: [{ name: 'Web', kind: 'http', url: 'https://example.com/health' }],
        onlyWhenDegraded: true,
        announce: false,
      },
      answer: () => new Response('down', { status: 503 }),
    });

    await host.run('check');
    expect(host.signal('degraded-count')).toBe(1);
    expect(host.signal('worst-status')).toBe('major');
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('incident')).toHaveLength(1);
  });
});
