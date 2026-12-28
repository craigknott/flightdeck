import { definePlugin, field, noise, type ScreenItem, z } from '@flightdeck/sdk';
import { coinbaseHost, isCoinPair, readCoinbase } from './coinbase.ts';
import { drawList, drawSymbol, type Listing } from './draw.ts';
import { frankfurterHost, isCurrencyPair, readFrankfurter } from './frankfurter.ts';
import { changeOf, type Quote, type Reader } from './quote.ts';
import { readYahoo, yahooHost } from './yahoo.ts';

const entry = z.object({
  symbol: field.text('Symbol', {
    placeholder: 'AAPL',
    max: 20,
    description:
      'A stock, fund, or index as Yahoo Finance writes it (AAPL, VTI, ^GSPC), a coin with a dash (BTC-USD), or two currencies with a slash (EUR/USD).',
  }),
  name: field.text('Short name', { placeholder: 'Apple', max: 14 }),
});

const config = z.object({
  symbols: field.list('Symbols', entry, {
    itemName: 'Symbol',
    max: 12,
    description:
      'Coins come from Coinbase and currencies from the European Central Bank, once a day. Everything else comes from Yahoo Finance, which is not an official service and can stop working.',
    fallback: [
      { symbol: '^GSPC', name: 'S&P 500' },
      { symbol: '^DJI', name: 'Dow' },
      { symbol: '^IXIC', name: 'Nasdaq' },
      { symbol: 'BTC-USD', name: 'Bitcoin' },
    ],
  }),
  move: field.number('Announce a move of more than', {
    fallback: 0,
    min: 0,
    max: 50,
    step: 0.5,
    unit: '%',
    description: 'Interrupts the wall once a day for each symbol. 0 turns the announcement off.',
  }),
});

const minute = 60_000;
const perPage = 4;
const remembered = 60;

const readerOf = (symbol: string): Reader =>
  isCurrencyPair(symbol) ? readFrankfurter : isCoinPair(symbol) ? readCoinbase : readYahoo;

const staleAfter = ({ live }: Quote) => (live ? 20 : 100) * minute;

const curve = (seed: number, from: number, to: number, swing: number, count = 60) =>
  Array.from({ length: count }, (_, index) => {
    const part = index / (count - 1);
    return from + (to - from) * part + (noise(part * 7, seed) - 0.5) * swing * Math.sin(part * Math.PI);
  });

const sample = (quote: Omit<Quote, 'read' | 'symbol'>): Quote => ({ ...quote, symbol: quote.name, read: 0 });

const samples = {
  index: sample({
    name: 'S&P 500',
    price: 7430.93,
    previous: 7378.44,
    points: curve(3, 7391, 7430.93, 60, 44),
    part: 0.58,
    span: 'day',
    live: true,
  }),
  dow: sample({
    name: 'Dow',
    price: 51_204.17,
    previous: 51_390.02,
    points: curve(5, 51_350, 51_204.17, 420),
    part: 1,
    span: 'day',
    live: true,
  }),
  nasdaq: sample({
    name: 'Nasdaq',
    price: 24_811.6,
    previous: 24_811.6,
    points: curve(8, 24_790, 24_811.6, 200),
    part: 1,
    span: 'day',
    live: false,
  }),
  coin: sample({
    name: 'Bitcoin',
    price: 104_879.85,
    previous: 109_024.07,
    points: curve(11, 109_024.07, 104_879.85, 5200, 96),
    part: 1,
    span: '24h',
    live: true,
  }),
  currency: sample({
    name: 'EUR/USD',
    price: 1.0695,
    previous: 1.0712,
    points: curve(17, 1.099, 1.0695, 0.02, 30),
    part: 1,
    span: '30d',
    live: true,
  }),
  long: sample({
    name: 'Berkshire Hathaway Class A',
    price: 1_742_310,
    previous: 1_548_002.5,
    points: [],
    part: 1,
    span: 'day',
    live: false,
  }),
} satisfies Record<string, Quote>;

