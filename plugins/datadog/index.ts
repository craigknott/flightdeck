import { definePlugin, field, z } from '@flightdeck/sdk';
import { DatadogClient, type DatadogMonitor, datadogSites, type DatadogSummary } from './api.ts';
import { type DatadogBoard, drawBoard, drawMonitor, drawSummary } from './draw.ts';

const siteLabels = {
  us1: 'US1 (datadoghq.com)',
  us3: 'US3 (us3.datadoghq.com)',
  us5: 'US5 (us5.datadoghq.com)',
  eu: 'EU (datadoghq.eu)',
  ap1: 'AP1 (ap1.datadoghq.com)',
  ap2: 'AP2 (ap2.datadoghq.com)',
  uk1: 'UK1 (uk1.datadoghq.com)',
  gov: 'US1-FED (ddog-gov.com)',
  gov2: 'US2-FED (us2.ddog-gov.com)',
} as const;

const config = z.object({
  site: field.choice('Datadog site', siteLabels, { fallback: 'us1' }),
  apiKey: field.secret('API key (DD-API-KEY)'),
  appKey: field.secret('Application key (DD-APPLICATION-KEY)', {
    description: 'Scoped Application key with monitors_read permission.',
  }),
  query: field.text('Monitor filter query', {
    placeholder: 'env:prod team:core',
    max: 240,
    description: 'Optional Datadog monitor search terms (tags, service, or team).',
  }),
  includeWarn: field.toggle('Include Warn and No Data monitors', { fallback: true }),
  excludeMuted: field.toggle('Ignore muted monitors', { fallback: true }),
  onlyWhenAlerting: field.toggle('Hide monitor health summary when all OK', { fallback: false }),
  announce: field.toggle('Interrupt the wall when a monitor enters Alert', { fallback: true }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const hosts = Object.values(datadogSites);
const pace = Object.fromEntries(hosts.map((host) => [host, '2s' as const]));
const minute = 60_000;
const freshMs = 15 * minute;
const sampleNow = '2026-12-25T18:00:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleMonitors: readonly DatadogMonitor[] = [
  {
    id: 101,
    name: 'Checkout p99 latency > 800ms',
    state: 'Alert',
    type: 'metric',
    priority: 1,
    tags: ['env:prod', 'service:checkout'],
    triggeredAt: ms('2026-12-25T17:48:00Z'),
  },
  {
    id: 102,
    name: 'Kafka consumer lag rising on orders',
    state: 'Warn',
    type: 'metric',
    priority: 2,
    tags: ['env:prod', 'team:orders'],
    triggeredAt: ms('2026-12-25T17:15:00Z'),
  },
  {
    id: 103,
    name: 'Heartbeat missing from eu-west worker',
    state: 'No Data',
    type: 'service',
    priority: 3,
    tags: ['region:eu-west'],
    triggeredAt: ms('2026-12-25T16:40:00Z'),
  },
];

const longMonitor: DatadogMonitor = {
  id: 909,
  name: 'Kubernetes pod crash loop backoff detected across edge-ingress production deployment',
  state: 'Alert',
  type: 'query alert',
  priority: 1,
  tags: ['env:production', 'cluster:us-east-primary'],
  triggeredAt: ms('2026-12-24T19:00:00Z'),
};

export default definePlugin({
  sdk: 1,
  id: 'datadog',
  name: 'Datadog',
  summary: 'Datadog monitor health bar, alerting monitors, and wall interrupts on new alerts.',
  icon: 'chart',
  category: 'tools',
  network: hosts,
  pace,
  credits: [{ name: 'Datadog Monitors API', url: 'https://docs.datadoghq.com/api/latest/monitors/' }],
  config,
  setup: (wall) => {
    const { site, apiKey, appKey, query, includeWarn, excludeMuted, onlyWhenAlerting, announce, maxCards } =
      wall.config;
    if (apiKey === '' || appKey === '') {
      wall.needs('Add both your Datadog API key and Application key in the settings.');
    }

    const client = new DatadogClient(wall.fetch, site, apiKey, appKey);
    let kept: Kept<DatadogSummary> | undefined;

    const current = (): DatadogSummary | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<DatadogSummary>('summary', {
      name: 'Monitor health',
      still: true,
      summary: 'Stacked monitor state bar and top alerting previews.',
      seconds: 12,
      samples: [
        {
          name: 'Firing monitors',
          now: sampleNow,
          data: {
            alert: 2,
            warn: 3,
            noData: 1,
            ok: 42,
            unknown: 0,
            total: 48,
            countsKnown: true,
            truncated: false,
            monitors: sampleMonitors,
          },
        },
        {
          name: 'All healthy',
          now: sampleNow,
          data: {
            alert: 0,
            warn: 0,
            noData: 0,
            ok: 48,
            unknown: 0,
            total: 48,
            countsKnown: true,
            truncated: false,
            monitors: [],
          },
        },
        {
          name: 'Unknown state',
          now: sampleNow,
          data: {
            alert: 0,
            warn: 0,
            noData: 0,
            ok: 12,
            unknown: 3,
            total: 15,
            countsKnown: true,
            truncated: false,
            monitors: [],
          },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap || snap.total === 0) return [];
        const active = snap.alert + (includeWarn ? snap.warn + snap.noData : 0);
        if (onlyWhenAlerting && active === 0) return [];
        return [{ id: 'summary', data: snap }];
      },
      render: drawSummary,
    });

    wall.screen<DatadogBoard>('board', {
      name: 'Alerting monitors',
      summary: 'Paginated list of Datadog monitors currently firing.',
      seconds: 12,
      samples: [
        {
          name: 'Three firing',
          now: sampleNow,
          data: { monitors: sampleMonitors, totalFiring: 3, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'Long name, paginated',
          now: sampleNow,
          data: {
            monitors: [longMonitor, sampleMonitors[0]!],
            totalFiring: 6,
            truncated: false,
            page: 1,
            pages: 2,
          },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap || snap.monitors.length === 0) return [];
        const pages = Math.ceil(snap.monitors.length / 4);
        const totalFiring = snap.alert + (includeWarn ? snap.warn + snap.noData : 0);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            monitors: snap.monitors.slice(page * 4, page * 4 + 4),
            totalFiring,
            truncated: snap.truncated,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const monitorScreen = wall.screen<DatadogMonitor>('monitor', {
      name: 'Monitor alert',
      still: true,
      summary: 'Spotlight card for each top firing Datadog monitor.',
      seconds: 10,
      samples: [
        { name: 'P1 alert', now: sampleNow, data: sampleMonitors[0]! },
        { name: 'Long monitor name', now: sampleNow, data: longMonitor },
      ],
      items: () =>
        (current()?.monitors ?? [])
          .slice(0, maxCards)
          .map((monitor) => ({ id: String(monitor.id), data: monitor })),
      render: drawMonitor,
    });

    const alertingSignal = wall.signal('alerting', { name: 'Datadog monitors in Alert', type: 'number' });
    const warningSignal = wall.signal('warning', { name: 'Datadog monitors in Warn', type: 'number' });
    const noDataSignal = wall.signal('no-data', { name: 'Datadog monitors in No Data', type: 'number' });
    const okSignal = wall.signal('ok', { name: 'Datadog monitors OK', type: 'number' });
    const allOkSignal = wall.signal('all-ok', { name: 'All Datadog monitors OK', type: 'boolean' });

    const publish = () => {
      const snap = current();
      if (!snap) {
        alertingSignal.set(undefined);
        warningSignal.set(undefined);
        noDataSignal.set(undefined);
        okSignal.set(undefined);
        allOkSignal.set(undefined);
        return;
      }
      const hasFiring = snap.alert > 0 || snap.warn > 0 || snap.noData > 0 || snap.monitors.length > 0;
      if (!snap.countsKnown) {
        alertingSignal.set(snap.truncated ? undefined : snap.alert);
        warningSignal.set(undefined);
        noDataSignal.set(undefined);
        okSignal.set(undefined);
        allOkSignal.set(hasFiring ? false : undefined);
      } else {
        alertingSignal.set(snap.alert);
        warningSignal.set(snap.warn);
        noDataSignal.set(snap.noData);
        okSignal.set(snap.ok);
        allOkSignal.set(hasFiring ? false : snap.unknown === 0 && snap.ok > 0 ? true : undefined);
      }
    };

    wall.job('sync', { every: '2m' }, async () => {
      const before = kept?.value;
      const next = await client.summary({ query, includeWarn, excludeMuted });
      kept = { value: next, read: wall.now().getTime() };
      publish();

      if (!announce || !before) return;
      const seenAlerts = new Set(before.monitors.filter((m) => m.state === 'Alert').map(({ id }) => id));
      for (const monitor of next.monitors) {
        if (monitor.state === 'Alert' && !seenAlerts.has(monitor.id)) {
          monitorScreen.alert(monitor, { id: `dd-${monitor.id}`, seconds: 16, cooldown: '30m' });
        }
      }
    });

    wall.job('watch', { every: '2m', whileOff: true }, publish);
  },
});
