import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  severityRank,
  SignalFxClient,
  type SignalFxIncident,
  type SignalFxResult,
  signalfxRealms,
} from './api.ts';
import { drawBoard, drawIncident, type SignalFxBoard } from './draw.ts';

const realmLabels = {
  us0: 'us0 (api.us0.signalfx.com)',
  us1: 'us1 (api.us1.signalfx.com)',
  us2: 'us2 (api.us2.signalfx.com)',
  eu0: 'eu0 (api.eu0.signalfx.com)',
  eu1: 'eu1 (api.eu1.signalfx.com)',
  eu2: 'eu2 (api.eu2.signalfx.com)',
  jp0: 'jp0 (api.jp0.signalfx.com)',
  au0: 'au0 (api.au0.signalfx.com)',
  sg0: 'sg0 (api.sg0.signalfx.com)',
} as const;

const severityLabels = {
  Info: 'All severities (Critical to Info)',
  Warning: 'Warning and above',
  Minor: 'Minor and above',
  Major: 'Major and Critical',
  Critical: 'Critical only',
} as const;

const config = z.object({
  realm: field.choice('Realm', realmLabels, { fallback: 'us1' }),
  token: field.secret('Access token (X-SF-TOKEN)', {
    description: 'Splunk Observability Cloud organization or user API token.',
  }),
  minSeverity: field.choice('Minimum severity', severityLabels, { fallback: 'Warning' }),
  filter: field.text('Detector name filter', {
    placeholder: 'checkout, api',
    max: 160,
    description: 'Optional comma-separated keywords matched against detector names or labels.',
  }),
  onlyWhenActive: field.toggle('Hide board when no active incidents', { fallback: true }),
  announce: field.toggle('Interrupt the wall on new Critical or Major incidents', { fallback: true }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const pace = Object.fromEntries(signalfxRealms.map((realm) => [`api.${realm}.signalfx.com`, '2s' as const]));
const minute = 60_000;
const freshMs = 15 * minute;
const sampleNow = '2026-12-25T18:00:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleIncidents: readonly SignalFxIncident[] = [
  {
    id: 'Et6d4doAIAg',
    detectorName: 'Checkout API error budget burn',
    detectLabel: '5xx_rate_gt_2pct',
    severity: 'Critical',
    timestamp: ms('2026-12-25T17:51:00Z'),
  },
  {
    id: 'Et6d4doAIAh',
    detectorName: 'JVM heap saturation on billing-svc',
    detectLabel: 'heap_gt_85pct',
    severity: 'Major',
    timestamp: ms('2026-12-25T17:20:00Z'),
  },
  {
    id: 'Et6d4doAIAi',
    detectorName: 'Synthetic login check latency elevated',
    detectLabel: 'p95_gt_1500ms',
    severity: 'Warning',
    timestamp: ms('2026-12-25T16:10:00Z'),
  },
];

const longIncident: SignalFxIncident = {
  id: 'Et999999999',
  detectorName: 'Kubernetes node memory pressure across production worker pool in us-east-1',
  detectLabel: 'node_memory_available_below_10pct',
  severity: 'Critical',
  timestamp: ms('2026-12-24T14:00:00Z'),
};

export default definePlugin({
  sdk: 1,
  id: 'signalfx',
  name: 'Splunk Observability',
  summary:
    'Active Splunk Observability Cloud (SignalFx) detector incidents, severities, and critical alerts.',
  icon: 'bolt',
  category: 'tools',
  network: ['*.signalfx.com'],
  pace,
  credits: [
    {
      name: 'Splunk Observability Cloud API',
      url: 'https://dev.splunk.com/observability/reference/api/incidents/latest',
    },
  ],
  config,
  setup: (wall) => {
    const { realm, token, minSeverity, filter, onlyWhenActive, announce, maxCards } = wall.config;
    if (token === '') wall.needs('Add your Splunk Observability access token (X-SF-TOKEN) in the settings.');

    const client = new SignalFxClient(wall.fetch, realm, token);
    let kept: Kept<SignalFxResult> | undefined;

    const current = (): SignalFxResult | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<SignalFxBoard>('board', {
      name: 'Active incidents',
      summary: 'Active detector incidents from Splunk Observability Cloud.',
      seconds: 12,
      samples: [
        {
          name: 'Active incidents',
          now: sampleNow,
          data: { incidents: sampleIncidents, total: 3, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'All quiet',
          now: sampleNow,
          data: { incidents: [], total: 0, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'Partial scan',
          now: sampleNow,
          data: { incidents: [], total: 0, truncated: true, page: 0, pages: 1 },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap) return [];
        if (snap.incidents.length === 0) {
          if (snap.truncated) {
            return [{ id: 'partial', data: { incidents: [], total: 0, truncated: true, page: 0, pages: 1 } }];
          }
          return onlyWhenActive
            ? []
            : [{ id: 'clear', data: { incidents: [], total: 0, truncated: false, page: 0, pages: 1 } }];
        }
        const pages = Math.ceil(snap.incidents.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            incidents: snap.incidents.slice(page * 4, page * 4 + 4),
            total: snap.incidents.length,
            truncated: snap.truncated,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const incidentScreen = wall.screen<SignalFxIncident>('incident', {
      name: 'Incident detail',
      still: true,
      summary: 'Spotlight card for each top active detector incident.',
      seconds: 10,
      samples: [
        { name: 'Critical detector', now: sampleNow, data: sampleIncidents[0]! },
        { name: 'Long detector name', now: sampleNow, data: longIncident },
      ],
      items: () =>
        (current()?.incidents ?? [])
          .slice(0, maxCards)
          .map((incident) => ({ id: incident.id, data: incident })),
      render: drawIncident,
    });

    const activeSignal = wall.signal('active', {
      name: 'Active Splunk Observability incidents',
      type: 'number',
    });
    const criticalSignal = wall.signal('critical', { name: 'Critical incidents', type: 'number' });
    const majorSignal = wall.signal('major', { name: 'Major incidents', type: 'number' });
    const worstSignal = wall.signal('worst-severity', {
      name: 'Worst active severity',
      type: 'text',
      choices: ['none', 'Info', 'Warning', 'Minor', 'Major', 'Critical'],
    });

    const publish = () => {
      const snap = current();
      if (!snap) {
        activeSignal.set(undefined);
        criticalSignal.set(undefined);
        majorSignal.set(undefined);
        worstSignal.set(undefined);
        return;
      }
      if (snap.truncated) {
        activeSignal.set(undefined);
        criticalSignal.set(undefined);
        majorSignal.set(undefined);
      } else {
        activeSignal.set(snap.incidents.length);
        criticalSignal.set(snap.incidents.filter((item) => item.severity === 'Critical').length);
        majorSignal.set(snap.incidents.filter((item) => item.severity === 'Major').length);
      }
      const worst = snap.incidents[0]?.severity;
      if (worst === 'Critical') {
        worstSignal.set('Critical');
      } else if (snap.truncated) {
        worstSignal.set(undefined);
      } else {
        worstSignal.set(worst ?? 'none');
      }
    };

    wall.job('sync', { every: '2m' }, async () => {
      const before = kept?.value;
      const beforeRead = kept?.read ?? 0;
      const next = await client.incidents({ minSeverity, filter });
      kept = { value: next, read: wall.now().getTime() };
      publish();

      if (!announce || !before) return;
      const beforeById = new Map(before.incidents.map((item) => [item.id, item]));
      for (const incident of next.incidents) {
        if (severityRank[incident.severity] > severityRank.Major) continue;
        const prev = beforeById.get(incident.id);
        const escalated = prev !== undefined && severityRank[incident.severity] < severityRank[prev.severity];
        if (!prev && before.truncated) {
          if (incident.timestamp === null || incident.timestamp < beforeRead - 5 * minute) continue;
        }
        if (!prev || escalated) {
          incidentScreen.alert(incident, {
            id: `sfx-${incident.id}-${incident.severity}`,
            seconds: 16,
            cooldown: '30m',
          });
        }
      }
    });

    wall.job('watch', { every: '2m', whileOff: true }, publish);
  },
});
