import { type Fetcher, type Json, z } from '@flightdeck/sdk';

export interface JiraIssue {
  readonly id: string;
  readonly key: string;
  readonly projectKey: string;
  readonly summary: string;
  readonly statusName: string;
  readonly statusCategory: 'new' | 'indeterminate' | 'done';
  readonly issueType: string;
  readonly priority: string;
  readonly assignee: string;
  readonly updatedAt: string;
}

export interface JiraSprint {
  readonly id: number;
  readonly name: string;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly done: number;
  readonly inProgress: number;
  readonly todo: number;
  readonly total: number;
  readonly truncated: boolean;
}

export interface JiraIssuesResult {
  readonly issues: readonly JiraIssue[];
  readonly truncated: boolean;
}

export interface JiraSnapshot {
  readonly issues: readonly JiraIssue[];
  readonly issuesTruncated: boolean;
  readonly sprint: JiraSprint | undefined;
}

const issueShape = z.object({
  id: z.string(),
  key: z.string(),
  fields: z.object({
    summary: z.string().nullish(),
    updated: z.string().nullish(),
    status: z
      .object({
        name: z.string(),
        statusCategory: z.object({ key: z.string() }).nullish(),
      })
      .nullish(),
    assignee: z.object({ displayName: z.string() }).nullish(),
    priority: z.object({ name: z.string() }).nullish(),
    issuetype: z.object({ name: z.string() }).nullish(),
  }),
});

const searchAnswer = z.object({
  issues: z.array(issueShape).default([]),
  nextPageToken: z.string().nullish(),
  isLast: z.boolean().nullish(),
  total: z.number().nullish(),
});

const sprintListAnswer = z.object({
  values: z
    .array(
      z.object({
        id: z.number(),
        name: z.string(),
        state: z.string(),
        startDate: z.string().nullish(),
        endDate: z.string().nullish(),
      }),
    )
    .default([]),
});

const boardConfigAnswer = z.object({
  filter: z.object({ id: z.union([z.string(), z.number()]) }).nullish(),
});

const statusOnlyAnswer = z.object({
  issues: z
    .array(
      z.object({
        fields: z
          .object({
            status: z
              .object({
                statusCategory: z.object({ key: z.string() }).nullish(),
              })
              .nullish(),
          })
          .nullish(),
      }),
    )
    .default([]),
  nextPageToken: z.string().nullish(),
  isLast: z.boolean().nullish(),
  total: z.number().nullish(),
});

const statusOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined;
  if ('status' in cause && typeof cause.status === 'number') return cause.status;
  if ('cause' in cause && cause.cause !== cause) return statusOf(cause.cause);
  return undefined;
};

const projectKeyPattern = /^[A-Z][A-Z0-9_]{0,24}$/i;
const maxQueuePages = 3;
const queuePageSize = 50;
const maxSprintPages = 5;
const sprintPageSize = 100;

export function parseSiteBase(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^http:\/\//i.test(trimmed)) return null;
  const candidate = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname === '' ||
      !parsed.hostname.includes('.') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function parseProjectKeys(raw: string): {
  readonly keys: readonly string[];
  readonly invalid?: string;
} {
  const parts = raw
    .split(',')
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean);
  const bad = parts.find((part) => !projectKeyPattern.test(part));
  if (bad !== undefined) return { keys: [], invalid: bad };
  return { keys: [...new Set(parts)] };
}

export function escapeJqlString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

export interface JiraQueryConfig {
  readonly projects: readonly string[];
  readonly boardId: number | null;
  readonly assignee: 'me' | 'all' | 'custom';
  readonly assigneeQuery: string;
  readonly statuses: 'inProgress' | 'open';
  readonly jql: string;
}

export function buildJql(options: JiraQueryConfig): string {
  const clauses: string[] = [];
  if (options.projects.length === 1) {
    clauses.push(`project = "${options.projects[0]}"`);
  } else if (options.projects.length > 1) {
    clauses.push(`project in (${options.projects.map((key) => `"${key}"`).join(', ')})`);
  }
  if (options.assignee === 'me') {
    clauses.push('assignee = currentUser()');
  } else if (options.assignee === 'custom' && options.assigneeQuery.trim() !== '') {
    clauses.push(`assignee = "${escapeJqlString(options.assigneeQuery.trim())}"`);
  }
  if (options.statuses === 'inProgress') {
    clauses.push('statusCategory = "In Progress"');
  } else {
    clauses.push('statusCategory != Done');
  }
  if (options.jql.trim() !== '') {
    clauses.push(`(${options.jql.trim()})`);
  }
  const where = clauses.join(' AND ');
  return where
    ? `${where} ORDER BY priority ASC, updated DESC`
    : 'statusCategory != Done ORDER BY updated DESC';
}

