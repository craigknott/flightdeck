import {
  badge,
  type Canvas,
  type Color,
  dim,
  header,
  isColor,
  measure,
  meter,
  readable,
  type Scene,
  spark,
  wrap,
} from '@flightdeck/sdk';
import type { LinearCycle, LinearIssue } from './api.ts';

export interface LinearBoard {
  readonly label: string;
  readonly issues: readonly LinearIssue[];
  readonly total: number;
  readonly truncated?: boolean;
  readonly page: number;
  readonly pages: number;
}

const linearBlue = readable('#5e6ad2');
const [urgentRed, highAmber, doneGreen] = ['#ff4a3c', '#ffaa14', '#3ce16e'] as const;

function safeColor(raw: string, fallback: Color): Color {
  return isColor(raw) ? readable(raw) : fallback;
}

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function priorityTag(priority: number): { readonly text: string; readonly color: Color } | null {
  if (priority === 1) return { text: 'URG', color: urgentRed };
  if (priority === 2) return { text: 'HI', color: highAmber };
  if (priority === 3) return { text: 'MED', color: '#8ea8ff' };
  if (priority === 4) return { text: 'LOW', color: '#8a94a6' };
  return null;
}

export function drawQueue(canvas: Canvas, { data, theme }: Scene<LinearBoard>): void {
  const title = data.label ? `LINEAR ${data.label.toUpperCase()}` : 'LINEAR';
  const aside =
    data.pages > 1 ? `${data.page + 1}/${data.pages}` : `${data.total}${data.truncated ? '+' : ''} ACTIVE`;
  header(canvas, {
    title,
    icon: 'code',
    color: linearBlue,
    aside: fitAside(aside, title),
  });

  data.issues.slice(0, 4).forEach((issue, row) => {
    const y = 14 + row * 12;
    const dotColor = safeColor(issue.stateColor, linearBlue);
    canvas.circle(4, y + 3.5, 2, dotColor);

    const prio = priorityTag(issue.priority);
    const rightTaken = prio
      ? canvas.text(prio.text, 126, y + 1, { font: 'xs', color: prio.color, align: 'right' }) + 4
      : 0;

    const idColor = issue.priority === 1 ? urgentRed : theme.accent;
    const idWide = canvas.text(issue.identifier, 9, y + 1, { font: 'xs', color: idColor });
    const titleX = 9 + idWide + 4;
    const room = Math.max(16, 126 - rightTaken - titleX);
    canvas.text(issue.title, titleX, y, {
      font: 'thin',
      color: issue.stateType === 'started' ? theme.text : theme.soft,
      max: room,
    });
  });
}

function fitBadge(name: string, maxChars = 14): string {
  const upper = name.trim().toUpperCase();
  if (upper.length <= maxChars) return upper;
  const cut = upper.slice(0, maxChars);
  const space = cut.lastIndexOf(' ');
  return space >= 6 ? cut.slice(0, space) : `${cut.slice(0, maxChars - 1)}.`;
}

export function drawTicket(canvas: Canvas, { data, format, now, theme }: Scene<LinearIssue>): void {
  const stateColor = safeColor(data.stateColor, linearBlue);
  const accent = data.priority === 1 ? urgentRed : stateColor;
  const prio = priorityTag(data.priority);
  const aside = data.priority === 1 ? 'URGENT' : data.priority === 2 ? 'HIGH' : data.teamKey;
  header(canvas, {
    title: data.identifier,
    icon: data.priority === 1 ? 'alert' : 'code',
    color: accent,
    aside: fitAside(aside, data.identifier),
    asideColor: prio ? prio.color : theme.soft,
  });

  const statusText = fitBadge(data.stateName, 14);
  const statusWide = badge(canvas, statusText, 2, 13, {
    color: dim(stateColor, 0.25),
    text: stateColor,
    font: 'xs',
  });
  const age = format.ago(data.updatedAt, now);
  const ageWide = canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' });

  if (data.estimate !== null && data.estimate > 0) {
    const estText = `${data.estimate}P`;
    const estX = 2 + statusWide + 3;
    if (estX + measure(estText, 'xs') + 6 < 126 - ageWide - 4) {
      badge(canvas, estText, estX, 13, { color: dim(theme.dim, 0.35), text: theme.soft, font: 'xs' });
    }
  }

  wrap(data.title, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const rightMeta = data.cycleLabel ? data.cycleLabel.toUpperCase() : data.teamKey;
  const rightWide = rightMeta
    ? canvas.text(rightMeta, 126, 54, { font: 'xs', color: theme.dim, align: 'right', max: 58 })
    : 0;
  const owner = data.assignee || 'Unassigned';
  canvas.text(owner, 2, 52, {
    font: 'thin',
    color: theme.soft,
    max: Math.max(24, 122 - rightWide),
  });
}

export function drawCycle(canvas: Canvas, { data, format, now, theme }: Scene<LinearCycle>): void {
  const daysLeft = format.daysUntil(data.endsAt, now);
  const aside =
    daysLeft < 0 ? 'ENDED' : daysLeft === 0 ? 'ENDS TODAY' : daysLeft === 1 ? '1D LEFT' : `${daysLeft}D LEFT`;
  const fullTitle = `${data.teamKey} CYCLE ${data.number}`;
  const title = fitAside(aside, fullTitle) !== null ? fullTitle : `${data.teamKey} C${data.number}`;
  header(canvas, {
    title,
    icon: 'chart',
    color: linearBlue,
    aside: fitAside(aside, title),
    asideColor: daysLeft <= 1 ? highAmber : theme.soft,
  });

  const pct = Math.round(data.progress * 100);
  canvas.text(`${pct}%`, 2, 14, { font: '2xl', color: theme.text });

  if (data.totalIssues > 0) {
    canvas.text(`${data.completedIssues}/${data.totalIssues} DONE`, 2, 33, {
      font: 'xs',
      color: doneGreen,
      max: 56,
    });
  }
  if (data.startedIssues !== null) {
    canvas.text(`${data.startedIssues}${data.startedTruncated ? '+' : ''} ACTIVE`, 2, 42, {
      font: 'xs',
      color: theme.soft,
      max: 56,
    });
  }

  const series = data.history.length >= 2 ? data.history : [0, pct];
  const high = Math.max(1, ...series);
  spark(canvas, series, 60, 15, 66, 32, { color: linearBlue, low: 0, high });

  meter(canvas, 2, 54, 124, 4, data.progress, { color: doneGreen, track: dim(theme.dim, 0.4) });
  const span = Math.max(1, Date.parse(data.endsAt) - Date.parse(data.startsAt));
  const elapsed = Math.max(0, Math.min(1, (now.getTime() - Date.parse(data.startsAt)) / span));
  const markerX = 2 + Math.round(123 * elapsed);
  canvas.rect(markerX, 52, 1, 8, highAmber);
}
