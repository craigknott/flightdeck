import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import linear from './index.ts';

function linearResponse(urgentExtra = false) {
  const nodes = [
    {
      id: 'i-1',
      identifier: 'ENG-10',
      title: 'Fix wall sync',
      priority: 2,
      priorityLabel: 'High',
      estimate: 3,
      updatedAt: '2026-12-25T17:45:00Z',
      state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
      team: { key: 'ENG', name: 'Engineering' },
      assignee: { name: 'Alex', email: 'alex@example.com' },
      cycle: { name: 'Cycle 12', number: 12 },
    },
    ...(urgentExtra
      ? [
          {
            id: 'i-2',
            identifier: 'ENG-11',
            title: 'Production webhook outage',
            priority: 1,
            priorityLabel: 'Urgent',
            estimate: 2,
            updatedAt: '2026-12-25T17:58:00Z',
            state: { name: 'In Progress', type: 'started', color: '#eb5757' },
            team: { key: 'ENG', name: 'Engineering' },
            assignee: { name: 'Alex', email: 'alex@example.com' },
            cycle: { name: 'Cycle 12', number: 12 },
          },
        ]
      : []),
  ];

  return {
    data: {
      viewer: {
        id: 'u-1',
        name: 'Alex',
        assignedIssues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
      },
      teams: {
        nodes: [
          {
            id: 't-1',
            key: 'ENG',
            name: 'Engineering',
            activeCycle: {
              id: 'c-12',
              name: 'Cycle 12',
              number: 12,
              startsAt: '2026-12-18T00:00:00Z',
              endsAt: '2026-12-30T00:00:00Z',
              progress: 0.75,
              completedScopeHistory: [1, 3, 6, 9],
              issueCountHistory: [12, 12],
              completedIssueCountHistory: [8, 9],
              issues: {
                nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        ],
      },
    },
  };
}

describe('linear plugin', () => {
  it('requires an API key when unconfigured', () => {
    expect(hostPlugin(linear).instance.needs).toMatch(/API key/i);
  });

  it('loads issues and cycle data directly from the active cycle, and alerts on newly urgent tickets', async () => {
    let urgent = false;
    const host = hostPlugin(linear, {
      config: { apiKey: 'lin_api_test123', team: 'eng', announceUrgent: true },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers }) => {
        expect(url.pathname).toBe('/graphql');
        expect(headers.get('authorization')).toBe('lin_api_test123');
        return linearResponse(urgent);
      },
    });

    await host.run('sync');
    expect(host.items('queue')).toHaveLength(1);
    expect(host.items('ticket')).toHaveLength(1);
    const [cycleItem] = host.items('cycle') as readonly { data: { startedIssues: number } }[];
    expect(cycleItem?.data.startedIssues).toBe(3);
    expect(host.signal('in-progress')).toBe(1);
    expect(host.signal('urgent')).toBe(0);
    expect(host.signal('cycle-progress')).toBe(75);
    expect(host.alerts).toHaveLength(0);

    urgent = true;
    await host.run('sync');
    expect(host.signal('urgent')).toBe(1);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('linear/ticket');

    host.setNow('2026-12-25T19:00:00Z');
    expect(host.items('queue')).toEqual([]);
  });

  it('does not show another team cycle when the configured team has none, and pushes assignee filter server-side', async () => {
    let seenVariables: Record<string, unknown> | undefined;
    const host = hostPlugin(linear, {
      config: { apiKey: 'lin_api_test123', team: 'ENG', scope: 'team', assignee: 'sam@acme.com' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ body }) => {
        const parsed = JSON.parse(body ?? '{}') as { variables?: Record<string, unknown> };
        seenVariables = parsed.variables;
        return {
          data: {
            viewer: { id: 'u-1', name: 'Alex' },
            issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            teams: {
              nodes: [
                {
                  id: 't-other',
                  key: 'OTHER',
                  name: 'Other Team',
                  activeCycle: {
                    id: 'c-other',
                    name: 'Other Cycle',
                    number: 9,
                    startsAt: '2026-12-18T00:00:00Z',
                    endsAt: '2026-12-30T00:00:00Z',
                    progress: 0.4,
                  },
                },
              ],
            },
          },
        };
      },
    });

    await host.run('sync');
    expect(host.items('cycle')).toEqual([]);
    expect(host.signal('cycle-progress')).toBeUndefined();
    expect(JSON.stringify(seenVariables)).toContain('sam@acme.com');
  });

  it('clears previously published exact count signals when a later GraphQL page returns data: null and errors', async () => {
    let failSecondPage = false;
    const host = hostPlugin(linear, {
      config: { apiKey: 'lin_api_test123' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ body }) => {
        const parsed = JSON.parse(body ?? '{}') as { variables?: { cursor?: string | null } };
        if ((parsed.variables?.cursor ?? null) === null) {
          return {
            data: {
              viewer: {
                id: 'u-1',
                name: 'Alex',
                assignedIssues: {
                  pageInfo: failSecondPage
                    ? { hasNextPage: true, endCursor: 'c2' }
                    : { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'i-1',
                      identifier: 'ENG-1',
                      title: 'Page 1 ticket',
                      priority: 1,
                      updatedAt: '2026-12-25T17:00:00Z',
                      state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
                      team: { key: 'ENG', name: 'Engineering' },
                    },
                  ],
                },
              },
              teams: { nodes: [] },
            },
          };
        }
        return {
          data: null,
          errors: [{ message: 'Rate limited on page 2' }],
        };
      },
    });

    await host.run('sync');
    expect(host.signal('in-progress')).toBe(1);
    expect(host.signal('urgent')).toBe(1);
    expect(host.signal('active-count')).toBe(1);

    failSecondPage = true;
    await host.run('sync');
    const [queue] = host.items('queue') as readonly { data: { truncated: boolean } }[];
    expect(queue?.data.truncated).toBe(true);
    expect(host.signal('in-progress')).toBeUndefined();
    expect(host.signal('urgent')).toBeUndefined();
    expect(host.signal('active-count')).toBeUndefined();
  });

  it('reports friendly errors on unauthorized keys', async () => {
    const host = hostPlugin(linear, {
      config: { apiKey: 'lin_api_bad' },
      answer: () => new Response('unauthorized', { status: 401 }),
    });
    await expect(host.run('sync')).rejects.toThrow(/did not accept the API key/i);
  });
});