export default definePlugin({
  sdk: 1,
  id: 'markets',
  name: 'Markets',
  summary: 'Stocks, funds, indexes, currencies, and coins with the change of the day and a small chart.',
  icon: 'chart',
  category: 'news',
  network: [yahooHost, coinbaseHost, frankfurterHost],
  pace: { [yahooHost]: '2s', [coinbaseHost]: '1s', [frankfurterHost]: '2s' },
  credits: [
    { name: 'Yahoo Finance', url: 'https://finance.yahoo.com' },
    { name: 'Coinbase Exchange', url: 'https://docs.cdp.coinbase.com/exchange/introduction/welcome' },
    { name: 'Frankfurter (European Central Bank rates)', url: 'https://frankfurter.dev' },
  ],
  config,
  setup: (wall) => {
    const { move } = wall.config;
    const wanted = wall.config.symbols
      .map(({ symbol, name }) => ({ symbol: symbol.toUpperCase(), name }))
      .filter(
        ({ symbol }, index, all) => symbol !== '' && all.findIndex((one) => one.symbol === symbol) === index,
      );
    if (wanted.length === 0) wall.needs('Add a symbol in the settings, such as AAPL, BTC-USD, or EUR/USD.');

    let quotes: readonly Quote[] = [];
    const complaints = new Map<string, string>();
    const announced = new Set(wall.storage.get('announced', z.array(z.string())) ?? []);

    const fresh = () => {
      const now = wall.now().getTime();
      return quotes.filter((quote) => now - quote.read < staleAfter(quote));
    };
    const trading = () => {
      const sessions = fresh().filter(({ span }) => span === 'day');
      return sessions.length === 0 ? undefined : sessions.some(({ live }) => live);
    };

    const symbolScreen = wall.screen<Quote>('symbol', {
      name: 'One symbol',
      summary: 'Price, change, and the chart of the day. Shown while its market is open.',
      seconds: 10,
      samples: [
        { name: 'Index, market open', data: samples.index },
        { name: 'Coin, large number', data: samples.coin },
        { name: 'Index, down at the close', data: samples.dow },
        { name: 'Currency, 30 days', data: samples.currency },
        { name: 'Long name, no chart', data: samples.long },
      ],
      items: (): readonly ScreenItem<Quote>[] =>
        fresh()
          .filter(({ live }) => live)
          .map((quote) => ({ id: quote.symbol, data: quote })),
      render: drawSymbol,
    });

    wall.screen<Listing>('list', {
      name: 'All symbols',
      still: true,
      summary: 'Four symbols on a page, and whether the market is open.',
      seconds: 10,
      samples: [
        {
          name: 'Market open',
          data: {
            trading: true,
            quotes: [samples.index, samples.dow, { ...samples.nasdaq, live: true }, samples.coin],
          },
        },
        {
          name: 'Market closed, long names',
          data: {
            trading: false,
            quotes: [samples.long, samples.currency, { ...samples.coin, price: 0.4821, previous: 0.6103 }],
          },
        },
      ],
      items: () => {
        const shown = fresh();
        const pages = Math.ceil(shown.length / perPage);
        const each = Math.ceil(shown.length / Math.max(1, pages));
        return Array.from({ length: pages }, (_, page) => ({
          id: `page-${page}`,
          data: { quotes: shown.slice(page * each, (page + 1) * each), trading: trading() },
        }));
      },
      render: drawList,
    });

    const open = wall.signal('market-open', { name: 'A stock market you follow is open', type: 'boolean' });

    const announce = (quote: Quote) => {
      const change = changeOf(quote);
      if (move === 0 || !quote.live || Math.abs(change) < move) return;
      const id = `${quote.symbol}-${change > 0 ? 'up' : 'down'}-${wall.format.local(wall.now()).date}`;
      if (announced.has(id)) return;
      announced.add(id);
      wall.storage.set('announced', [...announced].slice(-remembered));
      symbolScreen.alert(quote, { id, seconds: 15, cooldown: '12h' });
    };

    const complain = (symbol: string, message: string | undefined) => {
      if (message !== undefined && complaints.get(symbol) !== message) wall.log.warn(message);
      if (message === undefined) complaints.delete(symbol);
      else complaints.set(symbol, message);
    };

    wall.job('quotes', { every: () => (trading() === true ? '5m' : '20m') }, async () => {
      const now = wall.now();
      const results = await Promise.allSettled(
        wanted.map(async ({ symbol, name }): Promise<Quote> => {
          const reading = await readerOf(symbol)(wall.fetch, symbol, now);
          return { ...reading, name: name || reading.name, read: now.getTime() };
        }),
      );
      quotes = wanted.flatMap(({ symbol }, index) => {
        const result = results[index];
        const failed = result?.status === 'rejected';
        complain(symbol, failed ? String((result.reason as Error).message) : undefined);
        const quote =
          result?.status === 'fulfilled' ? result.value : quotes.find((old) => old.symbol === symbol);
        return quote ? [quote] : [];
      });
      open.set(trading());
      quotes.filter(({ read }) => read === now.getTime()).forEach(announce);
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length === wanted.length) throw failures[0]?.reason;
    });
  },
});
