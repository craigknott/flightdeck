import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import { buildJql, parseSiteBase } from './api.ts';
import jira from './index.ts';

describe('jira plugin', () => {
  it('validates site URLs, preserves base paths, and validates project keys and board IDs', () => {
    expect(hostPlugin(jira).instance.needs).toMatch(/site and API token/i);
    expect(
      hostPlugin(jira, { config: { site: 'http://acme.atlassian.net', token: 'tok' } }).instance.needs,
    ).toMatch(/HTTPS/i);
    expect(
      hostPlugin(jira, { config: { site: 'acme.atlassian.net', token: 'tok', project: 'BAD KEY!' } }).instance
        .needs,
    ).toMatch(/project key/i);
    expect(
      hostPlugin(jira, { config: { site: 'acme.atlassian.net', token: 'tok', boardId: 'abc' } }).instance
        .needs,
    ).toMatch(/positive number/i);
    expect(parseSiteBase('acme.atlassian.net')).toBe('https://acme.atlassian.net');
    expect(parseSiteBase('https://jira.example.com/jira/')).toBe('https://jira.example.com/jira');
    expect(parseSiteBase('https://api.atlassian.com/ex/jira/cloud-123')).toBe(
      'https://api.atlassian.com/ex/jira/cloud-123',
    );
  });

  it('builds JQL clauses cleanly for projects, assignee, and extra filter', () => {
    expect(
      buildJql({
        projects: ['ENG', 'OPS'],
        boardId: null,
        assignee: 'me',
        assigneeQuery: '',
        statuses: 'inProgress',
        jql: 'labels = "wall"',
      }),
    ).toBe(
      'project in ("ENG", "OPS") AND assignee = currentUser() AND statusCategory = "In Progress" AND (labels = "wall") ORDER BY priority ASC, updated DESC',
    );
  });

  it('fetches Jira Cloud issues and paginated sprint progress via /rest/api/3/search/jql, and alerts on new blockers', async () => {
    let blocker = false;
    const host = hostPlugin(jira, {
      config: {
        site: 'acme.atlassian.net',
        email: 'alex@acme.com',
        token: 'secret-token',
        project: 'ENG',
        boardId: '42',
        announceUrgent: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers, body }) => {
        expect(headers.get('authorization')).toBe(
          `Basic ${Buffer.from('alex@acme.com:secret-token').toString('base64')}`,
        );
        if (url.pathname === '/rest/api/3/search/jql') {
          const parsed = JSON.parse(body ?? '{}') as { jql?: string; nextPageToken?: string };
          if (parsed.jql === 'sprint = 99') {
            if (!parsed.nextPageToken) {
              return {
                issues: [
                  { fields: { status: { statusCategory: { key: 'done' } } } },
                  { fields: { status: { statusCategory: { key: 'indeterminate' } } } },
                ],
                nextPageToken: 'page-2',
                isLast: false,
              };
            }
            return {
              issues: [
                { fields: { status: { statusCategory: { key: 'done' } } } },
                { fields: { status: { statusCategory: { key: 'new' } } } },
              ],
              isLast: true,
            };
          }
          return {
            issues: [
              {
                id: '1',
                key: 'ENG-10',
                fields: {
                  summary: 'Polish LED contrast',
                  updated: '2026-12-25T17:30:00Z',
                  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                  assignee: { displayName: 'Alex' },
                  priority: { name: 'High' },
                  issuetype: { name: 'Story' },
                },
              },
              ...(blocker
                ? [
                    {
                      id: '2',
                      key: 'ENG-11',
                      fields: {
                        summary: 'Checkout latency spike',
                        updated: '2026-12-25T17:55:00Z',
                        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                        assignee: { displayName: 'Alex' },
                        priority: { name: 'Blocker' },
                        issuetype: { name: 'Bug' },
                      },
                    },
                  ]
                : []),
            ],
            isLast: true,
          };
        }
        if (url.pathname === '/rest/agile/1.0/board/42/sprint') {
          return {
            values: [
              {
                id: 99,
                name: 'Sprint 99',
                state: 'active',
                startDate: '2026-12-18T00:00:00Z',
                endDate: '2026-12-29T00:00:00Z',
              },
            ],
          };
        }
        if (url.pathname === '/rest/software/1.0/board/42/sprint/99/issue') {
          const token = url.searchParams.get('nextPageToken');
          if (!token) {
            return {
              issues: [
                { fields: { status: { statusCategory: { key: 'done' } } } },
                { fields: { status: { statusCategory: { key: 'indeterminate' } } } },
              ],
              nextPageToken: 'page-2',
              isLast: false,
            };
          }
          return {
            issues: [
              { fields: { status: { statusCategory: { key: 'done' } } } },
              { fields: { status: { statusCategory: { key: 'new' } } } },
            ],
            isLast: true,
          };
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('ticket')).toHaveLength(1);
    expect(host.items('sprint')).toHaveLength(1);
    expect(host.signal('in-progress')).toBe(1);
    expect(host.signal('sprint-progress')).toBe(50);
    expect(host.alerts).toHaveLength(0);

    blocker = true;
    await host.run('sync');
    expect(host.signal('urgent-count')).toBe(1);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('jira/ticket');
  });

  it('keeps the ticket board working when the sprint lookup fails', async () => {
    const host = hostPlugin(jira, {
      config: { site: 'acme.atlassian.net', email: 'alex@acme.com', token: 'secret', boardId: '42' },
      answer: ({ url }) => {
        if (url.pathname === '/rest/api/3/search/jql') {
          return {
            issues: [
              {
                id: '1',
                key: 'ENG-10',
                fields: {
                  summary: 'Still visible when sprint fails',
                  updated: '2026-12-25T17:30:00Z',
                  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                  priority: { name: 'High' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
            isLast: true,
          };
        }
        if (url.pathname === '/rest/agile/1.0/board/42/sprint') {
          return new Response('gone', { status: 410 });
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('sprint')).toEqual([]);
    expect(host.signal('in-progress')).toBe(1);
  });

  it('scopes shared sprints to the configured board via enhanced software endpoint or board filter fallback', async () => {
    const enhancedHost = hostPlugin(jira, {
      config: { site: 'acme.atlassian.net', email: 'alex@acme.com', token: 'secret', boardId: '7' },
      answer: ({ url }) => {
        if (url.pathname === '/rest/api/3/search/jql') return { issues: [], isLast: true };
        if (url.pathname === '/rest/agile/1.0/board/7/sprint') {
          return { values: [{ id: 99, name: 'Shared Sprint', state: 'active' }] };
        }
        if (url.pathname === '/rest/software/1.0/board/7/sprint/99/issue') {
          return {
            issues: [
              { fields: { status: { statusCategory: { key: 'done' } } } },
              { fields: { status: { statusCategory: { key: 'done' } } } },
              { fields: { status: { statusCategory: { key: 'done' } } } },
              { fields: { status: { statusCategory: { key: 'new' } } } },
            ],
            isLast: true,
          };
        }
        return undefined;
      },
    });
    await enhancedHost.run('sync');
    expect(enhancedHost.signal('sprint-progress')).toBe(75);

    const filterHost = hostPlugin(jira, {
      config: { site: 'acme.atlassian.net', email: 'alex@acme.com', token: 'secret', boardId: '8' },
      answer: ({ url, body }) => {
        if (url.pathname === '/rest/agile/1.0/board/8/sprint') {
          return { values: [{ id: 99, name: 'Shared Sprint', state: 'active' }] };
        }
        if (url.pathname === '/rest/software/1.0/board/8/sprint/99/issue') {
          return new Response('not found', { status: 404 });
        }
        if (url.pathname === '/rest/agile/1.0/board/8/configuration') {
          return { filter: { id: '501' } };
        }
        if (url.pathname === '/rest/api/3/search/jql') {
          const parsed = JSON.parse(body ?? '{}') as { jql?: string };
          if (parsed.jql === 'filter = 501 AND sprint = 99') {
            return {
              issues: [
                { fields: { status: { statusCategory: { key: 'done' } } } },
                { fields: { status: { statusCategory: { key: 'indeterminate' } } } },
              ],
              isLast: true,
            };
          }
          return { issues: [], isLast: true };
        }
        return undefined;
      },
    });
    await filterHost.run('sync');
    expect(filterHost.signal('sprint-progress')).toBe(50);

    for (const configStatus of [403, 404]) {
      const unscopedHost = hostPlugin(jira, {
        config: { site: 'acme.atlassian.net', email: 'alex@acme.com', token: 'secret', boardId: '9' },
        answer: ({ url }) => {
          if (url.pathname === '/rest/api/3/search/jql') return { issues: [], isLast: true };
          if (url.pathname === '/rest/agile/1.0/board/9/sprint') {
            return { values: [{ id: 99, name: 'Shared Sprint', state: 'active' }] };
          }
          if (url.pathname === '/rest/software/1.0/board/9/sprint/99/issue') {
            return new Response('not found', { status: 404 });
          }
          if (url.pathname === '/rest/agile/1.0/board/9/configuration') {
            return new Response('unavailable', { status: configStatus });
          }
          return undefined;
        },
      });
      await unscopedHost.run('sync');
      expect(unscopedHost.items('sprint')).toEqual([]);
      expect(unscopedHost.signal('sprint-progress')).toBeUndefined();
    }
  });

  it('preserves Data Center context paths, uses Bearer PAT, and falls back to /rest/api/2/search', async () => {
    const seenPaths: string[] = [];
    const host = hostPlugin(jira, {
      config: { site: 'https://jira.internal.example.com/jira', token: 'pat-123', boardId: '12' },
      answer: ({ url, headers }) => {
        seenPaths.push(url.pathname);
        expect(headers.get('authorization')).toBe('Bearer pat-123');
        if (url.pathname === '/jira/rest/api/3/search/jql') return new Response('not found', { status: 404 });
        if (url.pathname === '/jira/rest/api/2/search') {
          return {
            total: 1,
            issues: [
              {
                id: '5',
                key: 'DC-5',
                fields: {
                  summary: 'Self-hosted Jira works',
                  updated: '2026-12-25T17:00:00Z',
                  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                  priority: { name: 'Medium' },
                  issuetype: { name: 'Task' },
                },
              },
            ],
          };
        }
        if (url.pathname === '/jira/rest/agile/1.0/board/12/sprint') {
          return { values: [{ id: 30, name: 'DC Sprint', state: 'active' }] };
        }
        if (url.pathname === '/jira/rest/software/1.0/board/12/sprint/30/issue') {
          return new Response('not found', { status: 404 });
        }
        if (url.pathname === '/jira/rest/agile/1.0/board/12/sprint/30/issue') {
          return {
            total: 2,
            issues: [
              { fields: { status: { statusCategory: { key: 'done' } } } },
              { fields: { status: { statusCategory: { key: 'indeterminate' } } } },
            ],
          };
        }
        return undefined;
      },
    });

    await host.run('sync');
    expect(seenPaths).toEqual([
      '/jira/rest/api/3/search/jql',
      '/jira/rest/api/2/search',
      '/jira/rest/agile/1.0/board/12/sprint',
      '/jira/rest/software/1.0/board/12/sprint/30/issue',
      '/jira/rest/agile/1.0/board/12/sprint/30/issue',
    ]);
    expect(host.items('board')).toHaveLength(1);
    expect(host.signal('sprint-progress')).toBe(50);

    let dcSprintPage = 0;
    const incompleteDcHost = hostPlugin(jira, {
      config: { site: 'https://jira.internal.example.com/jira', token: 'pat-123', boardId: '12' },
      answer: ({ url }) => {
        if (url.pathname === '/jira/rest/api/3/search/jql') return new Response('not found', { status: 404 });
        if (url.pathname === '/jira/rest/api/2/search') return { total: 0, issues: [] };
        if (url.pathname === '/jira/rest/agile/1.0/board/12/sprint') {
          return { values: [{ id: 30, name: 'DC Sprint', state: 'active' }] };
        }
        if (url.pathname === '/jira/rest/software/1.0/board/12/sprint/30/issue') {
          return new Response('not found', { status: 404 });
        }
        if (url.pathname === '/jira/rest/agile/1.0/board/12/sprint/30/issue') {
          dcSprintPage += 1;
          return dcSprintPage === 1
            ? { total: 2, issues: [{ fields: { status: { statusCategory: { key: 'done' } } } }] }
            : { total: 2, issues: [] };
        }
        return undefined;
      },
    });
    await incompleteDcHost.run('sync');
    expect(incompleteDcHost.signal('sprint-progress')).toBeUndefined();
  });
});
