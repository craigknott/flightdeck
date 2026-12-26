import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import github from './index.ts';

const publicCalendarHtml = `
  <h2>12 contributions in the last year</h2>
  <td id="c1" data-date="2026-12-24" data-level="1"></td>
  <tool-tip for="c1">3 contributions on December 24.</tool-tip>
  <td id="c2" data-date="2026-12-25" data-level="2"></td>
  <tool-tip for="c2">4 contributions on December 25.</tool-tip>
`;

describe('github plugin', () => {
  it('reports needs when unconfigured or given a malformed repository', () => {
    expect(hostPlugin(github).instance.needs).toMatch(/user name/i);
    expect(hostPlugin(github, { config: { repositories: ['not-valid'] } }).instance.needs).toMatch(
      /owner\/name/i,
    );
  });

  it('scrapes a public contribution calendar and handles 404 users', async () => {
    const host = hostPlugin(github, {
      config: { login: '@ann' },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) =>
        url.pathname === '/users/ann/contributions'
          ? new Response(publicCalendarHtml, { status: 200 })
          : undefined,
    });
    await host.run('calendar');
    expect(host.items('calendar')).toHaveLength(1);
    expect(host.signal('contributed-today')).toBe(true);

    host.setNow('2026-12-26T12:00:00Z');
    expect(host.items('calendar')).toEqual([]);

    const missing = hostPlugin(github, {
      config: { login: 'nobody' },
      answer: () => new Response('missing', { status: 404 }),
    });
    await expect(missing.run('calendar')).rejects.toThrow(/no user named/i);
  });

  it('reads GraphQL calendar, reviews, notifications, repositories, and alerts on newly failing checks', async () => {
    let failing = false;
    const host = hostPlugin(github, {
      config: {
        token: 'ghp_exampletoken12345',
        repositories: ['example/app'],
        announce: true,
      },
      now: '2026-12-25T18:00:00Z',
      answer: ({ url }) => {
        if (url.pathname === '/graphql') {
          return {
            data: {
              viewer: {
                login: 'ann',
                contributionsCollection: {
                  contributionCalendar: {
                    totalContributions: 5,
                    weeks: [
                      {
                        contributionDays: [
                          {
                            date: '2026-12-25',
                            contributionCount: 5,
                            contributionLevel: 'THIRD_QUARTILE',
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        if (url.pathname === '/search/issues') {
          return {
            total_count: 2,
            items: [
              {
                id: 10,
                number: 42,
                title: 'Update docs',
                repository_url: 'https://api.github.com/repos/example/app',
                updated_at: '2026-12-25T16:00:00Z',
                user: { login: 'ben' },
              },
            ],
          };
        }
        if (url.pathname === '/notifications') {
          return [{ subject: { title: 'Release out' }, repository: { full_name: 'example/app' } }];
        }
        if (url.pathname === '/repos/example/app') {
          return { full_name: 'example/app', stargazers_count: 1200, default_branch: 'main' };
        }
        if (url.pathname === '/repos/example/app/releases/latest') {
          return { tag_name: 'v1.2.0', published_at: '2026-12-24T12:00:00Z' };
        }
        if (url.pathname === '/repos/example/app/actions/runs') {
          return {
            workflow_runs: [
              {
                name: 'CI',
                workflow_id: 1,
                status: 'completed',
                conclusion: failing ? 'failure' : 'success',
                updated_at: '2026-12-25T17:50:00Z',
              },
            ],
          };
        }
        return undefined;
      },
    });

    await host.run('calendar');
    await host.run('inbox');
    await host.run('repositories');
    await host.run('checks');
    expect(host.signal('reviews-waiting')).toBe(2);
    expect(host.signal('unread')).toBe(1);
    expect(host.signal('checks-failing')).toBe(false);
    expect(host.items('repository')).toHaveLength(1);
    expect(host.alerts).toHaveLength(0);

    failing = true;
    await host.run('checks');
    expect(host.signal('checks-failing')).toBe(true);
    expect(host.items('checks')).toHaveLength(1);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('github/checks');
  });
});
