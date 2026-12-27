import { type Fetcher, z } from '@flightdeck/sdk';

export const datadogSites = {
  us1: 'api.datadoghq.com',
  us3: 'api.us3.datadoghq.com',
  us5: 'api.us5.datadoghq.com',
  eu: 'api.datadoghq.eu',
  ap1: 'api.ap1.datadoghq.com',
  ap2: 'api.ap2.datadoghq.com',
  uk1: 'api.uk1.datadoghq.com',
  gov: 'api.ddog-gov.com',
  gov2: 'api.us2.ddog-gov.com',
} as const;

export type DatadogSite = keyof typeof datadogSites;
export type MonitorState = 'Alert' | 'Warn' | 'No Data' | 'OK' | 'Unknown';

export interface DatadogMonitor {
  readonly id: number;
  readonly name: string;
  readonly state: MonitorState;
  readonly type: string;
  readonly priority: number | null;
  readonly tags: readonly string[];
  readonly triggeredAt: number | null;
}

export interface DatadogSummary {
  readonly alert: number;
  readonly warn: number;
  readonly noData: number;
  readonly ok: number;
  readonly unknown: number;
  readonly total: number;
  readonly countsKnown: boolean;
  readonly truncated: boolean;
  readonly monitors: readonly DatadogMonitor[];
}

const statusField = z.union([
  z.string(),
  z.object({
    status: z.string().nullish(),
    last_triggered_ts: z.number().nullish(),
  }),
]);

const monitorNode = z.object({
  id: z.number(),
  name: z.string().nullish(),
  overall_state: z.string().nullish(),
  status: statusField.nullish(),
  type: z.string().nullish(),
  priority: z.number().nullish(),
  tags: z.array(z.string()).nullish(),
  last_triggered_ts: z.number().nullish(),
});

const facetEntry = z.object({
  name: z.union([z.string(), z.boolean(), z.number()]).nullish(),
  count: z.number().default(0),
});

const searchAnswer = z.object({
  monitors: z.array(monitorNode).default([]),
  counts: z
    .object({
      status: z.array(facetEntry).nullish(),
    })
    .nullish(),
  metadata: z
    .object({
      page: z.number().default(0),
      page_count: z.number().default(1),
      per_page: z.number().default(30),
      total_count: z.number().default(0),
    })
    .nullish(),
});

const maxPages = 3;
const perPage = 50;

const statusOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined;
  if ('status' in cause && typeof cause.status === 'number') return cause.status;
  if ('cause' in cause && cause.cause !== cause) return statusOf(cause.cause);
  return undefined;
};

export const stateRank: Record<MonitorState, number> = {
  Alert: 0,
  Warn: 1,
  'No Data': 2,
  Unknown: 3,
  OK: 4,
};

function normalizeState(raw: string | null | undefined): MonitorState {
  const low = (raw ?? '').trim().toLowerCase();
  if (low === 'alert') return 'Alert';
  if (low === 'warn') return 'Warn';
  if (low === 'no data' || low === 'nodata') return 'No Data';
  if (low === 'ok') return 'OK';
  return 'Unknown';
}

function normalizeTs(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || raw <= 0) return null;
  return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
}

export interface DatadogQueryOptions {
  readonly query: string;
  readonly includeWarn: boolean;
  readonly excludeMuted: boolean;
}

export class DatadogClient {
  private readonly fetch: Fetcher;
  private readonly host: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(fetch: Fetcher, site: DatadogSite, apiKey: string, appKey: string) {
    this.fetch = fetch;
    this.host = datadogSites[site];
    this.headers = {
      accept: 'application/json',
      'dd-api-key': apiKey.trim(),
      'dd-application-key': appKey.trim(),
    };
  }

