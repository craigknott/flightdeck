import { type Fetcher, type Span, z } from '@flightdeck/sdk';
import {
  type Club,
  type Game,
  type LeagueKey,
  leagues,
  type Phase,
  type Row,
  type Situation,
  type Table,
  type Team,
} from './model.ts';

export const hosts = ['site.api.espn.com', 'a.espncdn.com'] as const;
export const credit = { name: 'ESPN', url: 'https://www.espn.com' };

const site = 'https://site.api.espn.com/apis';

const paths: Readonly<Record<LeagueKey, string>> = {
  nba: 'basketball/nba',
  wnba: 'basketball/wnba',
  nfl: 'football/nfl',
  mlb: 'baseball/mlb',
  nhl: 'hockey/nhl',
  mls: 'soccer/usa.1',
  nwsl: 'soccer/usa.nwsl',
  epl: 'soccer/eng.1',
  ucl: 'soccer/uefa.champions',
  laliga: 'soccer/esp.1',
  bundesliga: 'soccer/ger.1',
  seriea: 'soccer/ita.1',
  ligue1: 'soccer/fra.1',
  ligamx: 'soccer/mex.1',
  cfb: 'football/college-football',
  mcbb: 'basketball/mens-college-basketball',
  wcbb: 'basketball/womens-college-basketball',
};

const everyGame: Partial<Record<LeagueKey, number>> = { cfb: 80, mcbb: 50, wcbb: 50 };

const text = z.string().nullish();
const count = z.number().nullish();
const flag = z.boolean().nullish();

const teamShape = z.object({
  id: z.string(),
  abbreviation: text,
  shortDisplayName: text,
  displayName: text,
  color: text,
  logo: text,
  logoDark: text,
  logos: z.array(z.object({ href: z.string(), rel: z.array(z.string()).nullish() })).nullish(),
});

const statusShape = z.object({
  clock: count,
  displayClock: text,
  period: count,
  type: z.object({ name: text, state: z.string(), shortDetail: text }),
});

const competitorShape = z.object({
  homeAway: text,
  team: teamShape,
  score: z.union([z.string(), z.object({ displayValue: text })]).nullish(),
  shootoutScore: count,
  winner: flag,
  records: z.array(z.object({ type: text, summary: text })).nullish(),
  record: z.array(z.object({ type: text, displayValue: text })).nullish(),
  curatedRank: z.object({ current: count }).nullish(),
});

const eventShape = z.object({
  id: z.string(),
  date: z.string(),
  competitions: z
    .array(
      z.object({
        timeValid: flag,
        competitors: z.array(competitorShape),
        status: statusShape.nullish(),
        broadcasts: z
          .array(
            z.object({
              market: z.union([z.string(), z.object({ type: text })]).nullish(),
              names: z.array(z.string()).nullish(),
              media: z.object({ shortName: text }).nullish(),
            }),
          )
          .nullish(),
        notes: z.array(z.object({ headline: text })).nullish(),
        series: z.object({ summary: text }).nullish(),
        format: z.object({ regulation: z.object({ periods: count }).nullish() }).nullish(),
        situation: z
          .object({
            possession: text,
            shortDownDistanceText: text,
            possessionText: text,
            outs: count,
            onFirst: flag,
            onSecond: flag,
            onThird: flag,
            lastPlay: z.object({ probability: z.object({ homeWinPercentage: count }).nullish() }).nullish(),
          })
          .nullish(),
      }),
    )
    .min(1),
  status: statusShape.nullish(),
});

const eventList = z.object({ events: z.array(z.unknown()).nullish() });

const teamList = z.object({
  sports: z.array(
    z.object({ leagues: z.array(z.object({ teams: z.array(z.object({ team: teamShape })) })) }),
  ),
});

const entryShape = z.object({
  team: teamShape,
  stats: z.array(z.object({ name: text, type: text, value: count, displayValue: text })),
});

const groupShape = z.object({
  name: text,
  abbreviation: text,
  standings: z.object({ entries: z.array(entryShape).nullish() }).nullish(),
});

const standingsShape = groupShape.extend({
  children: z.array(groupShape.extend({ children: z.array(groupShape).nullish() })).nullish(),
});

type TeamShape = z.output<typeof teamShape>;
type EventShape = z.output<typeof eventShape>;
type Competitor = z.output<typeof competitorShape>;

const logoOf = ({ logo, logoDark, logos }: TeamShape): string => {
  const has = (...marks: string[]) => logos?.find(({ rel }) => marks.every((mark) => rel?.includes(mark)));
  const best =
    logoDark ?? has('scoreboard', 'dark')?.href ?? has('dark')?.href ?? logo ?? logos?.[0]?.href ?? '';
  if (!URL.canParse(best)) return '';
  const { hostname, pathname } = new URL(best);
  if (hostname !== 'a.espncdn.com') return '';
  return pathname.startsWith('/i/') ? `https://a.espncdn.com/combiner/i?img=${pathname}&h=80&w=80` : best;
};

