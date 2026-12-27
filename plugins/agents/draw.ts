import {
  badge,
  type Canvas,
  type Color,
  dim,
  header,
  icons,
  measure,
  meter,
  pickFont,
  type Scene,
  wave,
  wrap,
} from '@flightdeck/sdk';

export type AgentStatus = 'running' | 'waiting' | 'done' | 'failed';

export interface AgentTask {
  readonly id: string;
  readonly agent: string;
  readonly project: string;
  readonly task: string;
  readonly step: string;
  readonly status: AgentStatus;
  readonly progress: number | null;
  readonly subagents: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly endedAt: number | null;
}

export interface AgentBoard {
  readonly tasks: readonly AgentTask[];
  readonly running: number;
  readonly waiting: number;
  readonly page: number;
  readonly pages: number;
}

export interface AgentNotice {
  readonly task: AgentTask;
  readonly reason: 'waiting' | 'done' | 'failed';
  readonly message: string;
}

const tones: Record<AgentStatus, Color> = {
  running: '#3ce16e',
  waiting: '#ffaa14',
  done: '#5ac3ff',
  failed: '#ff4a3c',
};

const shortTag: Record<AgentStatus, string> = {
  running: 'RUN',
  waiting: 'WAIT',
  done: 'DONE',
  failed: 'ERR',
};

const fullLabel: Record<AgentStatus, string> = {
  running: 'WORKING',
  waiting: 'NEEDS INPUT',
  done: 'DONE',
  failed: 'FAILED',
};

