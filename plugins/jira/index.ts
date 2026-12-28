import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  isUrgentPriority,
  JiraClient,
  type JiraIssue,
  type JiraSnapshot,
  type JiraSprint,
  parseProjectKeys,
  parseSiteBase,
} from './api.ts';
import { drawBoard, drawSprint, drawTicket, type JiraBoard } from './draw.ts';

const config = z.object({
  site: field.text('Jira site', {
    placeholder: 'acme.atlassian.net',
    max: 240,
    description:
      'Your HTTPS Jira site URL, including any base path (such as acme.atlassian.net, jira.example.com/jira, or api.atlassian.com/ex/jira/<cloudId>).',
  }),
  email: field.text('Account email', {
    placeholder: 'alex@acme.com',
    max: 200,
    description:
      'Your Atlassian email for Jira Cloud API tokens. Leave empty to authenticate with a Bearer personal access token.',
  }),
  token: field.secret('API token', {
    description: 'Jira Cloud API token from id.atlassian.com, or a Jira Data Center personal access token.',
  }),
  project: field.text('Project keys', {
    placeholder: 'ENG, OPS',
    max: 120,
    description: 'Optional comma-separated Jira project keys.',
  }),
  boardId: field.text('Board ID', {
    placeholder: '42',
    max: 20,
    description:
      'Optional Agile board ID used to show the active sprint card. Does not alter the ticket queue filter.',
  }),
  assignee: field.choice(
    'Assignee',
    { me: 'Assigned to me', all: 'Anyone', custom: 'Specific person' },
    { fallback: 'me' },
  ),
  assigneeQuery: field.text('Assignee email or username', {
    placeholder: 'alex@acme.com',
    max: 120,
    showWhen: { assignee: 'custom' },
  }),
  statuses: field.choice(
    'Statuses',
    { inProgress: 'In progress only', open: 'All unresolved issues' },
    { fallback: 'inProgress' },
  ),
  jql: field.text('Extra JQL filter', {
    placeholder: 'priority in (Highest, High)',
    max: 300,
    advanced: true,
  }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
  announceUrgent: field.toggle('Interrupt the wall for new Highest or Blocker issues', { fallback: false }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const freshMs = 30 * minute;
const sampleNow = '2026-12-25T18:00:00Z';

const sampleIssues: readonly JiraIssue[] = [
  {
    id: '1001',
    key: 'ENG-1042',
    projectKey: 'ENG',
    summary: 'Fix webhook retry backoff on rate limits',
    statusName: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    priority: 'Highest',
    assignee: 'Alex Rivera',
    updatedAt: '2026-12-25T17:32:00Z',
  },
  {
    id: '1002',
    key: 'ENG-1048',
    projectKey: 'ENG',
    summary: 'Add dark console themes for LED preview',
    statusName: 'In Review',
    statusCategory: 'indeterminate',
    issueType: 'Story',
    priority: 'High',
    assignee: 'Sam Chen',
    updatedAt: '2026-12-25T16:05:00Z',
  },
  {
    id: '1003',
    key: 'OPS-219',
    projectKey: 'OPS',
    summary: 'Upgrade Postgres read replicas to 17',
    statusName: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Task',
    priority: 'Medium',
    assignee: 'Taylor Kim',
    updatedAt: '2026-12-25T13:10:00Z',
  },
  {
    id: '1004',
    key: 'ENG-1055',
    projectKey: 'ENG',
    summary: 'Document custom plugin packaging steps',
    statusName: 'To Do',
    statusCategory: 'new',
    issueType: 'Task',
    priority: 'Low',
    assignee: 'Jordan Lee',
    updatedAt: '2026-12-24T20:00:00Z',
  },
];

const longIssue: JiraIssue = {
  id: '1009',
  key: 'PLATFORM-8492',
  projectKey: 'PLATFORM',
  summary: 'Resolve intermittent deadlock when rotating regional signing keys during zero-downtime deploy',
  statusName: 'Waiting For QA',
  statusCategory: 'indeterminate',
  issueType: 'Incident',
  priority: 'Blocker',
  assignee: 'Alexandria Featherstonehaugh',
  updatedAt: '2026-12-20T09:15:00Z',
};

const sampleSprint: JiraSprint = {
  id: 42,
  name: 'Sprint 42 - Core',
  startDate: '2026-12-15T15:00:00Z',
  endDate: '2026-12-29T18:00:00Z',
  done: 11,
  inProgress: 5,
  todo: 4,
  total: 20,
  truncated: false,
};

const crunchSprint: JiraSprint = {
  id: 43,
  name: 'Q4 Reliability & Migration Marathon',
  startDate: '2026-12-11T15:00:00Z',
  endDate: '2026-12-26T18:00:00Z',
  done: 29,
  inProgress: 4,
  todo: 1,
  total: 34,
  truncated: false,
};

export default definePlugin({
  sdk: 1,
  id: 'jira',
  name: 'Jira',
  summary: 'Tickets in progress, project queues, and active sprint progress from Jira.',
  icon: 'check',
  category: 'tools',
  network: ['*'],
  credits: [
    { name: 'Atlassian Jira REST API', url: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/' },
  ],
  config,
  setup: (wall) => {
    const {
      site,
      email,
      token,
      project,
      boardId,
      assignee,
      assigneeQuery,
      statuses,
      jql,
      maxCards,
      announceUrgent,
    } = wall.config;

    const baseUrl = parseSiteBase(site);
    const { keys: projects, invalid: badProject } = parseProjectKeys(project);
    const cleanBoard = boardId.trim();
    const parsedBoard = cleanBoard === '' ? null : /^\d+$/.test(cleanBoard) ? Number(cleanBoard) : Number.NaN;

    if (site.trim() === '' || token === '') {
      wall.needs('Add your Jira site and API token in the settings.');
    } else if (baseUrl === null) {
      wall.needs('Enter a valid HTTPS Jira site such as acme.atlassian.net.');
    } else if (badProject !== undefined) {
      wall.needs(`"${badProject}" is not a valid Jira project key.`);
    } else if (parsedBoard !== null && (!Number.isInteger(parsedBoard) || parsedBoard <= 0)) {
      wall.needs('Board ID must be a positive number.');
    } else if (assignee === 'custom' && assigneeQuery.trim() === '') {
      wall.needs('Enter an assignee email or username, or choose Assigned to me.');
    }

    const client = baseUrl ? new JiraClient(wall.fetch, baseUrl, email, token) : undefined;
    let kept: Kept<JiraSnapshot> | undefined;

    const current = (): JiraSnapshot | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<JiraBoard>('board', {
      name: 'Tickets in progress',
      still: true,
      summary: 'Active Jira issues matching your project, assignee, and JQL filters.',
      seconds: 12,
      samples: [
        {
          name: 'Team board',
          now: sampleNow,
          data: { label: 'ENG', issues: sampleIssues, total: 4, page: 0, pages: 1 },
        },
        {
          name: 'Long keys, paginated',
          now: sampleNow,
          data: {
            label: '',
            issues: [longIssue, sampleIssues[1]!, sampleIssues[2]!],
            total: 9,
            page: 1,
            pages: 3,
          },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap || snap.issues.length === 0) return [];
        const label = projects.length === 1 ? (projects[0] ?? '') : '';
        const pages = Math.ceil(snap.issues.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            label,
            issues: snap.issues.slice(page * 4, page * 4 + 4),
            total: snap.issues.length,
            truncated: snap.issuesTruncated,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const ticketScreen = wall.screen<JiraIssue>('ticket', {
      name: 'Active ticket',
      still: true,
      summary: 'Spotlight card for each top Jira ticket.',
      seconds: 10,
      samples: [
        { name: 'Highest priority bug', now: sampleNow, data: sampleIssues[0]! },
        { name: 'Long blocker incident', now: sampleNow, data: longIssue },
      ],
      items: () =>
        (current()?.issues ?? []).slice(0, maxCards).map((issue) => ({ id: issue.id, data: issue })),
      render: drawTicket,
    });

    wall.screen<JiraSprint>('sprint', {
      name: 'Active sprint',
      still: true,
      summary: 'Active Agile board sprint completion bar and status breakdown.',
      seconds: 12,
      samples: [
        { name: 'Mid-sprint', now: sampleNow, data: sampleSprint },
        { name: 'Final day, long name', now: sampleNow, data: crunchSprint },
      ],
      items: () => {
        const sprint = current()?.sprint;
        return sprint && sprint.total > 0 ? [{ id: `sprint-${sprint.id}`, data: sprint }] : [];
      },
      render: drawSprint,
    });

    const inProgressSignal = wall.signal('in-progress', { name: 'Jira tickets in progress', type: 'number' });
    const openSignal = wall.signal('open-count', { name: 'Matching open Jira tickets', type: 'number' });
    const urgentSignal = wall.signal('urgent-count', {
      name: 'Highest or Blocker Jira tickets',
      type: 'number',
    });
    const sprintProgressSignal = wall.signal('sprint-progress', {
      name: 'Active sprint completion',
      type: 'number',
      unit: '%',
    });

    const publish = () => {
      const snap = current();
      if (!snap) {
        inProgressSignal.set(undefined);
        openSignal.set(undefined);
        urgentSignal.set(undefined);
        sprintProgressSignal.set(undefined);
        return;
      }
      if (snap.issuesTruncated) {
        inProgressSignal.set(undefined);
        openSignal.set(undefined);
        urgentSignal.set(undefined);
      } else {
        inProgressSignal.set(snap.issues.filter((issue) => issue.statusCategory === 'indeterminate').length);
        openSignal.set(snap.issues.length);
        urgentSignal.set(snap.issues.filter((issue) => isUrgentPriority(issue.priority)).length);
      }
      sprintProgressSignal.set(
        snap.sprint && snap.sprint.total > 0 && !snap.sprint.truncated
          ? Math.round((snap.sprint.done / snap.sprint.total) * 100)
          : undefined,
      );
    };

    wall.job('sync', { every: '3m' }, async () => {
      if (!client) return;
      const before = kept?.value;
      const { issues, truncated: issuesTruncated } = await client.issues({
        projects,
        boardId: parsedBoard,
        assignee,
        assigneeQuery,
        statuses,
        jql,
      });
      let sprint: JiraSprint | undefined;
      if (parsedBoard !== null) {
        try {
          sprint = await client.activeSprint(parsedBoard);
        } catch (cause) {
          wall.log.warn(`Active sprint check failed: ${cause instanceof Error ? cause.message : 'error'}`);
        }
      }
      kept = { value: { issues, issuesTruncated, sprint }, read: wall.now().getTime() };
      publish();

      if (!announceUrgent || !before) return;
      const seen = new Set(
        before.issues.filter((issue) => isUrgentPriority(issue.priority)).map(({ id }) => id),
      );
      for (const issue of issues) {
        if (isUrgentPriority(issue.priority) && !seen.has(issue.id)) {
          ticketScreen.alert(issue, { id: `jira-urgent-${issue.id}`, seconds: 16, cooldown: '1h' });
        }
      }
    });

    wall.job('watch', { every: '5m' }, publish);
  },
});
