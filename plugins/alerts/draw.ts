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

export type AlertSeverity = 'critical' | 'high' | 'warning' | 'info';
export type AlertState = 'firing' | 'acked' | 'resolved';

export interface AlertItem {
  readonly id: string;
  readonly title: string;
  readonly source: string;
  readonly service: string;
  readonly detail: string;
  readonly severity: AlertSeverity;
  readonly state: AlertState;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number | null;
}

export interface AlertsBoard {
  readonly alerts: readonly AlertItem[];
  readonly critical: number;
  readonly open: number;
  readonly overflow: number;
  readonly page: number;
  readonly pages: number;
}

const severityColors: Record<AlertSeverity, Color> = {
  critical: '#ff4a3c',
  high: '#ff7c20',
  warning: '#ffaa14',
  info: '#5ac3ff',
};

const shortSeverity: Record<AlertSeverity, string> = {
  critical: 'CRIT',
  high: 'HIGH',
  warning: 'WARN',
  info: 'INFO',
};

const [okGreen, ackSky] = ['#3ce16e', '#5ac3ff'] as const;

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function briefAge(startedAt: number, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - startedAt) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function drawBoard(canvas: Canvas, { data, now, t, theme }: Scene<AlertsBoard>): void {
  const clear = data.alerts.length === 0 && data.overflow === 0;
  const onlyOverflow = data.alerts.length === 0 && data.overflow > 0;
  const top = data.alerts[0];
  const headerColor: Color = clear
    ? okGreen
    : onlyOverflow
      ? severityColors.warning
      : data.critical > 0
        ? severityColors.critical
        : top && top.state !== 'resolved'
          ? severityColors[top.severity]
          : data.overflow > 0
            ? severityColors.warning
            : okGreen;
  const plus = data.overflow > 0 ? '+' : '';
  const aside = clear
    ? 'ALL CLEAR'
    : onlyOverflow
      ? 'OVERFLOW'
      : data.pages > 1
        ? data.overflow > 0
          ? `OVR ${data.page + 1}/${data.pages}`
          : `${data.page + 1}/${data.pages}`
        : data.critical > 0
          ? `${data.critical}${plus} CRIT`
          : data.open > 0
            ? `${data.open}${plus} OPEN`
            : data.overflow > 0
              ? 'OVERFLOW'
              : 'RESOLVED';
  header(canvas, {
    title: 'ALERTS',
    icon: clear || (data.open === 0 && data.overflow === 0) ? 'check' : 'alert',
    color: headerColor,
    aside: fitAside(aside, 'ALERTS'),
    asideColor: headerColor,
  });

  if (clear) {
    canvas.text('No active alerts', 64, 30, { font: 'md', color: okGreen, align: 'center', max: 122 });
    canvas.text('Webhooks standing by', 64, 44, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  if (onlyOverflow) {
    canvas.text(`${data.overflow}+ alerts capped`, 64, 28, {
      font: 'md',
      color: severityColors.warning,
      align: 'center',
      max: 122,
    });
    canvas.text('Check source or clear', 64, 43, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  data.alerts.slice(0, 4).forEach((item, row) => {
    const y = 14 + row * 12;
    const isResolved = item.state === 'resolved';
    const isAcked = item.state === 'acked';
    const tone: Color = isResolved ? okGreen : isAcked ? ackSky : severityColors[item.severity];
    const pulse =
      item.state === 'firing' && (item.severity === 'critical' || item.severity === 'high')
        ? 0.5 + 0.5 * wave(t + row * 0.3, 1.4)
        : 1;
    canvas.circle(4, y + 3.5, 2, tone, { alpha: pulse });

    const age = briefAge(item.startedAt, now);
    const ageWide = canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' });
    const tag = isResolved ? 'OK' : isAcked ? 'ACK' : shortSeverity[item.severity];
    const tagX = 126 - ageWide - 4;
    const tagWide = canvas.text(tag, tagX, y + 1, { font: 'xs', color: tone, align: 'right' });

    const label = item.service ? `${item.service}: ${item.title}` : item.title;
    const room = Math.max(18, tagX - tagWide - 14);
    canvas.text(label, 10, y, {
      font: 'thin',
      color: item.state === 'firing' ? theme.text : theme.soft,
      max: room,
    });
  });
}

export function drawSpotlight(canvas: Canvas, { data, format, now, theme }: Scene<AlertItem>): void {
  const isResolved = data.state === 'resolved';
  const tone: Color = isResolved ? okGreen : severityColors[data.severity];
  const title = (data.source || 'ALERT').toUpperCase();
  header(canvas, {
    title,
    icon: isResolved ? 'check' : 'alert',
    color: tone,
    aside: data.service ? fitAside(data.service.toUpperCase(), title) : null,
    asideColor: theme.soft,
  });

  const sevLabel = isResolved ? 'RESOLVED' : shortSeverity[data.severity];
  const sevWide = badge(canvas, sevLabel, 2, 13, {
    color: dim(tone, 0.26),
    text: tone,
    font: 'xs',
  });
  const age = format.ago(data.startedAt, now);
  const ageWide = canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' });

  if (data.state === 'acked') {
    const ackX = 2 + sevWide + 3;
    if (ackX + measure('ACKED', 'xs') + 6 < 126 - ageWide - 4) {
      badge(canvas, 'ACKED', ackX, 13, { color: dim(ackSky, 0.25), text: ackSky, font: 'xs' });
    }
  }

  wrap(data.title, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const foot = data.detail || data.service || data.source;
  if (foot !== '') {
    canvas.text(foot, 2, 52, { font: 'thin', color: theme.soft, max: 124 });
  }
}