const clubOf = (league: LeagueKey, team: TeamShape): Club => ({
  id: `${league}:${team.id}`,
  code: (team.abbreviation ?? team.shortDisplayName ?? 'TBD').toUpperCase().slice(0, 5),
  name: team.shortDisplayName ?? team.displayName ?? team.abbreviation ?? 'TBD',
  color: /^[0-9a-f]{6}$/i.test(team.color ?? '') ? `#${team.color}` : '',
  logo: logoOf(team),
});

const numberIn = (value: string | null | undefined): number | undefined =>
  value != null && /^\d+$/.test(value.trim()) ? Number(value) : undefined;

const scoreOf = ({ score }: Competitor): number | undefined =>
  numberIn(typeof score === 'string' ? score : score?.displayValue);

const recordOf = ({ records, record }: Competitor): string => {
  const whole = records?.find(({ type }) => type === 'total') ?? records?.[0];
  const season = record?.find(({ type }) => type === 'total') ?? record?.[0];
  return whole?.summary ?? season?.displayValue ?? '';
};

const stopped = /POSTPONED|CANCEL|SUSPENDED|ABANDONED/;

const phaseOf = (name: string, state: string): Phase => {
  if (stopped.test(name)) return 'off';
  return state === 'in' ? 'live' : state === 'post' ? 'after' : 'before';
};

function stageOf(phase: Phase, name: string, detail: string, clock: string): [stage: string, clock: string] {
  if (phase === 'before') return [name.includes('DELAY') ? 'DELAYED' : '', ''];
  if (phase !== 'live') return [detail.toUpperCase(), ''];
  const [first = '', ...rest] = detail.split(' - ');
  if (rest.length > 0) return [rest.join(' ').toUpperCase(), first];
  return detail === clock || /^\d+'/.test(detail) ? ['', detail] : [detail.toUpperCase(), ''];
}

function tvOf(broadcasts: EventShape['competitions'][number]['broadcasts']): string {
  const national = (broadcasts ?? []).filter(({ market }) => {
    const kind = typeof market === 'string' ? market : market?.type;
    return kind?.toLowerCase() === 'national';
  });
  const names = national.flatMap(({ names, media }) => [...(names ?? []), media?.shortName ?? '']);
  const [first = '', second = ''] = [...new Set(names.filter(Boolean))];
  return second !== '' && first.length + second.length <= 8 ? `${first}/${second}` : first;
}

function situationOf(
  situation: EventShape['competitions'][number]['situation'],
  home: Competitor,
  away: Competitor,
): Situation {
  if (!situation) return {};
  const { possession, onFirst, onSecond, onThird, outs } = situation;
  const holder = possession === home.team.id ? 'home' : possession === away.team.id ? 'away' : undefined;
  const onBase = [onFirst, onSecond, onThird];
  return {
    possession: holder,
    down: situation.shortDownDistanceText ?? undefined,
    spot: situation.possessionText ?? undefined,
    bases: onBase.some((base) => base != null)
      ? [onFirst === true, onSecond === true, onThird === true]
      : undefined,
    outs: outs ?? undefined,
    homeChance: situation.lastPlay?.probability?.homeWinPercentage ?? undefined,
  };
}

function gameOf(
  league: LeagueKey,
  event: EventShape,
  seen: number,
  known: ReadonlyMap<string, Club>,
): Game | undefined {
  const [competition] = event.competitions;
  const home = competition?.competitors.find(({ homeAway }) => homeAway === 'home');
  const away = competition?.competitors.find(({ homeAway }) => homeAway === 'away');
  const status = competition?.status ?? event.status;
  if (!competition || !home || !away || !status || !Number.isFinite(Date.parse(event.date))) return undefined;
  const name = status.type.name ?? '';
  const phase = phaseOf(name, status.type.state);
  const scored = phase === 'live' || phase === 'after';
  const [stage, clock] = stageOf(phase, name, status.type.shortDetail ?? '', status.displayClock ?? '');
  const teamOf = (side: Competitor): Team => {
    const club = clubOf(league, side.team);
    const listed = known.get(club.id);
    const rank = side.curatedRank?.current ?? undefined;
    return {
      ...club,
      color: club.color || (listed?.color ?? ''),
      logo: club.logo || (listed?.logo ?? ''),
      record: recordOf(side),
      rank: rank !== undefined && rank >= 1 && rank <= 25 ? rank : undefined,
      score: scored ? scoreOf(side) : undefined,
      shootout: scored ? (side.shootoutScore ?? undefined) : undefined,
      winner: phase === 'after' && side.winner === true,
    };
  };
  return {
    id: `${league}:${event.id}`,
    league,
    start: new Date(event.date).toISOString(),
    timed: competition.timeValid !== false,
    phase,
    stage,
    clock,
    period: status.period ?? 0,
    periods: competition.format?.regulation?.periods ?? leagues[league].periods,
    left: phase === 'live' ? (status.clock ?? undefined) : undefined,
    home: teamOf(home),
    away: teamOf(away),
    tv: tvOf(competition.broadcasts),
    note: competition.notes?.[0]?.headline ?? competition.series?.summary ?? '',
    situation: phase === 'live' ? situationOf(competition.situation, home, away) : {},
    seen,
  };
}

