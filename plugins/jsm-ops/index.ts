import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  atlassianHost,
  isSafeIdentifier,
  JsmOpsClient,
  type OpsAlert,
  type OpsOnCall,
  type OpsSnapshot,
  opsgenieEuHost,
  opsgenieUsHost,
  priorityRank,
} from './api.ts';
import { drawBoard, drawOnCall, drawSpotlight, type OpsBoard } from './draw.ts';

const config = z.object({
  platform: field.choice(
    'Platform',
    {
      jsm: 'Jira Service Management Operations',
      'opsgenie-us': 'Opsgenie (US)',
      'opsgenie-eu': 'Opsgenie (EU)',
    },
    { fallback: 'jsm' },
  ),
  cloudId: field.text('Atlassian Cloud ID', {
    placeholder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
    max: 80,
    showWhen: { platform: 'jsm' },
    description: 'Find your Cloud ID at https://<your-site>.atlassian.net/_edge/tenant_info.',
  }),
  email: field.text('Account email', {
    placeholder: 'alex@acme.com',
    max: 200,
    showWhen: { platform: 'jsm' },
    description: 'Your Atlassian account email paired with the API token.',
  }),
  apiKey: field.secret('API token or GenieKey', {
    description: 'Atlassian API token for JSM Operations, or an Opsgenie API key (GenieKey).',
  }),
  query: field.text('Alert query', {
    fallback: 'status: open',
    max: 300,
    description: 'Search filter, such as "status: open" or "status: open AND priority: P1".',
  }),
  minPriority: field.choice(
    'Minimum priority',
    { P5: 'All (P1-P5)', P3: 'P1 to P3', P2: 'P1 and P2 only', P1: 'P1 only' },
    { fallback: 'P5' },
  ),
  scheduleId: field.text('On-call schedule ID', {
    placeholder: 'schedule-uuid',
    max: 120,
    description:
      'Optional schedule ID to also show who is currently on call (JSM returns account IDs when names are omitted).',
  }),
  onlyWhenOpen: field.toggle('Hide alert board when all clear', { fallback: true }),
  announce: field.toggle('Interrupt the wall on new P1 or P2 alerts', { fallback: true }),
  wakeOnP1: field.toggle('Wake an off wall on new P1 alerts', { fallback: false, advanced: true }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const freshMs = 15 * minute;
const sampleNow = '2026-12-25T18:00:00Z';

const sampleAlerts: readonly OpsAlert[] = [
  {
    id: 'a-1',
    tinyId: '412',
    message: 'Payment gateway error rate above 5%',
    status: 'open',
    priority: 'P1',
    acknowledged: false,
    count: 4,
    source: 'Datadog',
    tags: ['prod', 'payments'],
    createdAt: '2026-12-25T17:53:00Z',
  },
  {
    id: 'a-2',
    tinyId: '409',
    message: 'Redis cluster memory above 88% on shard-02',
    status: 'open',
    priority: 'P2',
    acknowledged: true,
    count: 1,
    source: 'CloudWatch',
    tags: ['cache'],
    createdAt: '2026-12-25T17:12:00Z',
  },
  {
    id: 'a-3',
    tinyId: '401',
    message: 'Nightly warehouse export delayed 20 min',
    status: 'open',
    priority: 'P3',
    acknowledged: false,
    count: 2,
    source: 'Airflow',
    tags: ['data'],
    createdAt: '2026-12-25T15:00:00Z',
  },
];

const longAlert: OpsAlert = {
  id: 'a-9',
  tinyId: '18492',
  message: 'Regional Kubernetes ingress controller failing health probes across availability zones A and B',
  status: 'open',
  priority: 'P1',
  acknowledged: false,
  count: 19,
  source: 'Prometheus Alertmanager',
  tags: ['production', 'ingress-core'],
  createdAt: '2026-12-24T11:30:00Z',
};

const sampleOnCall: OpsOnCall = {
  scheduleName: 'Platform Primary',
  participants: ['Alex Rivera', 'Sam Chen'],
};

export default definePlugin({
  sdk: 1,
  id: 'jsm-ops',
  name: 'JSM Ops & Opsgenie',
  summary: 'Open P1-P5 alerts, on-call schedules, and incident interrupts from JSM Operations or Opsgenie.',
  icon: 'alert',
  category: 'tools',
  network: [atlassianHost, opsgenieUsHost, opsgenieEuHost],
  pace: { [atlassianHost]: '2s', [opsgenieUsHost]: '2s', [opsgenieEuHost]: '2s' },
  credits: [
    {
      name: 'Atlassian JSM Operations API',
      url: 'https://developer.atlassian.com/cloud/jira/service-desk-ops/rest/v2/',
    },
    { name: 'Opsgenie REST API', url: 'https://docs.opsgenie.com/docs/alert-api' },
  ],
  config,
  setup: (wall) => {
    const {
      platform,
      cloudId,
      email,
      apiKey,
      query,
      minPriority,
      scheduleId,
      onlyWhenOpen,
      announce,
      wakeOnP1,
      maxCards,
    } = wall.config;

    if (apiKey === '') {
      wall.needs('Add your JSM Operations API token or Opsgenie GenieKey in the settings.');
    } else if (platform === 'jsm' && (cloudId.trim() === '' || email.trim() === '')) {
      wall.needs('Enter both your Atlassian Cloud ID and account email for JSM Operations.');
    } else if (platform === 'jsm' && !isSafeIdentifier(cloudId)) {
      wall.needs('Atlassian Cloud ID should contain only letters, digits, and dashes.');
    } else if (scheduleId.trim() !== '' && !isSafeIdentifier(scheduleId)) {
      wall.needs('Schedule ID contains unsupported characters.');
    }

    const label = platform === 'jsm' ? 'JSM OPS' : 'OPSGENIE';
    const client = new JsmOpsClient(wall.fetch, { platform, cloudId, email, apiKey });
    let kept: Kept<OpsSnapshot> | undefined;

    const current = (): OpsSnapshot | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<OpsBoard>('board', {
      name: 'Open alerts',
      summary: 'Active P1-P5 alerts from JSM Operations or Opsgenie.',
      seconds: 12,
      samples: [
        {
          name: 'Open queue',
          now: sampleNow,
          data: {
            label: 'JSM OPS',
            alerts: sampleAlerts,
            unacked: 2,
            total: 3,
            truncated: false,
            page: 0,
            pages: 1,
          },
        },
        {
          name: 'All clear',
          now: sampleNow,
          data: { label: 'OPSGENIE', alerts: [], unacked: 0, total: 0, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'Partial scan',
          now: sampleNow,
          data: { label: 'JSM OPS', alerts: [], unacked: 0, total: 0, truncated: true, page: 0, pages: 1 },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap) return [];
        if (snap.alerts.length === 0) {
          if (snap.truncated) {
            return [
              {
                id: 'partial',
                data: { label, alerts: [], unacked: 0, total: 0, truncated: true, page: 0, pages: 1 },
              },
            ];
          }
          return onlyWhenOpen
            ? []
            : [
                {
                  id: 'clear',
                  data: { label, alerts: [], unacked: 0, total: 0, truncated: false, page: 0, pages: 1 },
                },
              ];
        }
        const unacked = snap.alerts.filter((alert) => !alert.acknowledged).length;
        const pages = Math.ceil(snap.alerts.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            label,
            alerts: snap.alerts.slice(page * 4, page * 4 + 4),
            unacked,
            total: snap.alerts.length,
            truncated: snap.truncated,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const spotlightScreen = wall.screen<OpsAlert>('spotlight', {
      name: 'Alert spotlight',
      still: true,
      summary: 'Detailed card for top open alerts.',
      seconds: 12,
      samples: [
        { name: 'P1 unacknowledged', now: sampleNow, data: sampleAlerts[0]! },
        { name: 'Long message and count', now: sampleNow, data: longAlert },
      ],
      items: () =>
        (current()?.alerts ?? []).slice(0, maxCards).map((alert) => ({ id: alert.id, data: alert })),
      render: drawSpotlight,
    });

    wall.screen<OpsOnCall>('oncall', {
      name: 'On call now',
      still: true,
      summary: 'Current on-call responders for the configured schedule.',
      seconds: 10,
      samples: [
        { name: 'Two responders', now: sampleNow, data: sampleOnCall },
        {
          name: 'Long schedule name',
          now: sampleNow,
          data: {
            scheduleName: 'Global Reliability Rotation',
            participants: ['Alexandria Featherstonehaugh'],
          },
        },
      ],
      items: () => {
        const onCall = current()?.onCall;
        return onCall ? [{ id: 'oncall', data: onCall }] : [];
      },
      render: drawOnCall,
    });

    const openSignal = wall.signal('open', { name: 'Open alerts', type: 'number' });
    const unackedSignal = wall.signal('unacknowledged', { name: 'Unacknowledged alerts', type: 'number' });
    const p1Signal = wall.signal('p1-count', { name: 'Open P1 alerts', type: 'number' });
    const onCallSignal = wall.signal('on-call', { name: 'Primary responder on call', type: 'text' });

    const publish = () => {
      const snap = current();
      if (!snap) {
        openSignal.set(undefined);
        unackedSignal.set(undefined);
        p1Signal.set(undefined);
        onCallSignal.set(undefined);
        return;
      }
      if (snap.truncated) {
        openSignal.set(undefined);
        unackedSignal.set(undefined);
        p1Signal.set(undefined);
      } else {
        openSignal.set(snap.alerts.length);
        unackedSignal.set(snap.alerts.filter((alert) => !alert.acknowledged).length);
        p1Signal.set(snap.alerts.filter((alert) => alert.priority === 'P1').length);
      }
      onCallSignal.set(snap.onCall?.participants[0]);
    };

    wall.job('sync', { every: '2m', whileOff: wakeOnP1 }, async () => {
      const before = kept?.value;
      const beforeRead = kept?.read ?? 0;
      const result = await client.alerts(query, minPriority);
      let onCall: OpsOnCall | undefined;
      if (scheduleId.trim() !== '') {
        try {
          onCall = await client.onCall(scheduleId);
        } catch (cause) {
          wall.log.warn(`On-call lookup failed: ${cause instanceof Error ? cause.message : 'error'}`);
        }
      }
      kept = {
        value: { alerts: result.alerts, truncated: result.truncated, onCall },
        read: wall.now().getTime(),
      };
      publish();

      if (!announce || !before) return;
      const beforeById = new Map(before.alerts.map((item) => [item.id, item]));
      for (const alert of result.alerts) {
        if (alert.status !== 'open' || alert.acknowledged) continue;
        if (alert.priority !== 'P1' && alert.priority !== 'P2') continue;
        const prev = beforeById.get(alert.id);
        const escalated = prev !== undefined && priorityRank[alert.priority] < priorityRank[prev.priority];
        if (!prev && before.truncated) {
          const createdMs = Date.parse(alert.createdAt);
          if (!Number.isFinite(createdMs) || createdMs < beforeRead - 5 * minute) continue;
        }
        if (!prev || escalated) {
          spotlightScreen.alert(alert, {
            id: `jsm-ops-${alert.id}-${alert.priority}`,
            seconds: 18,
            cooldown: '30m',
            priority: wakeOnP1 && alert.priority === 'P1' ? 'urgent' : 'normal',
          });
        }
      }
    });

    wall.job('watch', { every: '2m', whileOff: true }, publish);
  },
});
