import { type Fetcher, z } from '@flightdeck/sdk';

export const usHost = 'api.pagerduty.com';
export const euHost = 'api.eu.pagerduty.com';

export interface PagerDutyIncident {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly status: 'triggered' | 'acknowledged';
  readonly urgency: 'high' | 'low';
  readonly service: string;
  readonly assignee: string;
  readonly createdAt: string;
}

export interface PagerDutyOnCall {
  readonly scheduleId: string;
  readonly scheduleName: string;
  readonly userName: string;
  readonly level: number;
  readonly start: string | null;
  readonly end: string | null;
}

export interface PagerDutyIncidentsResult {
  readonly incidents: readonly PagerDutyIncident[];
  readonly total: number | null;
  readonly truncated: boolean;
}

export interface PagerDutyOnCallsResult {
  readonly onCalls: readonly PagerDutyOnCall[];
  readonly truncated: boolean;
}

export interface PagerDutySnapshot {
  readonly incidents: readonly PagerDutyIncident[];
  readonly total: number | null;
  readonly truncated: boolean;
  readonly onCalls: readonly PagerDutyOnCall[];
  readonly onCallsTruncated: boolean;
}

const refShape = z
  .object({
    id: z.string().nullish(),
    summary: z.string().nullish(),
    name: z.string().nullish(),
  })
  .nullish();

const incidentsAnswer = z.object({
  incidents: z
    .array(
      z.object({
        id: z.string(),
        incident_number: z.number().default(0),
        title: z.string().nullish(),
        summary: z.string().nullish(),
        status: z.string(),
        urgency: z.string().nullish(),
        created_at: z.string().nullish(),
        service: refShape,
        assignments: z
          .array(
            z.object({
              assignee: refShape,
            }),
          )
          .nullish(),
      }),
    )
    .default([]),
  more: z.boolean().default(false),
  total: z.number().nullish(),
});

const onCallsAnswer = z.object({
  oncalls: z
    .array(
      z.object({
        escalation_level: z.number().default(1),
        start: z.string().nullish(),
        end: z.string().nullish(),
        schedule: refShape,
        escalation_policy: refShape,
        user: refShape,
      }),
    )
    .default([]),
  more: z.boolean().default(false),
});

const idPattern = /^[A-Z0-9]{3,32}$/i;
const maxPages = 3;
const pageLimit = 100;
const onCallPageLimit = 50;

const statusOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined;
  if ('status' in cause && typeof cause.status === 'number') return cause.status;
  if ('cause' in cause && cause.cause !== cause) return statusOf(cause.cause);
  return undefined;
};

export function parseIdList(raw: string): { readonly ids: readonly string[]; readonly invalid?: string } {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const bad = parts.find((part) => !idPattern.test(part));
  if (bad !== undefined) return { ids: [], invalid: bad };
  return { ids: [...new Set(parts)] };
}

export interface PagerDutyQuery {
  readonly urgencies: 'all' | 'high';
  readonly serviceIds: readonly string[];
  readonly teamIds: readonly string[];
}

export class PagerDutyClient {
  private readonly fetch: Fetcher;
  private readonly host: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(fetch: Fetcher, region: 'us' | 'eu', apiKey: string) {
    this.fetch = fetch;
    this.host = region === 'eu' ? euHost : usHost;
    this.headers = {
      accept: 'application/vnd.pagerduty+json;version=2',
      authorization: `Token token=${apiKey.trim()}`,
    };
  }

  private async ask<Schema extends z.ZodType>(url: URL, schema: Schema): Promise<z.output<Schema>> {
    try {
      return await this.fetch.json(url.href, schema, {
        headers: this.headers,
        private: true,
        timeout: '12s',
      });
    } catch (cause) {
      const status = statusOf(cause);
      if (status === 401 || status === 403) {
        throw new Error('PagerDuty did not accept the API key. Check your key and region in the settings.', {
          cause,
        });
      }
      if (status === 429) {
        throw new Error('PagerDuty asked the wall to wait. It will try again shortly.', { cause });
      }
      throw cause;
    }
  }

