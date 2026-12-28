import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import signalfx from './index.ts';

describe('signalfx plugin', () => {
  it('requires an X-SF-TOKEN access token', () => {
    expect(hostPlugin(signalfx).instance.needs).toMatch(/X-SF-TOKEN/i);
  });

  it('polls active incidents on the selected realm, filters by severity and keyword, and alerts on new Critical incidents', async () => {
    let criticalFired = false;
    const host = hostPlugin(signalfx, {
      config: {
        realm: 'eu1',
        token: 'sf-secret-token',
        minSeverity: 'Warning',
        filter: 'api, checkout',
        announce: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.hostname).toBe('api.eu1.signalfx.com');
        expect(url.pathname).toBe('/v2/incident');
        expect(headers.get('x-sf-token')).toBe('sf-secret-token');
        return [
          {
            incidentId: 'inc-other',
            detectorName: 'Unrelated batch job',
            severity: 'Critical',
            active: true,
            timestamp: 1798393800000,
          },
          {
            incidentId: 'inc-info',
            detectorName: 'API info notice',
            severity: 'Info',
            active: true,
            timestamp: 1798393800000,
          },
          {
            incidentId: 'inc-warn',
            detectorName: 'API latency elevated',
            detectLabel: 'p95_high',
            severity: 'Warning',
            active: true,
            timestamp: 1798393800000,
          },
          ...(criticalFired
            ? [
                {
                  incidentId: 'inc-crit',
                  detectorName: 'Checkout 5xx burst',
                  detectLabel: 'err_rate_high',
                  severity: 'Critical',
                  active: true,
                  timestamp: 1798394300000,
                },
              ]
            : []),
        ];
      },
    });

    await host.run('sync');
    expect(host.signal('active')).toBe(1);
    expect(host.signal('critical')).toBe(0);
    expect(host.signal('worst-severity')).toBe('Warning');
    expect(host.items('board')).toHaveLength(1);
    expect(host.alerts).toHaveLength(0);

    criticalFired = true;
    await host.run('sync');
    expect(host.signal('active')).toBe(2);
    expect(host.signal('critical')).toBe(1);
    expect(host.signal('worst-severity')).toBe('Critical');
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('signalfx/incident');
  });

  it('shows a partial scan board instead of all ok when pagination caps with zero local matches', async () => {
    const host = hostPlugin(signalfx, {
      config: {
        realm: 'sg0',
        token: 'sf-secret-token',
        filter: 'checkout',
        onlyWhenActive: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        expect(url.hostname).toBe('api.sg0.signalfx.com');
        const offset = Number(url.searchParams.get('offset') ?? '0');
        return Array.from({ length: 100 }, (_, index) => ({
          incidentId: `inc-${offset + index}`,
          detectorName: `Unrelated worker ${offset + index}`,
          severity: 'Warning',
          active: true,
          timestamp: 1798393800000,
        }));
      },
    });

    await host.run('sync');
    const board = host.items('board');
    expect(board).toHaveLength(1);
    expect(board[0]?.id).toBe('partial');
    expect((board[0]?.data as { truncated: boolean }).truncated).toBe(true);
    expect(host.signal('active')).toBeUndefined();
    expect(host.signal('worst-severity')).toBeUndefined();
  });

  it('reports friendly error on invalid tokens', async () => {
    const host = hostPlugin(signalfx, {
      config: { token: 'bad-token' },
      answer: () => new Response('unauthorized', { status: 401 }),
    });
    await expect(host.run('sync')).rejects.toThrow(/did not accept the access token/i);
  });

  it('alerts when an existing Warning incident escalates to Critical', async () => {
    let escalated = false;
    const host = hostPlugin(signalfx, {
      config: { token: 'sf-secret-token', minSeverity: 'Warning', announce: true },
      now: '2026-12-25T18:00:00Z',
      answer: () => [
        {
          incidentId: 'inc-esc',
          detectorName: 'Checkout error rate',
          severity: escalated ? 'Critical' : 'Warning',
          active: true,
          timestamp: 1798393800000,
        },
      ],
    });
    await host.run('sync');
    expect(host.alerts).toHaveLength(0);
    escalated = true;
    await host.run('sync');
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('signalfx/incident');
  });
});
