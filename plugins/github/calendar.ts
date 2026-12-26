import { addDays, z } from '@flightdeck/sdk';
import type { GitHub } from './api.ts';

export interface Day {
  readonly date: string;
  readonly level: number;
  readonly count: number | undefined;
}

export interface Calendar {
  readonly login: string;
  readonly total: number;
  readonly days: readonly Day[];
}

const levels = ['NONE', 'FIRST_QUARTILE', 'SECOND_QUARTILE', 'THIRD_QUARTILE', 'FOURTH_QUARTILE'];

const collection = z.object({
  login: z.string(),
  contributionsCollection: z.object({
    contributionCalendar: z.object({
      totalContributions: z.number(),
      weeks: z.array(
        z.object({
          contributionDays: z.array(
            z.object({ date: z.string(), contributionCount: z.number(), contributionLevel: z.string() }),
          ),
        }),
      ),
    }),
  }),
});

const graphAnswer = z.object({
  data: z.object({ viewer: collection.nullish(), user: collection.nullish() }).nullish(),
  errors: z.array(z.object({ message: z.string() })).nullish(),
});

const fields = `login contributionsCollection { contributionCalendar { totalContributions
  weeks { contributionDays { date contributionCount contributionLevel } } } }`;

export async function calendarWithToken(github: GitHub, login: string): Promise<Calendar> {
  const query =
    login === ''
      ? `query { viewer { ${fields} } }`
      : `query($login: String!) { user(login: $login) { ${fields} } }`;
  const { data, errors } = await github.ask('/graphql', graphAnswer, {
    method: 'POST',
    body: { query, variables: login === '' ? {} : { login } },
  });
  const found = data?.viewer ?? data?.user;
  if (!found)
    throw new Error(
      errors?.[0]?.message ?? `GitHub has no user named "${login}". Check the user name in the settings.`,
    );
  const { totalContributions: total, weeks } = found.contributionsCollection.contributionCalendar;
  const days = weeks.flatMap(({ contributionDays }) =>
    contributionDays.map(({ date, contributionCount: count, contributionLevel }) => ({
      date,
      count,
      level: Math.max(0, levels.indexOf(contributionLevel)),
    })),
  );
  return { login: found.login, total, days };
}

const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

export function calendarFromPage(page: string, login: string): Calendar {
  const counts = new Map<string, number>();
  for (const [, cell = '', words = ''] of page.matchAll(
    /<tool-tip[^>]*\sfor="([^"]+)"[^>]*>\s*(\S+)\s+contribution/g,
  ))
    counts.set(cell, words === 'No' ? 0 : Number(words.replaceAll(',', '')));
  const days = [...page.matchAll(/<td\s[^>]*>/g)]
    .flatMap(([tag]): Day[] => {
      const [date, level, id] = ['data-date', 'data-level', 'id'].map((name) => attribute(tag, name));
      if (date === undefined || level === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
      const count = counts.get(id ?? '');
      return [
        { date, level: Math.min(4, Number(level) || 0), count: Number.isFinite(count) ? count : undefined },
      ];
    })
    .sort((a, b) => a.date.localeCompare(b.date));
  if (days.length === 0)
    throw new Error(
      `GitHub shows no contribution calendar for "${login}". Check the user name in the settings.`,
    );
  const [, written] = /([\d,]+)\s+contributions?\s+in\s/.exec(page) ?? [];
  const summed = days.reduce((sum, { count = 0 }) => sum + count, 0);
  return { login, total: written === undefined ? summed : Number(written.replaceAll(',', '')), days };
}

export function streakOf(days: readonly Day[], today: string): number {
  const active = new Set(days.filter(({ level }) => level > 0).map(({ date }) => date));
  let day = active.has(today) ? today : addDays(today, -1);
  let length = 0;
  while (active.has(day)) {
    length += 1;
    day = addDays(day, -1);
  }
  return length;
}

export const countOn = (days: readonly Day[], date: string): number | undefined => {
  const day = days.find((one) => one.date === date);
  return day === undefined ? undefined : (day.count ?? (day.level === 0 ? 0 : undefined));
};
