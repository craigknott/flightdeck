import { createHash } from 'node:crypto';
import { type Fetcher, type RequestOptions, type Span, toMs } from '@flightdeck/sdk';
import type { z } from 'zod';
import { isHomeName, type Reach, reachOf, type Requester } from './network.ts';
import type { CachedAnswer, Store } from './store.ts';
import { pause, type Secrets, signalOf } from './work.ts';

export class FetchError extends Error {
  override readonly name = 'FetchError';
  readonly host: string;
  readonly status: number | undefined;

  constructor(host: string, message: string, status?: number) {
    super(`${host} ${message}`);
    this.host = host;
    this.status = status;
  }
}

const agent = 'Flightdeck/0.1';
const defaultTimeout = 15_000;
const defaultGap = 100;
const longestPause = 10 * 60_000;
const largestBody = 16 * 1024 * 1024;
const mostRedirects = 5;
const memoryRoom = 200;

export class Lanes {
  private readonly free = new Map<string, number>();
  private readonly pace: number;

  constructor(pace = 1) {
    this.pace = pace;
  }

  async wait(host: string, gap: number, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const start = Math.max(now, this.free.get(host) ?? 0);
    this.free.set(host, start + gap * this.pace);
    if (start > now) await pause(start - now, signal);
  }

  rest(host: string, ms: number): void {
    const until = Date.now() + Math.min(longestPause, ms);
    this.free.set(host, Math.max(until, this.free.get(host) ?? 0));
  }
}

export interface FetcherContext {
  readonly plugin: string;
  readonly hosts: readonly string[];
  readonly pace: Readonly<Record<string, Span>>;
  readonly secrets: Secrets;
  readonly store: Store;
  readonly lanes: Lanes;
  readonly stopping: AbortSignal;
  readonly request: Requester;
  readonly publicOnly?: boolean;
}

interface Prepared {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly timeout: number;
}

const loginHeaders = ['authorization', 'cookie', 'x-api-key'];
const harmlessHeaders = new Set(['user-agent', 'accept', 'accept-language']);

const isPrivate = ({ url, headers, body = '' }: Prepared, secrets: Secrets) =>
  loginHeaders.some((name) => headers.has(name)) ||
  [url.href, body, ...headers.values()].some((text) => secrets.inside(text));

function prepare(address: string, options: RequestOptions): Prepared {
  const url = new URL(address);
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  const headers = new Headers({ 'user-agent': agent, accept: '*/*', ...options.headers });
  if (url.username || url.password) {
    const pair = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers.set('authorization', `Basic ${Buffer.from(pair).toString('base64')}`);
    url.username = '';
    url.password = '';
  }
  const { body } = options;
  if (body !== undefined && typeof body !== 'string' && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return {
    url,
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    timeout: options.timeout === undefined ? defaultTimeout : toMs(options.timeout),
  };
}

async function readBody(response: Response, host: string): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length') ?? 0) > largestBody) {
    await response.body?.cancel();
    throw new FetchError(host, 'sent more than 16 MB, so it was not read');
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > largestBody) throw new FetchError(host, 'sent more than 16 MB, so it was not read');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

function restOf(response: Response): number | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined;
  const wish = response.headers.get('retry-after');
  if (wish === null) return response.status === 429 ? 60_000 : undefined;
  const seconds = Number(wish);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(wish) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function codeOf(cause: unknown): string {
  const inner = cause instanceof Error ? (cause.cause as { code?: unknown } | undefined) : undefined;
  if (inner?.code === 'EHOMEADDRESS') return ': it leads to an address inside the home network';
  return typeof inner?.code === 'string' ? ` (${inner.code})` : '';
}

