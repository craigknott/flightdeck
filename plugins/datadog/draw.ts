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
import type { DatadogMonitor, DatadogSummary, MonitorState } from './api.ts';

export interface DatadogBoard {
  readonly monitors: readonly DatadogMonitor[];
  readonly totalFiring: number;
  readonly truncated: boolean;
  readonly page: number;
  readonly pages: number;
}

const [ddPurple, alertRed, warnAmber, noDataViolet, okGreen, unknownSlate] = [
  '#a682ff',
  '#ff4a3c',
  '#ffaa14',
  '#c488ff',
  '#3ce16e',
  '#9aa4b2',
] as const;

const stateColor: Record<MonitorState, Color> = {
  Alert: alertRed,
  Warn: warnAmber,
  'No Data': noDataViolet,
  OK: okGreen,
  Unknown: unknownSlate,
};

const shortState: Record<MonitorState, string> = {
  Alert: 'ALT',
  Warn: 'WRN',
  'No Data': 'NODATA',
  OK: 'OK',
  Unknown: 'UNK',
};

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

export function drawSummary(canvas: Canvas, { data, theme }: Scene<DatadogSummary>): void {
  const allClear =
    data.countsKnown &&
    data.alert === 0 &&
    data.warn === 0 &&
    data.noData === 0 &&
    data.unknown === 0 &&
    data.ok > 0;
  const headerColor: Color =
    data.alert > 0
      ? alertRed
      : data.warn > 0
        ? warnAmber
        : data.noData > 0
          ? noDataViolet
          : allClear
            ? okGreen
            : unknownSlate;
  const partialCounts = !data.countsKnown && data.truncated;
  const aside =
    data.alert > 0
      ? `${data.alert}${partialCounts ? '+' : ''} ALERT`
      : data.warn > 0
        ? `${data.warn} WARN`
        : data.noData > 0
          ? `${data.noData} NODATA`
          : allClear
            ? 'ALL OK'
            : data.countsKnown && data.unknown > 0
              ? `${data.unknown} UNK`
              : 'UNKNOWN';
  header(canvas, {
    title: 'DATADOG',
    icon: data.alert > 0 ? 'alert' : 'chart',
    color: data.alert > 0 ? alertRed : ddPurple,
    aside: fitAside(aside, 'DATADOG'),
    asideColor: headerColor,
  });

  const barY = 14;
  const barW = 124;
  const barH = 6;
  const denom = Math.max(1, data.total);
  canvas.rect(2, barY, barW, barH, dim(theme.dim, 0.4));
  let x = 2;
  const segments: readonly (readonly [number, Color])[] = [
    [data.alert, alertRed],
    [data.warn, warnAmber],
    [data.noData, noDataViolet],
    [data.unknown, unknownSlate],
    [data.ok, okGreen],
  ];
  for (const [count, color] of segments) {
    if (count <= 0) continue;
    const width = Math.min(2 + barW - x, Math.max(2, Math.round((count / denom) * barW)));
    if (width > 0) canvas.rect(x, barY, width, barH, color);
    x += width;
  }

  const statY = 23;
  canvas.text(`${data.alert}${partialCounts ? '+' : ''} ALT`, 2, statY, {
    font: 'xs',
    color: data.alert > 0 ? alertRed : theme.dim,
  });
  canvas.text(data.countsKnown ? `${data.warn} WRN` : '? WRN', 64, statY, {
    font: 'xs',
    color: data.countsKnown && data.warn > 0 ? warnAmber : theme.dim,
    align: 'center',
  });
  if (data.countsKnown) {
    canvas.text(`${data.ok} OK`, 126, statY, {
      font: 'xs',
      color: data.ok > 0 ? okGreen : theme.dim,
      align: 'right',
    });
  } else {
    canvas.text(`${data.unknown} UNK`, 126, statY, { font: 'xs', color: unknownSlate, align: 'right' });
  }

  canvas.rect(2, 32, 124, 1, dim(theme.dim, 0.35));

  const previews = data.monitors.slice(0, 2);
  if (previews.length === 0) {
    const emptyText = allClear
      ? 'All monitors healthy'
      : data.countsKnown && data.unknown > 0
        ? `${data.unknown} monitor${data.unknown === 1 ? '' : 's'} unknown`
        : 'Health status incomplete';
    canvas.text(emptyText, 64, 44, {
      font: 'thin',
      color: allClear ? okGreen : unknownSlate,
      align: 'center',
      max: 122,
    });
    return;
  }

  previews.forEach((monitor, row) => {
    const y = 37 + row * 13;
    const tone = stateColor[monitor.state];
    canvas.circle(5, y + 3.5, 2, tone);
    const tag = shortState[monitor.state];
    const tagWide = canvas.text(tag, 126, y + 1, { font: 'xs', color: tone, align: 'right' });
    canvas.text(monitor.name, 11, y, {
      font: 'thin',
      color: theme.text,
      max: Math.max(20, 126 - tagWide - 15),
    });
  });
}