function categoryOf(raw: string | undefined): 'new' | 'indeterminate' | 'done' {
  if (raw === 'done') return 'done';
  if (raw === 'indeterminate') return 'indeterminate';
  return 'new';
}

export function isUrgentPriority(priority: string): boolean {
  const low = priority.trim().toLowerCase();
  return low === 'highest' || low === 'blocker' || low === 'critical' || low === 'p0' || low === 'p1';
}

export class JiraClient {
  private readonly fetch: Fetcher;
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;
  private useV2Search = false;

  constructor(fetch: Fetcher, baseUrl: string, email: string, token: string) {
    this.fetch = fetch;
    this.baseUrl = baseUrl;
    const authorization =
      email.trim() !== ''
        ? `Basic ${Buffer.from(`${email.trim()}:${token.trim()}`).toString('base64')}`
        : `Bearer ${token.trim()}`;
    this.headers = { authorization, accept: 'application/json' };
  }

  private async ask<Schema extends z.ZodType>(
    path: string,
    schema: Schema,
    options: {
      readonly method?: 'GET' | 'POST';
      readonly query?: Readonly<Record<string, string | number>>;
      readonly body?: Json;
    } = {},
  ): Promise<z.output<Schema>> {
    try {
      return await this.fetch.json(`${this.baseUrl}${path}`, schema, {
        ...options,
        headers: this.headers,
        private: true,
        staleFor: '20m',
      });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401 || status === 403) {
        throw new Error('Jira did not accept the credentials. Check your email and API token.', { cause });
      }
      if (status === 400) {
        throw new Error('Jira rejected the JQL filter. Check your project keys or extra JQL.', { cause });
      }
      if (status === 429) {
        throw new Error('Jira asked the wall to wait. It will try again shortly.', { cause });
      }
      throw cause;
    }
  }

  private async searchPaged<Item>(
    jql: string,
    fields: readonly string[],
    pageSize: number,
    maxPages: number,
    schema: z.ZodType<{
      readonly issues: readonly Item[];
      readonly nextPageToken?: string | null | undefined;
      readonly isLast?: boolean | null | undefined;
      readonly total?: number | null | undefined;
    }>,
  ): Promise<{ readonly items: readonly Item[]; readonly truncated: boolean }> {
    const items: Item[] = [];
    let nextPageToken: string | undefined;
    let startAt = 0;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      let response: {
        readonly issues: readonly Item[];
        readonly nextPageToken?: string | null | undefined;
        readonly isLast?: boolean | null | undefined;
        readonly total?: number | null | undefined;
      };
      if (!this.useV2Search) {
        try {
          response = await this.ask('/rest/api/3/search/jql', schema, {
            method: 'POST',
            body: {
              jql,
              maxResults: pageSize,
              fields: [...fields],
              ...(nextPageToken ? { nextPageToken } : {}),
            },
          });
        } catch (cause) {
          if (statusOf(cause) !== 404 || page > 0) throw cause;
          this.useV2Search = true;
          response = await this.ask('/rest/api/2/search', schema, {
            method: 'POST',
            body: { jql, startAt, maxResults: pageSize, fields: [...fields] },
          });
        }
      } else {
        response = await this.ask('/rest/api/2/search', schema, {
          method: 'POST',
          body: { jql, startAt, maxResults: pageSize, fields: [...fields] },
        });
      }

      items.push(...response.issues);

      if (!this.useV2Search) {
        const token = response.nextPageToken ?? undefined;
        const more = token !== undefined && token !== '' && response.isLast !== true;
        if (!more) break;
        if (page === maxPages - 1) {
          truncated = true;
          break;
        }
        nextPageToken = token;
      } else {
        startAt += response.issues.length;
        const total = response.total ?? items.length;
        const more = response.issues.length > 0 && startAt < total;
        if (!more) break;
        if (page === maxPages - 1) {
          truncated = true;
          break;
        }
      }
    }

    return { items, truncated };
  }

  async issues(queryConfig: JiraQueryConfig): Promise<JiraIssuesResult> {
    const jql = buildJql(queryConfig);
    const fields = ['summary', 'status', 'assignee', 'priority', 'issuetype', 'updated'];
    const { items, truncated } = await this.searchPaged(
      jql,
      fields,
      queuePageSize,
      maxQueuePages,
      searchAnswer,
    );

    return {
      truncated,
      issues: items.map((item) => ({
        id: item.id,
        key: item.key,
        projectKey: item.key.split('-')[0] ?? '',
        summary: item.fields.summary?.trim() || item.key,
        statusName: item.fields.status?.name ?? 'Open',
        statusCategory: categoryOf(item.fields.status?.statusCategory?.key),
        issueType: item.fields.issuetype?.name ?? 'Task',
        priority: item.fields.priority?.name ?? '',
        assignee: item.fields.assignee?.displayName ?? '',
        updatedAt: item.fields.updated ?? '',
      })),
    };
  }

  private async fetchEnhancedBoardSprintIssues(
    boardId: number,
    sprintId: number,
  ): Promise<{
    readonly items: readonly z.output<typeof statusOnlyAnswer>['issues'][number][];
    readonly truncated: boolean;
  } | null> {
    const items: z.output<typeof statusOnlyAnswer>['issues'][number][] = [];
    let nextPageToken: string | undefined;
    let truncated = false;

    for (let page = 0; page < maxSprintPages; page += 1) {
      let response: z.output<typeof statusOnlyAnswer>;
      try {
        response = await this.ask(
          `/rest/software/1.0/board/${boardId}/sprint/${sprintId}/issue`,
          statusOnlyAnswer,
          {
            query: {
              fields: 'status',
              maxResults: sprintPageSize,
              ...(nextPageToken ? { nextPageToken } : {}),
            },
          },
        );
      } catch (cause) {
        if (statusOf(cause) === 404 && page === 0) return null;
        throw cause;
      }
      items.push(...response.issues);
      const token = response.nextPageToken ?? undefined;
      const more = token !== undefined && token !== '' && response.isLast !== true;
      if (!more) break;
      if (page === maxSprintPages - 1) {
        truncated = true;
        break;
      }
      nextPageToken = token;
    }

    return { items, truncated };
  }

  private async fetchDataCenterBoardSprintIssues(
    boardId: number,
    sprintId: number,
  ): Promise<{
    readonly items: readonly z.output<typeof statusOnlyAnswer>['issues'][number][];
    readonly truncated: boolean;
  } | null> {
    const items: z.output<typeof statusOnlyAnswer>['issues'][number][] = [];
    let startAt = 0;
    let truncated = false;

    for (let page = 0; page < maxSprintPages; page += 1) {
      let response: z.output<typeof statusOnlyAnswer>;
      try {
        response = await this.ask(
          `/rest/agile/1.0/board/${boardId}/sprint/${sprintId}/issue`,
          statusOnlyAnswer,
          { query: { fields: 'status', startAt, maxResults: sprintPageSize } },
        );
      } catch (cause) {
        if ((statusOf(cause) === 404 || statusOf(cause) === 410) && page === 0) return null;
        throw cause;
      }
      items.push(...response.issues);
      startAt += response.issues.length;
      const total = response.total ?? items.length;
      const more = response.issues.length > 0 && startAt < total;
      if (!more) break;
      if (page === maxSprintPages - 1) {
        truncated = true;
        break;
      }
    }

    return { items, truncated };
  }

  private async fetchBoardFilterId(boardId: number): Promise<string | null> {
    try {
      const config = await this.ask(`/rest/agile/1.0/board/${boardId}/configuration`, boardConfigAnswer);
      const raw = config.filter?.id;
      if (raw === undefined) return null;
      const clean = String(raw).trim();
      return /^\d+$/.test(clean) ? clean : null;
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 400 || status === 403 || status === 404) return null;
      throw cause;
    }
  }

  async activeSprint(boardId: number): Promise<JiraSprint | undefined> {
    const sprints = await this.ask(`/rest/agile/1.0/board/${boardId}/sprint`, sprintListAnswer, {
      query: { state: 'active', maxResults: 5 },
    }).catch((cause: unknown) => {
      if (statusOf(cause) === 400 || statusOf(cause) === 404) return undefined;
      throw cause;
    });
    const active = sprints?.values[0];
    if (!active) return undefined;

    let result = await this.fetchEnhancedBoardSprintIssues(boardId, active.id);
    if (result === null && this.useV2Search) {
      result = await this.fetchDataCenterBoardSprintIssues(boardId, active.id);
    }
    if (result === null) {
      const filterId = await this.fetchBoardFilterId(boardId);
      if (filterId === null) return undefined;
      result = await this.searchPaged(
        `filter = ${filterId} AND sprint = ${active.id}`,
        ['status'],
        sprintPageSize,
        maxSprintPages,
        statusOnlyAnswer,
      );
    }

    let done = 0;
    let inProgress = 0;
    let todo = 0;
    for (const issue of result.items) {
      const cat = categoryOf(issue.fields?.status?.statusCategory?.key);
      if (cat === 'done') done += 1;
      else if (cat === 'indeterminate') inProgress += 1;
      else todo += 1;
    }

    return {
      id: active.id,
      name: active.name,
      startDate: active.startDate ?? null,
      endDate: active.endDate ?? null,
      done,
      inProgress,
      todo,
      total: done + inProgress + todo,
      truncated: result.truncated,
    };
  }
}
