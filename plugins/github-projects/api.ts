import { type Fetcher, z } from '@flightdeck/sdk';

export const apiHost = 'api.github.com';

export interface ProjectRef {
  readonly kind: 'organization' | 'user' | 'auto';
  readonly owner: string;
  readonly number: number;
  readonly key: string;
}

export interface ProjectItem {
  readonly id: string;
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly kind: 'issue' | 'pr' | 'draft';
  readonly number: number | null;
  readonly title: string;
  readonly repository: string;
  readonly statusName: string;
  readonly statusColor: string;
  readonly assignees: readonly string[];
  readonly updatedAt: string;
  readonly draftPr: boolean;
}

export interface ProjectBoard {
  readonly key: string;
  readonly title: string;
  readonly owner: string;
  readonly number: number;
  readonly done: number;
  readonly active: number;
  readonly todo: number;
  readonly total: number;
  readonly truncated: boolean;
  readonly activeItems: readonly ProjectItem[];
}

const singleSelectValue = z
  .object({
    name: z.string().nullish(),
    color: z.string().nullish(),
  })
  .nullish();

const contentNode = z
  .object({
    __typename: z.string().nullish(),
    number: z.number().nullish(),
    title: z.string().nullish(),
    state: z.string().nullish(),
    isDraft: z.boolean().nullish(),
    repository: z.object({ nameWithOwner: z.string() }).nullish(),
    assignees: z.object({ nodes: z.array(z.object({ login: z.string() })) }).nullish(),
  })
  .nullish();

const itemNode = z.object({
  id: z.string(),
  isArchived: z.boolean().default(false),
  type: z.string().nullish(),
  updatedAt: z.string().nullish(),
  fieldValueByName: singleSelectValue,
  content: contentNode,
});

const projectNode = z
  .object({
    id: z.string(),
    title: z.string(),
    closed: z.boolean().default(false),
    items: z
      .object({
        totalCount: z.number().default(0),
        pageInfo: z
          .object({
            hasNextPage: z.boolean().default(false),
            endCursor: z.string().nullish(),
          })
          .nullish(),
        nodes: z.array(itemNode),
      })
      .nullish(),
  })
  .nullish();

const graphAnswer = z.object({
  data: z
    .object({
      viewer: z.object({ login: z.string() }).nullish(),
      organization: z.object({ projectV2: projectNode }).nullish(),
      user: z.object({ projectV2: projectNode }).nullish(),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string(), type: z.string().nullish() })).nullish(),
});

const projectFields = `
  id title closed
  items(first: 100, after: $cursor) {
    totalCount
    pageInfo { hasNextPage endCursor }
    nodes {
      id isArchived type updatedAt
      fieldValueByName(name: "Status") {
        ... on ProjectV2ItemFieldSingleSelectValue { name color }
      }
      content {
        __typename
        ... on Issue {
          number title state
          repository { nameWithOwner }
          assignees(first: 10) { nodes { login } }
        }
        ... on PullRequest {
          number title state isDraft
          repository { nameWithOwner }
          assignees(first: 10) { nodes { login } }
        }
        ... on DraftIssue {
          title
          assignees(first: 10) { nodes { login } }
        }
      }
    }
  }
`;

const orgQuery = `
  query OrgProject($owner: String!, $number: Int!, $cursor: String) {
    viewer { login }
    organization(login: $owner) { projectV2(number: $number) { ${projectFields} } }
  }
`;

const userQuery = `
  query UserProject($owner: String!, $number: Int!, $cursor: String) {
    viewer { login }
    user(login: $owner) { projectV2(number: $number) { ${projectFields} } }
  }
`;

const statusOf = (cause: unknown): number | undefined =>
  cause instanceof Error && 'status' in cause && typeof cause.status === 'number' ? cause.status : undefined;

const ownerPattern = /^[\w-]+$/;
const maxPages = 5;

export function parseProjectRef(raw: string): ProjectRef | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== 'github.com') return null;
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      const match = /^\/(orgs|users)\/([\w-]+)\/projects\/(\d+)(?:\/views\/\d+)?$/i.exec(cleanPath);
      if (!match) return null;
      const kind = match[1]?.toLowerCase() === 'orgs' ? 'organization' : 'user';
      const owner = match[2] ?? '';
      const number = Number(match[3]);
      if (ownerPattern.test(owner) && Number.isInteger(number) && number > 0) {
        return { kind, owner, number, key: `${owner}/${number}` };
      }
      return null;
    } catch {
      return null;
    }
  }
  const clean = trimmed.replace(/\/+$/, '');
  const prefixed = /^(orgs?|users?)\/([\w-]+)\/(?:projects\/)?(\d+)(?:\/views\/\d+)?$/i.exec(clean);
  if (prefixed) {
    const kind = prefixed[1]?.toLowerCase().startsWith('org') ? 'organization' : 'user';
    const owner = prefixed[2] ?? '';
    const number = Number(prefixed[3]);
    if (ownerPattern.test(owner) && Number.isInteger(number) && number > 0) {
      return { kind, owner, number, key: `${owner}/${number}` };
    }
    return null;
  }
  const simple = /^([\w-]+)\/(\d+)$/.exec(clean);
  if (simple) {
    const owner = simple[1] ?? '';
    const number = Number(simple[2]);
    if (ownerPattern.test(owner) && Number.isInteger(number) && number > 0) {
      return { kind: 'auto', owner, number, key: `${owner}/${number}` };
    }
  }
  return null;
}

