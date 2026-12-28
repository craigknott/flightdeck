import { addDays, definePlugin, field, z } from '@flightdeck/sdk';
import { apiHost, type Failure, GitHub, type Inbox, type Repository, type Review } from './api.ts';
import { type Calendar, calendarFromPage, calendarWithToken, countOn, type Day } from './calendar.ts';
import { drawCalendar, drawFailure, drawInbox, drawRepository, drawReview } from './draw.ts';

const config = z.object({
  login: field.text('User name', {
    placeholder: 'octocat',
    max: 39,
    description: 'Whose contribution calendar to show. Leave it empty to use the owner of the access token.',
  }),
  repositories: field.list(
    'Repositories',
    field.text('Repository', { placeholder: 'owner/name', max: 140 }),
    {
      itemName: 'Repository',
      max: 6,
      description: 'Shows the stars, the latest release, and failing checks of each one.',
    },
  ),
  token: field.secret('Access token', {
    description:
      'Optional. Without one, only public repositories and public calendars work. For pull requests that wait for your review, make a fine-grained token on github.com (Settings, Developer settings) that can only read: Pull requests, Actions, and Metadata. Notifications need a classic token with the scope "notifications", because GitHub does not give them to fine-grained tokens.',
  }),
  announce: field.toggle('Interrupt the wall when a check starts to fail', { fallback: false }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const hour = 60 * minute;
const pagePath = (login: string) => `https://github.com/users/${encodeURIComponent(login)}/contributions`;
const repositoryName = /^[\w.-]+\/[\w.-]+$/;

const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

const year = (seed: number, until: string): Day[] => {
  const length = 365 + weekdayOf(until);
  return Array.from({ length }, (_, index) => {
    const date = addDays(until, index - length + 1);
    const wave = Math.sin(index / 9 + seed) + Math.sin(index / 31 + seed * 2);
    const busy = weekdayOf(date) % 6 === 0 ? wave - 1.2 : wave + 0.4;
    const level = Math.max(0, Math.min(4, Math.round(busy * 1.6)));
    return { date, level, count: level * 3 };
  });
};

const samples = {
  calendar: { login: 'ann-example', total: 1284, days: year(2, '2026-12-25') },
  quiet: {
    login: 'benjamin-featherstonehaugh-example',
    total: 12_408,
    days: year(5, '2026-12-23').map((one) => ({ ...one, count: undefined })),
  },
  review: {
    id: '1',
    title: 'Fix the flaky clock test',
    repository: 'example/flightdeck',
    number: 482,
    author: 'ben',
    since: '2026-12-25T15:20:00Z',
    place: 1,
    total: 1,
  },
  oldReview: {
    id: '2',
    title: 'Rewrite the whole settings form so that every plugin can describe nested lists of things',
    repository: 'example-organization/a-repository-with-a-very-long-name',
    number: 10_482,
    author: 'alexandria-featherstonehaugh',
    since: '2026-12-18T15:20:00Z',
    place: 3,
    total: 12,
  },
  inbox: {
    unread: 7,
    more: false,
    newest: 'Release 4.2.0 is out',
    busiest: [
      { repository: 'example/flightdeck', count: 4 },
      { repository: 'example/canvas', count: 2 },
      { repository: 'ann-example/notes', count: 1 },
    ],
  },
  fullInbox: {
    unread: 50,
    more: true,
    newest: 'Discussion: should the panel dim itself when nobody is in the room at night?',
    busiest: [{ repository: 'example-organization/a-repository-with-a-very-long-name', count: 50 }],
  },
  failure: {
    repository: 'example/flightdeck',
    branch: 'main',
    workflows: ['Tests'],
    since: '2026-12-25T17:35:00Z',
  },
  longFailure: {
    repository: 'example-organization/a-repository-with-a-very-long-name',
    branch: 'release/2026-12-with-a-long-branch-name',
    workflows: ['Build and test on every platform', 'Lint', 'Publish the documentation'],
    since: '2026-12-21T09:00:00Z',
  },
  repository: {
    name: 'nodejs/node',
    stars: 122_631,
    branch: 'main',
    release: { tag: 'v27.0.0', at: '2026-12-23T15:34:14Z' },
  },
  newRepository: {
    name: 'ann-example/a-small-project-with-a-long-name',
    stars: 7,
    branch: 'main',
    release: undefined,
  },
} satisfies Record<string, Calendar | Review | Inbox | Failure | Repository>;

export default definePlugin({
  sdk: 1,
  id: 'github',
  name: 'GitHub',
  summary:
    'Pull requests that wait for your review, notifications, failing checks, stars, and your contribution calendar.',
  icon: 'chat',
  category: 'news',
  network: [apiHost, 'github.com'],
  pace: { [apiHost]: '1s', 'github.com': '5s' },
  credits: [{ name: 'GitHub', url: 'https://docs.github.com/en/rest' }],
  config,
  setup: (wall) => {
    const { token, announce } = wall.config;
    const login = wall.config.login.replace(/^@/, '');
    const names = [...new Set(wall.config.repositories.filter((name) => name !== ''))];
    const github = new GitHub(wall.fetch, token);
    const misspelled = names.find((name) => !repositoryName.test(name));
    if (token === '' && login === '' && names.length === 0)
      wall.needs('Add a user name, a repository, or an access token in the settings.');
    else if (misspelled !== undefined)
      wall.needs(`Write the repository "${misspelled}" as owner/name, such as nodejs/node.`);

    let calendar: Kept<Calendar> | undefined;
    let repositories: Kept<readonly Repository[]> | undefined;
    let failures: Kept<readonly Failure[]> | undefined;
    let reviews: Kept<readonly Review[]> | undefined;
    let inbox: Kept<Inbox> | undefined;

    const readPage = (name: string) =>
      wall.fetch.text(pagePath(name), { staleFor: '6h' }).catch((cause: unknown) => {
        if (!(cause instanceof Error && 'status' in cause && cause.status === 404)) throw cause;
        throw new Error(`GitHub has no user named "${name}". Check the user name in the settings.`);
      });
    const keep = <Value>(value: Value): Kept<Value> => ({ value, read: wall.now().getTime() });
    const fresh = <Value>(kept: Kept<Value> | undefined, life: number): Value | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < life ? kept.value : undefined;

    wall.screen<Calendar>('calendar', {
      name: 'Contribution calendar',
      summary: 'The last year as a heat map, with the streak and the count of today.',
      seconds: 12,
      samples: [
        { name: 'A busy year', data: samples.calendar, now: '2026-12-25T18:00:00Z' },
        { name: 'Long name, no counts', data: samples.quiet, now: '2026-12-25T18:00:00Z' },
      ],
      items: () => {
        const value = fresh(calendar, 12 * hour);
        return value ? [{ id: 'calendar', data: value }] : [];
      },
      render: drawCalendar,
    });

    wall.screen<Review>('reviews', {
      name: 'Reviews that wait for you',
      still: true,
      summary: 'Up to three pull requests where someone asked for your review.',
      samples: [
        { name: 'Asked this morning', data: samples.review },
        { name: 'A week old, long names', data: samples.oldReview },
      ],
      items: () => (fresh(reviews, 20 * minute) ?? []).slice(0, 3).map((data) => ({ id: data.id, data })),
      render: drawReview,
    });

    wall.screen<Inbox>('notifications', {
      name: 'Notifications',
      still: true,
      summary: 'How many are unread, and where.',
      samples: [
        { name: 'Seven unread', data: samples.inbox },
        { name: 'Fifty or more', data: samples.fullInbox },
      ],
      items: () => {
        const value = fresh(inbox, 20 * minute);
        return value && value.unread > 0 ? [{ id: 'inbox', data: value }] : [];
      },
      render: drawInbox,
    });

    const failureScreen = wall.screen<Failure>('checks', {
      name: 'Failing checks',
      summary: 'A page for each repository whose checks fail on its main branch.',
      samples: [
        { name: 'Tests fail', data: samples.failure },
        { name: 'Three workflows, long names', data: samples.longFailure },
      ],
      items: () => (fresh(failures, hour) ?? []).map((data) => ({ id: data.repository, data })),
      render: drawFailure,
    });

    wall.screen<Repository>('repository', {
      name: 'Stars and releases',
      still: true,
      samples: [
        { name: 'A large project', data: samples.repository },
        { name: 'No release, long name', data: samples.newRepository },
      ],
      items: () => (fresh(repositories, 8 * hour) ?? []).map((data) => ({ id: data.name, data })),
      render: drawRepository,
    });

    const waiting = wall.signal('reviews-waiting', {
      name: 'Pull requests that wait for your review',
      type: 'number',
    });
    const unread = wall.signal('unread', { name: 'Unread notifications', type: 'number' });
    const failing = wall.signal('checks-failing', { name: 'A check fails in a repository', type: 'boolean' });
    const contributed = wall.signal('contributed-today', { name: 'Contributed today', type: 'boolean' });

    const publish = () => {
      const asked = fresh(reviews, 20 * minute);
      waiting.set(asked === undefined ? undefined : (asked[0]?.total ?? 0));
      unread.set(fresh(inbox, 20 * minute)?.unread);
      const broken = fresh(failures, hour);
      failing.set(broken === undefined ? undefined : broken.length > 0);
      const days = fresh(calendar, 12 * hour)?.days;
      const made = days && countOn(days, wall.format.local(wall.now()).date);
      contributed.set(made === undefined ? undefined : made > 0);
    };

    wall.job('watch', { every: '5m' }, publish);

    if (login !== '' || github.signedIn) {
      wall.job('calendar', { every: '2h' }, async () => {
        calendar = keep(
          github.signedIn
            ? await calendarWithToken(github, login)
            : calendarFromPage(await readPage(login), login),
        );
        publish();
      });
    }

    if (names.length > 0) {
      wall.job('repositories', { every: github.signedIn ? '30m' : '2h' }, async () => {
        const read: Repository[] = [];
        for (const name of names) read.push(await github.repository(name));
        repositories = keep(read);
      });
      wall.job('checks', { every: github.signedIn ? '5m' : '20m' }, async () => {
        const known = fresh(repositories, 8 * hour) ?? [];
        const found: Failure[] = [];
        for (const repository of known) {
          const failure = await github.failure(repository);
          if (failure) found.push(failure);
        }
        const before = failures?.value.map(({ repository }) => repository);
        const started = found.filter(
          ({ repository }) => before !== undefined && !before.includes(repository),
        );
        if (known.length > 0) failures = keep(found);
        publish();
        if (!announce) return;
        for (const failure of started)
          failureScreen.alert(failure, { id: `check-${failure.repository}`, seconds: 15, cooldown: '30m' });
      });
    }

    if (github.signedIn) {
      wall.job('inbox', { every: '3m' }, async () => {
        reviews = keep(await github.reviews());
        if (github.readsNotifications) inbox = keep(await github.inbox());
        publish();
      });
    }
  },
});
