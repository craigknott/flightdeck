import { hostPlugin, type TestAnswer, type TestRequest } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import type { Listing } from './draw.ts';
import markets from './index.ts';
import type { Quote } from './quote.ts';

const noon = '2026-12-23T18:00:00Z';
const seconds = (iso: string) => Date.parse(iso) / 1000;

const yahoo = (extra: Record<string, unknown> = {}, closes: (number | null)[] = [100, null, 102, 103]) => ({
  chart: {
    result: [
      {
        meta: {
          shortName: 'Example Corp',
          regularMarketPrice: 103,
          chartPreviousClose: 100,
          currentTradingPeriod: {
            regular: { start: seconds('2026-12-23T14:30:00Z'), end: seconds('2026-12-23T21:00:00Z') },
          },
          ...extra,
        },
        timestamp: closes.map((_, index) => seconds('2026-12-23T14:30:00Z') + index * 300),
        indicators: { quote: [{ close: closes }] },
      },
    ],
  },
});

const candles = (now: string, closes: number[]) =>
  closes.map((close, index) => [seconds(now) - (closes.length - 1 - index) * 900, 1, 2, close - 1, close, 5]);

const rates = {
  rates: { '2026-12-21': { USD: 1.07 }, '2026-12-22': { USD: 1.08 }, '2026-12-23': { USD: 1.062 } },
};

type Answers = Partial<Record<'yahoo' | 'coinbase' | 'frankfurter', (request: TestRequest) => TestAnswer>>;

const host = (symbols: string[], answers: Answers, config: Record<string, unknown> = {}, now = noon) =>
  hostPlugin(markets, {
    config: { symbols: symbols.map((symbol) => ({ symbol })), ...config },
    now,
    answer: (request) => {
      const { hostname } = request.url;
      if (hostname.includes('yahoo')) return answers.yahoo?.(request);
      return hostname.includes('coinbase') ? answers.coinbase?.(request) : answers.frankfurter?.(request);
    },
  });

const quotesOf = (plugin: ReturnType<typeof host>) =>
  plugin.items('list').flatMap(({ data }) => (data as Listing).quotes);