export function drawBoard(canvas: Canvas, { data, now, t, theme }: Scene<DatadogBoard>): void {
  const hasAlert = data.monitors.some((m) => m.state === 'Alert');
  const headerColor: Color = hasAlert ? alertRed : warnAmber;
  const aside =
    data.pages > 1
      ? `${data.page + 1}/${data.pages}`
      : `${data.totalFiring}${data.truncated ? '+' : ''} FIRING`;
  header(canvas, {
    title: 'DD MONITORS',
    icon: 'alert',
    color: headerColor,
    aside: fitAside(aside, 'DD MONITORS'),
    asideColor: headerColor,
  });

  data.monitors.slice(0, 4).forEach((monitor, row) => {
    const y = 14 + row * 12;
    const tone = stateColor[monitor.state];
    const pulse = monitor.state === 'Alert' ? 0.5 + 0.5 * wave(t + row * 0.3, 1.4) : 1;
    canvas.circle(4, y + 3.5, 2, tone, { alpha: pulse });

    const age = briefAge(monitor.triggeredAt, now);
    const ageWide = age
      ? canvas.text(age, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' }) + 3
      : 0;
    const tag = shortState[monitor.state];
    const tagX = 126 - ageWide;
    const tagWide = canvas.text(tag, tagX, y + 1, { font: 'xs', color: tone, align: 'right' });

    const room = Math.max(20, tagX - tagWide - 14);
    canvas.text(monitor.name, 10, y, {
      font: 'thin',
      color: monitor.state === 'Alert' ? theme.text : theme.soft,
      max: room,
    });
  });
}

export function drawMonitor(canvas: Canvas, { data, format, now, theme }: Scene<DatadogMonitor>): void {
  const tone = stateColor[data.state];
  header(canvas, {
    title: 'DATADOG ALERT',
    icon: 'alert',
    color: tone,
    aside: data.priority !== null ? fitAside(`P${data.priority}`, 'DATADOG ALERT') : null,
    asideColor: tone,
  });

  const badgeWide = badge(canvas, data.state.toUpperCase(), 2, 13, {
    color: dim(tone, 0.26),
    text: tone,
    font: 'xs',
  });
  const age = data.triggeredAt !== null ? format.ago(data.triggeredAt, now) : '';
  const ageWide = age ? canvas.text(age, 126, 15, { font: 'xs', color: theme.soft, align: 'right' }) : 0;

  const kindWord = data.type.trim().split(/\s+/)[0] ?? '';
  const kindText = kindWord.toUpperCase().slice(0, 10);
  const kindX = 2 + badgeWide + 3;
  if (kindText !== '' && kindX + measure(kindText, 'xs') + 6 < 126 - ageWide - 4) {
    badge(canvas, kindText, kindX, 13, { color: dim(ddPurple, 0.26), text: ddPurple, font: 'xs' });
  }

  wrap(data.name, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const foot = data.tags.slice(0, 2).join(', ') || `Monitor #${data.id}`;
  canvas.text(foot, 2, 52, { font: 'thin', color: theme.soft, max: 124 });
}