function gamesOf(
  league: LeagueKey,
  events: readonly unknown[],
  seen: number,
  known: ReadonlyMap<string, Club> = new Map(),
): Game[] {
  const games = events.flatMap((event) => {
    const read = eventShape.safeParse(event);
    const game = read.success ? gameOf(league, read.data, seen, known) : undefined;
    return game ? [game] : [];
  });
  if (events.length > 0 && games.length === 0)
    throw new Error('ESPN changed the form of its scores, so they cannot be read. Look for an update.');
  return games;
}

export const boardDays = (from: Date, to: Date): string[] => {
  const dayOf = (when: Date) =>
    Temporal.Instant.fromEpochMilliseconds(when.getTime())
      .toZonedDateTimeISO('America/New_York')
      .toPlainDate();
  const [first, last] = [dayOf(from), dayOf(to)];
  const span = Math.max(0, Math.min(10, first.until(last).days));
  return Array.from({ length: span + 1 }, (_, index) => first.add({ days: index }).toString());
};

export interface BoardOptions {
  readonly maxAge: Span;
  readonly everyGame: boolean;
  readonly seen: number;
}

export async function readBoard(
  fetch: Fetcher,
  league: LeagueKey,
  day: string,
  { maxAge, everyGame: whole, seen }: BoardOptions,
): Promise<Game[]> {
  const { events } = await fetch.json(`${site}/site/v2/sports/${paths[league]}/scoreboard`, eventList, {
    query: { dates: day.replaceAll('-', ''), limit: 400, groups: whole ? everyGame[league] : undefined },
    maxAge,
  });
  return gamesOf(league, events ?? [], seen);
}

export interface Listing extends Club {
  readonly title: string;
}

export async function readClubs(fetch: Fetcher, league: LeagueKey): Promise<Listing[]> {
  const { sports } = await fetch.json(`${site}/site/v2/sports/${paths[league]}/teams`, teamList, {
    query: { limit: 1000 },
    maxAge: '7d',
    staleFor: '60d',
  });
  return sports.flatMap((sport) =>
    sport.leagues.flatMap(({ teams }) =>
      teams.map(({ team }) => {
        const club = clubOf(league, team);
        return { ...club, title: team.displayName ?? club.name };
      }),
    ),
  );
}

export async function readSchedule(
  fetch: Fetcher,
  league: LeagueKey,
  club: string,
  seen: number,
  known: ReadonlyMap<string, Club>,
): Promise<Game[]> {
  const id = encodeURIComponent(club.slice(club.indexOf(':') + 1));
  const { events } = await fetch.json(
    `${site}/site/v2/sports/${paths[league]}/teams/${id}/schedule`,
    eventList,
    {
      staleFor: '2d',
    },
  );
  return gamesOf(league, events ?? [], seen, known);
}

const statOf = (stats: z.output<typeof entryShape>['stats'], ...names: string[]) =>
  stats.find(({ name, type }) => names.includes(name ?? '') || names.includes(type ?? ''));

type Group = z.output<typeof groupShape>;

function tableOf(league: LeagueKey, node: Group): Table[] {
  const entries = node.standings?.entries ?? [];
  if (entries.length === 0) return [];
  const byPoints = ['soccer', 'hockey'].includes(leagues[league].sport);
  const rows = entries
    .map(({ team, stats }, index): Row => {
      const place = statOf(stats, 'playoffSeed', 'rank')?.value;
      const behind = statOf(stats, 'gamesBehind')?.displayValue ?? '';
      return {
        club: clubOf(league, team),
        seed: place != null && place > 0 ? place : index + 1,
        record: (statOf(stats, 'overall', 'total')?.displayValue ?? '').split(',')[0] ?? '',
        extra: byPoints ? (statOf(stats, 'points')?.displayValue ?? '') : behind,
      };
    })
    .sort((one, two) => one.seed - two.seed);
  const name = (node.abbreviation ?? node.name ?? '').toUpperCase();
  return [
    {
      id: `${league}:${name}`,
      league,
      name: /^\d{4}/.test(name) ? '' : name,
      unit: byPoints ? 'PTS' : 'GB',
      rows,
    },
  ];
}

export async function readTables(fetch: Fetcher, league: LeagueKey): Promise<Table[]> {
  const root = await fetch.json(`${site}/v2/sports/${paths[league]}/standings`, standingsShape, {
    maxAge: '1h',
    staleFor: '1d',
  });
  const groups = [root, ...(root.children ?? []).flatMap((child) => [child, ...(child.children ?? [])])];
  return groups.flatMap((group) => tableOf(league, group));
}
