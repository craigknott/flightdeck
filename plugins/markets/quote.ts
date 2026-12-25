import type { Fetcher } from '@flightdeck/sdk';

export type Span = 'day' | '24h' | '30d';

export interface Reading {
  readonly symbol: string;
  readonly name: string;
  readonly price: number;
  readonly previous: number;
  readonly points: readonly number[];
  readonly part: number;
  readonly span: Span;
  readonly live: boolean;
}

export interface Quote extends Reading {
  readonly read: number;
}

export type Reader = (fetch: Fetcher, symbol: string, now: Date) => Promise<Reading>;

export const changeOf = ({ price, previous }: Pick<Quote, 'price' | 'previous'>): number =>
  previous === 0 ? 0 : ((price - previous) / previous) * 100;

export const isMissing = (cause: unknown): boolean =>
  cause instanceof Error && 'status' in cause && (cause.status === 404 || cause.status === 400);

export const finite = (values: readonly (number | null | undefined)[]): number[] =>
  values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
