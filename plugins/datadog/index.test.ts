import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import datadog from './index.ts';

describe('datadog plugin', () => {
  it('requires both API key and Application key', () => {
    expect(hostPlugin(datadog).instance.needs).toMatch(/API key and Application key/i);
    expect(hostPlugin(datadog, { config: { apiKey: 'only-api' } }).instance.needs).toMatch(
      /Application key/i,
    );
  });

  it('reads status facets and firing monitors, honors EU site, and interrupts on newly alerting monitors', async () => {
    let secondFiring = false;
    const host = hostPlugin(datadog, {
      config: {
        site: 'eu',
        apiKey: 'dd-api-secret',
        appKey: 'dd-app-secret',
        query: 'env:prod',
        announce: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.hostname).toBe('api.datadoghq.eu');
        expect(headers.get('dd-api-key')).toBe('dd-api-secret');
        expect(headers.get('dd-application-key')).toBe('dd-app-secret');
        const q = url.searchParams.get('query') ?? '';
        if (!q.includes('status:alert')) {
          return {
            counts: {
              status: [
                { name: 'Alert', count: secondFiring ? 2 : 1 },
                { name: 'Warn', count: 1 },
                { name: 'OK', count: 18 },
              ],
            },
            metadata: { page: 0, page_count: 1, per_page: 1, total_count: 20 },
            monitors: [],
          };
        }
        return {
          metadata: { page: 0, page_count: 1, per_page: 50, total_count: secondFiring ? 2 : 1 },
          monitors: [
            {
              id: 1,
              name: 'API 5xx high',
              overall_state: 'Alert',
              type: 'metric',
              priority: 1,
              tags: ['env:prod'],
              last_triggered_ts: 1798393800,
            },
            ...(secondFiring
              ? [
                  {
                    id: 2,
                    name: 'DB connections maxed',
                    status: { status: 'Alert', last_triggered_ts: 1798394300 },
                    type: 'metric',
                    priority: 1,
                    tags: ['env:prod'],
                  },
                ]
              : []),
          ],
        };
      },
    });

    await host.run('sync');
    expect(host.signal('alerting')).toBe(1);
    expect(host.signal('warning')).toBe(1);
    expect(host.signal('ok')).toBe(18);
    expect(host.signal('all-ok')).toBe(false);
    expect(host.items('summary')).toHaveLength(1);
    expect(host.items('board')).toHaveLength(1);
    expect(host.alerts).toHaveLength(0);

    secondFiring = true;
    await host.run('sync');
    expect(host.signal('alerting')).toBe(2);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('datadog/monitor');
  });

  it('returns friendly error on unauthorized keys', async () => {
    const host = hostPlugin(datadog, {
      config: { apiKey: 'bad', appKey: 'bad' },
      answer: () => new Response('forbidden', { status: 403 }),
    });
    await expect(host.run('sync')).rejects.toThrow(/did not accept the API and Application keys/i);
  });

  it('does not treat Unknown status facets or missing facets with includeWarn=false as all-ok', async () => {
    const unknownHost = hostPlugin(datadog, {
      config: { site: 'uk1', apiKey: 'dd-api', appKey: 'dd-app' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        expect(url.hostname).toBe('api.uk1.datadoghq.com');
        const q = url.searchParams.get('query') ?? '';
        if (!q.includes('status:alert')) {
          return {
            counts: {
              status: [
                { name: 'Unknown', count: 2 },
                { name: 'OK', count: 10 },
              ],
            },
            metadata: { page: 0, page_count: 1, per_page: 1, total_count: 12 },
            monitors: [],
          };
        }
        return { metadata: { page: 0, page_count: 1, per_page: 50, total_count: 0 }, monitors: [] };
      },
    });

    await unknownHost.run('sync');
    expect(unknownHost.signal('ok')).toBe(10);
    expect(unknownHost.signal('all-ok')).toBeUndefined();

    const noFacetsHost = hostPlugin(datadog, {
      config: { site: 'gov2', apiKey: 'dd-api', appKey: 'dd-app', includeWarn: false },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        expect(url.hostname).toBe('api.us2.ddog-gov.com');
        const q = url.searchParams.get('query') ?? '';
        if (!q.includes('status:alert')) {
          return { metadata: { page: 0, page_count: 1, per_page: 1, total_count: 15 }, monitors: [] };
        }
        return { metadata: { page: 0, page_count: 1, per_page: 50, total_count: 0 }, monitors: [] };
      },
    });

    await noFacetsHost.run('sync');
    expect(noFacetsHost.signal('ok')).toBeUndefined();
    expect(noFacetsHost.signal('warning')).toBeUndefined();
    expect(noFacetsHost.signal('all-ok')).toBeUndefined();

    const partialFacetHost = hostPlugin(datadog, {
      config: { site: 'ap2', apiKey: 'dd-api', appKey: 'dd-app' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        expect(url.hostname).toBe('api.ap2.datadoghq.com');
        const q = url.searchParams.get('query') ?? '';
        if (!q.includes('status:alert')) {
          return {
            counts: { status: [{ name: 'OK', count: 1 }] },
            metadata: { page: 0, page_count: 1, per_page: 1, total_count: 2 },
            monitors: [],
          };
        }
        return { metadata: { page: 0, page_count: 1, per_page: 50, total_count: 0 }, monitors: [] };
      },
    });

    await partialFacetHost.run('sync');
    expect(partialFacetHost.signal('all-ok')).toBeUndefined();

    const staleOverviewHost = hostPlugin(datadog, {
      config: { site: 'us1', apiKey: 'dd-api', appKey: 'dd-app' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const q = url.searchParams.get('query') ?? '';
        if (!q.includes('status:alert')) {
          return {
            counts: { status: [{ name: 'OK', count: 1 }] },
            metadata: { page: 0, page_count: 1, per_page: 1, total_count: 1 },
            monitors: [],
          };
        }
        return {
          metadata: { page: 0, page_count: 1, per_page: 50, total_count: 1 },
          monitors: [{ id: 7, name: 'Checkout outage', overall_state: 'Alert', type: 'metric' }],
        };
      },
    });

    await staleOverviewHost.run('sync');
    expect(staleOverviewHost.signal('all-ok')).toBe(false);
    expect(staleOverviewHost.signal('alerting')).toBe(1);
    expect(staleOverviewHost.signal('ok')).toBeUndefined();

    const emptyFirstPageHost = hostPlugin(datadog, {
      config: { site: 'us1', apiKey: 'dd-api', appKey: 'dd-app' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const q = url.searchParams.get('query') ?? '';
        const page = Number(url.searchParams.get('page') ?? '0');
        if (!q.includes('status:alert')) {
          return {
            counts: { status: [{ name: 'OK', count: 1 }] },
            metadata: { page: 0, page_count: 1, per_page: 1, total_count: 1 },
            monitors: [],
          };
        }
        if (page === 0) {
          return {
            metadata: { page: 0, page_count: 2, per_page: 50, total_count: 51 },
            monitors: [],
          };
        }
        return {
          metadata: { page: 1, page_count: 2, per_page: 50, total_count: 51 },
          monitors: [{ id: 88, name: 'Page 2 alert', overall_state: 'Alert', type: 'metric' }],
        };
      },
    });

    await emptyFirstPageHost.run('sync');
    expect(emptyFirstPageHost.signal('all-ok')).toBe(false);
    expect(emptyFirstPageHost.items('board')).toHaveLength(1);
  });
});
