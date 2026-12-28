import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import jsmOps from './index.ts';

describe('jsm-ops plugin', () => {
  it('validates platform credentials and identifiers', () => {
    expect(hostPlugin(jsmOps).instance.needs).toMatch(/API token/i);
    expect(hostPlugin(jsmOps, { config: { platform: 'jsm', apiKey: 'tok' } }).instance.needs).toMatch(
      /Cloud ID and account email/i,
    );
    expect(
      hostPlugin(jsmOps, {
        config: { platform: 'jsm', cloudId: 'bad/id', email: 'a@b.com', apiKey: 'tok' },
      }).instance.needs,
    ).toMatch(/Cloud ID/i);
  });

  it('polls JSM Operations with Basic auth, reads on-call schedule, and raises urgent P1 alert', async () => {
    let p1Arrived = false;
    const host = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
        scheduleId: 'sched-1',
        announce: true,
        wakeOnP1: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.hostname).toBe('api.atlassian.com');
        expect(headers.get('authorization')).toBe(
          `Basic ${Buffer.from('alex@acme.com:atlassian-token').toString('base64')}`,
        );
        if (url.pathname === '/jsm/ops/api/cloud-123/v1/alerts') {
          expect(url.searchParams.get('query')).toBe('status: open');
          return {
            values: [
              {
                id: 'a1',
                tinyId: '10',
                message: 'Disk warning',
                status: 'open',
                priority: 'P3',
                acknowledged: true,
                count: 1,
                createdAt: '2026-12-25T17:30:00Z',
              },
              ...(p1Arrived
                ? [
                    {
                      id: 'a2',
                      tinyId: '11',
                      message: 'Primary DB unreachable',
                      status: 'open',
                      priority: 'P1',
                      acknowledged: false,
                      count: 3,
                      createdAt: '2026-12-25T17:59:00Z',
                    },
                  ]
                : []),
            ],
            links: {},
          };
        }
        if (url.pathname === '/jsm/ops/api/cloud-123/v1/schedules/sched-1/on-calls') {
          expect(url.searchParams.get('flat')).toBe('true');
          return {
            _parent: { name: 'Core Primary' },
            onCallParticipants: [{ name: 'Alex Rivera', type: 'user' }],
          };
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(host.signal('open')).toBe(1);
    expect(host.signal('unacknowledged')).toBe(0);
    expect(host.signal('p1-count')).toBe(0);
    expect(host.signal('on-call')).toBe('Alex Rivera');
    expect(host.alerts).toHaveLength(0);

    p1Arrived = true;
    await host.run('sync');
    expect(host.signal('p1-count')).toBe(1);
    expect(host.signal('unacknowledged')).toBe(1);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.options.priority).toBe('urgent');
  });

  it('supports Opsgenie EU with GenieKey auth and paginates alerts cleanly', async () => {
    const offsets: number[] = [];
    const host = hostPlugin(jsmOps, {
      config: { platform: 'opsgenie-eu', apiKey: 'genie-secret', minPriority: 'P2' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.hostname).toBe('api.eu.opsgenie.com');
        expect(headers.get('authorization')).toBe('GenieKey genie-secret');
        expect(url.searchParams.get('query')).toBe('status: open');
        const offset = Number(url.searchParams.get('offset') ?? '0');
        offsets.push(offset);
        if (offset === 0) {
          return {
            data: [
              {
                id: '1',
                tinyId: '1',
                message: 'Low noise',
                status: 'open',
                priority: 'P4',
                acknowledged: false,
              },
            ],
            paging: { next: 'https://api.eu.opsgenie.com/v2/alerts?offset=1' },
          };
        }
        return {
          data: [
            {
              id: '2',
              tinyId: '2',
              message: 'API outage',
              status: 'open',
              priority: 'P1',
              acknowledged: false,
            },
          ],
          paging: {},
        };
      },
    });

    await host.run('sync');
    expect(offsets).toEqual([0, 1]);
    expect(host.signal('open')).toBe(1);
    expect(host.signal('p1-count')).toBe(1);
  });

  it('uses status: open by default and ignores closed P1 alerts on both JSM and Opsgenie', async () => {
    for (const platform of ['jsm', 'opsgenie-us'] as const) {
      let closedArrived = false;
      const queries: string[] = [];
      const host = hostPlugin(jsmOps, {
        config: {
          platform,
          cloudId: 'cloud-123',
          email: 'alex@acme.com',
          apiKey: 'secret-token',
          announce: true,
          wakeOnP1: true,
        },
        now: '2026-12-25T18:00:00Z',
        answer: ({ url }) => {
          queries.push(url.searchParams.get('query') ?? '');
          const rows = closedArrived
            ? [
                {
                  id: 'closed-p1',
                  tinyId: '99',
                  message: 'Old incident already closed',
                  status: 'closed',
                  priority: 'P1',
                  acknowledged: false,
                  createdAt: '2026-12-25T17:59:00Z',
                },
              ]
            : [];
          return platform === 'jsm' ? { values: rows, links: {} } : { data: rows, paging: {} };
        },
      });

      await host.run('sync');
      closedArrived = true;
      await host.run('sync');

      expect(queries).toEqual(['status: open', 'status: open']);
      expect(host.signal('open')).toBe(0);
      expect(host.signal('unacknowledged')).toBe(0);
      expect(host.signal('p1-count')).toBe(0);
      expect(host.alerts).toHaveLength(0);
    }
  });

  it('displays JSM ID-only on-call participants and prefers Opsgenie nested users over escalation names', async () => {
    const jsmHost = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
        scheduleId: 'sched-1',
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.pathname.endsWith('/alerts')) return { values: [], links: {} };
        return {
          _parent: { id: 'sched-1', name: 'Infra On-Call' },
          onCallParticipants: [{ id: '5b2b0e011b3a756623f4e25e', type: 'user' }],
        };
      },
    });
    await jsmHost.run('sync');
    expect(jsmHost.signal('on-call')).toBe('5b2b0e011b3a756623f4e25e');
    expect(jsmHost.items('oncall')).toHaveLength(1);

    const opsHost = hostPlugin(jsmOps, {
      config: {
        platform: 'opsgenie-us',
        apiKey: 'genie-secret',
        scheduleId: 'sched-2',
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.pathname.endsWith('/alerts')) return { data: [], paging: {} };
        return {
          data: {
            _parent: { name: 'Primary Escalation Schedule' },
            onCallParticipants: [
              {
                name: 'Primary Escalation',
                type: 'escalation',
                onCallParticipants: [{ name: 'alex@acme.com', type: 'user' }],
              },
            ],
          },
        };
      },
    });
    await opsHost.run('sync');
    expect(opsHost.signal('on-call')).toBe('alex@acme.com');
    expect(opsHost.items('oncall')).toHaveLength(1);
  });

  it('shows a partial scan board instead of all clear when pagination caps with zero local matches', async () => {
    const host = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
        minPriority: 'P1',
        onlyWhenOpen: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        return {
          values: Array.from({ length: 50 }, (_, index) => ({
            id: `low-${offset + index}`,
            tinyId: String(offset + index),
            message: 'Low priority noise',
            status: 'open',
            priority: 'P5',
            acknowledged: false,
          })),
          links: { next: `https://api.atlassian.com/next?offset=${offset + 50}` },
        };
      },
    });

    await host.run('sync');
    const board = host.items('board');
    expect(board).toHaveLength(1);
    expect(board[0]?.id).toBe('partial');
    expect((board[0]?.data as { truncated: boolean }).truncated).toBe(true);
    expect(host.signal('open')).toBeUndefined();
    expect(host.signal('p1-count')).toBeUndefined();

    const emptyWithNextHost = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
        onlyWhenOpen: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: () => ({
        values: [],
        links: { next: 'https://api.atlassian.com/next?offset=50' },
      }),
    });

    await emptyWithNextHost.run('sync');
    const emptyBoard = emptyWithNextHost.items('board');
    expect(emptyBoard).toHaveLength(1);
    expect(emptyBoard[0]?.id).toBe('partial');
    expect((emptyBoard[0]?.data as { truncated: boolean }).truncated).toBe(true);
    expect(emptyWithNextHost.signal('open')).toBeUndefined();

    const changedFilterHost = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
        query: 'tag:checkout',
        onlyWhenOpen: false,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        expect(url.searchParams.get('query')).toBe('tag:checkout');
        return {
          values: [],
          links: {
            next: 'https://api.atlassian.com/jsm/ops/api/cloud-123/v1/alerts?query=tag:billing&offset=50',
          },
        };
      },
    });

    await changedFilterHost.run('sync');
    expect(changedFilterHost.items('board')[0]?.id).toBe('partial');
    expect(changedFilterHost.signal('open')).toBeUndefined();

    const fetchedOffsets: string[] = [];
    const cycleHost = hostPlugin(jsmOps, {
      config: { platform: 'opsgenie-us', apiKey: 'genie-secret' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const offset = url.searchParams.get('offset') ?? '0';
        fetchedOffsets.push(offset);
        if (offset === '0') {
          return {
            data: [{ id: 'a-1', tinyId: '1', message: 'Alert 1', status: 'open', priority: 'P2' }],
            paging: { next: 'https://api.opsgenie.com/v2/alerts?offset=1' },
          };
        }
        return {
          data: [{ id: 'a-2', tinyId: '2', message: 'Alert 2', status: 'open', priority: 'P2' }],
          paging: { next: 'https://api.opsgenie.com/v2/alerts?offset=0' },
        };
      },
    });

    await cycleHost.run('sync');
    expect(fetchedOffsets).toEqual(['0', '1']);
    expect(cycleHost.items('spotlight')).toHaveLength(2);
    expect(cycleHost.signal('open')).toBeUndefined();
  });

  it('follows documented relative /v1/alerts links across pages and alerts when an open alert escalates to P1', async () => {
    const jsmOffsets: string[] = [];
    const relHost = hostPlugin(jsmOps, {
      config: {
        platform: 'jsm',
        cloudId: 'cloud-123',
        email: 'alex@acme.com',
        apiKey: 'atlassian-token',
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        const offset = url.searchParams.get('offset') ?? '0';
        jsmOffsets.push(offset);
        if (offset === '0') {
          return {
            values: [{ id: 'a0', tinyId: '0', message: 'Page 0', status: 'open', priority: 'P4' }],
            links: { next: 'https://api.atlassian.com/jsm/ops/api/cloud-123/v1/alerts?offset=50' },
          };
        }
        if (offset === '50') {
          return {
            values: [{ id: 'a50', tinyId: '50', message: 'Page 1', status: 'open', priority: 'P4' }],
            links: { next: '/v1/alerts?offset=100' },
          };
        }
        return {
          values: [
            { id: 'a100', tinyId: '100', message: 'Outage on page 2', status: 'open', priority: 'P1' },
          ],
          links: {},
        };
      },
    });
    await relHost.run('sync');
    expect(jsmOffsets).toEqual(['0', '50', '100']);
    expect(relHost.signal('p1-count')).toBe(1);

    let escalated = false;
    const escHost = hostPlugin(jsmOps, {
      config: {
        platform: 'opsgenie-us',
        apiKey: 'genie-secret',
        announce: true,
        wakeOnP1: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: () => ({
        data: [
          {
            id: 'esc-a1',
            tinyId: '7',
            message: 'Error rate rising',
            status: 'open',
            priority: escalated ? 'P1' : 'P3',
            acknowledged: false,
          },
        ],
        paging: {},
      }),
    });
    await escHost.run('sync');
    expect(escHost.alerts).toHaveLength(0);
    escalated = true;
    await escHost.run('sync');
    expect(escHost.alerts).toHaveLength(1);
    expect(escHost.alerts[0]?.options.priority).toBe('urgent');
  });
});
