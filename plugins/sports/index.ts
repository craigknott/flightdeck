import { type Bitmap, definePlugin, field, z } from '@flightdeck/sdk';
import { boardDays, credit, hosts, readBoard, readClubs, readTables } from './espn.ts';
import {
  type Card,
  type Game,
  interest,
  isClose,
  isFresh,
  type Ladder,
  type LeagueKey,
  leagueNames,
  leagueOf,
  leagues,
  mergeGames,
  sidesOf,
  type Slate,
  startOf,
  type Table,
} from './model.ts';
import { drawCard } from './card.ts';
import { cardSamples, drawSlate, drawStandings, slateSamples, standingsSamples } from './views.ts';

const coreLeagues: readonly LeagueKey[] = ['nba', 'wnba', 'nfl', 'mlb', 'nhl', 'mls', 'epl'];
const allLeagues = Object.keys(leagueNames) as LeagueKey[];
const hour = 3_600_000;

const config = z.object({
  teams: field.picks('Favourite teams', 'teams', {
    max: 16,
    description: 'Games for these teams come first and turn on live alerts.',
  }),
  leagues: field.choices('Leagues to follow', leagueNames, { fallback: ['nba'] }),
  spoilerFree: field.toggle('Hide scores (spoiler-free)', { fallback: false }),
  closeAlerts: field.toggle('Alert on close live games', { fallback: true }),
  standings: field.toggle('Show league standings', { fallback: true }),
});

