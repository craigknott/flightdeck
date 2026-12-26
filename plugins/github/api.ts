import { type Fetcher, type RequestOptions, z } from '@flightdeck/sdk';

export const apiHost = 'api.github.com';

export interface Repository {
  readonly name: string;
  readonly stars: number;
  readonly branch: string;
  readonly release: { readonly tag: string; readonly at: string } | undefined;
}

export interface Failure {
  readonly repository: string;
  readonly branch: string;
  readonly workflows: readonly string[];
  readonly since: string;
}

export interface Review {
  readonly id: string;
  readonly title: string;
  readonly repository: string;
  readonly number: number;
  readonly author: string;
  readonly since: string;
  readonly place: number;
  readonly total: number;
}

export interface Inbox {
  readonly unread: number;
  readonly more: boolean;
  readonly newest: string;
  readonly busiest: readonly { readonly repository: string; readonly count: number }[];
}

const repositoryAnswer = z.object({
  full_name: z.string(),
  stargazers_count: z.number(),
  default_branch: z.string(),
});

const releaseAnswer = z.object({ tag_name: z.string(), published_at: z.string().nullish() });

const runsAnswer = z.object({
  workflow_runs: z.array(
    z.object({
      name: z.string().nullish(),
      workflow_id: z.number(),
      status: z.string().nullish(),
      conclusion: z.string().nullish(),
      updated_at: z.string(),
    }),
  ),
});

const searchAnswer = z.object({
  total_count: z.number(),
  items: z.array(
    z.object({
      id: z.number(),
      number: z.number(),
      title: z.string(),
      repository_url: z.string(),
      updated_at: z.string(),
      user: z.object({ login: z.string() }).nullish(),
    }),
  ),
});

const threadsAnswer = z.array(
  z.object({
    subject: z.object({ title: z.string() }),
    repository: z.object({ full_name: z.string() }),
  }),
);

const failed = new Set(['failure', 'timed_out', 'startup_failure']);
const pageSize = 50;

const statusOf = (cause: unknown): number | undefined =>
  cause instanceof Error && 'status' in cause && typeof cause.status === 'number' ? cause.status : undefined;

export class GitHub {
  private readonly fetch: Fetcher;
  private readonly token: string;

  constructor(fetch: Fetcher, token: string) {
    this.fetch = fetch;
    this.token = token;
  }

  get signedIn(): boolean {
    return this.token !== '';
  }

  get readsNotifications(): boolean {
    return this.signedIn && !this.token.startsWith('github_pat_');
  }

  async ask<Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    options: RequestOptions = {},
  ): Promise<z.output<Schema>> {
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(this.signedIn ? { authorization: `Bearer ${this.token}` } : {}),
    };
    try {
      return await this.fetch.json(`https://${apiHost}${path}`, schema, { ...options, headers });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401)
        throw new Error(
          'GitHub did not accept the access token. Make a new one and put it in the settings.',
          {
            cause,
          },
        );
      if (status === 403 || status === 429)
        throw new Error(
          this.signedIn
            ? 'GitHub refused the request. The token may lack a permission, or its hourly limit is used up.'
            : 'GitHub allows 60 requests an hour without an access token, and they are used up. Add a token in the settings, or wait an hour.',
          { cause },
        );
      throw cause;
    }
  }

  async repository(name: string): Promise<Repository> {
    const path = `/repos/${name}`;
    const info = await this.ask(path, repositoryAnswer, { staleFor: '6h' }).catch((cause: unknown) => {
      if (statusOf(cause) !== 404) throw cause;
      throw new Error(`GitHub has no repository "${name}", or the token may not read it.`);
    });
    const latest = await this.ask(`${path}/releases/latest`, releaseAnswer, { staleFor: '6h' }).catch(
      (cause: unknown) => {
        if (statusOf(cause) === 404) return undefined;
        throw cause;
      },
    );
    return {
      name: info.full_name,
      stars: info.stargazers_count,
      branch: info.default_branch,
      release: latest?.published_at == null ? undefined : { tag: latest.tag_name, at: latest.published_at },
    };
  }

  async failure({ name, branch }: Repository): Promise<Failure | undefined> {
    const { workflow_runs: runs } = await this.ask(`/repos/${name}/actions/runs`, runsAnswer, {
      query: { branch, per_page: 40, exclude_pull_requests: true },
      staleFor: '20m',
    });
    const latest = new Map<number, (typeof runs)[number]>();
    for (const run of runs) {
      if (run.status === 'completed' && !latest.has(run.workflow_id)) latest.set(run.workflow_id, run);
    }
    const broken = [...latest.values()].filter(({ conclusion }) => failed.has(conclusion ?? ''));
    const oldest = broken.toSorted((a, b) => a.updated_at.localeCompare(b.updated_at))[0];
    if (!oldest) return undefined;
    return {
      repository: name,
      branch,
      workflows: broken.map(({ name: workflow }) => workflow ?? 'Workflow'),
      since: oldest.updated_at,
    };
  }

  async reviews(): Promise<readonly Review[]> {
    const { total_count: total, items } = await this.ask('/search/issues', searchAnswer, {
      query: {
        q: 'is:pr is:open review-requested:@me archived:false draft:false',
        sort: 'updated',
        order: 'desc',
        per_page: 10,
      },
    });
    return items.map(({ id, number, title, repository_url: address, updated_at: since, user }, index) => ({
      id: String(id),
      title,
      repository: address.split('/repos/')[1] ?? address,
      number,
      author: user?.login ?? '',
      since,
      place: index + 1,
      total: Math.max(total, items.length),
    }));
  }

  async inbox(): Promise<Inbox> {
    const threads = await this.ask('/notifications', threadsAnswer, {
      query: { per_page: pageSize },
      staleFor: '10m',
    });
    const counts = new Map<string, number>();
    for (const { repository } of threads)
      counts.set(repository.full_name, (counts.get(repository.full_name) ?? 0) + 1);
    return {
      unread: threads.length,
      more: threads.length >= pageSize,
      newest: threads[0]?.subject.title ?? '',
      busiest: [...counts]
        .map(([repository, count]) => ({ repository, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3),
    };
  }
}
