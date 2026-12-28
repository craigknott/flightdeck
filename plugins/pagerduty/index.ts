import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  euHost,
  PagerDutyClient,
  type PagerDutyIncident,
  type PagerDutyOnCall,
  type PagerDutySnapshot,
  parseIdList,
  usHost,
} from './api.ts';
import { drawIncidents, drawOnCall, drawSpotlight, type OnCallBoard, type PagerDutyBoard } from './draw.ts';

const config = z.object({
  apiKey: field.secret('REST API key', {
    description: 'Create a read-only User or General Access REST API key in PagerDuty.',
  }),
  region: field.choice(
    'Service region',
    { us: 'US (api.pagerduty.com)', eu: 'EU (api.eu.pagerduty.com)' },
    { fallback: 'us' },
  ),
  urgencies: field.choice(
    'Urgencies',
    { all: 'High and low urgency', high: 'High urgency only' },
    { fallback: 'all' },
  ),
  serviceIds: field.text('Service IDs', {
    placeholder: 'PJWRTU4, PABC123',
    max: 200,
    description: 'Optional comma-separated PagerDuty service IDs.',
  }),
  teamIds: field.text('Team IDs', {
    placeholder: 'PTEAM01',
    max: 200,
    advanced: true,
    description: 'Optional comma-separated PagerDuty team IDs.',
  }),
  scheduleIds: field.text('On-call schedule IDs', {
    placeholder: 'PL6RP8K',
    max: 200,
    description: 'Optional comma-separated schedule IDs to show who is currently on call.',
  }),
  onlyWhenOpen: field.toggle('Hide incident board when all clear', { fallback: true }),
  announce: field.toggle('Interrupt the wall on new triggered incidents', { fallback: true }),
  wakeOnHigh: field.toggle('Wake an off wall on new high-urgency pages', { fallback: false, advanced: true }),
  maxCards: field.number('Spotlight cards to show', { fallback: 3, min: 1, max: 6, advanced: true }),
});

interface Kept<Value> {
  readonly value: Value;
  readonly read: number;
}

const minute = 60_000;
const freshMs = 15 * minute;
const sampleNow = '2026-12-25T18:00:00Z';

const sampleIncidents: readonly PagerDutyIncident[] = [
  {
    id: 'PT4KHLK',
    number: 1234,
    title: 'Checkout API 5xx spike across us-east-1',
    status: 'triggered',
    urgency: 'high',
    service: 'Checkout API',
    assignee: 'Alex Rivera',
    createdAt: '2026-12-25T17:52:00Z',
  },
  {
    id: 'PT4KHLL',
    number: 1231,
    title: 'Postgres replica lag above 30 seconds',
    status: 'acknowledged',
    urgency: 'high',
    service: 'Primary DB',
    assignee: 'Sam Chen',
    createdAt: '2026-12-25T17:15:00Z',
  },
  {
    id: 'PT4KHLM',
    number: 1228,
    title: 'TLS certificate renewal warning on edge proxy',
    status: 'triggered',
    urgency: 'low',
    service: 'Edge Gateway',
    assignee: 'Taylor Kim',
    createdAt: '2026-12-25T15:30:00Z',
  },
];

const longIncident: PagerDutyIncident = {
  id: 'PT99999',
  number: 98_421,
  title: 'Multi-region authentication token issuer returning HTTP 503 for mobile clients after key rotation',
  status: 'triggered',
  urgency: 'high',
  service: 'Identity Federation Service',
  assignee: 'Alexandria Featherstonehaugh',
  createdAt: '2026-12-24T12:00:00Z',
};

const sampleOnCalls: readonly PagerDutyOnCall[] = [
  {
    scheduleId: 'PL6RP8K',
    scheduleName: 'Primary',
    userName: 'Alex Rivera',
    level: 1,
    start: '2026-12-22T08:00:00Z',
    end: '2026-12-29T08:00:00Z',
  },
  {
    scheduleId: 'PL6RP8L',
    scheduleName: 'Secondary',
    userName: 'Sam Chen',
    level: 2,
    start: '2026-12-22T08:00:00Z',
    end: '2026-12-29T08:00:00Z',
  },
];

