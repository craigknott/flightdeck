import { type Fetcher, type Json, z } from '@flightdeck/sdk';

export const apiHost = 'api.linear.app';

export interface LinearIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly priority: number;
  readonly priorityLabel: string;
  readonly estimate: number | null;
  readonly updatedAt: string;
  readonly stateName: string;
  readonly stateType: string;
  readonly stateColor: string;
  readonly teamKey: string;
  readonly assignee: string;
  readonly cycleLabel: string;
}

export interface LinearCycle {
  readonly id: string;
  readonly teamKey: string;
  readonly name: string;
  readonly number: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly progress: number;
  readonly totalIssues: number;
  readonly completedIssues: number;
  readonly startedIssues: number | null;
  readonly startedTruncated: boolean;
  readonly history: readonly number[];
}

export interface LinearSnapshot {
  readonly viewerName: string;
  readonly issues: readonly LinearIssue[];
  readonly truncated: boolean;
  readonly cycle: LinearCycle | undefined;
}

const issueNode = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  priority: z.number().default(0),
  priorityLabel: z.string().nullish(),
  estimate: z.number().nullish(),
  updatedAt: z.string(),
  state: z
    .object({
      name: z.string(),
      type: z.string(),
      color: z.string().nullish(),
    })
    .nullish(),
  team: z.object({ key: z.string(), name: z.string() }).nullish(),
  assignee: z.object({ name: z.string(), email: z.string().nullish() }).nullish(),
  cycle: z.object({ name: z.string().nullish(), number: z.number() }).nullish(),
});

const pageInfoSchema = z
  .object({
    hasNextPage: z.boolean().default(false),
    endCursor: z.string().nullish(),
  })
  .nullish();

const cycleNode = z.object({
  id: z.string(),
  name: z.string().nullish(),
  number: z.number(),
  startsAt: z.string(),
  endsAt: z.string(),
  progress: z.number().default(0),
  scopeHistory: z.array(z.number()).nullish(),
  completedScopeHistory: z.array(z.number()).nullish(),
  issueCountHistory: z.array(z.number()).nullish(),
  completedIssueCountHistory: z.array(z.number()).nullish(),
  issues: z
    .object({
      nodes: z.array(z.object({ id: z.string() })),
      pageInfo: pageInfoSchema,
    })
    .nullish(),
});

const teamNode = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  activeCycle: cycleNode.nullish(),
});

const graphAnswer = z.object({
  data: z
    .object({
      viewer: z
        .object({
          id: z.string(),
          name: z.string(),
          assignedIssues: z
            .object({
              nodes: z.array(issueNode),
              pageInfo: pageInfoSchema,
            })
            .nullish(),
        })
        .nullish(),
      issues: z
        .object({
          nodes: z.array(issueNode),
          pageInfo: pageInfoSchema,
        })
        .nullish(),
      teams: z.object({ nodes: z.array(teamNode) }).nullish(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string() })).nullish(),
});

const issueFields = `
  id identifier title priority priorityLabel estimate updatedAt
  state { name type color }
  team { key name }
  assignee { name email }
  cycle { name number }
`;

const cycleFields = `
  id name number startsAt endsAt progress
  scopeHistory completedScopeHistory
  issueCountHistory completedIssueCountHistory
  issues(first: 100, filter: { state: { type: { eq: "started" } } }) {
    nodes { id }
    pageInfo { hasNextPage }
  }
`;

const teamFields = `
  teams(first: 25, filter: $teamFilter) {
    nodes {
      id key name
      activeCycle { ${cycleFields} }
    }
  }
`;

const mineFirstQuery = `
  query MineFirst($filter: IssueFilter, $teamFilter: TeamFilter, $cursor: String) {
    viewer {
      id name
      assignedIssues(first: 50, after: $cursor, filter: $filter, orderBy: updatedAt) {
        pageInfo { hasNextPage endCursor }
        nodes { ${issueFields} }
      }
    }
    ${teamFields}
  }
`;

