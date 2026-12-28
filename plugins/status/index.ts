import { definePlugin, field, z } from '@flightdeck/sdk';
import {
  checkService,
  type Indicator,
  isConfirmedDegraded,
  isValidServiceUrl,
  type ServiceState,
  type ServiceTarget,
  severityRank,
  unknownState,
} from './api.ts';
import { drawBoard, drawIncident, type StatusBoard } from './draw.ts';

const serviceItem = z.object({
  name: field.text('Service name', { placeholder: 'GitHub', max: 24 }),
  kind: field.choice(
    'Check type',
    {
      statuspage: 'Statuspage JSON (/api/v2/summary.json)',
      http: 'HTTP health URL',
    },
    { fallback: 'statuspage' },
  ),
  url: field.text('URL', {
    placeholder: 'https://www.githubstatus.com',
    max: 300,
    description: 'Status page root URL, /api/v2/summary.json feed, or an HTTP/HTTPS health endpoint.',
  }),
});

const defaults: z.input<typeof serviceItem>[] = [
  { name: 'GitHub', kind: 'statuspage', url: 'https://www.githubstatus.com' },
  { name: 'Claude', kind: 'statuspage', url: 'https://status.claude.com' },
  { name: 'OpenAI', kind: 'statuspage', url: 'https://status.openai.com' },
  { name: 'Cloudflare', kind: 'statuspage', url: 'https://www.cloudflarestatus.com' },
];

const config = z.object({
  services: field.list('Services', serviceItem, {
    itemName: 'Service',
    max: 12,
    fallback: defaults,
    description:
      'Monitors Statuspage.io and incident.io public status pages out of the box, plus any custom HTTP/HTTPS or LAN health URL.',
  }),
  onlyWhenDegraded: field.toggle('Only show the status board when something is degraded', {
    fallback: false,
  }),
  announce: field.toggle('Interrupt the wall when a service degrades or goes down', { fallback: true }),
  minutes: field.number('Check every', { fallback: 3, min: 1, max: 60, unit: 'min', advanced: true }),
});

const minute = 60_000;
const sampleNow = '2026-12-25T18:00:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleServices: readonly ServiceState[] = [
  {
    id: 'github',
    name: 'GitHub',
    kind: 'statuspage',
    indicator: 'none',
    summary: 'All Systems Operational',
    incidentTitle: '',
    incidentPhase: '',
    incidentSince: '',
    affectedCount: 0,
    affectedSample: '',
    checkedAt: ms(sampleNow),
  },
  {
    id: 'claude',
    name: 'Claude',
    kind: 'statuspage',
    indicator: 'minor',
    summary: 'Elevated API error rates',
    incidentTitle: 'Elevated error rates on Claude Messages API',
    incidentPhase: 'investigating',
    incidentSince: '2026-12-25T17:42:00Z',
    affectedCount: 2,
    affectedSample: 'Claude API',
    checkedAt: ms(sampleNow),
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'statuspage',
    indicator: 'none',
    summary: 'All Systems Operational',
    incidentTitle: '',
    incidentPhase: '',
    incidentSince: '',
    affectedCount: 0,
    affectedSample: '',
    checkedAt: ms(sampleNow),
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    kind: 'statuspage',
    indicator: 'major',
    summary: 'Partial network outage',
    incidentTitle: 'Packet loss across North American edge PoPs',
    incidentPhase: 'identified',
    incidentSince: '2026-12-25T17:15:00Z',
    affectedCount: 5,
    affectedSample: 'Edge Network',
    checkedAt: ms(sampleNow),
  },
];

const criticalService: ServiceState = {
  id: 'prod-api',
  name: 'Production Gateway Cluster',
  kind: 'http',
  indicator: 'critical',
  summary: 'HTTP 503',
  incidentTitle: 'Endpoint returned HTTP 503 during regional health probe',
  incidentPhase: 'down',
  incidentSince: '2026-12-25T17:54:00Z',
  affectedCount: 1,
  affectedSample: 'api.internal.example.com',
  checkedAt: ms(sampleNow),
};

