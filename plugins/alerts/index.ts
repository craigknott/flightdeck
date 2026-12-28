import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  type AlertItem,
  type AlertsBoard,
  type AlertSeverity,
  type AlertState,
  drawBoard,
  drawSpotlight,
} from './draw.ts';

const severityLabels = {
  critical: 'Critical',
  high: 'High',
  warning: 'Warning',
  info: 'Info',
} as const;

const severitySchema = z.enum(['critical', 'high', 'warning', 'info']);
const stateSchema = z.enum(['firing', 'acked', 'resolved']);

const config = z.object({
  staleHours: field.number('Expire unresolved alerts after', {
    fallback: 24,
    min: 1,
    max: 168,
    unit: 'h',
    description: 'Firing or acknowledged alerts with no updates expire after this many hours.',
  }),
  keepResolvedMinutes: field.number('Keep resolved alerts for', {
    fallback: 10,
    min: 0,
    max: 120,
    unit: 'min',
    description: 'How long resolved alerts stay visible before clearing.',
  }),
  onlyWhenOpen: field.toggle('Hide alert board when all clear', { fallback: true }),
  announce: field.toggle('Interrupt the wall on new critical or high alerts', { fallback: true }),
  wakeOnCritical: field.toggle('Wake an off wall on critical alerts', { fallback: false, advanced: true }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

const storedAlert = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  service: z.string(),
  detail: z.string(),
  severity: severitySchema,
  state: stateSchema,
  startedAt: z.number(),
  updatedAt: z.number(),
  resolvedAt: z.number().nullable(),
});

const storeSchema = z.array(storedAlert);
type StoredAlert = z.output<typeof storedAlert>;

const tombstoneSchema = z.object({
  id: z.string(),
  startedAt: z.number(),
  resolvedAt: z.number(),
});
const tombstoneStoreSchema = z.array(tombstoneSchema);
type ResolvedTombstone = z.output<typeof tombstoneSchema>;

const overflowSchema = z.object({
  count: z.number().int().min(0),
  expiresAt: z.number(),
});
type OverflowState = z.output<typeof overflowSchema>;

const maxTombstones = 200;
const maxOverflowCount = 999;

const labelScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const labelMap = z.record(z.string(), labelScalar).nullish();

const alertmanagerEntry = z.object({
  status: z.string().nullish(),
  fingerprint: z.string().nullish(),
  startsAt: z.string().nullish(),
  endsAt: z.string().nullish(),
  labels: labelMap,
  annotations: labelMap,
});

const minute = 60_000;
const hour = 60 * minute;
const undatedRetryWindowMs = 2 * minute;
const splunkRecurrenceMs = 30 * minute;
const maxStored = 30;
const severityRank: Record<AlertSeverity, number> = { critical: 0, high: 1, warning: 2, info: 3 };
const stateRank: Record<AlertState, number> = { firing: 0, acked: 1, resolved: 2 };

function slug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseTargetId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const clean = slug(trimmed);
  if (clean === '') throw new Error('Alert ID must contain letters or digits.');
  return clean;
}

function textValue(raw: string | number | boolean | null | undefined): string {
  return raw === null || raw === undefined ? '' : String(raw).trim();
}

function normalizeSeverity(raw: string | null | undefined, fallback: AlertSeverity = 'high'): AlertSeverity {
  const low = (raw ?? '').trim().toLowerCase();
  if (
    low === 'critical' ||
    low === 'crit' ||
    low === 'p1' ||
    low === 'page' ||
    low === 'fatal' ||
    low === 'emergency'
  )
    return 'critical';
  if (low === 'high' || low === 'error' || low === 'major' || low === 'p2' || low === 'alert') return 'high';
  if (low === 'warning' || low === 'warn' || low === 'minor' || low === 'p3' || low === 'medium')
    return 'warning';
  if (
    low === 'info' ||
    low === 'low' ||
    low === 'p4' ||
    low === 'p5' ||
    low === 'notice' ||
    low === 'none' ||
    low === 'ok' ||
    low === 'informational'
  ) {
    return 'info';
  }
  return fallback;
}

function normalizeState(raw: string | null | undefined): AlertState {
  const low = (raw ?? '').trim().toLowerCase();
  if (low === 'resolved' || low === 'ok' || low === 'closed' || low === 'recovered') return 'resolved';
  if (low === 'acked' || low === 'acknowledged') return 'acked';
  return 'firing';
}