const minePageQuery = `
  query MinePage($filter: IssueFilter, $cursor: String) {
    viewer {
      id name
      assignedIssues(first: 50, after: $cursor, filter: $filter, orderBy: updatedAt) {
        pageInfo { hasNextPage endCursor }
        nodes { ${issueFields} }
      }
    }
  }
`;

const teamFirstQuery = `
  query TeamFirst($filter: IssueFilter, $teamFilter: TeamFilter, $cursor: String) {
    viewer { id name }
    issues(first: 50, after: $cursor, filter: $filter, orderBy: updatedAt) {
      pageInfo { hasNextPage endCursor }
      nodes { ${issueFields} }
    }
    ${teamFields}
  }
`;

const teamPageQuery = `
  query TeamPage($filter: IssueFilter, $cursor: String) {
    issues(first: 50, after: $cursor, filter: $filter, orderBy: updatedAt) {
      pageInfo { hasNextPage endCursor }
      nodes { ${issueFields} }
    }
  }
`;

const statusOf = (cause: unknown): number | undefined =>
  cause instanceof Error && 'status' in cause && typeof cause.status === 'number' ? cause.status : undefined;

const priorityRank = (priority: number) => (priority >= 1 && priority <= 4 ? priority : 5);
const stateRank = (type: string) => (type === 'started' ? 0 : 1);
const maxPages = 3;

function priorityName(priority: number, label: string | null | undefined): string {
  if (label && label.trim() !== '') return label.trim();
  switch (priority) {
    case 1:
      return 'Urgent';
    case 2:
      return 'High';
    case 3:
      return 'Medium';
    case 4:
      return 'Low';
    default:
      return 'No priority';
  }
}

export interface LinearQueryOptions {
  readonly team: string;
  readonly scope: 'mine' | 'team';
  readonly states: 'started' | 'active';
  readonly assignee: string;
}

export class LinearClient {
  private readonly fetch: Fetcher;
  private readonly apiKey: string;

  constructor(fetch: Fetcher, apiKey: string) {
    this.fetch = fetch;
    this.apiKey = apiKey.trim();
  }

