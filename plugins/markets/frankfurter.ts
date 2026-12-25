import { addDays, z } from '@flightdeck/sdk';
import { isMissing, type Reader } from './quote.ts';

export const frankfurterHost = 'api.frankfurter.dev';

const answer = z.object({ rates: z.record(z.string(), z.record(z.string(), z.number())) });
const pair = /^([A-Z]{3})\/([A-Z]{3})$/;
const freshFor = 30 * 3_600_000;

export const isCurrencyPair = (symbol: string): boolean => pair.test(symbol);

export const readFrankfurter: Reader = async (fetch, symbol, now) => {
  const [, base = '', quote = ''] = pair.exec(symbol) ?? [];
  const from = addDays(now.toISOString().slice(0, 10), -45);
  const { rates } = await fetch
    .json(`https://${frankfurterHost}/v1/${from}..`, answer, {
      query: { base, symbols: quote },
      maxAge: '1h',
    })
    .catch((cause: unknown) => {
      if (!isMissing(cause)) throw cause;
      throw new Error(`The European Central Bank has no rate for "${symbol}". Check it in the settings.`);
    });
  const days = Object.entries(rates)
    .flatMap(([date, values]) => {
      const rate = values[quote];
      return rate === undefined ? [] : [{ date, rate }];
    })
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-30);
  const last = days.at(-1);
  if (!last) throw new Error(`The European Central Bank has no rate for "${symbol}" right now.`);
  return {
    symbol,
    name: symbol,
    price: last.rate,
    previous: days.at(-2)?.rate ?? last.rate,
    points: days.map(({ rate }) => rate),
    part: 1,
    span: '30d',
    live: now.getTime() - Date.parse(`${last.date}T15:00:00Z`) < freshFor,
  };
};
