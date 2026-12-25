import type { Span } from '@flightdeck/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createFetcher, hostAllowed, Lanes } from '../src/fetcher.ts';
import { openStore } from '../src/store.ts';
import { Secrets } from '../src/work.ts';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

interface Extra {
  hosts?: string[];
  pace?: Record<string, Span>;
  secrets?: string[];
}

function make(handler: Handler, { hosts = ['api.test'], pace = {}, secrets = [] }: Extra = {}) {
  const store = openStore(':memory:');
  const stopper = new AbortController();
  const calls: { url: string; headers: Headers; method: string; body: unknown }[] = [];
  const build = () =>
    createFetcher({
      plugin: 'test',
      hosts,
      pace,
      secrets: new Secrets(secrets),
      store,
      lanes: new Lanes(),
      stopping: stopper.signal,
      request: async (input, init = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        calls.push({
          url,
          headers: new Headers(init.headers),
          method: init.method ?? 'GET',
          body: init.body,
        });
        return handler(url, init);
      },
    });
  return { store, stopper, calls, build, fetcher: build() };
}

beforeEach(() => vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') }));
afterEach(() => vi.useRealTimers());

const settle = async <Value>(task: Promise<Value>): Promise<Value> => {
  task.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  return task;
};

describe('which addresses a plugin may reach', () => {
  it('accepts exact names and whole subdomains', () => {
    expect(hostAllowed('api.test', ['api.test'])).toBe(true);
    expect(hostAllowed('a.api.test', ['api.test'])).toBe(false);
    expect(hostAllowed('a.api.test', ['*.api.test'])).toBe(true);
    expect(hostAllowed('evilapi.test', ['*.api.test'])).toBe(false);
    expect(hostAllowed('anything.example', ['*'])).toBe(true);
  });

  it('refuses other hosts, also after a redirect', async () => {
    const { fetcher, calls } = make((url) =>
      url.includes('hop')
        ? new Response(null, { status: 302, headers: { location: 'https://other.test/x' } })
        : new Response('x'),
    );
    await expect(settle(fetcher.text('https://other.test/x'))).rejects.toThrow('may not reach other.test');
    await expect(settle(fetcher.text('https://api.test/hop'))).rejects.toThrow('may not reach other.test');
    await expect(settle(fetcher.text('file:///etc/passwd'))).rejects.toThrow('only http and https');
    expect(calls.map(({ url }) => url)).toEqual(['https://api.test/hop']);
  });

  it('does not carry a login to another host', async () => {
    const { fetcher, calls } = make(
      (url) =>
        url.startsWith('https://api.test')
          ? new Response(null, { status: 302, headers: { location: 'https://cdn.test/y' } })
          : new Response('done'),
      { hosts: ['api.test', 'cdn.test'] },
    );
    const headers = { authorization: 'Bearer abc', cookie: 'a=b' };
    await expect(settle(fetcher.text('https://api.test/x', { headers }))).resolves.toBe('done');
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer abc');
    expect(calls[1]?.headers.get('authorization')).toBeNull();
    expect(calls[1]?.headers.get('cookie')).toBeNull();
  });

  it('turns a login in the address into a header', async () => {
    const { fetcher, calls } = make(() => new Response('ok'));
    await settle(fetcher.text('https://me:p%40ss@api.test/cal'));
    expect(calls[0]?.url).toBe('https://api.test/cal');
    expect(calls[0]?.headers.get('authorization')).toBe(`Basic ${Buffer.from('me:p@ss').toString('base64')}`);
  });
});

describe('keeping answers', () => {
  it('answers from its store within maxAge, also after a restart', async () => {
    const { fetcher, build, calls } = make(() => new Response('one'));
    await settle(fetcher.text('https://api.test/x', { maxAge: '10m' }));
    await expect(build().text('https://api.test/x', { maxAge: '10m' })).resolves.toBe('one');
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await settle(fetcher.text('https://api.test/x', { maxAge: '10m' }));
    expect(calls).toHaveLength(2);
  });

  it('asks the server whether a stored answer is still right', async () => {
    const { fetcher, calls } = make((_url, init) =>
      new Headers(init.headers).get('if-none-match') === '"v1"'
        ? new Response(null, { status: 304 })
        : new Response('one', { headers: { etag: '"v1"' } }),
    );
    await settle(fetcher.text('https://api.test/x', { maxAge: '1m', staleFor: '1h' }));
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(settle(fetcher.text('https://api.test/x', { maxAge: '1m', staleFor: '1h' }))).resolves.toBe(
      'one',
    );
    expect(calls).toHaveLength(2);
  });

  it('uses an older answer when the server fails, but only as long as staleFor allows', async () => {
    let up = true;
    const { fetcher } = make(() => (up ? new Response('one') : new Response('', { status: 500 })));
    const options = { maxAge: '1m', staleFor: '1h' } as const;
    await settle(fetcher.text('https://api.test/x', options));
    up = false;
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await expect(settle(fetcher.text('https://api.test/x', options))).resolves.toBe('one');
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    await expect(settle(fetcher.text('https://api.test/x', options))).rejects.toThrow(
      'api.test answered 500',
    );
  });

  it('never writes private answers, or answers to requests with a secret, to disk', async () => {
    const { fetcher, build, calls, store } = make(() => new Response('my calendar'), {
      secrets: ['s3cret-token', 'a b/c'],
    });
    const writes = vi.spyOn(store, 'cache');
    const keep = { maxAge: '1h' } as const;
    await settle(fetcher.text('https://api.test/a', { ...keep, private: true }));
    await settle(fetcher.text('https://api.test/s3cret-token/basic.ics', keep));
    await settle(
      fetcher.text('https://api.test/b', { ...keep, headers: { authorization: 'Bearer s3cret-token' } }),
    );
    await settle(fetcher.text('https://api.test/c', { ...keep, query: { key: 'a b/c' } }));
    await settle(fetcher.text('https://me:unlisted@api.test/d', keep));
    await settle(fetcher.text('https://api.test/e', { ...keep, body: { key: 's3cret-token' } }));
    expect(writes).not.toHaveBeenCalled();
    await settle(fetcher.text('https://api.test/a', { ...keep, private: true }));
    expect(calls).toHaveLength(6);
    await settle(build().text('https://api.test/a', { ...keep, private: true }));
    expect(calls).toHaveLength(7);
    await settle(fetcher.text('https://api.test/public', keep));
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it('asks once when the same address is wanted twice at the same moment', async () => {
    const { fetcher, calls } = make(() => new Response('one'));
    await settle(Promise.all([fetcher.text('https://api.test/x'), fetcher.text('https://api.test/x')]));
    expect(calls).toHaveLength(1);
  });
});

describe('manners', () => {
  it('keeps the wanted distance between requests to one host', async () => {
    const times: number[] = [];
    const { fetcher } = make(
      () => {
        times.push(Date.now());
        return new Response('x');
      },
      { pace: { 'api.test': '2s' } },
    );
    await settle(Promise.all([1, 2, 3].map((page) => fetcher.text(`https://api.test/${page}`))));
    expect(times.map((time) => time - (times[0] ?? 0))).toEqual([0, 2000, 4000]);
  });

  it('respects Retry-After', async () => {
    const times: number[] = [];
    const { fetcher } = make(() => {
      times.push(Date.now());
      return times.length === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '20' } })
        : new Response('x');
    });
    const first = fetcher.text('https://api.test/1');
    await expect(first).rejects.toThrow('answered 429');
    await settle(fetcher.text('https://api.test/2'));
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(20_000);
  });

  it('gives up on a server that does not answer', async () => {
    const { fetcher } = make(
      (_url, init) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)),
        ),
    );
    vi.useRealTimers();
    await expect(fetcher.text('https://api.test/x', { timeout: 20 })).rejects.toThrow(
      'did not answer in 0.02 s',
    );
  });

  it('stops all requests when the plugin stops', async () => {
    const { fetcher, stopper } = make(
      (_url, init) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)),
        ),
    );
    const task = fetcher.text('https://api.test/x');
    await vi.advanceTimersByTimeAsync(1);
    stopper.abort(new Error('stopped'));
    await expect(task).rejects.toThrow('stopped');
  });

  it('refuses an answer that is too large', async () => {
    const { fetcher } = make(
      () => new Response('x', { headers: { 'content-length': String(20 * 1024 * 1024) } }),
    );
    await expect(settle(fetcher.text('https://api.test/x'))).rejects.toThrow('more than 16 MB');
  });
});

describe('checking answers', () => {
  const shape = z.object({ games: z.array(z.object({ id: z.number() })) });

  it('names the place that is not as expected', async () => {
    const { fetcher } = make((url) =>
      url.endsWith('html') ? new Response('<html>') : Response.json({ games: [{ id: 'seven' }] }),
    );
    await expect(settle(fetcher.json('https://api.test/x', shape))).rejects.toThrow(
      'api.test sent something unexpected at games.0.id',
    );
    await expect(settle(fetcher.json('https://api.test/html', shape))).rejects.toThrow('did not send JSON');
  });
});