const statusIcon = (status: AgentStatus) => {
  switch (status) {
    case 'waiting':
      return 'alert';
    case 'done':
      return 'check';
    case 'failed':
      return 'cross';
    case 'running':
      return 'code';
  }
};

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function briefElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h`;
}

function clockElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

function elapsedMs(task: AgentTask, now: Date): number {
  const end =
    task.status === 'done' || task.status === 'failed' ? (task.endedAt ?? task.updatedAt) : now.getTime();
  return Math.max(0, end - task.startedAt);
}

function drawStatusDot(canvas: Canvas, x: number, y: number, status: AgentStatus, t: number): void {
  const color = tones[status];
  if (status === 'running') {
    const pulse = 0.55 + 0.45 * wave(t, 1.8);
    canvas.circle(x, y, 2.2, color, { alpha: pulse });
    return;
  }
  if (status === 'waiting') {
    const pulse = 0.45 + 0.55 * wave(t, 1.2);
    canvas.circle(x, y, 2.4, color, { alpha: pulse });
    return;
  }
  canvas.circle(x, y, 2, color);
}

export function drawBoard(canvas: Canvas, { data, now, t, theme }: Scene<AgentBoard>): void {
  const headerColor = data.waiting > 0 ? tones.waiting : data.running > 0 ? tones.running : theme.accent;
  const summary =
    data.pages > 1
      ? `${data.page + 1}/${data.pages}`
      : data.waiting > 0
        ? `${data.waiting} WAIT`
        : `${data.running} RUN`;
  header(canvas, {
    title: 'AI AGENTS',
    icon: 'bolt',
    color: headerColor,
    aside: fitAside(summary, 'AI AGENTS'),
  });

  data.tasks.slice(0, 4).forEach((entry, row) => {
    const y = 14 + row * 12;
    const accent = tones[entry.status];
    const age = briefElapsed(elapsedMs(entry, now));
    const ageWide = canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' });
    const tag =
      entry.status === 'running' && entry.progress !== null
        ? `${Math.round(entry.progress)}%`
        : shortTag[entry.status];
    const tagX = 126 - ageWide - 4;
    const tagWide = canvas.text(tag, tagX, y + 1, { font: 'xs', color: accent, align: 'right' });
    drawStatusDot(canvas, 5, y + 3.5, entry.status, t + row * 0.35);
    const prefix = entry.project || entry.agent;
    const label = entry.task ? `${prefix}: ${entry.task}` : prefix;
    const room = Math.max(18, tagX - tagWide - 14);
    canvas.text(label, 11, y, {
      font: 'thin',
      color: entry.status === 'done' ? theme.soft : theme.text,
      max: room,
    });
  });
}

export function drawSpotlight(canvas: Canvas, { data, now, t, theme }: Scene<AgentTask>): void {
  const accent = tones[data.status];
  const title = (data.agent || 'AGENT').toUpperCase();
  const aside = data.project ? fitAside(data.project, title) : null;
  header(canvas, {
    title,
    icon: statusIcon(data.status),
    color: accent,
    aside,
  });

  const badgeWidth = badge(canvas, fullLabel[data.status], 2, 13, {
    color: dim(accent, 0.26),
    text: accent,
    font: 'xs',
  });
  const elapsed = clockElapsed(elapsedMs(data, now));
  const timeWide = canvas.text(elapsed, 126, 15, { font: 'xs', color: theme.soft, align: 'right' });
  if (data.subagents > 0) {
    const subText = `+${data.subagents} SUB`;
    const subX = 2 + badgeWidth + 3;
    const subWidth = measure(subText, 'xs') + 6;
    if (subX + subWidth < 126 - timeWide - 4) {
      badge(canvas, subText, subX, 13, { color: dim(theme.dim, 0.35), text: theme.soft, font: 'xs' });
    }
  }

  const headline = data.task || data.project || 'Active session';
  const lines = wrap(headline, 124, 'md', 2);
  lines.forEach((line, index) => {
    canvas.text(line, 2, 24 + index * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const detail = data.step || (data.status === 'waiting' ? 'Waiting for approval' : data.project);
  if (detail !== '') {
    const detailY = lines.length > 1 ? 47 : 40;
    const detailColor =
      data.status === 'waiting' ? '#ffd06a' : data.status === 'failed' ? '#ff8f84' : theme.soft;
    canvas.marquee(detail, 2, detailY, 124, t, { font: 'thin', color: detailColor });
  }

  if (data.progress !== null) {
    meter(canvas, 2, 59, 124, 3, data.progress / 100, { color: accent, track: dim(theme.dim, 0.45) });
  } else if (data.status === 'running') {
    canvas.rect(2, 59, 124, 3, dim(theme.dim, 0.35));
    const width = 26;
    const sweep = Math.round((124 - width) * wave(t, 3.2));
    canvas.rect(2 + sweep, 59, width, 3, accent);
  } else if (data.status === 'waiting') {
    canvas.rect(2, 59, 124, 3, accent, { alpha: 0.45 + 0.55 * wave(t, 1.5) });
  } else {
    canvas.rect(2, 59, 124, 3, accent, { alpha: 0.7 });
  }
}

export function drawNotice(canvas: Canvas, { data, now, theme }: Scene<AgentNotice>): void {
  const accent = tones[data.reason];
  const title =
    data.reason === 'waiting' ? 'NEEDS INPUT' : data.reason === 'done' ? 'AGENT DONE' : 'AGENT FAILED';
  const source = data.task.project || data.task.agent;
  header(canvas, {
    title,
    icon: statusIcon(data.reason),
    color: accent,
    aside: fitAside(source, title),
  });

  canvas.draw(icons[statusIcon(data.reason)], 4, 16, { scale: 2, tint: accent });
  const heading = data.task.task || data.task.agent;
  const headingFont = pickFont(heading, 102, ['lg', 'md', 'thin']);
  canvas.text(heading, 22, 16, { font: headingFont, color: theme.text, max: 104 });

  const body = data.message || data.task.step || `${data.task.agent} (${source})`;
  wrap(body, 124, 'thin', 2).forEach((line, row) => {
    canvas.text(line, 2, 33 + row * 10, { font: 'thin', color: theme.soft, max: 124 });
  });

  const dur = clockElapsed(elapsedMs(data.task, now));
  const durWide = canvas.text(dur, 126, 57, { font: 'xs', color: accent, align: 'right' });
  canvas.text(data.task.agent.toUpperCase(), 2, 57, {
    font: 'xs',
    color: theme.dim,
    max: Math.max(20, 122 - durWide),
  });
}
