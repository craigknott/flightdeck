import { z } from '@flightdeck/sdk';
import { finite, isMissing, type Reader } from './quote.ts';

export const yahooHost = 'query1.finance.yahoo.com';

const answer = z.object({
  chart: z.object({
    result: z
      .array(
        z.object({
          meta: z.object({
            shortName: z.string().nullish(),
            regularMarketPrice: z.number().nullish(),
            chartPreviousClose: z.number().nullish(),
            previousClose: z.number().nullish(),
            currentTradingPeriod: z
              .object({ regular: z.object({ start: z.number(), end: z.number() }) })
              .nullish(),
          }),
          timestamp: z.array(z.number()).nullish(),
          indicators: z.object({
            quote: z.array(z.object({ close: z.array(z.number().nullable()).nullish() })),
          }),
        }),
      )
      .nullish(),
  }),
});

export const readYahoo: Reader = async (fetch, symbol, now) => {
  const address = `https://${yahooHost}/v8/finance/chart/${encodeURIComponent(symbol)}`;
  const { chart } = await fetch
    .json(address, answer, { query: { interval: '5m', range: '1d' } })
    .catch((cause: unknown) => {
      if (!isMissing(cause)) throw cause;
      throw new Error(`Yahoo Finance does not know the symbol "${symbol}". Check it in the settings.`);
    });
  const [first] = chart.result ?? [];
  const price = first?.meta.regularMarketPrice;
  if (!first || typeof price !== 'number')
    throw new Error(`Yahoo Finance has no price for "${symbol}" right now.`);
  const { meta, timestamp, indicators } = first;
  const points = finite(indicators.quote[0]?.close ?? []);
  const session = meta.currentTradingPeriod?.regular;
  const seconds = now.getTime() / 1000;
  const live = session !== undefined && seconds >= session.start && seconds < session.end;
  const last = timestamp?.at(-1);
  const part =
    live && last !== undefined ? (last - session.start) / Math.max(1, session.end - session.start) : 1;
  return {
    symbol,
    name: meta.shortName ?? symbol,
    price,
    previous: meta.chartPreviousClose ?? meta.previousClose ?? points[0] ?? price,
    points,
    part: Math.min(1, Math.max(0.05, part)),
    span: 'day',
    live,
  };
};