  async incidents(query: PagerDutyQuery): Promise<PagerDutyIncidentsResult> {
    const items: PagerDutyIncident[] = [];
    let offset = 0;
    let total: number | null = null;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(`https://${this.host}/incidents`);
      url.searchParams.append('statuses[]', 'triggered');
      url.searchParams.append('statuses[]', 'acknowledged');
      if (query.urgencies === 'high') url.searchParams.append('urgencies[]', 'high');
      for (const id of query.serviceIds) url.searchParams.append('service_ids[]', id);
      for (const id of query.teamIds) url.searchParams.append('team_ids[]', id);
      url.searchParams.set('date_range', 'all');
      url.searchParams.set('sort_by', 'created_at:desc');
      url.searchParams.set('total', 'true');
      url.searchParams.set('limit', String(pageLimit));
      url.searchParams.set('offset', String(offset));

      const response = await this.ask(url, incidentsAnswer);
      if (typeof response.total === 'number') total = response.total;

      for (const entry of response.incidents) {
        if (entry.status !== 'triggered' && entry.status !== 'acknowledged') continue;
        const assignee =
          entry.assignments?.[0]?.assignee?.summary ?? entry.assignments?.[0]?.assignee?.name ?? '';
        items.push({
          id: entry.id,
          number: entry.incident_number,
          title: entry.title?.trim() || entry.summary?.trim() || `Incident #${entry.incident_number}`,
          status: entry.status,
          urgency: entry.urgency === 'low' ? 'low' : 'high',
          service: entry.service?.summary?.trim() || entry.service?.name?.trim() || '',
          assignee: assignee.trim(),
          createdAt: entry.created_at ?? '',
        });
      }

      if (!response.more || response.incidents.length === 0) break;
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      offset += response.incidents.length;
    }

    items.sort(
      (a, b) =>
        (a.status === 'triggered' ? 0 : 1) - (b.status === 'triggered' ? 0 : 1) ||
        (a.urgency === 'high' ? 0 : 1) - (b.urgency === 'high' ? 0 : 1) ||
        b.createdAt.localeCompare(a.createdAt),
    );

    return { incidents: items, total, truncated };
  }

  async onCalls(scheduleIds: readonly string[]): Promise<PagerDutyOnCallsResult> {
    if (scheduleIds.length === 0) return { onCalls: [], truncated: false };
    const seen = new Set<string>();
    const list: PagerDutyOnCall[] = [];
    let offset = 0;
    let truncated = false;

    for (let page = 0; page < maxPages; page += 1) {
      const url = new URL(`https://${this.host}/oncalls`);
      url.searchParams.set('earliest', 'true');
      url.searchParams.set('limit', String(onCallPageLimit));
      url.searchParams.set('offset', String(offset));
      for (const id of scheduleIds) url.searchParams.append('schedule_ids[]', id);

      let response: z.output<typeof onCallsAnswer>;
      try {
        response = await this.ask(url, onCallsAnswer);
      } catch (cause) {
        if (page === 0) throw cause;
        truncated = true;
        break;
      }
      for (const entry of response.oncalls) {
        const userName = entry.user?.summary?.trim() || entry.user?.name?.trim() || '';
        if (userName === '') continue;
        const scheduleId = entry.schedule?.id ?? entry.escalation_policy?.id ?? userName;
        const key = `${scheduleId}:${userName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          scheduleId,
          scheduleName:
            entry.schedule?.summary?.trim() ||
            entry.schedule?.name?.trim() ||
            entry.escalation_policy?.summary?.trim() ||
            'On Call',
          userName,
          level: entry.escalation_level,
          start: entry.start ?? null,
          end: entry.end ?? null,
        });
      }

      if (!response.more) break;
      if (response.oncalls.length === 0 || page === maxPages - 1) {
        truncated = true;
        break;
      }
      offset += response.oncalls.length;
    }

    return { onCalls: list.sort((a, b) => a.level - b.level), truncated };
  }
}