describe('markets', () => {
  it('reads a stock with its change, and skips the gaps in the chart', async () => {
    const plugin = host(['aapl'], { yahoo: () => yahoo() });
    await plugin.run();
    const [quote] = quotesOf(plugin);
    expect(quote).toMatchObject({ symbol: 'AAPL', name: 'Example Corp', price: 103, previous: 100 });
    expect(quote?.points).toEqual([100, 102, 103]);
    expect(quote?.live).toBe(true);
    expect(plugin.requests[0]?.url.pathname).toBe('/v8/finance/chart/AAPL');
    expect(plugin.signal('market-open')).toBe(true);
    expect(plugin.items('symbol').map(({ id }) => id)).toEqual(['AAPL']);
  });

  it('sends each kind of symbol to its own source', async () => {
    const plugin = host(['^GSPC', 'BTC-USD', 'EUR/USD', 'BRK-B'], {
      yahoo: () => yahoo(),
      coinbase: () => candles(noon, [50_000, 50_500, 49_000]),
      frankfurter: () => rates,
    });
    await plugin.run();
    expect(plugin.requests.map(({ url }) => `${url.hostname}${url.pathname}`)).toEqual([
      'query1.finance.yahoo.com/v8/finance/chart/%5EGSPC',
      'api.exchange.coinbase.com/products/BTC-USD/candles',
      'api.frankfurter.dev/v1/2026-11-08..',
      'query1.finance.yahoo.com/v8/finance/chart/BRK-B',
    ]);
    const [, coin, currency] = quotesOf(plugin);
    expect(coin).toMatchObject({ price: 49_000, previous: 49_999, span: '24h', live: true });
    expect(currency).toMatchObject({ price: 1.062, previous: 1.08, span: '30d', live: true });
  });

  it('shows only the list, marked closed, after the closing bell', async () => {
    const plugin = host(['AAPL'], { yahoo: () => yahoo() }, {}, '2026-12-23T22:00:00Z');
    await plugin.run();
    expect(plugin.signal('market-open')).toBe(false);
    expect(plugin.items('symbol')).toEqual([]);
    expect((plugin.items('list')[0]?.data as Listing).trading).toBe(false);
  });

  it('keeps a coin on the wall while the stock market is closed', async () => {
    const late = '2026-12-26T03:00:00Z';
    const plugin = host(
      ['AAPL', 'BTC-USD'],
      { yahoo: () => yahoo(), coinbase: () => candles(late, [50_000, 51_000]) },
      {},
      late,
    );
    await plugin.run();
    expect(plugin.items('symbol').map(({ id }) => id)).toEqual(['BTC-USD']);
    expect(plugin.signal('market-open')).toBe(false);
  });

  it('does not know whether a market is open when it follows only coins', async () => {
    const plugin = host(['BTC-USD'], { coinbase: () => candles(noon, [50_000, 51_000]) });
    await plugin.run();
    expect(plugin.signal('market-open')).toBeUndefined();
    expect((plugin.items('list')[0]?.data as Listing).trading).toBeUndefined();
  });

  it('survives a price without a chart, a name, or a session', async () => {
    const bare = { chart: { result: [{ meta: { regularMarketPrice: 12.5 }, indicators: { quote: [{}] } }] } };
    const plugin = host(['VTSAX'], { yahoo: () => bare });
    await plugin.run();
    const [quote] = quotesOf(plugin);
    expect(quote).toMatchObject({ name: 'VTSAX', price: 12.5, previous: 12.5, points: [], live: false });
    expect(() => plugin.render('list')).not.toThrow();
    expect(() => plugin.render('symbol', quote)).not.toThrow();
  });

  it('says which symbol is wrong and still shows the others', async () => {
    const plugin = host(['NOPE', 'BTC-USD'], {
      yahoo: () => undefined,
      coinbase: () => candles(noon, [50_000, 51_000]),
    });
    await plugin.run();
    await plugin.run();
    expect(quotesOf(plugin).map(({ symbol }) => symbol)).toEqual(['BTC-USD']);
    const warnings = plugin.logs.filter(({ level }) => level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('does not know the symbol "NOPE"');
  });

  it('fails the job with a plain sentence when no source answers', async () => {
    const plugin = host(['AAPL'], { yahoo: () => new Response('busy', { status: 500 }) });
    await expect(plugin.run()).rejects.toThrow('query1.finance.yahoo.com answered 500');
    expect(plugin.items('list')).toEqual([]);
    expect(plugin.signal('market-open')).toBeUndefined();
  });

  it('refuses coin prices that stopped an hour ago', async () => {
    const plugin = host(['BTC-USD'], { coinbase: () => candles('2026-12-23T16:30:00Z', [50_000, 51_000]) });
    await expect(plugin.run()).rejects.toThrow('no fresh price for "BTC-USD"');
  });

  it('drops a price when its source has been silent for too long', async () => {
    let up = true;
    const plugin = host(['AAPL'], { yahoo: () => (up ? yahoo() : new Response('', { status: 503 })) });
    await plugin.run();
    up = false;
    plugin.setNow('2026-12-23T18:15:00Z');
    await expect(plugin.run()).rejects.toThrow();
    expect(quotesOf(plugin)).toHaveLength(1);
    plugin.setNow('2026-12-23T18:21:00Z');
    expect(plugin.items('list')).toEqual([]);
    expect(plugin.items('symbol')).toEqual([]);
    expect(plugin.signal('market-open')).toBe(true);
    await expect(plugin.run()).rejects.toThrow();
    expect(plugin.signal('market-open')).toBeUndefined();
  });

  it('hides a currency whose last rate is from before the weekend', async () => {
    const monday = '2026-12-28T12:00:00Z';
    const friday = { rates: { '2026-12-23': { USD: 1.07 }, '2026-12-24': { USD: 1.08 } } };
    const plugin = host(['eur/usd'], { frankfurter: () => friday }, {}, monday);
    await plugin.run();
    expect(plugin.items('symbol')).toEqual([]);
    expect(quotesOf(plugin)).toHaveLength(1);
  });

  it('announces a large move once a day, and again on the next local day', async () => {
    const always = { regular: { start: 0, end: seconds('2030-01-01T00:00:00Z') } };
    const plugin = host(
      ['AAPL'],
      { yahoo: () => yahoo({ regularMarketPrice: 106, currentTradingPeriod: always }) },
      { move: 5 },
      '2026-12-24T05:50:00Z',
    );
    await plugin.run();
    await plugin.run();
    expect(plugin.alerts.map(({ options }) => options.id)).toEqual(['AAPL-up-2026-12-23']);
    plugin.setNow('2026-12-24T06:10:00Z');
    await plugin.run();
    expect(plugin.alerts.map(({ options }) => options.id)).toEqual([
      'AAPL-up-2026-12-23',
      'AAPL-up-2026-12-24',
    ]);
    expect((plugin.alerts[0]?.data as Quote).price).toBe(106);
  });

  it('stays quiet about moves unless asked, and about closed markets', async () => {
    const quiet = host(['AAPL'], { yahoo: () => yahoo({ regularMarketPrice: 150 }) });
    await quiet.run();
    expect(quiet.alerts).toEqual([]);
    const closed = host(
      ['AAPL'],
      { yahoo: () => yahoo({ regularMarketPrice: 150 }) },
      { move: 5 },
      '2026-12-23T23:00:00Z',
    );
    await closed.run();
    expect(closed.alerts).toEqual([]);
  });

  it('asks for a symbol when the list is empty', () => {
    const plugin = hostPlugin(markets, { config: { symbols: [] } });
    expect(plugin.instance.needs).toContain('Add a symbol');
  });

  it('spreads five symbols over two pages', async () => {
    const plugin = host(['A', 'B', 'C', 'D', 'E', 'a'], { yahoo: () => yahoo() });
    await plugin.run();
    expect(plugin.items('list').map(({ id, data }) => [id, (data as Listing).quotes.length])).toEqual([
      ['page-0', 3],
      ['page-1', 2],
    ]);
  });
});