export default definePlugin({
  sdk: 1,
  id: 'sports',
  name: 'Sports',
  summary: 'Live scores, upcoming schedules, close-game alerts, and standings across 17 leagues.',
  icon: 'trophy',
  category: 'sports',
  network: [...hosts],
  pace: { 'site.api.espn.com': '1s', 'a.espncdn.com': '1s' },
  credits: [credit],
  config,
  setup: (wall) => {
    const { teams, leagues: chosen, spoilerFree, closeAlerts, standings: showStandings } = wall.config;
    const teamSet = new Set(teams);
    const activeLeagues = [
      ...new Set([
        ...chosen,
        ...teams.flatMap((id) => {
          const found = leagueOf(id);
          return found ? [found] : [];
        }),
      ]),
    ];

    let games: Game[] = [];
    let tables: Table[] = [];
    const logos = new Map<string, Bitmap>();

    const hasLiveOrSoon = () => {
      const now = wall.now().getTime();
      return games.some((game) => {
        if (game.phase === 'live' && isFresh(game, now)) return true;
        const delta = startOf(game) - now;
        return game.phase === 'before' && delta > -15 * 60_000 && delta < 30 * 60_000;
      });
    };

    const cardFor = (game: Game): Card => ({
      game,
      mine: sidesOf(game, teamSet),
      hide: spoilerFree,
      home: game.home.logo ? logos.get(game.home.logo) : undefined,
      away: game.away.logo ? logos.get(game.away.logo) : undefined,
    });

    const gamesScreen = wall.screen<Card>('games', {
      name: 'Games',
      summary: 'Live scores and upcoming games for your teams and leagues.',
      seconds: 12,
      samples: cardSamples,
      items: () => {
        const now = wall.now().getTime();
        return games
          .filter((game) => isFresh(game, now))
          .filter((game) => {
            if (game.phase === 'after') return now - startOf(game) < 20 * hour;
            return true;
          })
          .toSorted((one, two) => {
            const mineOne = sidesOf(one, teamSet).length > 0 ? 1 : 0;
            const mineTwo = sidesOf(two, teamSet).length > 0 ? 1 : 0;
            if (mineTwo !== mineOne) return mineTwo - mineOne;
            return interest(two, now) - interest(one, now);
          })
          .slice(0, 12)
          .map((game) => ({ id: game.id, data: cardFor(game) }));
      },
      render: drawCard,
    });

    wall.screen<Slate>('around', {
      name: 'Around the league',
      still: true,
      summary: 'Up to three games per league on a single scoreboard.',
      samples: slateSamples,
      items: () => {
        const now = wall.now().getTime();
        const fresh = games.filter((game) => isFresh(game, now));
        return activeLeagues.flatMap((league) => {
          const cards = fresh
            .filter((game) => game.league === league)
            .toSorted((one, two) => interest(two, now) - interest(one, now))
            .slice(0, 6)
            .map(cardFor);
          const pages = Math.ceil(cards.length / 3);
          return Array.from({ length: pages }, (_, page) => ({
            id: `${league}-${page + 1}`,
            data: {
              league,
              page: page + 1,
              pages,
              cards: cards.slice(page * 3, page * 3 + 3),
            },
          }));
        });
      },
      render: drawSlate,
    });

    wall.screen<Ladder>('standings', {
      name: 'Standings',
      still: true,
      summary: 'Top four teams in each conference or league table.',
      samples: standingsSamples,
      items: () => {
        if (!showStandings) return [];
        return tables.slice(0, 6).map((table) => ({
          id: table.id,
          data: {
            league: table.league,
            name: table.name,
            unit: table.unit,
            rows: table.rows.slice(0, 4).map((row) => ({
              ...row,
              mine: teamSet.has(row.club.id),
              logo: row.club.logo ? logos.get(row.club.logo) : undefined,
            })),
          },
        }));
      },
      render: drawStandings,
    });

    const liveSignal = wall.signal('live', { name: 'A followed game is live', type: 'boolean' });
    const mineLiveSignal = wall.signal('my-team-live', { name: 'A favourite team is live', type: 'boolean' });
    const closeSignal = wall.signal('close-game', { name: 'A close game is live', type: 'boolean' });

    const publish = () => {
      const now = wall.now().getTime();
      const live = games.filter((game) => game.phase === 'live' && isFresh(game, now));
      liveSignal.set(live.length > 0);
      mineLiveSignal.set(live.some((game) => sidesOf(game, teamSet).length > 0));
      closeSignal.set(live.some((game) => isClose(game)));
    };

    wall.options('teams', async (query) => {
      const needle = query.trim().toLowerCase();
      const searchPool = new Set<LeagueKey>(activeLeagues.length > 0 ? activeLeagues : coreLeagues);
      if (needle !== '') {
        for (const league of allLeagues) {
          if (leagueNames[league].toLowerCase().includes(needle) || league.includes(needle)) {
            searchPool.add(league);
          }
        }
      }
      const choices: { value: string; label: string }[] = [];
      for (const league of searchPool) {
        const clubs = await readClubs(wall.fetch, league).catch(() => []);
        for (const club of clubs) {
          const label = `${club.title} (${leagueNames[league]})`;
          if (needle === '' || label.toLowerCase().includes(needle) || club.code.toLowerCase() === needle) {
            choices.push({ value: club.id, label });
          }
        }
      }
      return choices.slice(0, 40);
    });

    wall.job('scores', { every: () => (hasLiveOrSoon() ? '20s' : '15m') }, async () => {
      if (activeLeagues.length === 0) return;
      const now = wall.now();
      const days = boardDays(new Date(now.getTime() - 12 * hour), new Date(now.getTime() + 18 * hour));
      const found: Game[][] = [];
      for (const league of activeLeagues) {
        for (const day of days) {
          const board = await readBoard(wall.fetch, league, day, {
            maxAge: hasLiveOrSoon() ? '15s' : '2m',
            everyGame: false,
            seen: now.getTime(),
          });
          found.push(board);
        }
      }
      const merged = mergeGames(...found);
      games = merged;

      for (const game of merged.slice(0, 12)) {
        for (const team of [game.home, game.away]) {
          if (!team.logo || logos.has(team.logo)) continue;
          const loaded = await wall.pictures.load(team.logo, { width: 26, height: 26, treatment: 'logo' });
          if (loaded) logos.set(team.logo, loaded);
        }
      }

      publish();

      if (closeAlerts && !spoilerFree) {
        for (const game of merged) {
          if (!isClose(game)) continue;
          if (teamSet.size > 0 && sidesOf(game, teamSet).length === 0) continue;
          gamesScreen.alert(cardFor(game), {
            id: `close-${game.id}`,
            seconds: 15,
            cooldown: '15m',
          });
        }
      }
    });

    wall.job('standings', { every: '2h' }, async () => {
      if (!showStandings) {
        tables = [];
        return;
      }
      const loaded: Table[] = [];
      for (const league of activeLeagues) {
        if (!leagues[league].tables) continue;
        const rows = await readTables(wall.fetch, league);
        loaded.push(...rows);
      }
      tables = loaded;
    });
  },
});
