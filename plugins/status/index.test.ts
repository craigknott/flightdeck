import { hostPlugin } from '@flightdeck/engine/testing';
import type { Fetcher } from '@flightdeck/sdk';
import { describe, expect, it } from 'vitest';
import { checkService, statuspageEndpoint } from './api.ts';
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

  it('hides the board when onlyWhenDegraded is enabled, preserves HTTP incident start, and maps unknown indicators truthfully', async () => {
    const host = hostPlugin(statusPlugin, {
      config: {
        services: [
          { name: 'Web503', kind: 'http', url: 'https://down.example.com/health' },
          { name: 'Web404', kind: 'http', url: 'https://missing.example.com/health' },
        ],
        onlyWhenDegraded: true,
        announce: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) =>
        url.hostname === 'down.example.com'
          ? new Response('down', { status: 503 })
          : new Response('not found', { status: 404 }),
    });

    await host.run('check');
    expect(host.signal('degraded-count')).toBe(2);
    expect(host.signal('worst-status')).toBe('critical');
    const firstIncidents = host.items('incident') as readonly {
      id: string;
      data: { indicator: string; incidentSince: string };
    }[];
    expect(firstIncidents[0]?.data.indicator).toBe('critical');
    expect(firstIncidents[1]?.data.indicator).toBe('major');
    const firstSince = firstIncidents[0]?.data.incidentSince;

    host.setNow('2026-12-25T18:06:00Z');
    await host.run('check');
    const secondIncidents = host.items('incident') as readonly { data: { incidentSince: string } }[];
    expect(secondIncidents[0]?.data.incidentSince).toBe(firstSince);

    const unknownHost = hostPlugin(statusPlugin, {
      config: {
        services: [{ name: 'Custom', kind: 'statuspage', url: 'https://custom.example.com' }],
      },
      now: '2026-12-25T18:00:00Z',
      answer: () => ({ page: { name: 'Custom' }, status: { indicator: 'unrecognized_code' } }),
    });
    await unknownHost.run('check');
    expect(unknownHost.signal('all-operational')).toBeUndefined();
    expect(unknownHost.signal('worst-status')).toBeUndefined();

    const controller = new AbortController();
    controller.abort(new Error('took longer than 30 s'));
    const abortedFetcher = {
      text: () => Promise.reject(new Error('took longer than 30 s')),
    } as unknown as Fetcher;
    await expect(
      checkService(
        abortedFetcher,
        { id: 'nas', name: 'NAS', kind: 'http', url: 'http://192.168.1.10/health' },
        Date.parse('2026-12-25T18:00:00Z'),
        { signal: controller.signal },
      ),
    ).rejects.toThrow(/took longer than 30 s/i);

    const maintHost = hostPlugin(statusPlugin, {
      config: {
        services: [{ name: 'Maint', kind: 'statuspage', url: 'https://maint.example.com' }],
      },
      now: '2026-12-25T18:00:00Z',
      answer: () => ({
        page: { name: 'Maint' },
        status: { indicator: 'maintenance', description: 'Scheduled maintenance' },
        incidents: [{ id: 'm1', name: 'DB upgrade', impact: 'custom_unknown_impact', status: 'in_progress' }],
      }),
    });
    await maintHost.run('check');
    expect(maintHost.signal('worst-status')).toBe('maintenance');
    expect(maintHost.items('incident')).toHaveLength(1);
  });
});