export function splitColumns(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

export interface ProjectQueryOptions {
  readonly activeColumns: readonly string[];
  readonly doneColumns: readonly string[];
  readonly assignee: string;
}

export class GitHubProjectsClient {
  private readonly fetch: Fetcher;
  private readonly token: string;

  constructor(fetch: Fetcher, token: string) {
    this.fetch = fetch;
    this.token = token.trim();
  }

  private async runGraph(
    query: string,
    variables: Record<string, string | number | null>,
  ): Promise<z.output<typeof graphAnswer>> {
    try {
      return await this.fetch.json(`https://${apiHost}/graphql`, graphAnswer, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${this.token}`,
          'x-github-api-version': '2022-11-28',
        },
        body: { query, variables },
        private: true,
        staleFor: '20m',
      });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401) {
        throw new Error('GitHub did not accept the token. Check your GitHub token in the settings.', {
          cause,
        });
      }
      if (status === 403 || status === 429) {
        throw new Error(
          'GitHub refused the request. Ensure the token has Projects read access and is within its rate limit.',
          { cause },
        );
      }
      throw cause;
    }
  }

  async project(ref: ProjectRef, options: ProjectQueryOptions): Promise<ProjectBoard> {
    let resolvedKind: 'organization' | 'user' = ref.kind === 'user' ? 'user' : 'organization';
    let cursor: string | null = null;
    let viewerLogin = '';
    let title = '';
    let truncated = false;
    const allNodes: z.output<typeof itemNode>[] = [];

    for (let page = 0; page < maxPages; page += 1) {
      let answer = await this.runGraph(resolvedKind === 'organization' ? orgQuery : userQuery, {
        owner: ref.owner,
        number: ref.number,
        cursor,
      });
      let found =
        resolvedKind === 'organization' ? answer.data?.organization?.projectV2 : answer.data?.user?.projectV2;

      if (!found && page === 0 && ref.kind === 'auto') {
        resolvedKind = 'user';
        answer = await this.runGraph(userQuery, { owner: ref.owner, number: ref.number, cursor });
        found = answer.data?.user?.projectV2;
      }

      if (!found) {
        if (page === 0) {
          const errorMessage = answer.errors?.[0]?.message;
          throw new Error(
            errorMessage ??
              `GitHub project "${ref.key}" was not found or the token lacks Projects read access.`,
          );
        }
        truncated = true;
        break;
      }

      if (page > 0 && answer.errors && answer.errors.length > 0 && !found.items) {
        truncated = true;
        break;
      }

      if (page === 0) {
        viewerLogin = answer.data?.viewer?.login?.toLowerCase() ?? '';
        title = found.title;
      }
      if (!found.items) {
        if (page > 0) truncated = true;
        break;
      }
      const nodes = found.items.nodes;
      allNodes.push(...nodes);

      const pageInfo = found.items.pageInfo;
      if (answer.errors && answer.errors.length > 0) {
        truncated = true;
        break;
      }
      const hasNext = pageInfo?.hasNextPage === true;
      const nextCursor = pageInfo?.endCursor ?? null;
      if (!hasNext) break;
      if (nextCursor === null || page === maxPages - 1) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }

    const rawAssignee = options.assignee.trim().toLowerCase().replace(/^@/, '');
    const targetAssignee = rawAssignee === 'me' ? viewerLogin : rawAssignee;
    const activeSet = new Set(options.activeColumns);
    const doneSet = new Set(options.doneColumns);

    let done = 0;
    let active = 0;
    let todo = 0;
    const activeItems: ProjectItem[] = [];

    for (const node of allNodes) {
      if (node.isArchived) continue;
      const content = node.content;
      if (node.type === 'REDACTED' || !content?.title) {
        truncated = true;
        continue;
      }

      const assignees = (content.assignees?.nodes ?? []).map(({ login }) => login);
      if (targetAssignee !== '' && !assignees.some((login) => login.toLowerCase() === targetAssignee)) {
        continue;
      }

      const statusName = node.fieldValueByName?.name?.trim() || 'No Status';
      const statusLower = statusName.toLowerCase();
      const closedContent = content.state === 'CLOSED' || content.state === 'MERGED';
      const isDone = doneSet.has(statusLower) || (closedContent && !activeSet.has(statusLower));
      const isActive = !isDone && activeSet.has(statusLower);

      if (isDone) done += 1;
      else if (isActive) active += 1;
      else todo += 1;

      if (isActive) {
        const typeName = content.__typename ?? node.type ?? '';
        const kind: ProjectItem['kind'] =
          typeName === 'PullRequest' || typeName === 'PULL_REQUEST'
            ? 'pr'
            : typeName === 'DraftIssue' || typeName === 'DRAFT_ISSUE'
              ? 'draft'
              : 'issue';
        activeItems.push({
          id: node.id,
          projectKey: ref.key,
          projectTitle: title,
          kind,
          number: content.number ?? null,
          title: content.title,
          repository: content.repository?.nameWithOwner ?? '',
          statusName,
          statusColor: node.fieldValueByName?.color ?? 'BLUE',
          assignees,
          updatedAt: node.updatedAt ?? '',
          draftPr: content.isDraft === true,
        });
      }
    }

    activeItems.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      key: ref.key,
      title,
      owner: ref.owner,
      number: ref.number,
      done,
      active,
      todo,
      total: done + active + todo,
      truncated,
      activeItems,
    };
  }
}
