import { badge, type Canvas, type Color, dim, header, measure, type Scene, wrap } from '@flightdeck/sdk';
import { isUrgentPriority, type JiraIssue, type JiraSprint } from './api.ts';

export interface JiraBoard {
  readonly label: string;
  readonly issues: readonly JiraIssue[];
  readonly total: number;
  readonly truncated?: boolean;
  readonly page: number;
  readonly pages: number;
}

const jiraBlue = '#4ea8ff';
const [bugRed, storyGreen, epicViolet, amber] = ['#ff4a3c', '#3ce16e', '#b388ff', '#ffaa14'] as const;

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function typeColor(issueType: string): Color {
  const low = issueType.toLowerCase();
  if (low.includes('bug') || low.includes('incident')) return bugRed;
  if (low.includes('story')) return storyGreen;
  if (low.includes('epic')) return epicViolet;
  return jiraBlue;
}

function statusColor(category: JiraIssue['statusCategory']): Color {
  if (category === 'done') return storyGreen;
  if (category === 'indeterminate') return jiraBlue;
  return '#a6b0c2';
}

function priorityChip(priority: string): { readonly text: string; readonly color: Color } | null {
  const low = priority.trim().toLowerCase();
  if (low === '') return null;
  if (isUrgentPriority(low)) return { text: 'P1', color: bugRed };
  if (low === 'high' || low === 'p2') return { text: 'HI', color: amber };
  if (low === 'medium' || low === 'p3') return { text: 'MED', color: '#8ea8ff' };
  return { text: 'LOW', color: '#8a94a6' };
}

export function drawBoard(canvas: Canvas, { data, theme }: Scene<JiraBoard>): void {
  const title = data.label ? `JIRA ${data.label.toUpperCase()}` : 'JIRA';
  const aside =
    data.pages > 1 ? `${data.page + 1}/${data.pages}` : `${data.total}${data.truncated ? '+' : ''} OPEN`;
  header(canvas, {
    title,
    icon: 'check',
    color: jiraBlue,
    aside: fitAside(aside, title),
  });

  data.issues.slice(0, 4).forEach((issue, row) => {
    const y = 14 + row * 12;
    canvas.circle(4, y + 3.5, 2, typeColor(issue.issueType));

    const prio = priorityChip(issue.priority);
    const rightTaken = prio
      ? canvas.text(prio.text, 126, y + 1, { font: 'xs', color: prio.color, align: 'right' }) + 4
      : 0;

    const keyWide = canvas.text(issue.key, 9, y + 1, {
      font: 'xs',
      color: isUrgentPriority(issue.priority) ? bugRed : jiraBlue,
    });
    const textX = 9 + keyWide + 4;
    const room = Math.max(16, 126 - rightTaken - textX);
    canvas.text(issue.summary, textX, y, {
      font: 'thin',
      color: issue.statusCategory === 'indeterminate' ? theme.text : theme.soft,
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

export function drawTicket(canvas: Canvas, { data, format, now, theme }: Scene<JiraIssue>): void {
  const urgent = isUrgentPriority(data.priority);
  const accent = urgent ? bugRed : typeColor(data.issueType);
  header(canvas, {
    title: data.key,
    icon: urgent ? 'alert' : 'check',
    color: accent,
    aside: fitAside(data.issueType.toUpperCase(), data.key),
    asideColor: typeColor(data.issueType),
  });

  const statTone = statusColor(data.statusCategory);
  const statusWide = badge(canvas, fitBadge(data.statusName, 14), 2, 13, {
    color: dim(statTone, 0.25),
    text: statTone,
    font: 'xs',
  });

  const age =
    data.updatedAt && Number.isFinite(Date.parse(data.updatedAt)) ? format.ago(data.updatedAt, now) : '';
  const ageWide = age ? canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' }) : 0;

  const prio = priorityChip(data.priority);
  if (prio) {
    const prioX = 2 + statusWide + 3;
    if (prioX + measure(prio.text, 'xs') + 6 < 126 - ageWide - 4) {
      badge(canvas, prio.text, prioX, 13, { color: dim(prio.color, 0.25), text: prio.color, font: 'xs' });
    }
  }

  wrap(data.summary, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const projWide = data.projectKey
    ? canvas.text(data.projectKey, 126, 54, { font: 'xs', color: theme.dim, align: 'right' })
    : 0;
  const owner = data.assignee || 'Unassigned';
  canvas.text(owner, 2, 52, {
    font: 'thin',
    color: theme.soft,
    max: Math.max(24, 122 - projWide),
  });
}

export function drawSprint(canvas: Canvas, { data, format, now, theme }: Scene<JiraSprint>): void {
  const daysLeft =
    data.endDate && Number.isFinite(Date.parse(data.endDate)) ? format.daysUntil(data.endDate, now) : null;
  const aside =
    daysLeft === null
      ? 'ACTIVE'
      : daysLeft < 0
        ? 'OVERDUE'
        : daysLeft === 0
          ? 'ENDS TODAY'
          : daysLeft === 1
            ? '1D LEFT'
            : `${daysLeft}D LEFT`;

  header(canvas, {
    title: 'ACTIVE SPRINT',
    icon: 'chart',
    color: jiraBlue,
    aside: fitAside(aside, 'ACTIVE SPRINT'),
    asideColor: daysLeft !== null && daysLeft <= 1 ? amber : theme.soft,
  });

  const total = Math.max(1, data.total);
  const pct = Math.round((data.done / total) * 100);
  const pctLabel = data.truncated ? `${pct}%~` : `${pct}%`;
  const pctWide = canvas.text(pctLabel, 2, 14, { font: '2xl', color: theme.text });
  const rightX = Math.max(46, 2 + pctWide + 6);
  const rightRoom = 126 - rightX;
  canvas.text(data.name, rightX, 15, { font: 'md', color: theme.text, max: rightRoom });
  canvas.text(`${data.done} of ${data.total}${data.truncated ? '+' : ''} done`, rightX, 26, {
    font: 'xs',
    color: storyGreen,
    max: rightRoom,
  });

  const barY = 39;
  const barW = 124;
  const barH = 7;
  canvas.rect(2, barY, barW, barH, dim(theme.dim, 0.4));
  const doneW = Math.round((data.done / total) * barW);
  const progW = Math.round((data.inProgress / total) * barW);
  if (doneW > 0) canvas.rect(2, barY, doneW, barH, storyGreen);
  if (progW > 0) canvas.rect(2 + doneW, barY, Math.min(barW - doneW, progW), barH, jiraBlue);

  const legendY = 53;
  canvas.circle(5, legendY + 2.5, 2, storyGreen);
  canvas.text(`${data.done} DONE`, 10, legendY, { font: 'xs', color: theme.soft });
  canvas.circle(52, legendY + 2.5, 2, jiraBlue);
  canvas.text(`${data.inProgress} WIP`, 57, legendY, { font: 'xs', color: theme.soft });
  canvas.circle(94, legendY + 2.5, 2, theme.dim);
  canvas.text(`${data.todo} TODO`, 99, legendY, { font: 'xs', color: theme.soft, max: 28 });
}
