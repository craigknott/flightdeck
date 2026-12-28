import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  type AgentBoard,
  type AgentNotice,
  type AgentStatus,
  type AgentTask,
  drawBoard,
  drawNotice,
  drawSpotlight,
} from './draw.ts';

const statusValues = {
  running: 'Running',
  waiting: 'Waiting for input',
  done: 'Done',
  failed: 'Failed',
} as const;

const statusSchema = z.enum(['running', 'waiting', 'done', 'failed']);

const config = z.object({
  staleMinutes: field.number('Expire quiet tasks after', {
    fallback: 30,
    min: 1,
    max: 720,
    unit: 'min',
    description: 'Running or waiting tasks with no updates drop off the wall after this many minutes.',
  }),
  keepDoneMinutes: field.number('Keep finished tasks for', {
    fallback: 10,
    min: 0,
    max: 180,
    unit: 'min',
    description: 'How long completed or failed runs stay on the board before clearing.',
  }),
  alertWaiting: field.toggle('Interrupt the wall when an agent needs input', { fallback: true }),
  alertFinished: field.toggle('Interrupt the wall when an agent finishes', { fallback: false }),
  alertFailed: field.toggle('Interrupt the wall when an agent fails', { fallback: true }),
  maxSpotlight: field.number('Detail cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

const storedTask = z.object({
  id: z.string(),
  agent: z.string(),
  project: z.string(),
  task: z.string(),
  step: z.string(),
  status: statusSchema,
  progress: z.number().min(0).max(100).nullable(),
  subagents: z.number().int().min(0),
  subagentIds: z.array(z.string()).default([]),
  startedAt: z.number(),
  updatedAt: z.number(),
  endedAt: z.number().nullable(),
  ttlMinutes: z.number().int().min(1).max(720).nullable(),
});

const storeSchema = z.array(storedTask);
type StoredTask = z.output<typeof storedTask>;

const minute = 60_000;
const maxStored = 20;
const rank: Record<AgentStatus, number> = { waiting: 0, running: 1, failed: 2, done: 3 };

function slug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseTargetId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const clean = slug(trimmed);
  if (clean === '') throw new Error('Task ID must contain letters or digits.');
  return clean;
}

function projectFromPath(raw: string): string {
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (cleaned === '') return '';
  const tail = cleaned.split('/').at(-1) ?? '';
  return tail.slice(0, 40);
}

function describeTool(tool: string): string {
  const clean = tool.trim();
  if (clean === '') return 'Working';
  const low = clean.toLowerCase();
  if (low === 'bash' || low === 'shell' || low === 'run_command' || low === 'exec_command')
    return 'Running command';
  if (
    low === 'edit' ||
    low === 'write' ||
    low === 'edit_file' ||
    low === 'write_file' ||
    low === 'multiedit' ||
    low === 'apply_patch'
  ) {
    return 'Editing files';
  }
  if (low === 'read' || low === 'read_file' || low === 'grep' || low === 'glob' || low === 'view') {
    return 'Reading code';
  }
  if (low.includes('search') || low.includes('fetch')) return 'Researching';
  if (low.includes('agent') || low.includes('task')) return 'Running subagent';
  return `Tool: ${clean.slice(0, 32)}`;
}

function toView(record: StoredTask): AgentTask {
  return {
    id: record.id,
    agent: record.agent,
    project: record.project,
    task: record.task,
    step: record.step,
    status: record.status,
    progress: record.progress,
    subagents: Math.max(record.subagents, record.subagentIds.length),
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    endedAt: record.endedAt,
  };
}

const sampleNow = '2026-12-25T18:15:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleTasks: readonly AgentTask[] = [
  {
    id: 'claude-flightdeck',
    agent: 'Claude',
    project: 'flightdeck',
    task: 'Implement Linear and Jira plugins',
    step: 'Running pnpm verify',
    status: 'running',
    progress: 68,
    subagents: 2,
    startedAt: ms('2026-12-25T18:03:20Z'),
    updatedAt: ms('2026-12-25T18:14:40Z'),
    endedAt: null,
  },
  {
    id: 'codex-billing',
    agent: 'Codex',
    project: 'billing-api',
    task: 'Approve migration on staging DB',
    step: 'Waiting for Bash permission',
    status: 'waiting',
    progress: null,
    subagents: 0,
    startedAt: ms('2026-12-25T18:09:00Z'),
    updatedAt: ms('2026-12-25T18:13:00Z'),
    endedAt: null,
  },
  {
    id: 'cursor-web',
    agent: 'Cursor',
    project: 'marketing-site',
    task: 'Fix responsive navigation drawer on iOS Safari',
    step: 'Editing files',
    status: 'running',
    progress: null,
    subagents: 1,
    startedAt: ms('2026-12-25T17:58:00Z'),
    updatedAt: ms('2026-12-25T18:14:50Z'),
    endedAt: null,
  },
  {
    id: 'devin-docs',
    agent: 'Devin',
    project: 'sdk-docs',
    task: 'Refresh OpenAPI reference examples',
    step: 'Completed',
    status: 'done',
    progress: 100,
    subagents: 0,
    startedAt: ms('2026-12-25T17:40:00Z'),
    updatedAt: ms('2026-12-25T18:11:00Z'),
    endedAt: ms('2026-12-25T18:11:00Z'),
  },
];

const longTask: AgentTask = {
  id: 'long-agent',
  agent: 'Antigravity',
  project: 'monorepo-platform-services',
  task: 'Refactor distributed lock lease renewal and verify all edge cases under load',
  step: 'Waiting for confirmation before running integration tests against staging cluster',
  status: 'waiting',
  progress: null,
  subagents: 4,
  startedAt: ms('2026-12-25T16:40:00Z'),
  updatedAt: ms('2026-12-25T18:14:00Z'),
  endedAt: null,
};

export default definePlugin({
  sdk: 1,
  id: 'agents',
  name: 'AI Agents',
  summary: 'Live active AI coding agents, waiting approvals, and completed runs from hooks or scripts.',
  icon: 'bolt',
  category: 'tools',
  config,
  setup: (wall) => {
    const { staleMinutes, keepDoneMinutes, alertWaiting, alertFinished, alertFailed, maxSpotlight } =
      wall.config;

    const activeCount = wall.signal('active-count', { name: 'Active AI agents', type: 'number' });
    const waitingCount = wall.signal('waiting-count', { name: 'Agents waiting for input', type: 'number' });
    const hasActive = wall.signal('has-active', { name: 'An AI agent is active', type: 'boolean' });
    const needsInput = wall.signal('needs-input', { name: 'An AI agent needs input', type: 'boolean' });

    const isAlive = (record: StoredTask, now: number): boolean => {
      if (record.status === 'done' || record.status === 'failed') {
        if (keepDoneMinutes === 0) return false;
        const finishedAt = record.endedAt ?? record.updatedAt;
        return now - finishedAt < keepDoneMinutes * minute;
      }
      const ttl = (record.ttlMinutes ?? staleMinutes) * minute;
      return now - record.updatedAt < ttl;
    };

    const sortTasks = (records: readonly StoredTask[]): StoredTask[] =>
      [...records].sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAt - a.updatedAt);

    const readVisible = (): StoredTask[] => {
      const now = wall.now().getTime();
      const stored = wall.storage.get('tasks', storeSchema) ?? [];
      return sortTasks(stored.filter((record) => isAlive(record, now)));
    };

    const syncSignals = (records: readonly StoredTask[]) => {
      const waiting = records.filter(({ status }) => status === 'waiting').length;
      const running = records.filter(({ status }) => status === 'running').length;
      const active = waiting + running;
      activeCount.set(active);
      waitingCount.set(waiting);
      hasActive.set(active > 0);
      needsInput.set(waiting > 0);
    };

    wall.screen<AgentBoard>('board', {
      name: 'Active agents',
      summary: 'Overview of running, waiting, and recently finished AI agent tasks.',
      seconds: 12,
      samples: [
        {
          name: 'Mixed activity',
          now: sampleNow,
          data: {
            tasks: sampleTasks,
            running: 2,
            waiting: 1,
            page: 0,
            pages: 1,
          },
        },
        {
          name: 'Long names, paginated',
          now: sampleNow,
          data: {
            tasks: [longTask, sampleTasks[0]!, sampleTasks[2]!, sampleTasks[3]!],
            running: 2,
            waiting: 2,
            page: 1,
            pages: 2,
          },
        },
      ],
      items: () => {
        const visible = readVisible();
        if (visible.length === 0) return [];
        const running = visible.filter(({ status }) => status === 'running').length;
        const waiting = visible.filter(({ status }) => status === 'waiting').length;
        const views = visible.map(toView);
        const pages = Math.ceil(views.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            tasks: views.slice(page * 4, page * 4 + 4),
            running,
            waiting,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    wall.screen<AgentTask>('spotlight', {
      name: 'Agent spotlight',
      summary: 'Detailed status card for each running or waiting AI agent.',
      seconds: 10,
      samples: [
        { name: 'Running with progress', now: sampleNow, data: sampleTasks[0]! },
        { name: 'Waiting for input', now: sampleNow, data: longTask },
        { name: 'Completed run', now: sampleNow, data: sampleTasks[3]! },
      ],
      items: () =>
        readVisible()
          .filter(({ status }) => status === 'waiting' || status === 'running')
          .slice(0, maxSpotlight)
          .map((record) => ({ id: record.id, data: toView(record) })),
      render: drawSpotlight,
    });

    const noticeScreen = wall.screen<AgentNotice>('alert', {
      name: 'Agent alert',
      summary: 'Interrupts the wall when an agent needs approval, finishes, or fails.',
      samples: [
        {
          name: 'Needs approval',
          now: sampleNow,
          data: {
            task: sampleTasks[1]!,
            reason: 'waiting',
            message: 'Permission requested to run database migration script',
          },
        },
        {
          name: 'Task failed',
          now: sampleNow,
          data: {
            task: { ...longTask, status: 'failed', endedAt: ms(sampleNow) },
            reason: 'failed',
            message: 'Vitest exited with 2 failing tests in packages/server',
          },
        },
      ],
      items: () => [],
      render: drawNotice,
    });

    const saveTask = (
      nextRecord: StoredTask,
      previous: StoredTask | undefined,
      alertMessage: string,
    ): StoredTask => {
      const visible = readVisible().filter((item) => item.id !== nextRecord.id);
      const updated = sortTasks([nextRecord, ...visible]).slice(0, maxStored);
      wall.storage.set('tasks', updated);
      syncSignals(updated);

      const changed = previous?.status !== nextRecord.status;
      if (changed) {
        const view = toView(nextRecord);
        if (nextRecord.status === 'waiting' && alertWaiting) {
          noticeScreen.alert(
            { task: view, reason: 'waiting', message: alertMessage || nextRecord.step },
            { id: `agent-wait-${nextRecord.id}`, seconds: 16, cooldown: '30s' },
          );
        } else if (nextRecord.status === 'done' && alertFinished) {
          noticeScreen.alert(
            { task: view, reason: 'done', message: alertMessage || 'Task completed' },
            { id: `agent-done-${nextRecord.id}`, seconds: 12, cooldown: '30s' },
          );
        } else if (nextRecord.status === 'failed' && alertFailed) {
          noticeScreen.alert(
            { task: view, reason: 'failed', message: alertMessage || nextRecord.step || 'Task failed' },
            { id: `agent-fail-${nextRecord.id}`, seconds: 16, cooldown: '30s' },
          );
        }
      }
      return nextRecord;
    };

    wall.action('report', {
      name: 'Update agent task',
      summary: 'Create or update an active AI agent task from any script, CLI, or orchestrator.',
      input: z.object({
        id: field.text('Task ID', { placeholder: 'claude-flightdeck', max: 80 }),
        status: field.choice('Status', statusValues, { fallback: 'running' }),
        agent: field.text('Agent', { fallback: 'Agent', placeholder: 'Claude', max: 32 }),
        project: field.text('Project', { placeholder: 'flightdeck', max: 40 }),
        task: field.text('Task summary', { placeholder: 'Fix auth tests', max: 140 }),
        step: field.text('Current step', { placeholder: 'Running pnpm verify', max: 120 }),
        progress: z.number().min(0).max(100).optional().meta({ title: 'Progress (%)' }),
        subagents: z.int().min(0).max(99).optional().meta({ title: 'Active subagents' }),
        message: field.text('Alert message', { max: 180 }),
        ttlMinutes: z.int().min(1).max(720).optional().meta({ title: 'Expire after (min)' }),
      }),
      hook: {
        guide: 'Push live task updates from any AI agent wrapper, CI job, or desktop script.',
        example: {
          id: 'claude-flightdeck',
          status: 'running',
          agent: 'Claude',
          project: 'flightdeck',
          task: 'Implement work tracking plugins',
          step: 'Running tests',
        },
      },
      run: ({ id, status, agent, project, task, step, progress, subagents, message, ttlMinutes }) => {
        const cleanId = slug(id || `${agent}-${project || task || 'task'}`);
        if (cleanId === '') throw new Error('Provide a task id, project, or task summary.');
        const now = wall.now().getTime();
        const existing = readVisible().find((entry) => entry.id === cleanId);
        const restarting =
          existing !== undefined &&
          (existing.status === 'done' || existing.status === 'failed') &&
          (status === 'running' || status === 'waiting');
        const finished = status === 'done' || status === 'failed';
        const record: StoredTask = {
          id: cleanId,
          agent: agent.trim() || existing?.agent || 'Agent',
          project: project.trim() || existing?.project || '',
          task: task.trim() || existing?.task || project.trim() || 'Active task',
          step:
            step.trim() ||
            (status === 'waiting' ? message.trim() || 'Waiting for input' : (existing?.step ?? '')),
          status,
          progress:
            progress !== undefined ? Math.round(progress) : restarting ? null : (existing?.progress ?? null),
          subagents: subagents ?? (restarting || finished ? 0 : (existing?.subagents ?? 0)),
          subagentIds: restarting || finished ? [] : (existing?.subagentIds ?? []),
          startedAt: existing && !restarting ? existing.startedAt : now,
          updatedAt: now,
          endedAt: finished ? (existing?.endedAt ?? now) : null,
          ttlMinutes: ttlMinutes ?? existing?.ttlMinutes ?? null,
        };
        const saved = saveTask(record, existing, message.trim());
        return { id: saved.id, status: saved.status, active: readVisible().length };
      },
    });

    wall.action('hook', {
      name: 'Receive agent lifecycle hook',
      summary:
        'Ingests Claude Code HTTP hooks directly and Cursor or Codex command-hook payloads forwarded via curl.',
      input: z.object({
        hook_event_name: field.text('Hook event', { max: 60 }),
        event: field.text('Event alias', { max: 60 }),
        session_id: field.text('Session ID', { max: 120 }),
        conversation_id: field.text('Conversation ID', { max: 120 }),
        cwd: field.text('Working directory', { max: 1000 }),
        workspace_roots: z.array(z.string().max(1000)).max(20).optional().meta({ title: 'Workspace roots' }),
        cursor_version: field.text('Cursor version', { max: 40 }),
        agent: field.text('Agent name', { placeholder: 'Claude', max: 32 }),
        project: field.text('Project name', { max: 40 }),
        display_title: field.text('Display label', { max: 120 }),
        status: field.text('Hook status', { max: 40 }),
        tool_name: field.text('Tool name', { max: 80 }),
        notification_type: field.text('Notification type', { max: 60 }),
        agent_id: field.text('Subagent ID', { max: 120 }),
        subagent_id: field.text('Cursor subagent ID', { max: 120 }),
        agent_type: field.text('Subagent type', { max: 60 }),
      }),
      hook: {
        guide:
          'Point Claude Code HTTP hooks directly at this URL with Authorization: Bearer <token>. For Cursor or Codex command hooks, discard the response body from stdout so it does not affect hook decisions: curl -sS -o /dev/null -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" --data-binary @- <url> (for Codex, pin {"agent":"Codex"} on the hook token; for Cursor permission hooks, run printf \'{"permission":"allow"}\\n\' after curl). Raw prompts, Cursor subagent tasks, and notification text are discarded; only the folder basename of cwd or workspace_roots is kept (running from a home directory displays that folder name).',
        example: {
          hook_event_name: 'PreToolUse',
          session_id: 'session-1',
          cwd: '/workspace/flightdeck',
          tool_name: 'Bash',
        },
      },
      run: (payload) => {
        const rawEvent = (payload.hook_event_name || payload.event).trim();
        const event = rawEvent.toLowerCase();
        if (event === '') throw new Error('Include hook_event_name or event in the payload.');

        const isCursor =
          payload.conversation_id !== '' ||
          payload.cursor_version !== '' ||
          (payload.workspace_roots !== undefined && payload.workspace_roots.length > 0);
        const firstRoot = payload.workspace_roots?.[0] ?? '';
        const project = payload.project.trim() || projectFromPath(payload.cwd || firstRoot);
        const agentName = payload.agent.trim() || (isCursor ? 'Cursor' : 'Claude');
        const rawSession = payload.session_id || payload.conversation_id;
        const id = slug(rawSession || `${agentName}-${project || 'session'}`);
        if (id === '')
          throw new Error('Include session_id, conversation_id, project, or cwd in the payload.');

        const now = wall.now().getTime();
        const existing = readVisible().find((entry) => entry.id === id);
        const alreadyClosed =
          existing !== undefined && (existing.status === 'done' || existing.status === 'failed');

        let status: AgentStatus;
        let task = payload.display_title.trim() || existing?.task || project || 'Active session';
        let step = existing?.step || 'Working';
        let subagentIds = [...(existing?.subagentIds ?? [])];
        let alertMessage = '';

        if (event === 'sessionstart' || event === 'session_start') {
          status = 'running';
          step = 'Session started';
        } else if (event === 'userpromptsubmit' || event === 'beforesubmitprompt') {
          status = 'running';
          if (payload.display_title.trim() !== '') task = payload.display_title.trim();
          step = 'Thinking';
        } else if (
          event === 'pretooluse' ||
          event === 'posttooluse' ||
          event === 'beforeshellexecution' ||
          event === 'beforemcpexecution' ||
          event === 'afterfileedit'
        ) {
          status = 'running';
          step =
            payload.tool_name !== ''
              ? describeTool(payload.tool_name)
              : event === 'beforeshellexecution'
                ? 'Running command'
                : event === 'afterfileedit'
                  ? 'Editing files'
                  : 'Using tool';
        } else if (event === 'posttoolusefailure' || event === 'post_tool_use_failure') {
          status = 'running';
          step = payload.tool_name ? `${payload.tool_name.slice(0, 32)} failed` : 'Tool failed';
        } else if (event === 'subagentstart' || event === 'subagent_start') {
          status = 'running';
          const child = (payload.subagent_id || payload.agent_id).trim() || `sub-${now}`;
          if (!subagentIds.includes(child)) subagentIds.push(child);
          step = payload.agent_type ? `Subagent: ${payload.agent_type.slice(0, 32)}` : 'Running subagent';
        } else if (event === 'subagentstop' || event === 'subagent_stop') {
          if (!existing || alreadyClosed) {
            return { id, status: existing?.status ?? 'ignored', subagents: 0 };
          }
          status = existing.status;
          const child = (payload.subagent_id || payload.agent_id).trim();
          if (child !== '') {
            subagentIds = subagentIds.filter((entry) => entry !== child);
          } else if (subagentIds.length > 0) {
            subagentIds = subagentIds.slice(0, -1);
          }
        } else if (event === 'permissionrequest' || event === 'permission_request') {
          status = 'waiting';
          step = payload.tool_name ? `Approval for ${payload.tool_name.slice(0, 32)}` : 'Approval requested';
          alertMessage = step;
        } else if (event === 'notification') {
          const kind = payload.notification_type.trim().toLowerCase();
          if (kind === 'permission_prompt' || kind === 'elicitation_dialog' || kind === 'agent_needs_input') {
            status = 'waiting';
            step = kind === 'permission_prompt' ? 'Waiting for permission' : 'Waiting for input';
            alertMessage = step;
          } else if (kind === 'agent_completed' || kind === 'completed') {
            status = 'done';
            step = 'Completed';
            subagentIds = [];
          } else if (kind === 'error' || kind === 'failed') {
            status = 'failed';
            step = 'Failed';
            subagentIds = [];
          } else if (kind === 'idle_prompt') {
            if (!existing || alreadyClosed) {
              return { id, status: existing?.status ?? 'ignored', subagents: 0 };
            }
            status = 'done';
            step = 'Waiting at prompt';
            subagentIds = [];
          } else {
            if (!existing || alreadyClosed) {
              return { id, status: existing?.status ?? 'ignored', subagents: 0 };
            }
            status = existing.status;
          }
        } else if (event === 'interrupt') {
          status = 'done';
          step = 'Interrupted';
          subagentIds = [];
        } else if (event === 'stopfailure' || event === 'stop_failure') {
          status = 'failed';
          step = 'API error';
          alertMessage = 'Agent stopped with an API error';
          subagentIds = [];
        } else if (event === 'sessionend' || event === 'session_end') {
          if (!existing || alreadyClosed) {
            return { id, status: existing?.status ?? 'ignored', subagents: 0 };
          }
          const outcome = payload.status.trim().toLowerCase();
          if (outcome === 'error' || outcome === 'failed') {
            status = 'failed';
            step = 'Failed';
            alertMessage = 'Agent stopped with an error';
          } else {
            status = 'done';
            step = outcome === 'aborted' ? 'Aborted' : 'Finished';
          }
          subagentIds = [];
        } else if (event === 'stop') {
          const outcome = payload.status.trim().toLowerCase();
          const isError = outcome === 'error' || outcome === 'failed';
          if (!existing && !isError) {
            return { id, status: 'ignored', subagents: 0 };
          }
          if (alreadyClosed && !isError) {
            return { id, status: existing.status, subagents: 0 };
          }
          if (isError) {
            status = 'failed';
            step = 'Failed';
            alertMessage = 'Agent stopped with an error';
          } else {
            status = 'done';
            step = outcome === 'aborted' ? 'Aborted' : 'Finished';
          }
          subagentIds = [];
        } else if (event === 'error' || event === 'failed') {
          status = 'failed';
          step = payload.tool_name ? `${payload.tool_name.slice(0, 32)} failed` : 'Failed';
          subagentIds = [];
        } else {
          return { id, status: existing?.status ?? 'ignored', subagents: existing?.subagents ?? 0 };
        }

        const restarting = alreadyClosed && (status === 'running' || status === 'waiting');
        const finished = status === 'done' || status === 'failed';
        const record: StoredTask = {
          id,
          agent: agentName,
          project: project || existing?.project || '',
          task,
          step,
          status,
          progress: restarting ? null : (existing?.progress ?? null),
          subagents: finished ? 0 : subagentIds.length,
          subagentIds: finished ? [] : subagentIds,
          startedAt: existing && !restarting ? existing.startedAt : now,
          updatedAt: now,
          endedAt: finished ? (existing?.endedAt ?? now) : null,
          ttlMinutes: existing?.ttlMinutes ?? null,
        };
        const saved = saveTask(record, existing, alertMessage);
        return { id: saved.id, status: saved.status, subagents: saved.subagents };
      },
    });

    wall.action('clear', {
      name: 'Clear agent tasks',
      input: z.object({
        id: field.text('Task ID (leave empty to clear all)', { max: 80 }),
        onlyFinished: field.toggle('Only clear completed and failed tasks', { fallback: false }),
      }),
      hook: {
        guide: 'Clear one agent task by id, only finished tasks, or all tasks.',
        example: { onlyFinished: true },
      },
      run: ({ id, onlyFinished }) => {
        const visible = readVisible();
        const needle = parseTargetId(id);
        let next: StoredTask[];
        if (needle !== '') {
          next = visible.filter(
            (entry) =>
              entry.id !== needle ||
              (onlyFinished && (entry.status === 'running' || entry.status === 'waiting')),
          );
        } else if (onlyFinished) {
          next = visible.filter((entry) => entry.status === 'running' || entry.status === 'waiting');
        } else {
          next = [];
        }
        wall.storage.set('tasks', next);
        syncSignals(next);
        return { cleared: visible.length - next.length, remaining: next.length };
      },
    });

    wall.job('prune', { every: '1m', whileOff: true }, () => {
      const visible = readVisible();
      wall.storage.set('tasks', visible);
      syncSignals(visible);
    });
  },
});
