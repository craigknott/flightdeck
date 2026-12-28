import { type Fetcher, z } from '@flightdeck/sdk';

export const signalfxRealms = ['us0', 'us1', 'us2', 'eu0', 'eu1', 'eu2', 'jp0', 'au0', 'sg0'] as const;
export type SignalFxRealm = (typeof signalfxRealms)[number];
export type SignalFxSeverity = 'Critical' | 'Major' | 'Minor' | 'Warning' | 'Info';

export interface SignalFxIncident {
  readonly id: string;
  readonly detectorName: string;
  readonly detectLabel: string;
  readonly severity: SignalFxSeverity;
  readonly timestamp: number | null;
}

export interface SignalFxResult {
  readonly incidents: readonly SignalFxIncident[];
  readonly truncated: boolean;
}

const incidentEvent = z.object({
  timestamp: z.number().nullish(),
  detectorName: z.string().nullish(),
  detectLabel: z.string().nullish(),
  severity: z.string().nullish(),
});

const incidentNode = z.object({
  incidentId: z.string(),
  detectorName: z.string().nullish(),
  detectLabel: z.string().nullish(),
  severity: z.string().nullish(),
  active: z.boolean().default(true),
  timestamp: z.number().nullish(),
  events: z.array(incidentEvent).nullish(),
});

const incidentsAnswer = z.array(incidentNode);

export const severityRank: Record<SignalFxSeverity, number> = {
  Critical: 0,
  Major: 1,
  Minor: 2,
  Warning: 3,
  Info: 4,
};

const maxPages = 3;
const pageLimit = 100;

const statusOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined;
  if ('status' in cause && typeof cause.status === 'number') return cause.status;
  if ('cause' in cause && cause.cause !== cause) return statusOf(cause.cause);
  return undefined;
};

export function normalizeSeverity(raw: string | null | undefined): SignalFxSeverity {
  const low = (raw ?? '').trim().toLowerCase();
  if (low === 'critical') return 'Critical';
  if (low === 'major') return 'Major';
  if (low === 'minor') return 'Minor';
  if (low === 'warning' || low === 'warn') return 'Warning';
  return 'Info';
}

export interface SignalFxQueryOptions {
  readonly minSeverity: SignalFxSeverity;
  readonly filter: string;
}

export class SignalFxClient {
  private readonly fetch: Fetcher;
  private readonly host: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(fetch: Fetcher, realm: SignalFxRealm, token: string) {
    this.fetch = fetch;
    this.host = `api.${realm}.signalfx.com`;
    this.headers = {
      accept: 'application/json',
      'x-sf-token': token.trim(),
    };
  }

  async incidents(options: SignalFxQueryOptions): Promise<SignalFxResult> {
    const words = options.filter
      .split(',')
      .map((word) => word.trim().toLowerCase())
      .filter(Boolean);
    const items: SignalFxIncident[] = [];
    const seen = new Set<string>();
    let offset = 0;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      let pageItems: z.output<typeof incidentsAnswer>;
      try {
        pageItems = await this.fetch.json(`https://${this.host}/v2/incident`, incidentsAnswer, {
          query: { limit: pageLimit, offset },
          headers: this.headers,
          private: true,
          timeout: '12s',
        });
      } catch (cause) {
        const status = statusOf(cause);
        if (status === 401 || status === 403) {
          throw new Error(
            'Splunk Observability did not accept the access token. Check your X-SF-TOKEN and realm.',
            { cause },
          );
        }
        if (status === 429) {
          throw new Error('Splunk Observability asked the wall to wait. It will try again shortly.', {
            cause,
          });
        }
        throw cause;
      }

      for (const node of pageItems) {
        if (!node.active || seen.has(node.incidentId)) continue;
        seen.add(node.incidentId);
        const firstEvent = node.events?.[0];
        const severity = normalizeSeverity(node.severity ?? firstEvent?.severity);
        if (severityRank[severity] > severityRank[options.minSeverity]) continue;
        const detectorName = node.detectorName?.trim() || firstEvent?.detectorName?.trim() || node.incidentId;
        const detectLabel = node.detectLabel?.trim() || firstEvent?.detectLabel?.trim() || '';
        if (words.length > 0) {
          const hay = `${detectorName} ${detectLabel}`.toLowerCase();
          if (!words.some((word) => hay.includes(word))) continue;
        }
        const tsRaw = node.timestamp ?? firstEvent?.timestamp ?? null;
        const timestamp =
          tsRaw !== null && Number.isFinite(tsRaw) && tsRaw > 0
            ? tsRaw < 10_000_000_000
              ? Math.round(tsRaw * 1000)
              : Math.round(tsRaw)
            : null;
        items.push({
          id: node.incidentId,
          detectorName,
          detectLabel,
          severity,
          timestamp,
        });
      }

      if (pageItems.length < pageLimit) break;
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      offset += pageItems.length;
    }

    items.sort(
      (a, b) =>
        severityRank[a.severity] - severityRank[b.severity] || (b.timestamp ?? 0) - (a.timestamp ?? 0),
    );

    return { incidents: items, truncated };
  }
}
