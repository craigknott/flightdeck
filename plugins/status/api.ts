import { type Fetcher, z } from '@flightdeck/sdk';

export type Indicator = 'none' | 'maintenance' | 'minor' | 'major' | 'critical' | 'unknown';

export interface ServiceState {
  readonly id: string;
  readonly name: string;
  readonly kind: 'statuspage' | 'http';
  readonly indicator: Indicator;
  readonly summary: string;
  readonly incidentTitle: string;
  readonly incidentPhase: string;
  readonly incidentSince: string;
  readonly affectedCount: number;
  readonly affectedSample: string;
  readonly checkedAt: number;
}

const summarySchema = z.object({
  page: z.object({ name: z.string().nullish() }).nullish(),
  status: z.object({
    indicator: z.string().nullish(),
    description: z.string().nullish(),
  }),
  incidents: z
    .array(
      z.object({
        id: z.string().nullish(),
        name: z.string(),
        status: z.string().nullish(),
        impact: z.string().nullish(),
        created_at: z.string().nullish(),
        updated_at: z.string().nullish(),
        resolved_at: z.string().nullish(),
        components: z
          .array(
            z.object({
              name: z.string(),
              status: z.string().nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
  components: z
    .array(
      z.object({
        name: z.string(),
        status: z.string().nullish(),
        group: z.boolean().nullish(),
      }),
    )
    .nullish(),
});

export const severityRank: Record<Indicator, number> = {
  none: 0,
  maintenance: 1,
  unknown: 2,
  minor: 3,
  major: 4,
  critical: 5,
};

export const isConfirmedDegraded = (indicator: Indicator): boolean =>
  indicator === 'maintenance' || indicator === 'minor' || indicator === 'major' || indicator === 'critical';

export function normalizeIndicator(raw: string | null | undefined): Indicator {
  const low = (raw ?? '').trim().toLowerCase();
  if (low === '' || low === 'none' || low === 'operational' || low === 'ok') return 'none';
  if (low === 'critical') return 'critical';
  if (low === 'major') return 'major';
  if (low === 'minor' || low === 'degraded' || low === 'degraded_performance') return 'minor';
  if (low === 'maintenance' || low === 'under_maintenance') return 'maintenance';
  return 'unknown';
}

export function statuspageEndpoint(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path === '' || path === '/') {
    parsed.pathname = '/api/v2/summary.json';
  }
  return parsed.href;
}

export function isValidServiceUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function componentIndicator(status: string): Exclude<Indicator, 'unknown'> {
  const low = status.toLowerCase();
  if (low === 'major_outage') return 'major';
  if (low === 'partial_outage' || low === 'degraded_performance') return 'minor';
  if (low === 'under_maintenance') return 'maintenance';
  return 'none';
}

export interface ServiceTarget {
  readonly id: string;
  readonly name: string;
  readonly kind: 'statuspage' | 'http';
  readonly url: string;
}

export function unknownState(target: ServiceTarget, reason: string, checkedAt: number): ServiceState {
  return {
    id: target.id,
    name: target.name,
    kind: target.kind,
    indicator: 'unknown',
    summary: reason,
    incidentTitle: '',
    incidentPhase: '',
    incidentSince: '',
    affectedCount: 0,
    affectedSample: '',
    checkedAt,
  };
}

export async function checkService(
  fetch: Fetcher,
  target: ServiceTarget,
  nowMs: number,
  options?: { readonly signal?: AbortSignal; readonly previous?: ServiceState },
): Promise<ServiceState> {
  if (target.kind === 'http') {
    try {
      await fetch.text(target.url, { timeout: '10s' });
      return {
        id: target.id,
        name: target.name,
        kind: 'http',
        indicator: 'none',
        summary: 'Operational',
        incidentTitle: '',
        incidentPhase: '',
        incidentSince: '',
        affectedCount: 0,
        affectedSample: '',
        checkedAt: nowMs,
      };
    } catch (cause) {
      if (options?.signal?.aborted) throw cause;
      const status =
        cause instanceof Error && 'status' in cause && typeof cause.status === 'number'
          ? cause.status
          : undefined;
      const prev = options?.previous;
      if (status === 429) {
        return unknownState(target, 'HTTP 429', nowMs);
      }
      if (
        status === undefined &&
        prev?.kind === 'http' &&
        prev.indicator === 'unknown' &&
        prev.summary === 'HTTP 429'
      ) {
        return unknownState(target, 'Rate limited', nowMs);
      }
      const reason =
        status !== undefined
          ? `Endpoint returned HTTP ${status}`
          : cause instanceof Error
            ? cause.message
            : 'Service could not be reached';
      const incidentSince =
        prev?.kind === 'http' && isConfirmedDegraded(prev.indicator) && prev.incidentSince !== ''
          ? prev.incidentSince
          : new Date(nowMs).toISOString();
      return {
        id: target.id,
        name: target.name,
        kind: 'http',
        indicator: status !== undefined && status >= 400 && status < 500 ? 'major' : 'critical',
        summary: status !== undefined ? `HTTP ${status}` : 'Unreachable',
        incidentTitle: reason,
        incidentPhase: 'down',
        incidentSince,
        affectedCount: 1,
        affectedSample: new URL(target.url).hostname,
        checkedAt: nowMs,
      };
    }
  }

  const endpoint = statuspageEndpoint(target.url);
  const data = await fetch.json(endpoint, summarySchema, {
    timeout: '12s',
  });

  const openIncidents = (data.incidents ?? []).filter(
    (inc) => inc.resolved_at == null && inc.status !== 'resolved' && inc.status !== 'postmortem',
  );
  const degradedComponents = (data.components ?? [])
    .filter((comp) => comp.group !== true && comp.status != null && comp.status !== 'operational')
    .sort(
      (a, b) =>
        severityRank[componentIndicator(b.status ?? '')] - severityRank[componentIndicator(a.status ?? '')],
    );

  let indicator: Indicator = normalizeIndicator(data.status.indicator);
  for (const inc of openIncidents) {
    const incInd = normalizeIndicator(inc.impact);
    if (isConfirmedDegraded(incInd)) {
      if (!isConfirmedDegraded(indicator) || severityRank[incInd] > severityRank[indicator]) {
        indicator = incInd;
      }
    } else if (incInd === 'unknown' && indicator === 'none') {
      indicator = 'unknown';
    }
  }
  if ((indicator === 'none' || indicator === 'unknown') && degradedComponents.length > 0) {
    for (const comp of degradedComponents) {
      const compInd = componentIndicator(comp.status ?? '');
      if (
        isConfirmedDegraded(compInd) &&
        (!isConfirmedDegraded(indicator) || severityRank[compInd] > severityRank[indicator])
      ) {
        indicator = compInd;
      }
    }
  }

  const primary = openIncidents[0];
  const incidentComponents = (primary?.components ?? []).filter(
    (comp) => comp.status == null || comp.status !== 'operational',
  );
  const relevantComponents = incidentComponents.length > 0 ? incidentComponents : degradedComponents;
  const summary = data.status.description?.trim() || (indicator === 'none' ? 'Operational' : 'Degraded');
  return {
    id: target.id,
    name: target.name || data.page?.name?.trim() || new URL(target.url).hostname,
    kind: 'statuspage',
    indicator,
    summary,
    incidentTitle: primary?.name ?? (indicator === 'none' ? '' : summary),
    incidentPhase: primary?.status ?? '',
    incidentSince: primary?.created_at ?? primary?.updated_at ?? '',
    affectedCount: relevantComponents.length,
    affectedSample: relevantComponents[0]?.name ?? '',
    checkedAt: nowMs,
  };
}