export function createFetcher(context: FetcherContext): Fetcher {
  const { plugin, hosts, pace, secrets, store, lanes, stopping, request, publicOnly = false } = context;
  const memory = new Map<string, CachedAnswer>();
  const underway = new Map<string, Promise<CachedAnswer>>();

  const check = (url: URL): Reach => {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Flightdeck reads only http and https addresses, not ${url.protocol}`);
    }
    const reach = reachOf(url.hostname, hosts, publicOnly);
    if (reach !== undefined) return reach;
    if (publicOnly && isHomeName(url.hostname, true)) {
      throw new Error(
        `The plugin "${plugin}" may not reach ${url.hostname}: a hosted home reaches public addresses only.`,
      );
    }
    throw new Error(
      `The plugin "${plugin}" may not reach ${url.hostname}. Add it to "network" in the plugin.`,
    );
  };

  const send = async (prepared: Prepared, extra: Headers): Promise<{ response: Response; host: string }> => {
    let { url, method, body } = prepared;
    let headers = new Headers(prepared.headers);
    extra.forEach((value, name) => headers.set(name, value));
    const deadline = AbortSignal.timeout(prepared.timeout);
    const signal = signalOf(stopping, deadline);
    for (let hop = 0; hop <= mostRedirects; hop += 1) {
      const reach = check(url);
      const host = url.hostname;
      const gap = pace[host];
      signal.throwIfAborted();
      await lanes.wait(host, gap === undefined ? defaultGap : toMs(gap), signal);
      let response: Response;
      try {
        response = await request(url, { method, headers, body, redirect: 'manual', signal }, reach);
      } catch (cause) {
        if (deadline.aborted) throw new FetchError(host, `did not answer in ${prepared.timeout / 1000} s`);
        if (signal.aborted) throw signal.reason;
        throw new FetchError(host, `could not be reached${codeOf(cause)}`);
      }
      const next = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (next === null) return { response, host };
      await response.body?.cancel();
      const target = new URL(next, url);
      if (response.status === 303 || (response.status < 303 && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      if (url.protocol === 'https:' && target.protocol !== 'https:') {
        throw new FetchError(host, 'sent the request on to an address without encryption');
      }
      if (target.origin !== url.origin) {
        if (body !== undefined) throw new FetchError(host, 'sent the message on to another server');
        headers = new Headers([...headers].filter(([name]) => harmlessHeaders.has(name)));
      }
      url = target;
    }
    throw new FetchError(url.hostname, 'redirected too many times');
  };

  const ask = async (prepared: Prepared, before: CachedAnswer | undefined): Promise<CachedAnswer> => {
    const extra = new Headers();
    if (before?.tag) extra.set('if-none-match', before.tag);
    if (before?.modified) extra.set('if-modified-since', before.modified);
    const { response, host } = await send(prepared, extra);
    if (response.status === 304 && before) {
      await response.body?.cancel();
      return { ...before, fetched: Date.now() };
    }
    const rest = restOf(response);
    if (rest !== undefined) lanes.rest(host, rest);
    if (!response.ok) {
      await response.body?.cancel();
      throw new FetchError(host, `answered ${response.status}`, response.status);
    }
    return {
      status: response.status,
      tag: response.headers.get('etag'),
      modified: response.headers.get('last-modified'),
      body: await readBody(response, host),
      fetched: Date.now(),
      keepUntil: 0,
    };
  };

  const get = async (address: string, options: RequestOptions = {}): Promise<CachedAnswer> => {
    signalOf(stopping).throwIfAborted();
    const prepared = prepare(address, options);
    check(prepared.url);
    const maxAge = options.maxAge === undefined ? 0 : toMs(options.maxAge);
    const staleFor = options.staleFor === undefined ? 0 : toMs(options.staleFor);
    const asked = JSON.stringify([
      prepared.method,
      prepared.url.href,
      [...prepared.headers],
      prepared.body ?? null,
    ]);
    const key = createHash('sha256').update(asked).digest('hex');
    const secret = options.private === true || isPrivate(prepared, secrets);
    const before =
      maxAge + staleFor > 0
        ? (memory.get(key) ?? (secret ? undefined : store.cached(plugin, key)))
        : undefined;
    if (before && Date.now() - before.fetched < maxAge) return before;
    const same = underway.get(key);
    if (same) return same;
    const task = ask(prepared, before)
      .then((answer) => {
        if (maxAge + staleFor === 0) return answer;
        const kept = { ...answer, keepUntil: answer.fetched + maxAge + staleFor };
        if (secret) {
          if (memory.size >= memoryRoom) memory.delete(memory.keys().next().value ?? '');
          memory.set(key, kept);
        } else store.cache(plugin, key, kept);
        return kept;
      })
      .catch((cause: unknown) => {
        const usable = before && Date.now() - before.fetched < maxAge + staleFor;
        if (usable && cause instanceof FetchError) return before;
        throw cause;
      })
      .finally(() => underway.delete(key));
    underway.set(key, task);
    return task;
  };

  const decode = ({ body }: CachedAnswer) => new TextDecoder().decode(body);

  return {
    bytes: async (url, options) => (await get(url, options)).body,
    text: async (url, options) => decode(await get(url, options)),
    json: async <Schema extends z.ZodType>(url: string, schema: Schema, options?: RequestOptions) => {
      const text = decode(await get(url, options));
      const host = new URL(url).hostname;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new FetchError(host, 'did not send JSON');
      }
      const result = schema.safeParse(value);
      if (result.success) return result.data;
      const issue = result.error.issues[0];
      const place = issue?.path.join('.') || 'the answer';
      throw new FetchError(host, `sent something unexpected at ${place}: ${issue?.message ?? 'unknown'}`);
    },
  };
}