function parseTimestamp(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 946_684_800_000 ? parsed : null;
}

const sampleNow = '2026-12-25T18:10:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleAlerts: readonly AlertItem[] = [
  {
    id: 'am-cpu',
    title: 'HighCPUUsage on api-prod-03',
    source: 'Grafana',
    service: 'checkout-api',
    detail: 'CPU above 92% for 10m',
    severity: 'critical',
    state: 'firing',
    startedAt: ms('2026-12-25T18:02:00Z'),
    updatedAt: ms('2026-12-25T18:09:00Z'),
    resolvedAt: null,
  },
  {
    id: 'splunk-5xx',
    title: 'Elevated HTTP 502 rate on gateway',
    source: 'Splunk',
    service: 'edge',
    detail: 'Saved search triggered',
    severity: 'high',
    state: 'acked',
    startedAt: ms('2026-12-25T17:40:00Z'),
    updatedAt: ms('2026-12-25T17:55:00Z'),
    resolvedAt: null,
  },
  {
    id: 'am-disk',
    title: 'DiskFreeLow on worker-07',
    source: 'Alertmanager',
    service: 'workers',
    detail: '12% disk remaining',
    severity: 'warning',
    state: 'firing',
    startedAt: ms('2026-12-25T16:20:00Z'),
    updatedAt: ms('2026-12-25T18:00:00Z'),
    resolvedAt: null,
  },
];

const longAlert: AlertItem = {
  id: 'am-long',
  title: 'ReplicationLagExceeded threshold across primary read-replica cluster in us-west-2',
  source: 'Alertmanager',
  service: 'postgres-primary-cluster',
  detail: 'Lag reached 47 seconds on replica-02',
  severity: 'critical',
  state: 'firing',
  startedAt: ms('2026-12-25T14:00:00Z'),
  updatedAt: ms('2026-12-25T18:05:00Z'),
  resolvedAt: null,
};

