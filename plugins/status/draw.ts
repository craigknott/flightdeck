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
import { type Indicator, type ServiceState, severityRank } from './api.ts';

export interface StatusBoard {
  readonly services: readonly ServiceState[];
  readonly degraded: number;
  readonly unknown: number;
  readonly worst: Indicator;
  readonly page: number;
  readonly pages: number;
}

const tones: Record<Indicator, Color> = {
  none: '#3ce16e',
  maintenance: '#5ac3ff',
  unknown: '#a6b0c2',
  minor: '#ffaa14',
  major: '#ff7c20',
  critical: '#ff4a3c',
};

const shortLabel: Record<Indicator, string> = {
  none: 'OK',
  maintenance: 'MAINT',
  unknown: 'ERR',
  minor: 'MINOR',
  major: 'MAJOR',
  critical: 'DOWN',
};

const fullLabel: Record<Indicator, string> = {
  none: 'OPERATIONAL',
  maintenance: 'MAINTENANCE',
  unknown: 'UNREACHABLE',
  minor: 'DEGRADED',
  major: 'MAJOR OUTAGE',
  critical: 'CRITICAL',
};

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

export function drawBoard(canvas: Canvas, { data, t, theme }: Scene<StatusBoard>): void {
  const headerColor = data.degraded === 0 && data.unknown > 0 ? tones.minor : tones[data.worst];
  const aside =
    data.pages > 1
      ? `${data.page + 1}/${data.pages}`
      : data.degraded > 0
        ? `${data.degraded} ISSUE${data.degraded === 1 ? '' : 'S'}`
        : data.unknown > 0
          ? `${data.unknown} ERR`
          : 'ALL OK';
  header(canvas, {
    title: 'SERVICES',
    icon: data.degraded > 0 || data.unknown > 0 ? 'alert' : 'globe',
    color: headerColor,
    aside: fitAside(aside, 'SERVICES'),
    asideColor: data.degraded > 0 || data.unknown > 0 ? headerColor : tones.none,
  });

  data.services.slice(0, 4).forEach((service, row) => {
    const y = 14 + row * 12;
    const tone = tones[service.indicator];
    const pulse =
      severityRank[service.indicator] >= severityRank.minor ? 0.55 + 0.45 * wave(t + row * 0.3, 1.8) : 1;
    canvas.circle(5, y + 3.5, 2.2, tone, { alpha: pulse });

    const tag = shortLabel[service.indicator];
    const tagWide = canvas.text(tag, 126, y + 1, { font: 'xs', color: tone, align: 'right' });
    const countLabel =
      service.indicator !== 'none' && service.indicator !== 'unknown' && service.affectedCount > 0
        ? `${service.affectedCount}C`
        : '';
    const extraWide = countLabel
      ? canvas.text(countLabel, 126 - tagWide - 4, y + 1, { font: 'xs', color: theme.dim, align: 'right' }) +
        4
      : 0;
    const room = Math.max(20, 126 - tagWide - extraWide - 15);
    canvas.text(service.name, 11, y, {
      font: 'thin',
      color:
        service.indicator === 'unknown' ? theme.soft : service.indicator === 'none' ? theme.text : '#ffffff',
      max: room,
    });
  });
}

export function drawIncident(canvas: Canvas, { data, format, now, theme }: Scene<ServiceState>): void {
  const accent = tones[data.indicator];
  const title = data.name.toUpperCase();
  const age =
    data.incidentSince && Number.isFinite(Date.parse(data.incidentSince))
      ? format.ago(data.incidentSince, now)
      : 'LIVE';
  header(canvas, {
    title,
    icon: 'alert',
    color: accent,
    aside: fitAside(age, title),
    asideColor: theme.soft,
  });

  const pillWide = badge(canvas, fullLabel[data.indicator], 2, 13, {
    color: dim(accent, 0.26),
    text: accent,
    font: 'xs',
  });
  if (data.affectedCount > 0) {
    const affectedText = `${data.affectedCount} AFFECTED`;
    const rightStart = 126 - measure(affectedText, 'xs');
    if (2 + pillWide + 4 < rightStart) {
      canvas.text(affectedText, 126, 15, { font: 'xs', color: theme.soft, align: 'right' });
    }
  }

  const headline = data.incidentTitle || data.summary;
  wrap(headline, 124, 'md', 2).forEach((line, row) => {
    canvas.text(line, 2, 25 + row * 11, { font: 'md', color: theme.text, max: 124 });
  });

  const phase = data.incidentPhase ? data.incidentPhase.toUpperCase() : '';
  const phaseWide = phase
    ? canvas.text(phase, 126, 54, { font: 'xs', color: accent, align: 'right', max: 62 })
    : 0;
  const foot = data.affectedSample || data.summary;
  canvas.text(foot, 2, 52, {
    font: 'thin',
    color: theme.soft,
    max: Math.max(24, 122 - phaseWide),
  });
}