  private async search(
    query: string,
    page: number,
    pageSize: number,
  ): Promise<z.output<typeof searchAnswer>> {
    try {
      return await this.fetch.json(`https://${this.host}/api/v1/monitor/search`, searchAnswer, {
        query: {
          ...(query !== '' ? { query } : {}),
          page,
          per_page: pageSize,
        },
        headers: this.headers,
        private: true,
        timeout: '12s',
      });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401 || status === 403) {
        throw new Error('Datadog did not accept the API and Application keys. Check your keys and site.', {
          cause,
        });
      }
      if (status === 429) {
        throw new Error('Datadog asked the wall to wait. It will try again shortly.', { cause });
      }
      throw cause;
    }
  }

  async summary(options: DatadogQueryOptions): Promise<DatadogSummary> {
    const baseParts: string[] = [];
    if (options.query.trim() !== '') baseParts.push(`(${options.query.trim()})`);
    if (options.excludeMuted) baseParts.push('muted:false');
    const baseQuery = baseParts.join(' ');

    const overview = await this.search(baseQuery, 0, 1);
    let alertCount = 0;
    let warnCount = 0;
    let noDataCount = 0;
    let okCount = 0;
    let unknownCount = 0;
    let hasFacets = false;
    for (const facet of overview.counts?.status ?? []) {
      hasFacets = true;
      const state = normalizeState(String(facet.name ?? ''));
      if (state === 'Alert') alertCount += facet.count;
      else if (state === 'Warn') warnCount += facet.count;
      else if (state === 'No Data') noDataCount += facet.count;
      else if (state === 'OK') okCount += facet.count;
      else unknownCount += facet.count;
    }

    const firingClause = options.includeWarn
      ? '(status:alert OR status:warn OR status:"no data")'
      : 'status:alert';
    const firingQuery = baseQuery !== '' ? `${baseQuery} ${firingClause}` : firingClause;

    const monitors: DatadogMonitor[] = [];
    let truncated = false;
    let firingMetaTotal = 0;

    for (let page = 0; page < maxPages; page += 1) {
      const res = await this.search(firingQuery, page, perPage);
      firingMetaTotal = Math.max(firingMetaTotal, res.metadata?.total_count ?? 0);
      for (const node of res.monitors) {
        const statusText =
          node.overall_state ?? (typeof node.status === 'string' ? node.status : node.status?.status);
        const state = normalizeState(statusText);
        if (state === 'OK' || state === 'Unknown') continue;
        if (!options.includeWarn && state !== 'Alert') continue;
        const tsRaw =
          node.last_triggered_ts ?? (typeof node.status === 'object' ? node.status?.last_triggered_ts : null);
        monitors.push({
          id: node.id,
          name: node.name?.trim() || `Monitor #${node.id}`,
          state,
          type: node.type?.trim() || 'monitor',
          priority: node.priority ?? null,
          tags: node.tags ?? [],
          triggeredAt: normalizeTs(tsRaw),
        });
      }

      const pageCount = res.metadata?.page_count ?? 1;
      const totalCount = res.metadata?.total_count ?? monitors.length;
      const hasMorePages = page + 1 < pageCount;
      const hasMoreItems = res.monitors.length >= perPage && monitors.length < totalCount;
      const hasMore = hasMorePages || hasMoreItems;
      if (!hasMore) break;
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      if (!hasMorePages && res.monitors.length === 0) {
        truncated = totalCount > monitors.length;
        break;
      }
    }

    monitors.sort(
      (a, b) =>
        stateRank[a.state] - stateRank[b.state] ||
        (a.priority ?? 9) - (b.priority ?? 9) ||
        (b.triggeredAt ?? 0) - (a.triggeredAt ?? 0),
    );

    const observedAlert = monitors.filter((m) => m.state === 'Alert').length;
    const observedWarn = monitors.filter((m) => m.state === 'Warn').length;
    const observedNoData = monitors.filter((m) => m.state === 'No Data').length;
    let countsKnown = hasFacets;

    if (hasFacets) {
      const facetTotal = alertCount + warnCount + noDataCount + okCount + unknownCount;
      const metaTotal = overview.metadata?.total_count ?? 0;
      if (metaTotal > facetTotal) {
        unknownCount += metaTotal - facetTotal;
      }
      const facetFiring = alertCount + (options.includeWarn ? warnCount + noDataCount : 0);
      const staleOverview =
        observedAlert > alertCount ||
        observedWarn > warnCount ||
        observedNoData > noDataCount ||
        firingMetaTotal > facetFiring;
      if (staleOverview) {
        alertCount = Math.max(alertCount, observedAlert, !options.includeWarn ? firingMetaTotal : 0);
        warnCount = Math.max(warnCount, observedWarn);
        noDataCount = Math.max(noDataCount, observedNoData);
        if (firingMetaTotal > alertCount + warnCount + noDataCount) {
          unknownCount = Math.max(unknownCount, firingMetaTotal - alertCount - warnCount - noDataCount);
        }
        countsKnown = false;
      }
    } else {
      alertCount = observedAlert;
      warnCount = observedWarn;
      noDataCount = observedNoData;
      okCount = 0;
      unknownCount = Math.max(
        0,
        (overview.metadata?.total_count ?? 0) - alertCount - warnCount - noDataCount,
      );
    }

    if (firingMetaTotal > monitors.length) {
      truncated = true;
    }

    const total = alertCount + warnCount + noDataCount + okCount + unknownCount;
    return {
      alert: alertCount,
      warn: warnCount,
      noData: noDataCount,
      ok: okCount,
      unknown: unknownCount,
      total,
      countsKnown,
      truncated,
      monitors,
    };
  }
}
