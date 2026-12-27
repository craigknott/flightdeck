import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import agents from './index.ts';

describe('agents plugin', () => {
  it('tracks reported tasks, prioritizes waiting agents, and raises alerts on status transitions', async () => {
    const host = hostPlugin(agents, {
      config: { alertWaiting: true, alertFinished: true, alertFailed: true },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act('report', {
      id: 'claude-api',
      status: 'running',
      agent: 'Claude',
      project: 'flightdeck',
      task: 'Add Jira plugin',
      step: 'Writing tests',
      progress: 45,
      subagents: 2,
    });
    await host.act('report', {
      id: 'codex-ui',
      status: 'waiting',
      agent: 'Codex',
      project: 'dashboard',
      task: 'Approve shell command',
      message: 'Waiting for pnpm install approval',
    });

    expect(host.signal('active-count')).toBe(2);
    expect(host.signal('waiting-count')).toBe(1);
    expect(host.signal('has-active')).toBe(true);
    expect(host.signal('needs-input')).toBe(true);
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('agents/alert');

    const spotlight = host.items('spotlight');
    expect(spotlight.map(({ id }) => id)).toEqual(['codex-ui', 'claude-api']);

    host.setNow('2026-12-25T18:05:00Z');
    await host.act('report', { id: 'claude-api', status: 'done', step: 'All tests passed' });
    expect(host.signal('active-count')).toBe(1);
    expect(host.alerts).toHaveLength(2);

    await host.act('clear', { onlyFinished: true });
    expect(host.items('board')).toHaveLength(1);
    expect(host.items('spotlight')).toHaveLength(1);
  });

  it('accepts long prompts and notifications without storing private text or full paths, and keeps Stop closed on idle_prompt', async () => {
    const host = hostPlugin(agents, {
      config: { alertWaiting: true, alertFinished: false },
      now: '2026-12-25T18:00:00Z',
    });

    const longPrompt = `${'A'.repeat(450)} /Users/private-user/secret-repo sk_live_MARKER_12345`;
    await host.act(
      'hook',
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'sess-42',
        cwd: '/Users/private-user/work/flightdeck',
        prompt: longPrompt,
      },
      'hook',
    );
    await host.act(
      'hook',
      {
        hook_event_name: 'SubagentStart',
        session_id: 'sess-42',
        cwd: '/Users/private-user/work/flightdeck',
        agent_id: 'child-1',
        agent_type: 'reviewer',
      },
      'hook',
    );
    await host.act(
      'hook',
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-42',
        cwd: '/Users/private-user/work/flightdeck',
        tool_name: 'Bash',
      },
      'hook',
    );

    const [card] = host.items('spotlight') as readonly {
      id: string;
      data: { project: string; task: string; step: string; subagents: number };
    }[];
    expect(card?.data.project).toBe('flightdeck');
    expect(card?.data.task).toBe('flightdeck');
    expect(card?.data.step).toBe('Running command');
    expect(card?.data.subagents).toBe(1);

    await host.act(
      'hook',
      {
        hook_event_name: 'Notification',
        session_id: 'sess-42',
        notification_type: 'permission_prompt',
        message: 'Run with secret sk_live_MARKER_12345 in /Users/private-user/secret-repo',
      },
      'hook',
    );
    expect(host.signal('needs-input')).toBe(true);
    expect(host.alerts).toHaveLength(1);

    const storedBlob = JSON.stringify(host.store.read('agents', 'tasks'));
    const itemsBlob = JSON.stringify(host.items('spotlight'));
    const alertsBlob = JSON.stringify(host.alerts);
    for (const blob of [storedBlob, itemsBlob, alertsBlob]) {
      expect(blob).not.toContain('private-user');
      expect(blob).not.toContain('secret-repo');
      expect(blob).not.toContain('sk_live_MARKER_12345');
    }

    await host.act(
      'hook',
      {
        hook_event_name: 'Stop',
        session_id: 'sess-42',
      },
      'hook',
    );
    expect(host.signal('has-active')).toBe(false);
    expect(host.items('spotlight')).toEqual([]);

    await host.act(
      'hook',
      {
        hook_event_name: 'Notification',
        session_id: 'sess-42',
        notification_type: 'idle_prompt',
        message: 'Claude is waiting for your input',
      },
      'hook',
    );
    expect(host.signal('has-active')).toBe(false);
    expect(host.signal('needs-input')).toBe(false);
    expect(host.alerts).toHaveLength(1);
    expect(host.items('spotlight')).toEqual([]);
  });

  it('distinguishes Cursor conversation_id sessions, strips Cursor subagent task prompts, and maps stop error and Codex Interrupt', async () => {
    const host = hostPlugin(agents, {
      config: { alertFailed: true },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act(
      'hook',
      {
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'conv-alpha',
        workspace_roots: ['/Users/dev/work/web-app'],
        cursor_version: '1.7.2',
        prompt: 'Secret prompt text',
      },
      'hook',
    );
    await host.act(
      'hook',
      {
        hook_event_name: 'subagentStart',
        conversation_id: 'conv-alpha',
        workspace_roots: ['/Users/dev/work/web-app'],
        cursor_version: '1.7.2',
        agent_id: 'sub-1',
        task: `${'X'.repeat(160)} secret_subagent_MARKER /Users/private/secrets.env`,
      },
      'hook',
    );
    await host.act(
      'hook',
      {
        hook_event_name: 'beforeSubmitPrompt',
        conversation_id: 'conv-beta',
        workspace_roots: ['/Users/dev/work/api-core'],
        cursor_version: '1.7.2',
        display_title: 'Migrate billing schema',
      },
      'hook',
    );

    const spotlight = host.items('spotlight') as readonly {
      id: string;
      data: { agent: string; project: string; task: string; subagents: number };
    }[];
    expect(spotlight).toHaveLength(2);
    expect(spotlight.map(({ id }) => id).sort()).toEqual(['conv-alpha', 'conv-beta']);
    expect(spotlight.every(({ data }) => data.agent === 'Cursor')).toBe(true);
    const alpha = spotlight.find(({ id }) => id === 'conv-alpha');
    expect(alpha?.data.subagents).toBe(1);
    const beta = spotlight.find(({ id }) => id === 'conv-beta');
    expect(beta?.data.project).toBe('api-core');
    expect(beta?.data.task).toBe('Migrate billing schema');

    const persisted = JSON.stringify(host.store.read('agents', 'tasks'));
    expect(persisted).not.toContain('secret_subagent_MARKER');
    expect(persisted).not.toContain('/Users/private');

    await host.act(
      'hook',
      {
        hook_event_name: 'stop',
        conversation_id: 'conv-alpha',
        status: 'error',
      },
      'hook',
    );
    expect(host.alerts).toHaveLength(1);
    expect(host.alerts[0]?.screen).toBe('agents/alert');
    const boardRows = (
      host.items('board')[0] as { data: { tasks: readonly { id: string; status: string }[] } }
    ).data.tasks;
    expect(boardRows.find(({ id }) => id === 'conv-alpha')?.status).toBe('failed');

    await host.act(
      'hook',
      {
        hook_event_name: 'SessionStart',
        session_id: 'codex-1',
        agent: 'Codex',
        cwd: '/work/flightdeck',
      },
      'hook',
    );
    await host.act(
      'hook',
      {
        hook_event_name: 'Interrupt',
        session_id: 'codex-1',
        agent: 'Codex',
      },
      'hook',
    );
    const afterInterrupt = (
      host.items('board')[0] as { data: { tasks: readonly { id: string; status: string; step: string }[] } }
    ).data.tasks;
    expect(afterInterrupt.find(({ id }) => id === 'codex-1')).toMatchObject({
      status: 'done',
      step: 'Interrupted',
    });
  });

  it('expires quiet running tasks and finished tasks automatically', async () => {
    const host = hostPlugin(agents, {
      config: { staleMinutes: 15, keepDoneMinutes: 5 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act('report', { id: 'run-1', status: 'running', task: 'Build release' });
    await host.act('report', { id: 'done-1', status: 'done', task: 'Lint repo' });
    expect(host.items('board')).toHaveLength(1);

    host.setNow('2026-12-25T18:06:00Z');
    await host.run('prune');
    const [board] = host.items('board') as readonly { data: { tasks: readonly { id: string }[] } }[];
    expect(board?.data.tasks.map(({ id }) => id)).toEqual(['run-1']);

    host.setNow('2026-12-25T18:20:00Z');
    await host.run('prune');
    expect(host.items('board')).toEqual([]);
    expect(host.signal('active-count')).toBe(0);
  });

  it('keeps PostToolUseFailure running, fails on StopFailure, ignores post-Stop noise, tracks subagent_id, and guards clear IDs', async () => {
    const host = hostPlugin(agents, {
      config: { alertFailed: true, alertFinished: true, keepDoneMinutes: 15 },
      now: '2026-12-25T18:00:00Z',
    });

    await host.act(
      'hook',
      { hook_event_name: 'SessionStart', session_id: 'sess-1', cwd: '/work/flightdeck' },
      'hook',
    );
    await host.act(
      'hook',
      { hook_event_name: 'SubagentStart', conversation_id: 'sess-1', subagent_id: 'cur-sub-1' },
      'hook',
    );
    await host.act(
      'hook',
      { hook_event_name: 'PostToolUseFailure', session_id: 'sess-1', tool_name: 'Bash' },
      'hook',
    );
    expect(host.signal('has-active')).toBe(true);
    expect(host.alerts).toHaveLength(0);
    const active = host.items('spotlight')[0] as { data: { status: string; subagents: number } };
    expect(active.data.status).toBe('running');
    expect(active.data.subagents).toBe(1);

    await host.act(
      'hook',
      { hook_event_name: 'SubagentStop', conversation_id: 'sess-1', subagent_id: 'cur-sub-1' },
      'hook',
    );
    expect((host.items('spotlight')[0] as { data: { subagents: number } }).data.subagents).toBe(0);

    await host.act('hook', { hook_event_name: 'StopFailure', session_id: 'sess-1' }, 'hook');
    expect(host.alerts).toHaveLength(1);
    expect(host.signal('has-active')).toBe(false);

    await host.act('hook', { hook_event_name: 'SessionEnd', session_id: 'sess-1' }, 'hook');
    await host.act('hook', { hook_event_name: 'ConfigChange', session_id: 'sess-1' }, 'hook');
    await host.act('hook', { hook_event_name: 'TeammateIdle', session_id: 'sess-1' }, 'hook');
    await host.act('hook', { hook_event_name: 'SubagentStop', session_id: 'sess-1' }, 'hook');
    const rows = (host.items('board')[0] as { data: { tasks: readonly { id: string; status: string }[] } })
      .data.tasks;
    expect(rows.find(({ id }) => id === 'sess-1')?.status).toBe('failed');
    expect(host.alerts).toHaveLength(1);

    await host.act('hook', { hook_event_name: 'SessionEnd', session_id: 'expired-session' }, 'hook');
    expect(host.alerts).toHaveLength(1);

    await host.act('report', { id: 'running-task', status: 'running', task: 'Compile' });
    await expect(host.act('clear', { id: '!!!' })).rejects.toThrow(/letters or digits/i);
    await host.act('clear', { id: 'running-task', onlyFinished: true });
    expect(host.signal('active-count')).toBe(1);
  });
});
