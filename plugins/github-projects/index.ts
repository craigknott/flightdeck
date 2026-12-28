import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  apiHost,
  GitHubProjectsClient,
  parseProjectRef,
  type ProjectBoard,
  type ProjectItem,
  type ProjectRef,
  splitColumns,
} from './api.ts';
import { type ActiveList, drawActive, drawBoard, drawItem } from './draw.ts';

const config = z.object({
  token: field.secret('GitHub token', {
    description:
      'Personal access token with Projects read access (classic "read:project" scope, or fine-grained token with Projects read permission).',
  }),
  projects: field.list(
    'Projects',
    field.text('Project', {
      placeholder: 'https://github.com/orgs/acme/projects/4 or octocat/2',
      max: 180,
    }),
    {
      itemName: 'Project',
      max: 4,
      description:
        'Paste a GitHub Project URL (orgs/<org>/projects/<n> or users/<user>/projects/<n>) or owner/number.',
    },
  ),
  activeColumns: field.text('Active status columns', {
    fallback: 'In Progress, In Review',
    max: 140,
    description: 'Comma-separated Status column names treated as active work.',
  }),
  doneColumns: field.text('Done status columns', {
    fallback: 'Done, Completed',
    max: 140,
    advanced: true,
  }),
  assignee: field.text('Assignee login', {
    placeholder: '@me or octocat',
    max: 40,
    description: 'Optional. Filter items to one GitHub user, or use @me for the token owner.',
  }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const freshMs = 30 * minute;
const sampleNow = '2026-12-25T18:00:00Z';

const sampleItems: readonly ProjectItem[] = [
  {
    id: 'pvti-1',
    projectKey: 'acme/4',
    projectTitle: 'Q4 Roadmap',
    kind: 'pr',
    number: 482,
    title: 'Stream packed LED frames over HTTP/1.0',
    repository: 'acme/flightdeck',
    statusName: 'In Review',
    statusColor: 'PURPLE',
    assignees: ['ann'],
    updatedAt: '2026-12-25T17:40:00Z',
    draftPr: false,
  },
  {
    id: 'pvti-2',
    projectKey: 'acme/4',
    projectTitle: 'Q4 Roadmap',
    kind: 'issue',
    number: 519,
    title: 'Add Linear and Jira work tracking plugins',
    repository: 'acme/flightdeck',
    statusName: 'In Progress',
    statusColor: 'BLUE',
    assignees: ['ben'],
    updatedAt: '2026-12-25T16:20:00Z',
    draftPr: false,
  },
  {
    id: 'pvti-3',
    projectKey: 'acme/4',
    projectTitle: 'Q4 Roadmap',
    kind: 'draft',
    number: null,
    title: 'Prepare hardware enclosure assembly notes',
    repository: '',
    statusName: 'In Progress',
    statusColor: 'YELLOW',
    assignees: [],
    updatedAt: '2026-12-25T12:15:00Z',
    draftPr: false,
  },
];

const longItem: ProjectItem = {
  id: 'pvti-9',
  projectKey: 'acme/9',
  projectTitle: 'Platform Infrastructure Backlog',
  kind: 'pr',
  number: 10_421,
  title: 'Rewrite multi-region webhook delivery queue with bounded backoff and per-host concurrency limits',
  repository: 'example-organization/distributed-edge-gateway',
  statusName: 'Waiting For Review',
  statusColor: 'ORANGE',
  assignees: ['alexandria-featherstonehaugh'],
  updatedAt: '2026-12-21T10:00:00Z',
  draftPr: true,
};

const sampleBoard: ProjectBoard = {
  key: 'acme/4',
  title: 'Q4 Roadmap',
  owner: 'acme',
  number: 4,
  done: 14,
  active: 5,
  todo: 9,
  total: 28,
  truncated: false,
  activeItems: sampleItems,
};

const quietBoard: ProjectBoard = {
  key: 'acme/9',
  title: 'Platform Infrastructure Release Checklist',
  owner: 'acme',
  number: 9,
  done: 24,
  active: 0,
  todo: 6,
  total: 30,
  truncated: false,
  activeItems: [],
};

export default definePlugin({
  sdk: 1,
  id: 'github-projects',
  name: 'GitHub Projects',
  summary: 'Active items, status columns, and board progress from GitHub Projects v2.',
  icon: 'code',
  category: 'tools',
  network: [apiHost],
  pace: { [apiHost]: '2s' },
  credits: [{ name: 'GitHub GraphQL API', url: 'https://docs.github.com/en/graphql' }],
  config,
  setup: (wall) => {
    const { token, projects, activeColumns, doneColumns, assignee, maxCards } = wall.config;
    const rawList = projects.map((entry) => entry.trim()).filter(Boolean);
    const parsed: ProjectRef[] = [];
    let invalid: string | undefined;
    for (const raw of rawList) {
      const ref = parseProjectRef(raw);
      if (ref === null) {
        invalid ??= raw;
      } else if (!parsed.some((existing) => existing.key === ref.key)) {
        parsed.push(ref);
      }
    }

    if (token === '' || rawList.length === 0) {
      wall.needs('Add a GitHub token and at least one project URL or owner/number in the settings.');
    } else if (invalid !== undefined) {
      wall.needs(`"${invalid}" is not a valid GitHub project. Use owner/number or a GitHub project URL.`);
    }

    const client = new GitHubProjectsClient(wall.fetch, token);
    const activeList = splitColumns(activeColumns);
    const doneList = splitColumns(doneColumns);
    let kept: Kept<readonly ProjectBoard[]> | undefined;

    const current = (): readonly ProjectBoard[] | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<ProjectBoard>('board', {
      name: 'Project board',
      still: true,
      summary: 'Completion bar, status counts, and top active items for each project.',
      seconds: 12,
      samples: [
        { name: 'Active roadmap', now: sampleNow, data: sampleBoard },
        { name: 'No active items, long title', now: sampleNow, data: quietBoard },
      ],
      items: () =>
        (current() ?? []).filter((board) => board.total > 0).map((board) => ({ id: board.key, data: board })),
      render: drawBoard,
    });

    wall.screen<ActiveList>('active', {
      name: 'Active project items',
      still: true,
      summary: 'Compact list of items in your active status columns.',
      seconds: 12,
      samples: [
        {
          name: 'Three active items',
          now: sampleNow,
          data: { items: sampleItems, total: 3, page: 0, pages: 1 },
        },
        {
          name: 'Long title, paginated',
          now: sampleNow,
          data: { items: [longItem, sampleItems[0]!, sampleItems[1]!], total: 6, page: 1, pages: 2 },
        },
      ],
      items: () => {
        const boards = current() ?? [];
        const all = boards.flatMap((board) => board.activeItems);
        if (all.length === 0) return [];
        const truncated = boards.some((board) => board.truncated);
        const pages = Math.ceil(all.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `active-${page + 1}`,
          data: {
            items: all.slice(page * 4, page * 4 + 4),
            total: all.length,
            truncated,
            page,
            pages,
          },
        }));
      },
      render: drawActive,
    });

    wall.screen<ProjectItem>('item', {
      name: 'Active project item',
      still: true,
      summary: 'Spotlight card for each active issue, pull request, or draft item.',
      seconds: 10,
      samples: [
        { name: 'Pull request in review', now: sampleNow, data: sampleItems[0]! },
        { name: 'Long draft PR', now: sampleNow, data: longItem },
      ],
      items: () =>
        (current() ?? [])
          .flatMap((board) => board.activeItems)
          .slice(0, maxCards)
          .map((item) => ({ id: item.id, data: item })),
      render: drawItem,
    });

    const activeItemsSignal = wall.signal('active-items', { name: 'Active project items', type: 'number' });
    const totalItemsSignal = wall.signal('total-items', { name: 'Total project items', type: 'number' });
    const completionSignal = wall.signal('completion', {
      name: 'Project completion',
      type: 'number',
      unit: '%',
    });

    const publish = () => {
      const boards = current();
      if (!boards || boards.length === 0) {
        activeItemsSignal.set(undefined);
        totalItemsSignal.set(undefined);
        completionSignal.set(undefined);
        return;
      }
      const truncated = boards.some((board) => board.truncated);
      if (truncated) {
        activeItemsSignal.set(undefined);
        totalItemsSignal.set(undefined);
        completionSignal.set(undefined);
        return;
      }
      const active = boards.reduce((sum, board) => sum + board.active, 0);
      const done = boards.reduce((sum, board) => sum + board.done, 0);
      const total = boards.reduce((sum, board) => sum + board.total, 0);
      activeItemsSignal.set(active);
      totalItemsSignal.set(total);
      completionSignal.set(total > 0 ? Math.round((done / total) * 100) : 0);
    };

    wall.job('sync', { every: '4m' }, async () => {
      const boards: ProjectBoard[] = [];
      for (const ref of parsed) {
        boards.push(
          await client.project(ref, {
            activeColumns: activeList,
            doneColumns: doneList,
            assignee,
          }),
        );
      }
      kept = { value: boards, read: wall.now().getTime() };
      publish();
    });

    wall.job('watch', { every: '5m' }, publish);
  },
});
