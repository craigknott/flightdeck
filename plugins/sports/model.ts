import type { Bitmap } from '@flightdeck/sdk';

export const leagueNames = {
  nba: 'NBA',
  wnba: 'WNBA',
  nfl: 'NFL',
  mlb: 'MLB',
  nhl: 'NHL',
  mls: 'MLS',
  nwsl: 'NWSL',
  epl: 'Premier League',
  ucl: 'Champions League',
  laliga: 'La Liga',
  bundesliga: 'Bundesliga',
  seriea: 'Serie A',
  ligue1: 'Ligue 1',
  ligamx: 'Liga MX',
  cfb: 'College football',
  mcbb: "Men's college basketball",
  wcbb: "Women's college basketball",
} as const;

export type LeagueKey = keyof typeof leagueNames;
export type Sport = 'basketball' | 'football' | 'baseball' | 'hockey' | 'soccer';
export type Phase = 'before' | 'live' | 'after' | 'off';
export type Side = 'home' | 'away';

export interface League {
  readonly tag: string;
  readonly sport: Sport;
  readonly periods: number;
  readonly tables: boolean;
}

const league = (tag: string, sport: Sport, periods: number, tables = true): League => ({
  tag,
  sport,
  periods,
  tables,
});

export const leagues: Readonly<Record<LeagueKey, League>> = {
  nba: league('NBA', 'basketball', 4),
  wnba: league('WNBA', 'basketball', 4),
  nfl: league('NFL', 'football', 4),
  mlb: league('MLB', 'baseball', 9),
  nhl: league('NHL', 'hockey', 3),
  mls: league('MLS', 'soccer', 2),
  nwsl: league('NWSL', 'soccer', 2),
  epl: league('PREMIER LEAGUE', 'soccer', 2),
  ucl: league('CHAMPIONS LEAGUE', 'soccer', 2, false),
  laliga: league('LA LIGA', 'soccer', 2),
  bundesliga: league('BUNDESLIGA', 'soccer', 2),
  seriea: league('SERIE A', 'soccer', 2),
  ligue1: league('LIGUE 1', 'soccer', 2),
  ligamx: league('LIGA MX', 'soccer', 2),
  cfb: league('NCAA FOOTBALL', 'football', 4, false),
  mcbb: league('NCAA MEN', 'basketball', 2, false),
  wcbb: league('NCAA WOMEN', 'basketball', 4, false),
};

export const isLeague = (key: string): key is LeagueKey => Object.hasOwn(leagues, key);

export const leagueOf = (id: string): LeagueKey | undefined => {
  const key = id.slice(0, Math.max(0, id.indexOf(':')));
  return isLeague(key) ? key : undefined;
};

export interface Club {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly color: string;
  readonly logo: string;
}

export interface Team extends Club {
  readonly record: string;
  readonly rank?: number | undefined;
  readonly score?: number | undefined;
  readonly shootout?: number | undefined;
  readonly winner: boolean;
}

export interface Situation {
  readonly possession?: Side | undefined;
  readonly down?: string | undefined;
  readonly spot?: string | undefined;
  readonly bases?: readonly [first: boolean, second: boolean, third: boolean] | undefined;
  readonly outs?: number | undefined;
  readonly homeChance?: number | undefined;
}

export interface Game {
  readonly id: string;
  readonly league: LeagueKey;
  readonly start: string;
  readonly timed: boolean;
  readonly phase: Phase;
  readonly stage: string;
  readonly clock: string;
  readonly period: number;
  readonly periods: number;
  readonly left?: number | undefined;
  readonly home: Team;
  readonly away: Team;
  readonly tv: string;
  readonly note: string;
  readonly situation: Situation;
  readonly seen: number;
}

export interface Row {
  readonly club: Club;
  readonly seed: number;
  readonly record: string;
  readonly extra: string;
}

