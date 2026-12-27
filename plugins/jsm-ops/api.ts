import { type Fetcher, z } from '@flightdeck/sdk';

export const atlassianHost = 'api.atlassian.com';
export const opsgenieUsHost = 'api.opsgenie.com';
export const opsgenieEuHost = 'api.eu.opsgenie.com';

export type OpsPlatform = 'jsm' | 'opsgenie-us' | 'opsgenie-eu';
export type OpsPriority = 'P1' | 'P2' | 'P3' | 'P4' | 'P5';

export interface OpsAlert {
  readonly id: string;
  readonly tinyId: string;
  readonly message: string;
  readonly status: string;
  readonly priority: OpsPriority;
  readonly acknowledged: boolean;
  readonly count: number;
  readonly source: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
}

export interface OpsOnCall {
  readonly scheduleName: string;
  readonly participants: readonly string[];
}

export interface OpsSnapshot {
  readonly alerts: readonly OpsAlert[];
  readonly truncated: boolean;
  readonly onCall: OpsOnCall | undefined;
}

const alertItem = z.object({
  id: z.string(),
  tinyId: z.union([z.string(), z.number()]).nullish(),
  message: z.string().nullish(),
  status: z.string().nullish(),
  priority: z.string().nullish(),
  acknowledged: z.boolean().default(false),
  count: z.number().default(1),
  source: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  createdAt: z.string().nullish(),
});

const jsmAlertsAnswer = z.object({
  values: z.array(alertItem).default([]),
  links: z.object({ next: z.string().nullish() }).nullish(),
});

const opsgenieAlertsAnswer = z.object({
  data: z.array(alertItem).default([]),
  paging: z.object({ next: z.string().nullish() }).nullish(),
});

interface RawParticipant {
  readonly id?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly type?: string | null | undefined;
  readonly onCallParticipants?: readonly RawParticipant[] | null | undefined;
}

const participantSchema: z.ZodType<RawParticipant> = z.lazy(() =>
  z.object({
    id: z.string().nullish(),
    name: z.string().nullish(),
    type: z.string().nullish(),
    onCallParticipants: z.array(participantSchema).nullish(),
  }),
);

const parentRef = z.object({ id: z.string().nullish(), name: z.string().nullish() }).nullish();

const jsmOnCallAnswer = z.object({
  _parent: parentRef,
  onCallUsers: z.array(z.string()).nullish(),
  onCallRecipients: z.array(z.string()).nullish(),
  onCallParticipants: z.array(participantSchema).nullish(),
});

const opsgenieOnCallAnswer = z.object({
  data: z.object({
    _parent: parentRef,
    onCallRecipients: z.array(z.string()).nullish(),
    onCallParticipants: z.array(participantSchema).nullish(),
  }),
});

export const priorityRank: Record<OpsPriority, number> = {
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
  P5: 5,
};

const safeIdPattern = /^[a-z0-9._-]{2,120}$/i;
const maxPages = 3;
const pageSize = 50;

const statusOf = (cause: unknown): number | undefined => {
  if (!(cause instanceof Error)) return undefined;
  if ('status' in cause && typeof cause.status === 'number') return cause.status;
  if ('cause' in cause && cause.cause !== cause) return statusOf(cause.cause);
  return undefined;
};

export const isSafeIdentifier = (raw: string): boolean => safeIdPattern.test(raw.trim());

export function normalizePriority(raw: string | null | undefined): OpsPriority {
  const upper = (raw ?? '').trim().toUpperCase();
  if (upper === 'P1' || upper === 'P2' || upper === 'P3' || upper === 'P4' || upper === 'P5') return upper;
  return 'P3';
}

export function defaultQueryFor(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  return trimmed === '' ? 'status: open' : trimmed;
}

const containerTypes = new Set(['escalation', 'schedule', 'team']);