export default definePlugin({
  sdk: 1,
  id: 'pagerduty',
  name: 'PagerDuty',
  summary: 'Triggered and acknowledged incidents, high-urgency page alerts, and current on-call schedules.',
  icon: 'bell',
  category: 'tools',
  network: [usHost, euHost],
  pace: { [usHost]: '2s', [euHost]: '2s' },
  credits: [{ name: 'PagerDuty REST API v2', url: 'https://developer.pagerduty.com/api-reference/' }],
  config,
  setup: (wall) => {
    const {
      apiKey,
      region,
      urgencies,
      serviceIds,
      teamIds,
      scheduleIds,
      onlyWhenOpen,
      announce,
      wakeOnHigh,
      maxCards,
    } = wall.config;

    const services = parseIdList(serviceIds);
    const teams = parseIdList(teamIds);
    const schedules = parseIdList(scheduleIds);

    if (apiKey === '') wall.needs('Add your PagerDuty REST API key in the settings.');
    else if (services.invalid !== undefined)
      wall.needs(`"${services.invalid}" is not a valid PagerDuty service ID.`);
    else if (teams.invalid !== undefined) wall.needs(`"${teams.invalid}" is not a valid PagerDuty team ID.`);
    else if (schedules.invalid !== undefined)
      wall.needs(`"${schedules.invalid}" is not a valid PagerDuty schedule ID.`);

    const client = new PagerDutyClient(wall.fetch, region, apiKey);
    let kept: Kept<PagerDutySnapshot> | undefined;

    const current = (): PagerDutySnapshot | undefined =>
      kept !== undefined && wall.now().getTime() - kept.read < freshMs ? kept.value : undefined;

    wall.screen<PagerDutyBoard>('incidents', {
      name: 'Active incidents',
      summary: 'Open triggered and acknowledged PagerDuty incidents.',
      seconds: 12,
      samples: [
        {
          name: 'Active pages',
          now: sampleNow,
          data: { incidents: sampleIncidents, triggered: 2, total: 3, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'All clear',
          now: sampleNow,
          data: { incidents: [], triggered: 0, total: 0, truncated: false, page: 0, pages: 1 },
        },
      ],
      items: () => {
        const snap = current();
        if (!snap) return [];
        if (snap.incidents.length === 0) {
          return onlyWhenOpen
            ? []
            : [
                {
                  id: 'clear',
                  data: { incidents: [], triggered: 0, total: 0, truncated: false, page: 0, pages: 1 },
                },
              ];
        }
        const triggered = snap.incidents.filter((item) => item.status === 'triggered').length;
        const pages = Math.ceil(snap.incidents.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            incidents: snap.incidents.slice(page * 4, page * 4 + 4),
            triggered,
            total: snap.total ?? snap.incidents.length,
            truncated: snap.truncated,
            page,
            pages,
          },
        }));
      },
      render: drawIncidents,
    });

    const spotlightScreen = wall.screen<PagerDutyIncident>('spotlight', {
      name: 'Incident spotlight',
      still: true,
      summary: 'Detailed card for each open PagerDuty incident.',
      seconds: 12,
      samples: [
        { name: 'High urgency page', now: sampleNow, data: sampleIncidents[0]! },
        { name: 'Long title and service', now: sampleNow, data: longIncident },
      ],
      items: () =>
        (current()?.incidents ?? [])
          .slice(0, maxCards)
          .map((incident) => ({ id: incident.id, data: incident })),
      render: drawSpotlight,
    });

    wall.screen<OnCallBoard>('oncall', {
      name: 'On call now',
      still: true,
      summary: 'Responders currently on call for your configured schedules.',
      seconds: 10,
      samples: [
        {
          name: 'Primary and secondary',
          now: sampleNow,
          data: { entries: sampleOnCalls, truncated: false, page: 0, pages: 1 },
        },
        {
          name: 'Long names',
          now: sampleNow,
          data: {
            entries: [
              {
                scheduleId: 'S1',
                scheduleName: 'Global Platform Primary',
                userName: 'Alexandria Featherstonehaugh',
                level: 1,
                start: '2026-12-22T08:00:00Z',
                end: '2026-12-26T08:00:00Z',
              },
            ],
            truncated: false,
            page: 0,
            pages: 1,
          },
        },
      ],
      items: () => {
        const snap = current();
        const entries = snap?.onCalls ?? [];
        if (entries.length === 0) {
          return snap?.onCallsTruncated
            ? [{ id: 'oncall-partial', data: { entries: [], truncated: true, page: 0, pages: 1 } }]
            : [];
        }
        const pages = Math.ceil(entries.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `oncall-${page + 1}`,
          data: {
            entries: entries.slice(page * 4, page * 4 + 4),
            truncated: snap?.onCallsTruncated ?? false,
            page,
            pages,
          },
        }));
      },
      render: drawOnCall,
    });

    const triggeredSignal = wall.signal('triggered', { name: 'Triggered incidents', type: 'number' });
    const acknowledgedSignal = wall.signal('acknowledged', {
      name: 'Acknowledged incidents',
      type: 'number',
    });
    const openSignal = wall.signal('open', { name: 'Open incidents', type: 'number' });
    const highUrgencySignal = wall.signal('has-high-urgency', {
      name: 'Has an open high-urgency incident',
      type: 'boolean',
    });
    const onCallSignal = wall.signal('on-call', { name: 'Primary responder on call', type: 'text' });

    const publish = () => {
      const snap = current();
      if (!snap) {
        triggeredSignal.set(undefined);
        acknowledgedSignal.set(undefined);
        openSignal.set(undefined);
        highUrgencySignal.set(undefined);
        onCallSignal.set(undefined);
        return;
      }
      if (snap.truncated) {
        triggeredSignal.set(undefined);
        acknowledgedSignal.set(undefined);
        openSignal.set(snap.total ?? undefined);
      } else {
        triggeredSignal.set(snap.incidents.filter((item) => item.status === 'triggered').length);
        acknowledgedSignal.set(snap.incidents.filter((item) => item.status === 'acknowledged').length);
        openSignal.set(snap.incidents.length);
      }
      const hasHigh = snap.incidents.some((item) => item.urgency === 'high');
      highUrgencySignal.set(snap.truncated && !hasHigh ? undefined : hasHigh);
      onCallSignal.set(snap.onCalls[0]?.userName);
    };

    wall.job('sync', { every: '2m', whileOff: wakeOnHigh }, async () => {
      const before = kept?.value;
      const beforeRead = kept?.read ?? 0;
      const result = await client.incidents({
        urgencies,
        serviceIds: services.ids,
        teamIds: teams.ids,
      });
      let onCalls: readonly PagerDutyOnCall[] = [];
      let onCallsTruncated = false;
      if (schedules.ids.length > 0) {
        try {
          const onCallResult = await client.onCalls(schedules.ids);
          onCalls = onCallResult.onCalls;
          onCallsTruncated = onCallResult.truncated;
        } catch (cause) {
          wall.log.warn(`On-call lookup failed: ${cause instanceof Error ? cause.message : 'error'}`);
        }
      }
      kept = {
        value: {
          incidents: result.incidents,
          total: result.total,
          truncated: result.truncated,
          onCalls,
          onCallsTruncated,
        },
        read: wall.now().getTime(),
      };
      publish();

      if (!announce || !before) return;
      const beforeAllIds = new Set(before.incidents.map(({ id }) => id));
      const seenTriggered = new Set(
        before.incidents.filter((item) => item.status === 'triggered').map(({ id }) => id),
      );
      for (const incident of result.incidents) {
        if (incident.status !== 'triggered' || seenTriggered.has(incident.id)) continue;
        if (before.truncated && !beforeAllIds.has(incident.id)) {
          const createdMs = Date.parse(incident.createdAt);
          if (!Number.isFinite(createdMs) || createdMs < beforeRead - 5 * minute) continue;
        }
        spotlightScreen.alert(incident, {
          id: `pd-trig-${incident.id}`,
          seconds: 18,
          cooldown: '30m',
          priority: wakeOnHigh && incident.urgency === 'high' ? 'urgent' : 'normal',
        });
      }
    });

    wall.job('watch', { every: '2m', whileOff: true }, publish);
  },
});
