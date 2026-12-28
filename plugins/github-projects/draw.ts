import { badge, type Canvas, type Color, dim, header, measure, type Scene, wrap } from '@flightdeck/sdk';
import type { ProjectBoard, ProjectItem } from './api.ts';

export interface ActiveList {
  readonly items: readonly ProjectItem[];
  readonly total: number;
  readonly truncated?: boolean;
  readonly page: number;
  readonly pages: number;
}

const ghViolet = '#b388ff';
const [doneGreen, activeBlue, warnAmber] = ['#3ce16e', '#58a6ff', '#ffaa14'] as const;

const statusColors: Readonly<Record<string, Color>> = {
  GREEN: '#3ce16e',
  BLUE: '#58a6ff',
  YELLOW: '#ffcf48',
  ORANGE: '#ff8c38',
  RED: '#ff5247',
  PURPLE: '#b388ff',
  PINK: '#ff7ec4',
  GRAY: '#a6b0c2',
};

const shortRepo = (repo: string) => repo.split('/').at(-1) ?? repo;

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function toneOf(name: string): Color {
  return statusColors[name.toUpperCase()] ?? activeBlue;
}

function itemTag(item: ProjectItem): string {
  if (item.number !== null) return `#${item.number}`;
  return 'DRAFT';
}

function shortStatus(name: string): string {
  const low = name.trim().toLowerCase();
  if (low.includes('progress')) return 'WIP';
  if (low.includes('review')) return 'REVIEW';
  if (low.includes('block')) return 'BLOCKED';
  if (low.includes('qa') || low.includes('test')) return 'QA';
  const upper = name.trim().toUpperCase();
  return upper.length <= 7 ? upper : `${upper.slice(0, 6)}.`;
}

function fitBadge(name: string, maxChars = 14): string {
  const upper = name.trim().toUpperCase();
  if (upper.length <= maxChars) return upper;
  const cut = upper.slice(0, maxChars);
  const space = cut.lastIndexOf(' ');
  return space >= 6 ? cut.slice(0, space) : `${cut.slice(0, maxChars - 1)}.`;
}

export function drawBoard(canvas: Canvas, { data, theme }: Scene<ProjectBoard>): void {
  const total = Math.max(1, data.total);
  const pct = Math.round((data.done / total) * 100);
  const title = data.title.toUpperCase();
  const pctText = data.truncated ? `${pct}%~` : `${pct}%`;
  header(canvas, {
    title,
    icon: 'code',
    color: ghViolet,
    aside: fitAside(pctText, title),
    asideColor: doneGreen,
  });

  const barY = 14;
  const barW = 124;
  const barH = 6;
  canvas.rect(2, barY, barW, barH, dim(theme.dim, 0.4));
  const doneW = Math.round((data.done / total) * barW);
  const activeW = Math.round((data.active / total) * barW);
  if (doneW > 0) canvas.rect(2, barY, doneW, barH, doneGreen);
  if (activeW > 0) canvas.rect(2 + doneW, barY, Math.min(barW - doneW, activeW), barH, activeBlue);

  const statY = 23;
  canvas.text(`${data.done} DONE`, 2, statY, { font: 'xs', color: doneGreen });
  canvas.text(`${data.active} WIP`, 64, statY, { font: 'xs', color: activeBlue, align: 'center' });
  canvas.text(`${data.todo} TODO`, 126, statY, { font: 'xs', color: theme.soft, align: 'right' });

  canvas.rect(2, 32, 124, 1, dim(theme.dim, 0.35));

  const previews = data.activeItems.slice(0, 2);
  if (previews.length === 0) {
    canvas.text('No items in active columns', 64, 44, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  previews.forEach((item, row) => {
    const y = 37 + row * 13;
    const accent = toneOf(item.statusColor);
    canvas.circle(5, y + 3.5, 2, accent);
    const tag = itemTag(item);
    const tagWide = canvas.text(tag, 10, y + 1, { font: 'xs', color: accent });
    const titleX = 10 + tagWide + 4;
    canvas.text(item.title, titleX, y, { font: 'thin', color: theme.text, max: Math.max(20, 126 - titleX) });
  });
}

export function drawActive(canvas: Canvas, { data, theme }: Scene<ActiveList>): void {
  const aside =
    data.pages > 1 ? `${data.page + 1}/${data.pages}` : `${data.total}${data.truncated ? '+' : ''} WIP`;
  header(canvas, {
    title: 'GH PROJECTS',
    icon: 'code',
    color: ghViolet,
    aside: fitAside(aside, 'GH PROJECTS'),
  });

  data.items.slice(0, 4).forEach((item, row) => {
    const y = 14 + row * 12;
    const accent = toneOf(item.statusColor);
    canvas.circle(4, y + 3.5, 2, accent);

    const statusShort = shortStatus(item.statusName);
    const statusWide = canvas.text(statusShort, 126, y + 1, { font: 'xs', color: accent, align: 'right' });
    const tag = itemTag(item);
    const tagWide = canvas.text(tag, 9, y + 1, { font: 'xs', color: theme.accent });
    const textX = 9 + tagWide + 4;
    const room = Math.max(16, 126 - statusWide - 4 - textX);
    canvas.text(item.title, textX, y, { font: 'thin', color: theme.text, max: room });
  });
}

export function drawItem(canvas: Canvas, { data, format, now, theme }: Scene<ProjectItem>): void {
  const accent = toneOf(data.statusColor);
  const title = (data.repository ? shortRepo(data.repository) : data.projectTitle).toUpperCase();
  header(canvas, {
    title,
    icon: 'code',
    color: ghViolet,
    aside: fitAside(itemTag(data), title),
    asideColor: accent,
  });

  const statusText = fitBadge(data.statusName, 14);
  const statusWide = badge(canvas, statusText, 2, 13, {
    color: dim(accent, 0.25),
    text: accent,
    font: 'xs',
  });

  const age =
    data.updatedAt && Number.isFinite(Date.parse(data.updatedAt)) ? format.ago(data.updatedAt, now) : '';
  const ageWide = age ? canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' }) : 0;

  const kindLabel =
    data.kind === 'pr' ? (data.draftPr ? 'DRAFT PR' : 'PR') : data.kind === 'draft' ? 'DRAFT' : 'ISSUE';
  const kindColor = data.kind === 'pr' ? warnAmber : theme.soft;
  const kindX = 2 + statusWide + 3;
  if (kindX + measure(kindLabel, 'xs') + 6 < 126 - ageWide - 4) {
    badge(canvas, kindLabel, kindX, 13, { color: dim(kindColor, 0.28), text: kindColor, font: 'xs' });
  }

  wrap(data.title, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const projWide = canvas.text(data.projectTitle.toUpperCase(), 126, 54, {
    font: 'xs',
    color: theme.dim,
    align: 'right',
    max: 58,
  });
  const who =
    data.assignees.length > 0 ? data.assignees.map((login) => `@${login}`).join(', ') : 'Unassigned';
  canvas.text(who, 2, 52, { font: 'thin', color: theme.soft, max: Math.max(24, 122 - projWide) });
}