function collectResponders(entries: readonly RawParticipant[]): string[] {
  const users: string[] = [];
  const fallback: string[] = [];
  const walk = (list: readonly RawParticipant[]) => {
    for (const entry of list) {
      const type = entry.type?.trim().toLowerCase() ?? '';
      const nested = entry.onCallParticipants ?? [];
      if (nested.length > 0) {
        walk(nested);
        continue;
      }
      const label = entry.name?.trim() || entry.id?.trim() || '';
      if (label === '') continue;
      if (type === 'user' || type === '') {
        users.push(label);
      } else if (type !== 'escalation' && (!containerTypes.has(type) || type === 'team')) {
        fallback.push(label);
      }
    }
  };
  walk(entries);
  return [...new Set(users.length > 0 ? users : fallback)];
}

function cleanStrings(list: readonly string[] | null | undefined): string[] {
  return [...new Set((list ?? []).map((item) => item.trim()).filter(Boolean))];
}

function pageKey(url: URL): string {
  const entries = [...url.searchParams.entries()]
    .filter(([key]) => key !== 'size' && key !== 'limit')
    .sort(([a], [b]) => a.localeCompare(b));
  return `${url.origin}${url.pathname}?${entries.map(([key, value]) => `${key}=${value}`).join('&')}`;
}

function followNextUrl(currentUrl: URL, nextHref: string | null | undefined, query: string): URL | null {
  const raw = nextHref?.trim();
  if (!raw) return null;
  try {
    const candidate = new URL(raw, currentUrl);
    if (candidate.origin !== currentUrl.origin) return null;
    if (candidate.pathname === '/v1/alerts' && currentUrl.pathname.endsWith('/v1/alerts')) {
      candidate.pathname = currentUrl.pathname;
    }
    if (candidate.pathname !== currentUrl.pathname) return null;
    const nextQuery = candidate.searchParams.get('query');
    if (nextQuery !== null && nextQuery.trim() !== query) return null;
    if (nextQuery === null && query !== '') candidate.searchParams.set('query', query);
    if (pageKey(candidate) === pageKey(currentUrl)) return null;
    return candidate;
  } catch {
    return null;
  }
}

