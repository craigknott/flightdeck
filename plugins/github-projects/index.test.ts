import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import { parseProjectRef } from './api.ts';
import githubProjects from './index.ts';

describe('github-projects plugin', () => {
  it('parses org URLs, user URLs, view URLs, and shorthand and flags invalid entries', () => {
    expect(parseProjectRef('https://github.com/orgs/acme/projects/4')).toEqual({
      kind: 'organization',
      owner: 'acme',
      number: 4,
      key: 'acme/4',
    });
    expect(parseProjectRef('https://github.com/orgs/acme/projects/4/views/1?pane=issue')).toEqual({
      kind: 'organization',
      owner: 'acme',
      number: 4,
      key: 'acme/4',
    });
    expect(parseProjectRef('https://github.com/users/octocat/projects/2/views/3')).toEqual({
      kind: 'user',
      owner: 'octocat',
      number: 2,
      key: 'octocat/2',
    });
    expect(parseProjectRef('acme/7')).toEqual({
      kind: 'auto',
      owner: 'acme',
      number: 7,
      key: 'acme/7',
    });
    expect(parseProjectRef('not-a-project')).toBeNull();
    expect(hostPlugin(githubProjects).instance.needs).toMatch(/token/i);
    expect(
      hostPlugin(githubProjects, { config: { token: 'ghp_test', projects: ['bad-ref'] } }).instance.needs,
    ).toMatch(/not a valid GitHub project/i);
  });

  it('paginates through multiple pages, filters by @me assignee, and computes completion', async () => {
    const cursors: (string | null)[] = [];
    const host = hostPlugin(githubProjects, {
      config: {
        token: 'ghp_example123',
        projects: ['https://github.com/orgs/acme/projects/4/views/1'],
        assignee: '@me',
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url, headers, body }) => {
        expect(url.pathname).toBe('/graphql');
        expect(headers.get('authorization')).toBe('Bearer ghp_example123');
        const parsed = JSON.parse(body ?? '{}') as { variables?: { cursor?: string | null } };
        const cursor = parsed.variables?.cursor ?? null;
        cursors.push(cursor);
        if (cursor === null) {
          return {
            data: {
              viewer: { login: 'ann' },
              organization: {
                projectV2: {
                  id: 'PVT_1',
                  title: 'Q4 Roadmap',
                  closed: false,
                  items: {
                    totalCount: 3,
                    pageInfo: { hasNextPage: true, endCursor: 'cursor-2' },
                    nodes: [
                      {
                        id: 'i1',
                        isArchived: false,
                        type: 'PULL_REQUEST',
                        updatedAt: '2026-12-25T17:30:00Z',
                        fieldValueByName: { name: 'In Progress', color: 'BLUE' },
                        content: {
                          __typename: 'PullRequest',
                          number: 12,
                          title: 'Add projects board',
                          state: 'OPEN',
                          isDraft: false,
                          repository: { nameWithOwner: 'acme/flightdeck' },
                          assignees: { nodes: [{ login: 'ann' }] },
                        },
                      },
                      {
                        id: 'i3',
                        isArchived: false,
                        type: 'ISSUE',
                        updatedAt: '2026-12-25T15:00:00Z',
                        fieldValueByName: { name: 'In Progress', color: 'BLUE' },
                        content: {
                          __typename: 'Issue',
                          number: 99,
                          title: 'Someone else task',
                          state: 'OPEN',
                          repository: { nameWithOwner: 'acme/flightdeck' },
                          assignees: { nodes: [{ login: 'ben' }] },
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            viewer: { login: 'ann' },
            organization: {
              projectV2: {
                id: 'PVT_1',
                title: 'Q4 Roadmap',
                closed: false,
                items: {
                  totalCount: 3,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'i2',
                      isArchived: false,
                      type: 'ISSUE',
                      updatedAt: '2026-12-24T12:00:00Z',
                      fieldValueByName: { name: 'Done', color: 'GREEN' },
                      content: {
                        __typename: 'Issue',
                        number: 10,
                        title: 'Ship clock card',
                        state: 'CLOSED',
                        repository: { nameWithOwner: 'acme/flightdeck' },
                        assignees: { nodes: [{ login: 'ann' }] },
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      },
    });

    await host.run('sync');
    expect(cursors).toEqual([null, 'cursor-2']);
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('active')).toHaveLength(1);
    expect(host.items('item')).toHaveLength(1);
    expect(host.signal('active-items')).toBe(1);
    expect(host.signal('total-items')).toBe(2);
    expect(host.signal('completion')).toBe(50);
  });

  it('unsets exact totals and completion when a later GraphQL page returns errors or null project', async () => {
    const host = hostPlugin(githubProjects, {
      config: { token: 'ghp_example123', projects: ['https://github.com/orgs/acme/projects/4'] },
      answer: ({ body }) => {
        const parsed = JSON.parse(body ?? '{}') as { variables?: { cursor?: string | null } };
        if ((parsed.variables?.cursor ?? null) === null) {
          return {
            data: {
              viewer: { login: 'ann' },
              organization: {
                projectV2: {
                  id: 'PVT_1',
                  title: 'Q4 Roadmap',
                  closed: false,
                  items: {
                    totalCount: 5,
                    pageInfo: { hasNextPage: true, endCursor: 'cursor-2' },
                    nodes: [
                      {
                        id: 'i1',
                        isArchived: false,
                        type: 'ISSUE',
                        updatedAt: '2026-12-25T17:00:00Z',
                        fieldValueByName: { name: 'Done', color: 'GREEN' },
                        content: { __typename: 'Issue', number: 1, title: 'First', state: 'CLOSED' },
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        return {
          data: { viewer: { login: 'ann' }, organization: null },
          errors: [{ message: 'Something went wrong on page 2' }],
        };
      },
    });

    await host.run('sync');
    const [board] = host.items('board') as readonly { data: { truncated: boolean } }[];
    expect(board?.data.truncated).toBe(true);
    expect(host.signal('active-items')).toBeUndefined();
    expect(host.signal('total-items')).toBeUndefined();
    expect(host.signal('completion')).toBeUndefined();
  });

  it('falls back from organization to user for shorthand owner/number projects', async () => {
    let calls = 0;
    const host = hostPlugin(githubProjects, {
      config: { token: 'ghp_example123', projects: ['octocat/2'] },
      answer: () => {
        calls += 1;
        if (calls === 1) {
          return { data: { viewer: { login: 'octocat' }, organization: null } };
        }
        return {
          data: {
            viewer: { login: 'octocat' },
            user: {
              projectV2: {
                id: 'PVT_2',
                title: 'Personal Board',
                closed: false,
                items: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'd1',
                      isArchived: false,
                      type: 'DRAFT_ISSUE',
                      updatedAt: '2026-12-25T17:00:00Z',
                      fieldValueByName: { name: 'In Progress', color: 'YELLOW' },
                      content: {
                        __typename: 'DraftIssue',
                        title: 'Sketch LED icon',
                        assignees: { nodes: [] },
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      },
    });

    await host.run('sync');
    expect(calls).toBe(2);
    expect(host.signal('active-items')).toBe(1);
  });

  it('marks boards with REDACTED items incomplete and fetches up to 10 assignees per item', async () => {
    let sentQuery = '';
    const host = hostPlugin(githubProjects, {
      config: { token: 'ghp_example123', projects: ['orgs/acme/projects/5'], assignee: 'sixth' },
      answer: ({ body }) => {
        const parsed = JSON.parse(body ?? '{}') as { query?: string };
        sentQuery = parsed.query ?? '';
        return {
          data: {
            viewer: { login: 'sixth' },
            organization: {
              projectV2: {
                id: 'PVT_5',
                title: 'Mixed Access Board',
                closed: false,
                items: {
                  totalCount: 2,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'i1',
                      isArchived: false,
                      type: 'ISSUE',
                      updatedAt: '2026-12-25T17:00:00Z',
                      fieldValueByName: { name: 'In Progress', color: 'BLUE' },
                      content: {
                        __typename: 'Issue',
                        number: 10,
                        title: 'Visible issue',
                        state: 'OPEN',
                        repository: { nameWithOwner: 'acme/app' },
                        assignees: {
                          nodes: [
                            { login: 'one' },
                            { login: 'two' },
                            { login: 'three' },
                            { login: 'four' },
                            { login: 'five' },
                            { login: 'sixth' },
                          ],
                        },
                      },
                    },
                    {
                      id: 'i2',
                      isArchived: false,
                      type: 'REDACTED',
                      updatedAt: '2026-12-25T17:00:00Z',
                      fieldValueByName: null,
                      content: null,
                    },
                  ],
                },
              },
            },
          },
        };
      },
    });

    await host.run('sync');
    expect(sentQuery).toContain('assignees(first: 10)');
    expect(host.items('item')).toHaveLength(1);
    const [board] = host.items('board') as readonly { data: { truncated: boolean } }[];
    expect(board?.data.truncated).toBe(true);
    expect(host.signal('completion')).toBeUndefined();
  });
});