export default definePlugin({
  sdk: 1,
  id: 'alerts',
  name: 'Alerts & Webhooks',
  summary:
    'Universal alert inbox for Prometheus Alertmanager, Grafana Alerting, Splunk Enterprise webhooks, and scripts.',
  icon: 'alert',
  category: 'tools',
  config,
  setup: (wall) => {
    const { staleHours, keepResolvedMinutes, onlyWhenOpen, announce, wakeOnCritical, maxCards } = wall.config;

    const openSignal = wall.signal('open', { name: 'Open webhook alerts', type: 'number' });
    const criticalSignal = wall.signal('critical', { name: 'Firing critical alerts', type: 'number' });
    const unackedSignal = wall.signal('unacknowledged', {
      name: 'Firing unacknowledged alerts',
      type: 'number',
    });
    const hasCriticalSignal = wall.signal('has-critical', { name: 'Has a critical alert', type: 'boolean' });

    const isAlive = (item: AlertItem, now: number): boolean => {
      if (item.state === 'resolved') {
        if (keepResolvedMinutes === 0) return false;
        return now - (item.resolvedAt ?? item.updatedAt) < keepResolvedMinutes * minute;
      }
      return now - item.updatedAt < staleHours * hour;
    };

    const sortAlerts = (items: readonly StoredAlert[]): StoredAlert[] =>
      [...items].sort(
        (a, b) =>
          stateRank[a.state] - stateRank[b.state] ||
          severityRank[a.severity] - severityRank[b.severity] ||
          b.updatedAt - a.updatedAt,
      );

    const readVisible = (): StoredAlert[] => {
      const now = wall.now().getTime();
      const stored = wall.storage.get('alerts', storeSchema) ?? [];
      return sortAlerts(stored.filter((item) => isAlive(item, now)));
    };

    const readTombstones = (): ResolvedTombstone[] => {
      const now = wall.now().getTime();
      const stored = wall.storage.get('resolved', tombstoneStoreSchema) ?? [];
      return stored.filter((entry) => now - entry.resolvedAt < staleHours * hour);
    };

    const readOverflow = (): OverflowState | null => {
      const now = wall.now().getTime();
      const stored = wall.storage.get('overflow', overflowSchema);
      if (!stored || stored.count <= 0 || now >= stored.expiresAt) return null;
      return stored;
    };

    const syncSignals = (items: readonly AlertItem[], overflowCount = readOverflow()?.count ?? 0) => {
      const open = items.filter((item) => item.state !== 'resolved');
      const firing = open.filter((item) => item.state === 'firing');
      const critical = firing.filter((item) => item.severity === 'critical');
      if (overflowCount > 0) {
        openSignal.set(undefined);
        unackedSignal.set(undefined);
        criticalSignal.set(undefined);
        hasCriticalSignal.set(critical.length > 0 ? true : undefined);
        return;
      }
      openSignal.set(open.length);
      unackedSignal.set(firing.length);
      criticalSignal.set(critical.length);
      hasCriticalSignal.set(critical.length > 0);
    };

    wall.screen<AlertsBoard>('board', {
      name: 'Active alerts',
      summary: 'Active and recently resolved alerts received over webhooks.',
      seconds: 12,
      samples: [
        {
          name: 'Mixed alerts',
          now: sampleNow,
          data: { alerts: sampleAlerts, critical: 1, open: 3, overflow: 0, page: 0, pages: 1 },
        },
        {
          name: 'All clear',
          now: sampleNow,
          data: { alerts: [], critical: 0, open: 0, overflow: 0, page: 0, pages: 1 },
        },
        {
          name: 'Capped overflow',
          now: sampleNow,
          data: { alerts: [], critical: 0, open: 0, overflow: 5, page: 0, pages: 1 },
        },
        {
          name: 'Resolved with overflow',
          now: sampleNow,
          data: {
            alerts: sampleAlerts.map((item) => ({ ...item, state: 'resolved' as const })),
            critical: 0,
            open: 0,
            overflow: 1,
            page: 0,
            pages: 8,
          },
        },
      ],
      items: () => {
        const visible = readVisible();
        const overflow = readOverflow()?.count ?? 0;
        if (visible.length === 0) {
          if (overflow > 0) {
            return [
              { id: 'overflow', data: { alerts: [], critical: 0, open: 0, overflow, page: 0, pages: 1 } },
            ];
          }
          return onlyWhenOpen
            ? []
            : [{ id: 'clear', data: { alerts: [], critical: 0, open: 0, overflow: 0, page: 0, pages: 1 } }];
        }
        const open = visible.filter((item) => item.state !== 'resolved').length;
        const critical = visible.filter(
          (item) => item.state === 'firing' && item.severity === 'critical',
        ).length;
        const pages = Math.ceil(visible.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            alerts: visible.slice(page * 4, page * 4 + 4),
            critical,
            open,
            overflow,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const spotlightScreen = wall.screen<AlertItem>('spotlight', {
      name: 'Alert spotlight',
      still: true,
      summary: 'High-contrast card for active alerts and wall interrupts.',
      seconds: 12,
      samples: [
        { name: 'Critical Grafana alert', now: sampleNow, data: sampleAlerts[0]! },
        { name: 'Long title', now: sampleNow, data: longAlert },
      ],
      items: () =>
        readVisible()
          .filter((item) => item.state !== 'resolved')
          .slice(0, maxCards)
          .map((item) => ({ id: item.id, data: item })),
      render: drawSpotlight,
    });

    const upsertBatch = (
      incoming: readonly {
        readonly id: string;
        readonly title: string;
        readonly source: string;
        readonly service: string;
        readonly detail: string;
        readonly severity: AlertSeverity;
        readonly state: AlertState;
        readonly startedAt: number | null;
        readonly forceFire?: boolean;
        readonly recurAfterMs?: number;
      }[],
      upstreamTruncated = 0,
    ) => {
      const now = wall.now().getTime();
      const existingVisible = readVisible();
      const initialStateById = new Map(existingVisible.map((entry) => [entry.id, entry.state]));
      const initialSeverityById = new Map(existingVisible.map((entry) => [entry.id, entry.severity]));
      const initialUpdatedById = new Map(existingVisible.map((entry) => [entry.id, entry.updatedAt]));
      const map = new Map(existingVisible.map((entry) => [entry.id, entry]));
      const tombstones = new Map(readTombstones().map((entry) => [entry.id, entry]));
      const newlyFiring = new Map<string, StoredAlert>();
      let suppressed = 0;

      for (const next of incoming) {
        const prev = map.get(next.id);
        const tombstone = tombstones.get(next.id);
        const hasStart = next.startedAt !== null;
        const incomingStart = next.startedAt ?? now;

        if (prev && !next.forceFire && hasStart && incomingStart < prev.startedAt) {
          suppressed += 1;
          continue;
        }

        if (!prev && tombstone && !next.forceFire && hasStart && incomingStart < tombstone.startedAt) {
          suppressed += 1;
          continue;
        }

        if (prev?.state === 'resolved' && next.state === 'firing' && !next.forceFire) {
          const isNewerOccurrence = hasStart
            ? incomingStart > prev.startedAt
            : now - (prev.resolvedAt ?? prev.updatedAt) >= undatedRetryWindowMs;
          if (!isNewerOccurrence) {
            suppressed += 1;
            continue;
          }
        }

        if (!prev && tombstone && next.state === 'firing' && !next.forceFire) {
          const isNewerOccurrence = hasStart
            ? incomingStart > tombstone.startedAt
            : now - tombstone.resolvedAt >= undatedRetryWindowMs;
          if (!isNewerOccurrence) {
            suppressed += 1;
            continue;
          }
        }

        const quietRecurrence =
          prev !== undefined &&
          !hasStart &&
          next.state === 'firing' &&
          next.recurAfterMs !== undefined &&
          now - prev.updatedAt >= next.recurAfterMs;

        let effectiveState: AlertState = next.state;
        let nextStartedAt: number;
        if (prev?.state === 'acked' && next.state === 'firing' && !next.forceFire) {
          if (quietRecurrence) {
            nextStartedAt = incomingStart;
          } else if (!hasStart || incomingStart <= prev.startedAt) {
            effectiveState = 'acked';
            nextStartedAt = prev.startedAt;
          } else {
            nextStartedAt = incomingStart;
          }
        } else if (prev?.state === 'resolved' && next.state !== 'resolved') {
          nextStartedAt = incomingStart;
        } else if (quietRecurrence) {
          nextStartedAt = incomingStart;
        } else if (hasStart) {
          const floor = Math.max(prev?.startedAt ?? 0, tombstone?.startedAt ?? 0);
          nextStartedAt = Math.max(floor, incomingStart);
        } else {
          nextStartedAt = prev ? prev.startedAt : incomingStart;
        }

        let resolvedAt: number | null = null;
        if (effectiveState === 'resolved') {
          if (prev?.state === 'resolved') {
            resolvedAt = nextStartedAt > prev.startedAt ? now : (prev.resolvedAt ?? now);
          } else if (!prev && tombstone) {
            resolvedAt = nextStartedAt > tombstone.startedAt ? now : tombstone.resolvedAt;
          } else {
            resolvedAt = now;
          }
        }

        const record: StoredAlert = {
          id: next.id,
          title: next.title.slice(0, 140),
          source: next.source.slice(0, 32),
          service: next.service.slice(0, 40),
          detail: next.detail.slice(0, 140),
          severity: next.severity,
          state: effectiveState,
          startedAt: nextStartedAt,
          updatedAt: now,
          resolvedAt,
        };
        map.set(record.id, record);

        if (record.state === 'resolved') {
          const existingTomb = tombstones.get(record.id);
          const nextTombStart = Math.max(existingTomb?.startedAt ?? 0, record.startedAt);
          const nextTombResolved =
            existingTomb && nextTombStart <= existingTomb.startedAt
              ? existingTomb.resolvedAt
              : (record.resolvedAt ?? now);
          tombstones.set(record.id, {
            id: record.id,
            startedAt: nextTombStart,
            resolvedAt: nextTombResolved,
          });
          newlyFiring.delete(record.id);
        } else {
          tombstones.delete(record.id);
          const wasFiringBefore = initialStateById.get(record.id) === 'firing';
          const prevSev = initialSeverityById.get(record.id);
          const prevUpdated = initialUpdatedById.get(record.id);
          const escalated =
            wasFiringBefore && prevSev !== undefined && severityRank[record.severity] < severityRank[prevSev];
          const recurred =
            wasFiringBefore &&
            !hasStart &&
            next.recurAfterMs !== undefined &&
            prevUpdated !== undefined &&
            now - prevUpdated >= next.recurAfterMs;
          if (
            record.state === 'firing' &&
            (!wasFiringBefore || escalated || recurred) &&
            (record.severity === 'critical' || record.severity === 'high')
          ) {
            newlyFiring.set(record.id, record);
          } else {
            newlyFiring.delete(record.id);
          }
        }
      }

      const sorted = sortAlerts([...map.values()].filter((item) => isAlive(item, now)));
      const saved = sorted.slice(0, maxStored);
      const evicted = sorted.slice(maxStored);
      const localDropped = evicted.length;
      const droppedOpen = evicted.filter((item) => item.state !== 'resolved').length;
      const savedById = new Map(saved.map((item) => [item.id, item]));
      const savedTombstones = [...tombstones.values()]
        .sort((a, b) => b.resolvedAt - a.resolvedAt)
        .slice(0, maxTombstones);

      const prevOverflow = readOverflow();
      const addedOverflow = droppedOpen + Math.max(0, upstreamTruncated);
      let nextOverflowCount = prevOverflow?.count ?? 0;
      if (addedOverflow > 0) {
        nextOverflowCount = Math.min(maxOverflowCount, Math.max(nextOverflowCount, addedOverflow));
        wall.storage.set('overflow', { count: nextOverflowCount, expiresAt: now + staleHours * hour });
      } else if (!prevOverflow) {
        wall.storage.delete('overflow');
      }

      wall.storage.set('alerts', saved);
      wall.storage.set('resolved', savedTombstones);
      syncSignals(saved, nextOverflowCount);

      if (announce) {
        for (const id of newlyFiring.keys()) {
          const finalItem = savedById.get(id);
          if (
            !finalItem ||
            finalItem.state !== 'firing' ||
            (finalItem.severity !== 'critical' && finalItem.severity !== 'high')
          ) {
            continue;
          }
          spotlightScreen.alert(finalItem, {
            id: `alert-${finalItem.id}-${finalItem.severity}`,
            seconds: 18,
            cooldown: '5m',
            priority: wakeOnCritical && finalItem.severity === 'critical' ? 'urgent' : 'normal',
          });
        }
      }
      return { saved, dropped: localDropped + Math.max(0, upstreamTruncated), suppressed };
    };

    wall.action('ingest', {
      name: 'Ingest alert webhook',
      summary:
        'Accepts Prometheus Alertmanager, Grafana Alerting, Splunk Enterprise, or generic JSON alerts.',
      input: z.object({
        alerts: z.array(alertmanagerEntry).optional().meta({ title: 'Alertmanager / Grafana alerts' }),
        truncatedAlerts: z.number().int().min(0).nullish().meta({ title: 'Truncated alerts' }),
        status: z.string().nullish().meta({ title: 'Status' }),
        receiver: z.string().nullish().meta({ title: 'Receiver / source' }),
        commonLabels: labelMap.meta({ title: 'Common labels' }),
        commonAnnotations: labelMap.meta({ title: 'Common annotations' }),
        sid: z.string().nullish().meta({ title: 'Splunk search ID' }),
        search_name: z.string().nullish().meta({ title: 'Splunk search name' }),
        app: z.string().nullish().meta({ title: 'Splunk app' }),
        id: z.string().nullish().meta({ title: 'Alert ID' }),
        title: z.string().nullish().meta({ title: 'Alert title' }),
        source: z.string().nullish().meta({ title: 'Source' }),
        service: z.string().nullish().meta({ title: 'Service' }),
        detail: z.string().nullish().meta({ title: 'Detail' }),
        severity: z.string().nullish().meta({ title: 'Severity' }),
        startsAt: z.string().nullish().meta({ title: 'Start timestamp' }),
      }),
      hook: {
        guide:
          'Point Alertmanager, Grafana Alerting, Splunk Enterprise webhooks (enable URL ?token= on the hook token for Splunk), or custom scripts here. Raw Splunk result rows and internal URLs are discarded. Undated retries arriving within 2 minutes of a resolve are deduplicated; include startsAt for rapid flapping.',
        example: {
          status: 'firing',
          alerts: [
            {
              status: 'firing',
              fingerprint: 'demo-fp-1',
              labels: { alertname: 'HighCPU', severity: 'critical', service: 'api' },
              annotations: { summary: 'CPU above 95% for 5m' },
            },
          ],
        },
      },
      run: (payload) => {
        const now = wall.now().getTime();
        const batch: {
          readonly id: string;
          readonly title: string;
          readonly source: string;
          readonly service: string;
          readonly detail: string;
          readonly severity: AlertSeverity;
          readonly state: AlertState;
          readonly startedAt: number | null;
          readonly recurAfterMs?: number;
        }[] = [];

        const topSource = textValue(payload.source);
        const topReceiver = textValue(payload.receiver);
        const topService = textValue(payload.service);
        const topSeverity = textValue(payload.severity);
        const topStatus = textValue(payload.status);
        const topSearchName = textValue(payload.search_name);
        const topSid = textValue(payload.sid);
        const topApp = textValue(payload.app);
        const topId = textValue(payload.id);
        const topTitle = textValue(payload.title);
        const topDetail = textValue(payload.detail);

        if (payload.alerts && payload.alerts.length > 0) {
          const fallbackSource = topSource || topReceiver || 'Alertmanager';
          for (const [index, entry] of payload.alerts.entries()) {
            const labels = { ...payload.commonLabels, ...entry.labels };
            const annotations = { ...payload.commonAnnotations, ...entry.annotations };
            const alertName = textValue(labels['alertname']) || textValue(annotations['summary']) || 'Alert';
            const service =
              topService ||
              textValue(labels['service']) ||
              textValue(labels['job']) ||
              textValue(labels['namespace']);
            const detail = textValue(annotations['summary']) || textValue(annotations['description']);
            const rawId = textValue(entry.fingerprint) || `${alertName}-${service || index}`;
            const id = slug(rawId) || `am-${now}-${index}`;
            const state = normalizeState(textValue(entry.status) || topStatus);
            const severity = normalizeSeverity(
              topSeverity || textValue(labels['severity']) || textValue(labels['priority']),
              'high',
            );
            batch.push({
              id,
              title: alertName,
              source: fallbackSource,
              service,
              detail: detail === alertName ? '' : detail,
              severity,
              state,
              startedAt: parseTimestamp(entry.startsAt),
            });
          }
        } else if (topSearchName !== '' || topSid !== '') {
          const title = topSearchName || 'Splunk alert';
          const scopedName =
            topSearchName !== '' ? (topApp !== '' ? `${topApp}-${topSearchName}` : topSearchName) : '';
          const id = slug(topId || scopedName || topSid || title) || `splunk-${now}`;
          batch.push({
            id,
            title,
            source: topSource || 'Splunk',
            service: topService || topApp,
            detail: topDetail || (topApp !== '' ? `App: ${topApp}` : 'Saved search fired'),
            severity: normalizeSeverity(topSeverity, 'high'),
            state: normalizeState(topStatus || 'firing'),
            startedAt: parseTimestamp(payload.startsAt),
            recurAfterMs: splunkRecurrenceMs,
          });
        } else if (topTitle !== '' || topId !== '') {
          const id = slug(topId || `${topSource || 'alert'}-${topTitle}`) || `alert-${now}`;
          batch.push({
            id,
            title: topTitle || id,
            source: topSource || 'Alert',
            service: topService,
            detail: topDetail,
            severity: normalizeSeverity(topSeverity, 'high'),
            state: normalizeState(topStatus || 'firing'),
            startedAt: parseTimestamp(payload.startsAt),
          });
        } else if ((payload.truncatedAlerts ?? 0) === 0) {
          throw new Error('Provide alerts[], search_name, or title/id in the payload.');
        }

        const { saved, dropped, suppressed } = upsertBatch(batch, payload.truncatedAlerts ?? 0);
        return {
          processed: batch.length,
          retained: saved.length,
          dropped,
          suppressed,
          active: saved.filter((item) => item.state !== 'resolved').length,
        };
      },
    });

    wall.action('fire', {
      name: 'Trigger an alert',
      summary: 'Fire or update a single alert from the dashboard, an automation, or a script.',
      input: z.object({
        id: field.text('Alert ID', { placeholder: 'db-latency', max: 80 }),
        title: field.text('Title', { placeholder: 'Database latency high', max: 140 }),
        severity: field.choice('Severity', severityLabels, { fallback: 'high' }),
        source: field.text('Source', { fallback: 'Alert', placeholder: 'Splunk', max: 32 }),
        service: field.text('Service', { placeholder: 'checkout', max: 40 }),
        detail: field.text('Detail', { placeholder: 'p99 above 800ms', max: 140 }),
      }),
      hook: {
        guide: 'Fire a single alert onto the wall.',
        example: {
          id: 'db-latency',
          title: 'Database latency high',
          severity: 'critical',
          service: 'checkout',
        },
      },
      run: ({ id, title, severity, source, service, detail }) => {
        const cleanTitle = title.trim();
        if (cleanTitle === '') throw new Error('Enter an alert title.');
        const now = wall.now().getTime();
        const cleanId = slug(id || `${service || source}-${cleanTitle}`) || `alert-${now}`;
        upsertBatch([
          {
            id: cleanId,
            title: cleanTitle,
            source: source.trim() || 'Alert',
            service: service.trim(),
            detail: detail.trim(),
            severity,
            state: 'firing',
            startedAt: now,
            forceFire: true,
          },
        ]);
        return { id: cleanId, state: 'firing' };
      },
    });

    wall.action('ack', {
      name: 'Acknowledge or resolve',
      input: z.object({
        id: field.text('Alert ID (empty applies to all)', { max: 80 }),
        state: field.choice(
          'Set state',
          { acked: 'Acknowledge', resolved: 'Resolve' },
          { fallback: 'acked' },
        ),
      }),
      hook: {
        guide: 'Acknowledge or resolve one open alert by id, or omit id to update all open alerts.',
        example: { id: 'db-latency', state: 'resolved' },
      },
      run: ({ id, state }) => {
        const now = wall.now().getTime();
        const needle = parseTargetId(id);
        const tombstones = new Map(readTombstones().map((entry) => [entry.id, entry]));
        let updatedCount = 0;
        const next = sortAlerts(
          readVisible().map((item) => {
            if (needle !== '' && item.id !== needle) return item;
            if (item.state === 'resolved') return item;
            if (item.state === state) return item;
            updatedCount += 1;
            if (state === 'resolved') {
              tombstones.set(item.id, { id: item.id, startedAt: item.startedAt, resolvedAt: now });
            }
            return {
              ...item,
              state,
              updatedAt: now,
              resolvedAt: state === 'resolved' ? now : null,
            };
          }),
        );
        const savedTombstones = [...tombstones.values()]
          .sort((a, b) => b.resolvedAt - a.resolvedAt)
          .slice(0, maxTombstones);
        wall.storage.set('alerts', next);
        wall.storage.set('resolved', savedTombstones);
        syncSignals(next);
        return { updated: updatedCount };
      },
    });

    wall.action('clear', {
      name: 'Clear alerts',
      input: z.object({
        id: field.text('Alert ID (empty clears all)', { max: 80 }),
        onlyResolved: field.toggle('Only clear resolved alerts', { fallback: false }),
      }),
      hook: {
        guide: 'Clear one alert by id, only resolved alerts, or all alerts.',
        example: { onlyResolved: true },
      },
      run: ({ id, onlyResolved }) => {
        const visible = readVisible();
        const needle = parseTargetId(id);
        const next =
          needle !== ''
            ? visible.filter((item) => item.id !== needle || (onlyResolved && item.state !== 'resolved'))
            : onlyResolved
              ? visible.filter((item) => item.state !== 'resolved')
              : [];
        if (needle !== '') {
          const removed = next.length < visible.length;
          if (removed || !onlyResolved) {
            const remainingTombstones = readTombstones().filter((entry) => entry.id !== needle);
            wall.storage.set('resolved', remainingTombstones);
          }
        } else if (!onlyResolved) {
          wall.storage.delete('resolved');
          wall.storage.delete('overflow');
        }
        wall.storage.set('alerts', next);
        syncSignals(next);
        return { cleared: visible.length - next.length, remaining: next.length };
      },
    });

    wall.job('prune', { every: '1m', whileOff: true }, () => {
      const visible = readVisible();
      const tombstones = readTombstones();
      const overflow = readOverflow();
      wall.storage.set('alerts', visible);
      wall.storage.set('resolved', tombstones);
      if (!overflow) wall.storage.delete('overflow');
      syncSignals(visible, overflow?.count ?? 0);
    });
  },
});
