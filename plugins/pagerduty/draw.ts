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
import type { PagerDutyIncident, PagerDutyOnCall } from './api.ts';

export interface PagerDutyBoard {
  readonly incidents: readonly PagerDutyIncident[];
  readonly triggered: number;
  readonly total: number;
  readonly truncated: boolean;
  readonly page: number;
  readonly pages: number;
}

export interface OnCallBoard {
  readonly entries: readonly PagerDutyOnCall[];
  readonly truncated: boolean;
  readonly page: number;
  readonly pages: number;
}

const [pdGreen, critRed, ackAmber, lowSky] = ['#3ce16e', '#ff4a3c', '#ffaa14', '#5ac3ff'] as const;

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

export function drawIncidents(canvas: Canvas, { data, now, t, theme }: Scene<PagerDutyBoard>): void {
  const allClear = data.incidents.length === 0;
  const headerColor: Color = allClear ? pdGreen : data.triggered > 0 ? critRed : ackAmber;
  const aside = allClear
    ? 'ALL CLEAR'
    : data.pages > 1
      ? `${data.page + 1}/${data.pages}`
      : data.triggered > 0
        ? `${data.triggered}${data.truncated ? '+' : ''} TRIG`
        : `${data.total}${data.truncated ? '+' : ''} ACK`;
  header(canvas, {
    title: 'PAGERDUTY',
    icon: allClear ? 'check' : 'bell',
    color: headerColor,
    aside: fitAside(aside, 'PAGERDUTY'),
    asideColor: headerColor,
  });

  if (allClear) {
    canvas.text('No active incidents', 64, 30, { font: 'md', color: pdGreen, align: 'center', max: 122 });
    canvas.text('All services quiet', 64, 44, { font: 'thin', color: theme.soft, align: 'center', max: 122 });
    return;
  }

  data.incidents.slice(0, 4).forEach((incident, row) => {
    const y = 14 + row * 12;
    const isTrig = incident.status === 'triggered';
    const dotColor = isTrig ? (incident.urgency === 'high' ? critRed : ackAmber) : lowSky;
    const pulse = isTrig ? 0.5 + 0.5 * wave(t + row * 0.25, 1.4) : 1;
    canvas.circle(4, y + 3.5, 2.1, dotColor, { alpha: pulse });

    const age = briefAge(incident.createdAt, now);
    const ageWide = age
      ? canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' }) + 3
      : 0;
    const tag = isTrig ? 'TRIG' : 'ACK';
    const tagX = 126 - ageWide;
    const tagWide = canvas.text(tag, tagX, y + 1, { font: 'xs', color: dotColor, align: 'right' });

    const numText = incident.number > 0 ? `#${incident.number}` : '';
    const numWide = numText ? canvas.text(numText, 9, y + 1, { font: 'xs', color: theme.accent }) + 4 : 0;
    const textX = 9 + numWide;
    const room = Math.max(16, tagX - tagWide - 4 - textX);
    canvas.text(incident.title, textX, y, {
      font: 'thin',
      color: isTrig ? theme.text : theme.soft,
      max: room,
    });
  });
}

export function drawSpotlight(canvas: Canvas, { data, format, now, theme }: Scene<PagerDutyIncident>): void {
  const isTrig = data.status === 'triggered';
  const accent: Color = isTrig ? (data.urgency === 'high' ? critRed : ackAmber) : lowSky;
  const title = data.number > 0 ? `PD #${data.number}` : 'PAGERDUTY';
  header(canvas, {
    title,
    icon: isTrig ? 'alert' : 'bell',
    color: accent,
    aside: data.service ? fitAside(data.service.toUpperCase(), title) : null,
    asideColor: theme.soft,
  });

  const stateLabel = isTrig ? 'TRIGGERED' : 'ACKED';
  const stateWide = badge(canvas, stateLabel, 2, 13, {
    color: dim(accent, 0.26),
    text: accent,
    font: 'xs',
  });
  const age =
    data.createdAt && Number.isFinite(Date.parse(data.createdAt)) ? format.ago(data.createdAt, now) : '';
  const ageWide = age ? canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' }) : 0;

  const urgLabel = data.urgency === 'high' ? 'HIGH' : 'LOW';
  const urgColor = data.urgency === 'high' ? critRed : lowSky;
  const urgX = 2 + stateWide + 3;
  if (urgX + measure(urgLabel, 'xs') + 6 < 126 - ageWide - 4) {
    badge(canvas, urgLabel, urgX, 13, { color: dim(urgColor, 0.25), text: urgColor, font: 'xs' });
  }

  wrap(data.title, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const serviceLabel = data.service ? data.service.toUpperCase() : 'PAGERDUTY';
  const serviceWide = canvas.text(serviceLabel, 126, 54, {
    font: 'xs',
    color: theme.dim,
    align: 'right',
    max: 56,
  });
  const who = data.assignee || 'Unassigned';
  canvas.text(who, 2, 52, { font: 'thin', color: theme.soft, max: Math.max(20, 120 - serviceWide) });
}

export function drawOnCall(canvas: Canvas, { data, format, now, theme }: Scene<OnCallBoard>): void {
  const emptyPartial = data.entries.length === 0 && data.truncated;
  const aside = emptyPartial
    ? 'PARTIAL'
    : data.pages > 1
      ? `${data.page + 1}/${data.pages}${data.truncated ? '+' : ''}`
      : `${data.entries.length}${data.truncated ? '+' : ''} ACTIVE`;
  header(canvas, {
    title: 'ON CALL',
    icon: 'person',
    color: emptyPartial ? ackAmber : pdGreen,
    aside: fitAside(aside, 'ON CALL'),
    asideColor: emptyPartial ? ackAmber : pdGreen,
  });

  if (emptyPartial) {
    canvas.text('On-call scan capped', 64, 28, { font: 'md', color: ackAmber, align: 'center', max: 122 });
    canvas.text('Narrow schedule IDs', 64, 43, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  data.entries.slice(0, 4).forEach((entry, row) => {
    const y = 14 + row * 12;
    canvas.circle(4, y + 3.5, 2, row === 0 ? pdGreen : theme.accent);
    const ends =
      entry.end && Number.isFinite(Date.parse(entry.end))
        ? format.day(entry.end, now).toUpperCase()
        : `L${entry.level}`;
    const endWide = canvas.text(ends, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' });
    const text = `${entry.userName} (${entry.scheduleName})`;
    canvas.text(text, 10, y, {
      font: 'thin',
      color: theme.text,
      max: Math.max(24, 126 - endWide - 14),
    });
  });
}
