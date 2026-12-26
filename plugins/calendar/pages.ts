import { addDays, type Format, type ScreenItem } from '@flightdeck/sdk';
import type { Occurrence } from './feed.ts';

export interface Entry extends Occurrence {
  readonly calendar: string;
  readonly color: string;
  readonly kind: 'timed' | 'day' | 'birthday';
}

export interface AgendaPage {
  readonly date: string;
  readonly rows: readonly Entry[];
  readonly page: number;
  readonly pages: number;
}

export interface Block {
  readonly from: number;
  readonly to: number;
  readonly color: string;
  readonly lane: number;
  readonly lanes: number;
  readonly until: number;
}

export interface Band {
  readonly from: number;
  readonly to: number;
  readonly row: number;
  readonly color: string;
  readonly kind: Entry['kind'];
}

export interface Week {
  readonly dates: readonly string[];
  readonly blocks: readonly (readonly Block[])[];
  readonly bands: readonly Band[];
}

export const rowsPerPage = 4;
const mostPages = 3;
const weekLength = 7;
const bandRows = 2;
const minute = 60_000;

const onDay = (entry: Entry, date: string) => entry.day <= date && entry.lastDay >= date;
const rank = ({ kind }: Entry) => (kind === 'birthday' ? 0 : kind === 'day' ? 1 : 2);

export function agendaPages(entries: readonly Entry[], now: Date, format: Format): ScreenItem<AgendaPage>[] {
  const today = format.local(now).date;
  return [today, addDays(today, 1)].flatMap((date, offset) => {
    const rows = entries
      .filter((entry) => onDay(entry, date) && entry.end > now.getTime())
      .sort((one, two) => rank(one) - rank(two) || one.start - two.start);
    const pages = Math.min(mostPages, Math.ceil(rows.length / rowsPerPage));
    return Array.from({ length: pages }, (_, page) => ({
      id: `${offset === 0 ? 'today' : 'tomorrow'}-${page + 1}`,
      data: { date, rows: rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage), page, pages },
    }));
  });
}

export function nextPages(
  entries: readonly Entry[],
  now: Date,
  format: Format,
  days: number,
): ScreenItem<Entry>[] {
  const [ms, today] = [now.getTime(), format.local(now).date];
  const last = addDays(today, days);
  const open = entries.filter((entry) => entry.end > ms && entry.day <= last);
  const timed = open.filter(({ allDay }) => !allDay);
  const running = timed.find(({ start }) => start <= ms);
  const coming = timed.find(({ start }) => start > ms) ?? open.find(({ day }) => day > today);
  return [running, coming].flatMap((entry) => (entry ? [{ id: entry.id, data: entry }] : []));
}

function laned(blocks: readonly Omit<Block, 'lane' | 'lanes'>[]): Block[] {
  const ends: number[] = [];
  const placed = [...blocks]
    .sort((one, two) => one.from - two.from)
    .map((block) => {
      const free = ends.findIndex((end) => end <= block.from);
      const lane = free === -1 ? ends.length : free;
      ends[lane] = block.to;
      return { ...block, lane };
    });
  return placed.map((block) => ({ ...block, lanes: ends.length }));
}

function bandsOf(entries: readonly Entry[], dates: readonly string[], format: Format): Band[] {
  const [first = '', last = ''] = [dates[0], dates.at(-1)];
  const reach: number[] = [];
  return entries
    .filter((entry) => entry.allDay && entry.day <= last && entry.lastDay >= first)
    .sort((one, two) => rank(two) - rank(one) || one.start - two.start)
    .flatMap(({ day, lastDay, color, kind }) => {
      const from = Math.max(0, format.daysUntil(day, first));
      const to = Math.min(dates.length - 1, format.daysUntil(lastDay, first));
      const free = reach.findIndex((end) => end < from);
      const row = free === -1 ? reach.length : free;
      if (row >= bandRows) return [];
      reach[row] = to;
      return [{ from, to, row, color, kind }];
    });
}

export function weekPages(entries: readonly Entry[], now: Date, format: Format): ScreenItem<Week>[] {
  const today = format.local(now).date;
  const dates = Array.from({ length: weekLength }, (_, index) => addDays(today, index));
  const blocks = dates.map((date) => {
    const [opens, closes] = [format.instant(date).getTime(), format.instant(addDays(date, 1)).getTime()];
    const shown = entries
      .filter(
        (entry) => !entry.allDay && entry.start < closes && Math.max(entry.end, entry.start + 1) > opens,
      )
      .map(({ start, end, color }) => ({
        from: Math.max(0, Math.round((start - opens) / minute)),
        to: Math.min(24 * 60, Math.round((end - opens) / minute)),
        color,
        until: end,
      }));
    return laned(shown);
  });
  const bands = bandsOf(entries, dates, format);
  const empty = bands.length === 0 && blocks.every((day) => day.length === 0);
  return empty ? [] : [{ id: 'week', data: { dates, blocks, bands } }];
}