export class JsmOpsClient {
  private readonly fetch: Fetcher;
  private readonly platform: OpsPlatform;
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(
    fetch: Fetcher,
    options: {
      readonly platform: OpsPlatform;
      readonly cloudId: string;
      readonly email: string;
      readonly apiKey: string;
    },
  ) {
    this.fetch = fetch;
    this.platform = options.platform;
    if (options.platform === 'jsm') {
      this.baseUrl = `https://${atlassianHost}/jsm/ops/api/${encodeURIComponent(options.cloudId.trim())}/v1`;
      const pair = `${options.email.trim()}:${options.apiKey.trim()}`;
      this.headers = {
        accept: 'application/json',
        authorization: `Basic ${Buffer.from(pair).toString('base64')}`,
      };
    } else {
      const host = options.platform === 'opsgenie-eu' ? opsgenieEuHost : opsgenieUsHost;
      this.baseUrl = `https://${host}/v2`;
      this.headers = {
        accept: 'application/json',
        authorization: `GenieKey ${options.apiKey.trim()}`,
      };
    }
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
        throw new Error(
          this.platform === 'jsm'
            ? 'Atlassian did not accept the JSM Operations credentials. Check your email, Cloud ID, and API token.'
            : 'Opsgenie did not accept the API key. Check your GenieKey and region in the settings.',
          { cause },
        );
      }
      if (status === 429) {
        throw new Error('The alert service asked the wall to wait. It will try again shortly.', { cause });
      }
      throw cause;
    }
  }

  async alerts(
    rawQuery: string,
    minPriority: OpsPriority,
  ): Promise<{ readonly alerts: readonly OpsAlert[]; readonly truncated: boolean }> {
    const query = defaultQueryFor(rawQuery);
    const all: OpsAlert[] = [];
    const seenIds = new Set<string>();
    const visited = new Set<string>();
    let offset = 0;
    let truncated = false;
    let explicitNext: URL | null = null;

    for (let page = 0; page < maxPages; page += 1) {
      let url: URL;
      if (explicitNext) {
        url = explicitNext;
        explicitNext = null;
      } else {
        url = new URL(`${this.baseUrl}/alerts`);
        url.searchParams.set('query', query);
        url.searchParams.set('offset', String(offset));
        url.searchParams.set(this.platform === 'jsm' ? 'size' : 'limit', String(pageSize));
      }
      const key = pageKey(url);
      if (visited.has(key)) {
        truncated = true;
        break;
      }
      visited.add(key);
      const currentOffset = Number(url.searchParams.get('offset') ?? offset);
      if (Number.isFinite(currentOffset) && currentOffset >= 0) offset = currentOffset;

      let items: readonly z.output<typeof alertItem>[];
      let nextHref: string | null | undefined;
      if (this.platform === 'jsm') {
        const res = await this.ask(url, jsmAlertsAnswer);
        items = res.values;
        nextHref = res.links?.next;
      } else {
        const res = await this.ask(url, opsgenieAlertsAnswer);
        items = res.data;
        nextHref = res.paging?.next;
      }

      for (const item of items) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        const rawStatus = item.status?.trim().toLowerCase() ?? '';
        if (rawStatus !== '' && rawStatus !== 'open') continue;
        const priority = normalizePriority(item.priority);
        if (priorityRank[priority] > priorityRank[minPriority]) continue;
        all.push({
          id: item.id,
          tinyId: item.tinyId !== null && item.tinyId !== undefined ? String(item.tinyId) : '',
          message: item.message?.trim() || `Alert ${item.id}`,
          status: 'open',
          priority,
          acknowledged: item.acknowledged,
          count: Math.max(1, Math.round(item.count)),
          source: item.source?.trim() || '',
          tags: item.tags ?? [],
          createdAt: item.createdAt ?? '',
        });
      }

      const hasNext = Boolean(nextHref?.trim());
      if (!hasNext) break;
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      const followed = followNextUrl(url, nextHref, query);
      if (followed) {
        if (visited.has(pageKey(followed))) {
          truncated = true;
          break;
        }
        explicitNext = followed;
      } else if (items.length > 0) {
        offset += items.length;
      } else {
        truncated = true;
        break;
      }
    }

    all.sort(
      (a, b) =>
        (a.acknowledged ? 1 : 0) - (b.acknowledged ? 1 : 0) ||
        priorityRank[a.priority] - priorityRank[b.priority] ||
        b.createdAt.localeCompare(a.createdAt),
    );

    return { alerts: all, truncated };
  }

  async onCall(scheduleId: string): Promise<OpsOnCall | undefined> {
    const clean = scheduleId.trim();
    if (clean === '') return undefined;
    const url = new URL(`${this.baseUrl}/schedules/${encodeURIComponent(clean)}/on-calls`);
    url.searchParams.set('flat', 'true');
    if (this.platform === 'jsm') {
      const res = await this.ask(url, jsmOnCallAnswer);
      const flat = cleanStrings(res.onCallUsers ?? res.onCallRecipients);
      const participants = flat.length > 0 ? flat : collectResponders(res.onCallParticipants ?? []);
      if (participants.length === 0) return undefined;
      return {
        scheduleName: res._parent?.name?.trim() || res._parent?.id?.trim() || 'On Call',
        participants,
      };
    }
    const res = await this.ask(url, opsgenieOnCallAnswer);
    const flat = cleanStrings(res.data.onCallRecipients);
    const participants = flat.length > 0 ? flat : collectResponders(res.data.onCallParticipants ?? []);
    if (participants.length === 0) return undefined;
    return {
      scheduleName: res.data._parent?.name?.trim() || res.data._parent?.id?.trim() || 'On Call',
      participants,
    };
  }
}