  private async runGraph(
    query: string,
    variables: Record<string, Json>,
  ): Promise<z.output<typeof graphAnswer>> {
    try {
      return await this.fetch.json(`https://${apiHost}/graphql`, graphAnswer, {
        method: 'POST',
        headers: { authorization: this.apiKey, 'content-type': 'application/json' },
        body: { query, variables },
        private: true,
        staleFor: '20m',
      });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401 || status === 403) {
        throw new Error('Linear did not accept the API key. Check your key in the settings.', { cause });
      }
      if (status === 429) {
        throw new Error('Linear asked the wall to wait. It will try again shortly.', { cause });
      }
      throw cause;
    }
  }

  async snapshot(options: LinearQueryOptions): Promise<LinearSnapshot> {
    const teamKey = options.team.trim().toUpperCase();
    const stateTypes = options.states === 'started' ? ['started'] : ['started', 'unstarted'];
    const assigneeQuery = options.scope === 'team' ? options.assignee.trim() : '';
    const filter: Record<string, Json> = {
      state: { type: { in: stateTypes } },
      ...(teamKey !== '' ? { team: { key: { eq: teamKey } } } : {}),
      ...(assigneeQuery !== ''
        ? {
            assignee: {
              or: [
                { name: { containsIgnoreCase: assigneeQuery } },
                { email: { containsIgnoreCase: assigneeQuery } },
              ],
            },
          }
        : {}),
    };
    const teamFilter: Record<string, Json> | null = teamKey !== '' ? { key: { eq: teamKey } } : null;

    let cursor: string | null = null;
    let viewerName = '';
    let teams: readonly z.output<typeof teamNode>[] = [];
    let truncated = false;
    const rawIssues: z.output<typeof issueNode>[] = [];

    for (let page = 0; page < maxPages; page += 1) {
      const query =
        options.scope === 'mine'
          ? page === 0
            ? mineFirstQuery
            : minePageQuery
          : page === 0
            ? teamFirstQuery
            : teamPageQuery;
      const variables: Record<string, Json> =
        page === 0 ? { filter, teamFilter, cursor } : { filter, cursor };
      const answer = await this.runGraph(query, variables);

      if (page === 0) {
        viewerName = answer.data?.viewer?.name ?? '';
        teams = answer.data?.teams?.nodes ?? [];
      }

      const connection = options.scope === 'mine' ? answer.data?.viewer?.assignedIssues : answer.data?.issues;
      if (!connection) {
        if (page === 0) {
          if (answer.errors && answer.errors.length > 0) {
            throw new Error(answer.errors[0]?.message ?? 'Linear returned an error.');
          }
          break;
        }
        truncated = true;
        break;
      }
      rawIssues.push(...connection.nodes);

      if (answer.errors && answer.errors.length > 0) {
        truncated = true;
        break;
      }

      const pageInfo = connection.pageInfo;
      const hasNext = pageInfo?.hasNextPage === true;
      const nextCursor = pageInfo?.endCursor ?? null;
      if (!hasNext) break;
      if (nextCursor === null || page === maxPages - 1) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }

    const needle = assigneeQuery.toLowerCase();
    const mapped: LinearIssue[] = rawIssues
      .filter((node) => {
        if (teamKey !== '' && node.team?.key.toUpperCase() !== teamKey) return false;
        if (needle !== '') {
          const hay = `${node.assignee?.name ?? ''} ${node.assignee?.email ?? ''}`.toLowerCase();
          return hay.includes(needle);
        }
        return true;
      })
      .map((node) => ({
        id: node.id,
        identifier: node.identifier,
        title: node.title,
        priority: node.priority,
        priorityLabel: priorityName(node.priority, node.priorityLabel),
        estimate: node.estimate ?? null,
        updatedAt: node.updatedAt,
        stateName: node.state?.name ?? 'In Progress',
        stateType: node.state?.type ?? 'started',
        stateColor: node.state?.color ?? '#f2c94c',
        teamKey: node.team?.key ?? node.identifier.split('-')[0] ?? '',
        assignee: node.assignee?.name ?? '',
        cycleLabel: node.cycle ? node.cycle.name || `Cycle ${node.cycle.number}` : '',
      }))
      .sort(
        (a, b) =>
          stateRank(a.stateType) - stateRank(b.stateType) ||
          priorityRank(a.priority) - priorityRank(b.priority) ||
          b.updatedAt.localeCompare(a.updatedAt),
      );

    const matchedTeam =
      teamKey !== ''
        ? teams.find((entry) => entry.key.toUpperCase() === teamKey && entry.activeCycle != null)
        : teams.find((entry) => entry.activeCycle != null);

    let cycle: LinearCycle | undefined;
    if (matchedTeam?.activeCycle) {
      const active = matchedTeam.activeCycle;
      const issueCounts = active.issueCountHistory ?? [];
      const doneCounts = active.completedIssueCountHistory ?? [];
      const history = active.completedScopeHistory ?? doneCounts;
      const cycleIssues = active.issues;
      cycle = {
        id: active.id,
        teamKey: matchedTeam.key,
        name: active.name?.trim() || `Cycle ${active.number}`,
        number: active.number,
        startsAt: active.startsAt,
        endsAt: active.endsAt,
        progress: Math.max(0, Math.min(1, active.progress)),
        totalIssues: Math.round(issueCounts.at(-1) ?? 0),
        completedIssues: Math.round(doneCounts.at(-1) ?? 0),
        startedIssues: cycleIssues ? cycleIssues.nodes.length : null,
        startedTruncated: cycleIssues?.pageInfo?.hasNextPage === true,
        history,
      };
    }

    return {
      viewerName,
      issues: mapped,
      truncated,
      cycle,
    };
  }
}
