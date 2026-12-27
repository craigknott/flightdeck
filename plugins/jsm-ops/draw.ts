import {
  badge,
  type Canvas,
  type Color,
  dim,
  header,
  measure,
  type Scene,
  wave,
  wrap,
} from '@flightdeck/sdk';
import type { OpsAlert, OpsOnCall, OpsPriority } from './api.ts';

export interface OpsBoard {
  readonly label: string;
  readonly alerts: readonly OpsAlert[];
  readonly unacked: number;
  readonly total: number;
  readonly truncated: boolean;
  readonly page: number;
  readonly pages: number;
}

const priorityColors: Record<OpsPriority, Color> = {
  P1: '#ff4a3c',
  P2: '#ff7c20',
  P3: '#ffaa14',
  P4: '#5ac3ff',
  P5: '#9aa4b2',
};

const [okGreen, ackSky] = ['#3ce16e', '#5ac3ff'] as const;

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function briefAge(iso: string, now: Date): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const mins = Math.max(0, Math.floor((now.getTime() - parsed) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function drawBoard(canvas: Canvas, { data, now, t, theme }: Scene<OpsBoard>): void {
  const clear = data.alerts.length === 0 && !data.truncated;
  const incomplete = data.alerts.length === 0 && data.truncated;
  const topPriority = data.alerts[0]?.priority;
  const headerColor: Color = clear
    ? okGreen
    : incomplete
      ? '#ffaa14'
      : topPriority
        ? priorityColors[topPriority]
        : '#ffaa14';
  const aside = clear
    ? 'ALL CLEAR'
    : incomplete
      ? 'PARTIAL'
      : data.pages > 1
        ? `${data.page + 1}/${data.pages}`
        : data.unacked > 0
          ? `${data.unacked}${data.truncated ? '+' : ''} NEW`
          : `${data.total}${data.truncated ? '+' : ''} ACK`;
  header(canvas, {
    title: data.label,
    icon: clear ? 'check' : 'alert',
    color: headerColor,
    aside: fitAside(aside, data.label),
    asideColor: headerColor,
  });

  if (clear) {
    canvas.text('No open alerts', 64, 30, { font: 'md', color: okGreen, align: 'center', max: 122 });
    canvas.text('Queue is quiet', 64, 44, { font: 'thin', color: theme.soft, align: 'center', max: 122 });
    return;
  }

  if (incomplete) {
    canvas.text('Scan capped at 150', 64, 28, { font: 'md', color: '#ffaa14', align: 'center', max: 122 });
    canvas.text('Refine alert query', 64, 43, { font: 'thin', color: theme.soft, align: 'center', max: 122 });
    return;
  }

  data.alerts.slice(0, 4).forEach((alert, row) => {
    const y = 14 + row * 12;
    const tone = priorityColors[alert.priority];
    const pulse =
      !alert.acknowledged && (alert.priority === 'P1' || alert.priority === 'P2')
        ? 0.5 + 0.5 * wave(t + row * 0.3, 1.4)
        : 1;
    canvas.circle(4, y + 3.5, 2, tone, { alpha: pulse });

    const prioWide = canvas.text(alert.priority, 9, y + 1, { font: 'xs', color: tone });
    const age = briefAge(alert.createdAt, now);
    const ageWide = age
      ? canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' }) + 3
      : 0;
    const stateTag = alert.acknowledged ? 'ACK' : 'NEW';
    const stateX = 126 - ageWide;
    const stateWide = canvas.text(stateTag, stateX, y + 1, {
      font: 'xs',
      color: alert.acknowledged ? ackSky : tone,
      align: 'right',
    });

    const textX = 9 + prioWide + 4;
    const room = Math.max(16, stateX - stateWide - 4 - textX);
    canvas.text(alert.message, textX, y, {
      font: 'thin',
      color: alert.acknowledged ? theme.soft : theme.text,
      max: room,
    });
  });
}

export function drawSpotlight(canvas: Canvas, { data, format, now, theme }: Scene<OpsAlert>): void {
  const tone = priorityColors[data.priority];
  const title = data.tinyId ? `${data.priority} #${data.tinyId}` : `${data.priority} ALERT`;
  header(canvas, {
    title,
    icon: 'alert',
    color: tone,
    aside: data.source ? fitAside(data.source.toUpperCase(), title) : null,
    asideColor: theme.soft,
  });

  const ackLabel = data.acknowledged ? 'ACKED' : 'UNACKED';
  const ackColor = data.acknowledged ? ackSky : tone;
  const ackWide = badge(canvas, ackLabel, 2, 13, {
    color: dim(ackColor, 0.25),
    text: ackColor,
    font: 'xs',
  });
  const age =
    data.createdAt && Number.isFinite(Date.parse(data.createdAt)) ? format.ago(data.createdAt, now) : '';
  const ageWide = age ? canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' }) : 0;

  if (data.count > 1) {
    const countLabel = `x${data.count}`;
    const countX = 2 + ackWide + 3;
    if (countX + measure(countLabel, 'xs') + 6 < 126 - ageWide - 4) {
      badge(canvas, countLabel, countX, 13, { color: dim(theme.dim, 0.35), text: theme.soft, font: 'xs' });
    }
  }

  wrap(data.message, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const tagText = data.tags.slice(0, 2).join(', ');
  const footer = tagText || data.source || data.status.toUpperCase();
  canvas.text(footer, 2, 52, { font: 'thin', color: theme.soft, max: 124 });
}

function trimToFit(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  if (room <= 12) return null;
  if (measure(value, 'sm') <= room) return value;
  let trimmed = value;
  while (trimmed.length > 0 && measure(`${trimmed}...`, 'sm') > room) trimmed = trimmed.slice(0, -1);
  return trimmed.length > 0 ? `${trimmed}...` : null;
}

export function drawOnCall(canvas: Canvas, { data, theme }: Scene<OpsOnCall>): void {
  const title = 'ON CALL';
  header(canvas, {
    title,
    icon: 'person',
    color: okGreen,
    aside: trimToFit(data.scheduleName.toUpperCase(), title),
  });

  data.participants.slice(0, 4).forEach((name, row) => {
    const y = 15 + row * 12;
    canvas.circle(5, y + 3.5, 2, row === 0 ? okGreen : theme.accent);
    canvas.text(name, 11, y, { font: row === 0 ? 'md' : 'thin', color: theme.text, max: 115 });
  });
}