function slug(raw: string, index: number): string {
  const clean = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return clean || `service-${index + 1}`;
}

function uniqueId(used: Set<string>, base: string): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  const candidate = `${base}-${suffix}`;
  used.add(candidate);
  return candidate;
}

function worstOf(states: readonly ServiceState[]): Indicator {
  let worst: Indicator = 'none';
  for (const state of states) {
    if (severityRank[state.indicator] > severityRank[worst]) worst = state.indicator;
  }
  return worst;
}

export default definePlugin({
  sdk: 1,
  id: 'status',
  name: 'Service Status',
  summary: 'Health of developer and AI status pages plus custom uptime checks, with outage alerts.',
  icon: 'globe',
  category: 'tools',
  network: ['*', 'home'],
  credits: [
    { name: 'GitHub Status', url: 'https://www.githubstatus.com' },
    { name: 'Claude Status', url: 'https://status.claude.com' },
    { name: 'OpenAI Status', url: 'https://status.openai.com' },
    { name: 'Cloudflare Status', url: 'https://www.cloudflarestatus.com' },
  ],
  config,
  setup: (wall) => {
    const { services, onlyWhenDegraded, announce, minutes } = wall.config;
    const used = new Set<string>();
    const targets: ServiceTarget[] = [];
    let problem: string | undefined;

    services.forEach((entry, index) => {
      if (entry.url.trim() === '') {
        problem ??= `Enter a URL for "${entry.name || `Service ${index + 1}`}".`;
        return;
      }
      if (!isValidServiceUrl(entry.url)) {
        problem ??= `The URL for "${entry.name || `Service ${index + 1}`}" must start with https:// or http://.`;
        return;
      }
      const base = slug(entry.name || new URL(entry.url.trim()).hostname, index);
      const id = uniqueId(used, base);
      targets.push({
        id,
        name: entry.name.trim() || new URL(entry.url.trim()).hostname,
        kind: entry.kind,
        url: entry.url.trim(),
      });
    });

    if (services.length === 0) wall.needs('Add at least one service in the settings.');
    else if (problem !== undefined) wall.needs(problem);

    const results = new Map<string, ServiceState>();
    const lastConfirmedRank = new Map<string, number>();
    const lifetime = Math.max(15, minutes * 4) * minute;
    let checkedOnce = false;

    const currentStates = (): ServiceState[] => {
      if (!checkedOnce) return [];
      const now = wall.now().getTime();
      const states: ServiceState[] = [];
      for (const target of targets) {
        const entry = results.get(target.id);
        if (entry !== undefined && (entry.indicator === 'unknown' || now - entry.checkedAt < lifetime)) {
          states.push(entry);
        } else {
          states.push(unknownState(target, 'No recent check', now));
        }
      }
      return states;
    };

    wall.screen<StatusBoard>('board', {
      name: 'Service status',
      summary: 'Operational status of monitored services.',
      seconds: 12,
      samples: [
        {
          name: 'All operational',
          now: sampleNow,
          data: {
            services: sampleServices.map((s) => ({ ...s, indicator: 'none', affectedCount: 0 })),
            degraded: 0,
            unknown: 0,
            worst: 'none',
            page: 0,
            pages: 1,
          },
        },
        {
          name: 'Mixed incidents',
          now: sampleNow,
          data: {
            services: sampleServices,
            degraded: 2,
            unknown: 0,
            worst: 'major',
            page: 0,
            pages: 1,
          },
        },
      ],
      items: () => {
        const states = currentStates();
        if (states.length === 0) return [];
        const degraded = states.filter(({ indicator }) => isConfirmedDegraded(indicator)).length;
        const unknown = states.filter(({ indicator }) => indicator === 'unknown').length;
        if (onlyWhenDegraded && degraded === 0 && unknown === 0) return [];
        const worst = worstOf(states);
        const sorted = [...states].sort((a, b) => severityRank[b.indicator] - severityRank[a.indicator]);
        const pages = Math.ceil(sorted.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `board-${page + 1}`,
          data: {
            services: sorted.slice(page * 4, page * 4 + 4),
            degraded,
            unknown,
            worst,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const incidentScreen = wall.screen<ServiceState>('incident', {
      name: 'Active incident',
      still: true,
      summary: 'Detailed card for any degraded or down service.',
      seconds: 12,
      samples: [
        { name: 'API degraded', now: sampleNow, data: sampleServices[1]! },
        { name: 'Critical HTTP failure', now: sampleNow, data: criticalService },
      ],
      items: () =>
        currentStates()
          .filter(({ indicator }) => isConfirmedDegraded(indicator))
          .sort((a, b) => severityRank[b.indicator] - severityRank[a.indicator])
          .map((state) => ({ id: state.id, data: state })),
      render: drawIncident,
    });

    const allOperational = wall.signal('all-operational', {
      name: 'All monitored services operational',
      type: 'boolean',
    });
    const degradedCount = wall.signal('degraded-count', {
      name: 'Degraded or down services',
      type: 'number',
    });
    const worstStatus = wall.signal('worst-status', {
      name: 'Worst service status',
      type: 'text',
      choices: ['none', 'maintenance', 'minor', 'major', 'critical'],
    });

    const publish = () => {
      const states = currentStates();
      if (states.length === 0) {
        allOperational.set(undefined);
        degradedCount.set(undefined);
        worstStatus.set(undefined);
        return;
      }
      const degraded = states.filter(({ indicator }) => isConfirmedDegraded(indicator)).length;
      const unknown = states.filter(({ indicator }) => indicator === 'unknown').length;
      if (degraded > 0) {
        allOperational.set(false);
        degradedCount.set(degraded);
        const confirmed = states.filter(({ indicator }) => indicator !== 'unknown');
        const worstConfirmed = worstOf(confirmed);
        worstStatus.set(worstConfirmed === 'unknown' ? undefined : worstConfirmed);
      } else if (unknown > 0) {
        allOperational.set(undefined);
        degradedCount.set(undefined);
        worstStatus.set(undefined);
      } else {
        allOperational.set(true);
        degradedCount.set(0);
        worstStatus.set('none');
      }
    };

    wall.job('check', { every: `${minutes}m`, whileOff: true, timeout: '30s' }, async (signal) => {
      const now = wall.now().getTime();
      checkedOnce = true;
      let successes = 0;
      let lastError: unknown;
      let aborted: Error | undefined;
      await Promise.all(
        targets.map(async (target) => {
          const previous = results.get(target.id);
          try {
            const next = await checkService(wall.fetch, target, now, { signal, previous });
            results.set(target.id, next);
            successes += 1;
            const previousRank =
              previous && previous.indicator !== 'unknown'
                ? severityRank[previous.indicator]
                : lastConfirmedRank.get(target.id);
            if (next.indicator !== 'unknown') {
              lastConfirmedRank.set(target.id, severityRank[next.indicator]);
            }
            const worsened =
              previousRank !== undefined &&
              isConfirmedDegraded(next.indicator) &&
              severityRank[next.indicator] >= severityRank.minor &&
              severityRank[next.indicator] > previousRank;
            if (announce && worsened) {
              incidentScreen.alert(next, {
                id: `status-${next.id}-${next.indicator}`,
                seconds: 16,
                cooldown: '30m',
              });
            }
          } catch (cause) {
            if (signal.aborted) {
              aborted ??= cause instanceof Error ? cause : new Error('Status check aborted', { cause });
              return;
            }
            lastError = cause;
            const message = cause instanceof Error ? cause.message : 'check failed';
            if (previous === undefined || now - previous.checkedAt >= lifetime) {
              results.set(target.id, unknownState(target, message, now));
            }
            wall.log.warn(`${target.name}: ${message}`);
          }
        }),
      );
      publish();
      if (aborted !== undefined) throw aborted;
      if (successes === 0 && lastError !== undefined) {
        throw new Error(
          `None of the configured status pages answered: ${lastError instanceof Error ? lastError.message : 'network error'}`,
          { cause: lastError },
        );
      }
    });

    wall.job('watch', { every: '2m', whileOff: true }, publish);
  },
});
