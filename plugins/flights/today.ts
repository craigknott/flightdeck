import { z } from '@flightdeck/sdk';
import type { Best, Day } from './model.ts';

const best = z.object({ value: z.number(), who: z.string() });

export const tallyShape = z.object({
  date: z.string(),
  seen: z.array(z.string()),
  hours: z.array(z.number()).length(24),
  highest: best.nullable(),
  fastest: best.nullable(),
  farthest: best.nullable(),
  rare: z.string().nullable(),
});

export type Tally = z.output<typeof tallyShape>;

export interface Entry {
  readonly hex: string;
  readonly title: string;
  readonly kind: string;
  readonly rare: boolean;
  readonly feet: number | null;
  readonly kmh: number;
  readonly origin: Best | null;
}

const mostAircraft = 5000;

export const emptyTally = (date: string): Tally => ({
  date,
  seen: [],
  hours: Array.from({ length: 24 }, () => 0),
  highest: null,
  fastest: null,
  farthest: null,
  rare: null,
});

const better = (old: Best | null, value: number | null, who: string): Best | null =>
  value !== null && value > (old?.value ?? 0) ? { value, who } : old;

export function tallied(tally: Tally, entries: readonly Entry[], hour: number): Tally {
  const known = new Set(tally.seen);
  const fresh = entries.filter(({ hex }) => !known.has(hex));
  const room = Math.max(0, mostAircraft - tally.seen.length);
  const added = [...new Set(fresh.map(({ hex }) => hex))].slice(0, room);
  let { highest, fastest, farthest, rare } = tally;
  for (const { title, kind, feet, kmh, origin, ...entry } of entries) {
    highest = better(highest, feet, title);
    fastest = better(fastest, feet === null ? null : kmh, title);
    farthest = better(farthest, origin?.value ?? null, origin?.who ?? '');
    if (entry.rare) rare = kind;
  }
  return {
    date: tally.date,
    seen: [...tally.seen, ...added],
    hours: tally.hours.map((count, index) => (index === hour ? count + added.length : count)),
    highest,
    fastest,
    farthest,
    rare,
  };
}

export const dayOf = (tally: Tally, hour: number): Day => ({
  count: tally.seen.length,
  hours: tally.hours,
  hour,
  highest: tally.highest,
  fastest: tally.fastest,
  farthest: tally.farthest,
  rare: tally.rare,
});