export interface Table {
  readonly id: string;
  readonly league: LeagueKey;
  readonly name: string;
  readonly unit: string;
  readonly rows: readonly Row[];
}

export interface Card {
  readonly game: Game;
  readonly mine: readonly Side[];
  readonly hide: boolean;
  readonly home?: Bitmap | undefined;
  readonly away?: Bitmap | undefined;
}

export interface Slate {
  readonly league: LeagueKey;
  readonly page: number;
  readonly pages: number;
  readonly cards: readonly Card[];
}

export interface Upcoming {
  readonly card: Card;
  readonly side: Side;
}

export interface Ladder {
  readonly league: LeagueKey;
  readonly name: string;
  readonly unit: string;
  readonly rows: readonly (Row & { readonly mine: boolean; readonly logo?: Bitmap | undefined })[];
}

const minute = 60_000;
const hour = 60 * minute;

export const startOf = (game: Game): number => Date.parse(game.start);

export const sidesOf = (game: Game, teams: ReadonlySet<string>): Side[] =>
  (['home', 'away'] as const).filter((side) => teams.has(game[side].id));

export const involves = (game: Game, teams: ReadonlySet<string>): boolean =>
  teams.has(game.home.id) || teams.has(game.away.id);

export const isFresh = (game: Game, now: number): boolean => {
  if (game.phase === 'live') return now - game.seen <= 3 * minute;
  if (game.phase === 'before') return startOf(game) > now - 6 * hour && now - game.seen <= 36 * hour;
  return true;
};

export const isLive = (game: Game, now: number): boolean => game.phase === 'live' && isFresh(game, now);

export const isAhead = (game: Game, now: number): boolean => game.phase === 'before' && isFresh(game, now);

const margin = ({ home, away }: Game): number => Math.abs((home.score ?? 0) - (away.score ?? 0));

const soccerMinute = (clock: string): number => Number(/^(\d+)/.exec(clock)?.[1] ?? 0);

export function isClose(game: Game): boolean {
  if (game.phase !== 'live' || game.home.score === undefined || game.away.score === undefined) return false;
  const { sport } = leagues[game.league];
  const gap = margin(game);
  const left = game.left ?? Number.POSITIVE_INFINITY;
  const late = game.period >= game.periods;
  const extra = game.period > game.periods;
  if (sport === 'basketball') return late && left <= 180 && gap <= 5;
  if (sport === 'football') return late && left <= 300 && gap <= 8;
  if (sport === 'hockey') return gap <= 1 && (extra || (late && left <= 300));
  if (sport === 'baseball') return game.period >= 8 && gap <= 1;
  return gap <= 1 && (extra || soccerMinute(game.clock) >= 80);
}

const winShare = ({ record }: Team): number => {
  const [wins = 0, second = 0, third = 0] = record.split('-').map(Number);
  const played = wins + second + third;
  return played > 0 && Number.isFinite(played) ? wins / played : 0.5;
};

const ranked = ({ rank }: Team): number => (rank === undefined ? 0 : 26 - rank);

export function interest(game: Game, now: number): number {
  const appeal = 40 * (winShare(game.home) + winShare(game.away)) + ranked(game.home) + ranked(game.away);
  const televised = game.tv === '' ? 0 : 30;
  const hours = Math.abs(startOf(game) - now) / hour;
  if (game.phase === 'live') return 1000 + (isClose(game) ? 300 : 0) + 20 * game.period + appeal;
  if (game.phase === 'before') return 600 - 12 * hours + televised + appeal;
  if (game.phase === 'after') return 420 - 12 * hours + appeal;
  return 0;
}

export const mergeGames = (...lists: readonly (readonly Game[])[]): Game[] => {
  const byId = new Map<string, Game>();
  for (const list of lists) for (const game of list) byId.set(game.id, game);
  return [...byId.values()].sort((one, two) => startOf(one) - startOf(two) || one.id.localeCompare(two.id));
};
