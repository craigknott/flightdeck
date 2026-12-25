import { z } from '@flightdeck/sdk';
import { isMissing, type Reader } from './quote.ts';

export const coinbaseHost = 'api.exchange.coinbase.com';

const quarterHour = 900;
const day = 86_400;
const candle = z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]).rest(z.unknown());
const answer = z.array(candle);

export const isCoinPair = (symbol: string): boolean =>
  /^[A-Z0-9]{2,10}-(USD|EUR|GBP|USDT|USDC)$/.test(symbol);

export const readCoinbase: Reader = async (fetch, symbol, now) => {
  const address = `https://${coinbaseHost}/products/${encodeURIComponent(symbol)}/candles`;
  const candles = await fetch
    .json(address, answer, { query: { granularity: quarterHour } })
    .catch((cause: unknown) => {
      if (!isMissing(cause)) throw cause;
      throw new Error(`Coinbase does not trade "${symbol}". Check it in the settings.`);
    });
  const since = now.getTime() / 1000 - day;
  const recent = candles.filter(([time]) => time >= since - quarterHour).sort(([a], [b]) => a - b);
  const [first] = recent;
  const last = recent.at(-1);
  if (!first || !last || last[0] < since + day - 4 * quarterHour)
    throw new Error(`Coinbase has no fresh price for "${symbol}" right now.`);
  return {
    symbol,
    name: symbol.split('-')[0] ?? symbol,
    price: last[4],
    previous: first[3],
    points: recent.map(([, , , , close]) => close),
    part: 1,
    span: '24h',
    live: true,
  };
};
