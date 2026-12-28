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
import type { SignalFxIncident, SignalFxSeverity } from './api.ts';

export interface SignalFxBoard {
  readonly incidents: readonly SignalFxIncident[];
  readonly total: number;
  readonly truncated: boolean;
  readonly page: number;
  readonly pages: number;
}

const severityColors: Record<SignalFxSeverity, Color> = {
  Critical: '#ff4a3c',
  Major: '#ff7c20',
  Minor: '#ffaa14',
  Warning: '#ffd84d',
  Info: '#5ac3ff',
};

const shortSeverity: Record<SignalFxSeverity, string> = {
  Critical: 'CRIT',
  Major: 'MAJ',
  Minor: 'MIN',
  Warning: 'WARN',
  Info: 'INFO',
};

const okGreen = '#3ce16e';

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function briefAge(ts: number | null, now: Date): string {
  if (ts === null) return '';
  const mins = Math.max(0, Math.floor((now.getTime() - ts) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function drawBoard(canvas: Canvas, { data, now, t, theme }: Scene<SignalFxBoard>): void {
  const clear = data.incidents.length === 0 && !data.truncated;
  const incomplete = data.incidents.length === 0 && data.truncated;
  const worst = data.incidents[0]?.severity;
  const headerColor: Color = clear
    ? okGreen
    : incomplete
      ? severityColors.Minor
      : worst
        ? severityColors[worst]
        : okGreen;
  const aside = clear
    ? 'ALL OK'
    : incomplete
      ? 'PARTIAL'
      : data.pages > 1
        ? `${data.page + 1}/${data.pages}`
        : `${data.total}${data.truncated ? '+' : ''} ACTIVE`;
  header(canvas, {
    title: 'SPLUNK O11Y',
    icon: clear ? 'check' : 'bolt',
    color: headerColor,
    aside: fitAside(aside, 'SPLUNK O11Y'),
    asideColor: headerColor,
  });

  if (clear) {
    canvas.text('No active incidents', 64, 30, { font: 'md', color: okGreen, align: 'center', max: 122 });
    canvas.text('All detectors quiet', 64, 44, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  if (incomplete) {
    canvas.text('Scan capped at 300', 64, 28, {
      font: 'md',
      color: severityColors.Minor,
      align: 'center',
      max: 122,
    });
    canvas.text('Refine detector filter', 64, 43, {
      font: 'thin',
      color: theme.soft,
      align: 'center',
      max: 122,
    });
    return;
  }

  data.incidents.slice(0, 4).forEach((incident, row) => {
    const y = 14 + row * 12;
    const tone = severityColors[incident.severity];
    const pulse =
      incident.severity === 'Critical' || incident.severity === 'Major'
        ? 0.5 + 0.5 * wave(t + row * 0.3, 1.4)
        : 1;
    canvas.circle(4, y + 3.5, 2, tone, { alpha: pulse });

    const age = briefAge(incident.timestamp, now);
    const ageWide = age
      ? canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' }) + 3
      : 0;
    const tag = shortSeverity[incident.severity];
    const tagX = 126 - ageWide;
    const tagWide = canvas.text(tag, tagX, y + 1, { font: 'xs', color: tone, align: 'right' });

    const room = Math.max(20, tagX - tagWide - 14);
    canvas.text(incident.detectorName, 10, y, {
      font: 'thin',
      color: theme.text,
      max: room,
    });
  });
}

export function drawIncident(canvas: Canvas, { data, format, now, theme }: Scene<SignalFxIncident>): void {
  const tone = severityColors[data.severity];
  header(canvas, {
    title: 'SPLUNK O11Y',
    icon: 'alert',
    color: tone,
    aside: fitAside(shortSeverity[data.severity], 'SPLUNK O11Y'),
    asideColor: tone,
  });

  badge(canvas, data.severity.toUpperCase(), 2, 13, {
    color: dim(tone, 0.26),
    text: tone,
    font: 'xs',
  });
  const age = data.timestamp !== null ? format.ago(data.timestamp, now) : '';
  if (age !== '') canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' });

  wrap(data.detectorName, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const ruleText = data.detectLabel || data.id;
  canvas.text(ruleText, 2, 52, { font: 'thin', color: theme.soft, max: 124 });
}
