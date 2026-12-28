import { definePlugin, field, z } from '@flightdeck/sdk';
import { apiHost, LinearClient, type LinearCycle, type LinearIssue, type LinearSnapshot } from './api.ts';
import { drawCycle, drawQueue, drawTicket, type LinearBoard } from './draw.ts';

const config = z.object({
  apiKey: field.secret('API key', {
    description:
      'Create a personal API key in Linear under Settings -> Security & access -> Personal API keys.',
  }),
  team: field.text('Team key', {
    placeholder: 'ENG',
    max: 16,
    description: 'Optional team key such as ENG. Leave empty for all teams.',
  }),
  scope: field.choice(
    'Issues to show',
    { mine: 'Assigned to me', team: 'Whole team or workspace' },
    { fallback: 'mine' },
  ),
  states: field.choice(
    'Statuses',
    { started: 'In progress only', active: 'In progress and up next' },
    { fallback: 'started' },
  ),
  assignee: field.text('Assignee filter', {
    placeholder: 'Alex',
    max: 80,
    advanced: true,
    showWhen: { scope: 'team' },
    description: 'Optional name or email match when viewing team issues.',
  }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
  announceUrgent: field.toggle('Interrupt the wall for new Urgent issues', { fallback: false }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const freshMs = 30 * minute;

const sampleNow = '2026-12-25T18:00:00Z';

const sampleIssues: readonly LinearIssue[] = [
  {
    id: 'iss-1',
    identifier: 'ENG-412',
    title: 'Fix OAuth refresh race under load',
    priority: 1,
    priorityLabel: 'Urgent',
    estimate: 3,
    updatedAt: '2026-12-25T17:38:00Z',
    stateName: 'In Progress',
    stateType: 'started',
    stateColor: '#f2c94c',
    teamKey: 'ENG',
    assignee: 'Alex Rivera',
    cycleLabel: 'Cycle 18',
  },
  {
    id: 'iss-2',
    identifier: 'ENG-419',
    title: 'Streamline onboarding webhook token creation flow',
    priority: 2,
    priorityLabel: 'High',
    estimate: 5,
    updatedAt: '2026-12-25T16:15:00Z',
    stateName: 'In Review',
    stateType: 'started',
    stateColor: '#5e6ad2',
    teamKey: 'ENG',
    assignee: 'Sam Chen',
    cycleLabel: 'Cycle 18',
  },
  {
    id: 'iss-3',
    identifier: 'OPS-88',
    title: 'Rotate staging TLS certificates automatically',
    priority: 3,
    priorityLabel: 'Medium',
    estimate: 2,
    updatedAt: '2026-12-25T14:00:00Z',
    stateName: 'In Progress',
    stateType: 'started',
    stateColor: '#f2c94c',
    teamKey: 'OPS',
    assignee: 'Taylor Kim',
    cycleLabel: 'Cycle 18',
  },
  {
    id: 'iss-4',
    identifier: 'ENG-425',
    title: 'Add keyboard navigation shortcuts to command palette',
    priority: 0,
    priorityLabel: 'No priority',
    estimate: null,
    updatedAt: '2026-12-24T21:00:00Z',
    stateName: 'Todo',
    stateType: 'unstarted',
    stateColor: '#95a2b3',
    teamKey: 'ENG',
    assignee: 'Alex Rivera',
    cycleLabel: 'Cycle 18',
  },
];

const longIssue: LinearIssue = {
  id: 'iss-long',
  identifier: 'PLATFORM-1048',
  title: 'Investigate intermittent connection pool exhaustion across regional worker nodes after deploy',
  priority: 1,
  priorityLabel: 'Urgent',
  estimate: 8,
  updatedAt: '2026-12-22T12:00:00Z',
  stateName: 'Awaiting Verification',
  stateType: 'started',
  stateColor: '#eb5757',
  teamKey: 'PLATFORM',
  assignee: 'Alexandria Featherstonehaugh',
  cycleLabel: 'Q4 Stabilization Sprint 12',
};

const sampleCycle: LinearCycle = {
  id: 'cyc-18',
  teamKey: 'ENG',
  name: 'Cycle 18',
  number: 18,
  startsAt: '2026-12-16T00:00:00Z',
  endsAt: '2026-12-30T00:00:00Z',
  progress: 0.68,
  totalIssues: 22,
  completedIssues: 15,
  startedIssues: 4,
  startedTruncated: false,
  history: [0, 2, 3, 5, 7, 8, 10, 12, 13, 15],
};

const lateCycle: LinearCycle = {
  id: 'cyc-19',
  teamKey: 'PLATFORM',
  name: 'Cycle 99',
  number: 99,
  startsAt: '2026-12-12T00:00:00Z',
  endsAt: '2026-12-26T00:00:00Z',
  progress: 0.92,
  totalIssues: 48,
  completedIssues: 44,
  startedIssues: 3,
  startedTruncated: false,
  history: [1, 4, 9, 14, 20, 25, 31, 36, 40, 44],
};

export default definePlugin({
  sdk: 1,
  id: 'linear',
  name: 'Linear',
  summary: 'Issues in progress, your assigned queue, and active cycle progress from Linear.',
  icon: 'code',
  category: 'tools',
  network: [apiHost],
  pace: { [apiHost]: '2s' },
  credits: [{ name: 'Linear GraphQL API', url: 'https://linear.app/developers/graphql' }],
  config,
  setup: (wall) => {
    const { apiKey, team, scope, states, assignee, maxCards, announceUrgent } = wall.config;
    if (apiKey === '') wall.needs('Add your Linear API key in the settings.');

    const client = new LinearClient(wall.fetch, apiKey);
    let kept: Kept<LinearSnapshot> | undefined;

    const current = (): LinearSnapshot | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<LinearBoard>('queue', {
      name: 'Tickets in progress',
      still: true,
      summary: 'Active Linear issues with priority and workflow state.',
      seconds: 12,
      samples: [
        {
          name: 'Active queue',
          now: sampleNow,
          data: { label: 'ENG', issues: sampleIssues, total: 4, page: 0, pages: 1 },
        },
        {
          name: 'Long titles, paginated',
          now: sampleNow,
          data: {
            label: '',
            issues: [longIssue, sampleIssues[1]!, sampleIssues[2]!],
            total: 7,
            page: 1,
            pages: 2,
          },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap || snap.issues.length === 0) return [];
        const pages = Math.ceil(snap.issues.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `queue-${page + 1}`,
          data: {
            label: team.trim(),
            issues: snap.issues.slice(page * 4, page * 4 + 4),
            total: snap.issues.length,
            truncated: snap.truncated,
            page,
            pages,
          },
        }));
      },
      render: drawQueue,
    });

    const ticketScreen = wall.screen<LinearIssue>('ticket', {
      name: 'Active ticket',
      still: true,
      summary: 'Spotlight card for each top active issue.',
      seconds: 10,
      samples: [
        { name: 'Urgent issue', now: sampleNow, data: sampleIssues[0]! },
        { name: 'Long title and names', now: sampleNow, data: longIssue },
      ],
      items: () =>
        (current()?.issues ?? []).slice(0, maxCards).map((issue) => ({ id: issue.id, data: issue })),
      render: drawTicket,
    });

    wall.screen<LinearCycle>('cycle', {
      name: 'Active cycle',
      still: true,
      summary: 'Cycle progress percentage, burn-up sparkline, and days remaining.',
      seconds: 12,
      samples: [
        { name: 'Mid-cycle', now: sampleNow, data: sampleCycle },
        { name: 'Final day', now: sampleNow, data: lateCycle },
      ],
      items: () => {
        const cycle = current()?.cycle;
        if (!cycle || Date.parse(cycle.endsAt) < wall.now().getTime() - 24 * 3_600_000) return [];
        return [{ id: cycle.id, data: cycle }];
      },
      render: drawCycle,
    });

    const inProgressSignal = wall.signal('in-progress', { name: 'Issues in progress', type: 'number' });
    const urgentSignal = wall.signal('urgent', { name: 'Urgent active issues', type: 'number' });
    const activeCountSignal = wall.signal('active-count', { name: 'Active issues', type: 'number' });
    const cycleProgressSignal = wall.signal('cycle-progress', {
      name: 'Active cycle progress',
      type: 'number',
      unit: '%',
    });

    const publish = () => {
      const snap = current();
      if (!snap) {
        inProgressSignal.set(undefined);
        urgentSignal.set(undefined);
        activeCountSignal.set(undefined);
        cycleProgressSignal.set(undefined);
        return;
      }
      if (snap.truncated) {
        inProgressSignal.set(undefined);
        urgentSignal.set(undefined);
        activeCountSignal.set(undefined);
      } else {
        inProgressSignal.set(snap.issues.filter((issue) => issue.stateType === 'started').length);
        urgentSignal.set(snap.issues.filter((issue) => issue.priority === 1).length);
        activeCountSignal.set(snap.issues.length);
      }
      cycleProgressSignal.set(snap.cycle ? Math.round(snap.cycle.progress * 100) : undefined);
    };

    wall.job('sync', { every: '3m' }, async () => {
      const before = kept?.value;
      const next = await client.snapshot({ team, scope, states, assignee });
      kept = { value: next, read: wall.now().getTime() };
      publish();

      if (!announceUrgent || !before) return;
      const previousUrgent = new Set(
        before.issues.filter((issue) => issue.priority === 1).map(({ id }) => id),
      );
      for (const issue of next.issues) {
        if (issue.priority === 1 && !previousUrgent.has(issue.id)) {
          ticketScreen.alert(issue, { id: `linear-urgent-${issue.id}`, seconds: 16, cooldown: '1h' });
        }
      }
    });

    wall.job('watch', { every: '5m' }, publish);
  },
});
