import { type Canvas, dim, measure, pickFont, type Sample, type Scene } from '@flightdeck/sdk';
import { tint, top } from './card.ts';
import { type Card, type Game, type Ladder, leagues, type Slate } from './model.ts';

function statusText(game: Game, format: Scene<Slate>['format'], now: Date): string {
  if (game.phase === 'live') return game.clock || game.stage || 'LIVE';
  if (game.phase === 'after') return 'FINAL';
  if (game.phase === 'off') return game.stage || 'OFF';
  return game.timed ? format.shortTime(game.start) : format.day(game.start, now).toUpperCase();
}

export function drawSlate(canvas: Canvas, { data, format, now, theme }: Scene<Slate>): void {
  top(canvas, leagues[data.league].tag, data.pages > 1 ? `${data.page}/${data.pages}` : '', theme.accent);
  data.cards.slice(0, 3).forEach((card, row) => {
    const { game, hide } = card;
    const y = 15 + row * 16;
    const soccer = leagues[game.league].sport === 'soccer';
    const [leftTeam, rightTeam] = soccer ? [game.home, game.away] : [game.away, game.home];
    const showScore = !hide && (game.phase === 'live' || game.phase === 'after');
    const leftText = `${leftTeam.code}${showScore && leftTeam.score !== undefined ? ` ${leftTeam.score}` : ''}`;
    const rightText = `${showScore && rightTeam.score !== undefined ? `${rightTeam.score} ` : ''}${rightTeam.code}`;
    canvas.text(leftText, 2, y, { font: 'sm', color: tint(leftTeam), max: 44 });
    canvas.text(rightText, 84, y, { font: 'sm', color: tint(rightTeam), align: 'right', max: 40 });
    canvas.text(hide && game.phase !== 'before' ? 'HID' : statusText(game, format, now), 126, y, {
      font: 'xs',
      color: game.phase === 'live' ? '#ff5a4d' : theme.soft,
      align: 'right',
      max: 38,
    });
    if (row < 2) canvas.rect(2, y + 11, 124, 1, dim(theme.dim, 0.35));
  });
}

export function drawStandings(canvas: Canvas, { data, theme }: Scene<Ladder>): void {
  const title = data.name ? `${leagues[data.league].tag} ${data.name}` : leagues[data.league].tag;
  top(canvas, title, data.unit, theme.accent);
  data.rows.slice(0, 4).forEach((row, index) => {
    const y = 14 + index * 12;
    const extraWide = row.extra ? measure(row.extra, 'sm') + 4 : 0;
    const recordWide = row.record ? measure(row.record, 'sm') + 5 : 0;
    if (row.extra) {
      canvas.text(row.extra, 126, y, { font: 'sm', color: theme.soft, align: 'right' });
    }
    if (row.record) {
      canvas.text(row.record, 126 - extraWide, y, { font: 'sm', color: theme.text, align: 'right' });
    }
    canvas.text(String(row.seed), 2, y + 1, { font: 'xs', color: theme.dim });
    canvas.rect(11, y + 2, 2, 4, tint(row.club));
    const room = Math.max(18, 126 - extraWide - recordWide - 17);
    const label = measure(row.club.name, 'sm') <= room ? row.club.name : row.club.code;
    canvas.text(label, 16, y, {
      font: pickFont(label, room, ['sm', 'xs']),
      color: row.mine ? theme.accent : theme.text,
      max: room,
    });
  });
}

const sampleMoment = '2026-12-26T01:30:00Z';
const seen = Date.parse(sampleMoment);

const nbaLive: Game = {
  id: 'nba:1',
  league: 'nba',
  start: '2026-12-26T00:00:00Z',
  timed: true,
  phase: 'live',
  stage: '4TH',
  clock: '1:42',
  period: 4,
  periods: 4,
  left: 102,
  home: {
    id: 'nba:4',
    code: 'CHI',
    name: 'Bulls',
    color: '#ce1141',
    logo: '',
    record: '18-12',
    score: 104,
    winner: false,
  },
  away: {
    id: 'nba:2',
    code: 'BOS',
    name: 'Celtics',
    color: '#007a33',
    logo: '',
    record: '24-6',
    score: 102,
    winner: false,
  },
  tv: 'ESPN',
  note: '',
  situation: { homeChance: 0.62 },
  seen,
};

const nflLive: Game = {
  id: 'nfl:2',
  league: 'nfl',
  start: '2026-12-26T00:15:00Z',
  timed: true,
  phase: 'live',
  stage: 'Q3',
  clock: '6:14',
  period: 3,
  periods: 4,
  left: 374,
  home: {
    id: 'nfl:3',
    code: 'CHI',
    name: 'Bears',
    color: '#0b162a',
    logo: '',
    record: '9-6',
    score: 17,
    winner: false,
  },
  away: {
    id: 'nfl:9',
    code: 'GB',
    name: 'Packers',
    color: '#203731',
    logo: '',
    record: '10-5',
    score: 14,
    winner: false,
  },
  tv: 'FOX',
  note: '',
  situation: { possession: 'home', down: '2nd & 7', spot: 'GB 42' },
  seen,
};

const mlbLive: Game = {
  id: 'mlb:3',
  league: 'mlb',
  start: '2026-12-26T00:05:00Z',
  timed: true,
  phase: 'live',
  stage: 'BOT 9',
  clock: '',
  period: 9,
  periods: 9,
  home: {
    id: 'mlb:16',
    code: 'CHC',
    name: 'Cubs',
    color: '#0e3386',
    logo: '',
    record: '85-77',
    score: 3,
    winner: false,
  },
  away: {
    id: 'mlb:24',
    code: 'STL',
    name: 'Cardinals',
    color: '#c41e3a',
    logo: '',
    record: '81-81',
    score: 3,
    winner: false,
  },
  tv: 'TBS',
  note: '',
  situation: { bases: [true, true, false], outs: 2 },
  seen,
};

const upcomingGame: Game = {
  id: 'nba:4',
  league: 'nba',
  start: '2026-12-26T03:00:00Z',
  timed: true,
  phase: 'before',
  stage: '',
  clock: '',
  period: 0,
  periods: 4,
  home: {
    id: 'nba:13',
    code: 'LAL',
    name: 'Lakers',
    color: '#552583',
    logo: '',
    record: '17-13',
    winner: false,
  },
  away: {
    id: 'nba:9',
    code: 'GSW',
    name: 'Warriors',
    color: '#1d428a',
    logo: '',
    record: '16-14',
    winner: false,
  },
  tv: 'TNT',
  note: 'Christmas Day',
  situation: {},
  seen,
};

const finalGame: Game = {
  id: 'epl:5',
  league: 'epl',
  start: '2026-12-25T19:00:00Z',
  timed: true,
  phase: 'after',
  stage: 'FT',
  clock: '',
  period: 2,
  periods: 2,
  home: {
    id: 'epl:359',
    code: 'ARS',
    name: 'Arsenal',
    color: '#ef0107',
    logo: '',
    record: '12-3-2',
    score: 2,
    winner: true,
  },
  away: {
    id: 'epl:364',
    code: 'LIV',
    name: 'Liverpool',
    color: '#c8102e',
    logo: '',
    record: '11-4-2',
    score: 1,
    winner: false,
  },
  tv: 'USA',
  note: '',
  situation: {},
  seen,
};

export const cardSamples: readonly Sample<Card>[] = [
  { name: 'Live NBA', now: sampleMoment, data: { game: nbaLive, mine: ['home'], hide: false } },
  { name: 'Live NFL', now: sampleMoment, data: { game: nflLive, mine: ['home'], hide: false } },
  { name: 'Live MLB', now: sampleMoment, data: { game: mlbLive, mine: ['home'], hide: false } },
  { name: 'Upcoming', now: sampleMoment, data: { game: upcomingGame, mine: [], hide: false } },
  { name: 'Final soccer', now: sampleMoment, data: { game: finalGame, mine: ['home'], hide: false } },
  { name: 'Spoiler-free live', now: sampleMoment, data: { game: nbaLive, mine: ['home'], hide: true } },
];

export const slateSamples: readonly Sample<Slate>[] = [
  {
    name: 'Busy NBA night',
    now: sampleMoment,
    data: {
      league: 'nba',
      page: 1,
      pages: 2,
      cards: [
        { game: nbaLive, mine: ['home'], hide: false },
        { game: upcomingGame, mine: [], hide: false },
        { game: nbaLive, mine: [], hide: true },
      ],
    },
  },
  {
    name: 'Single soccer match',
    now: sampleMoment,
    data: {
      league: 'epl',
      page: 1,
      pages: 1,
      cards: [{ game: finalGame, mine: ['home'], hide: false }],
    },
  },
];

export const standingsSamples: readonly Sample<Ladder>[] = [
  {
    name: 'NBA East',
    now: sampleMoment,
    data: {
      league: 'nba',
      name: 'EAST',
      unit: 'GB',
      rows: [
        {
          seed: 1,
          record: '24-6',
          extra: '-',
          mine: false,
          club: { id: 'nba:2', code: 'BOS', name: 'Celtics', color: '#007a33', logo: '' },
        },
        {
          seed: 2,
          record: '21-9',
          extra: '3.0',
          mine: false,
          club: { id: 'nba:5', code: 'CLE', name: 'Cavaliers', color: '#860038', logo: '' },
        },
        {
          seed: 3,
          record: '18-12',
          extra: '6.0',
          mine: true,
          club: { id: 'nba:4', code: 'CHI', name: 'Bulls', color: '#ce1141', logo: '' },
        },
        {
          seed: 4,
          record: '17-13',
          extra: '7.0',
          mine: false,
          club: { id: 'nba:18', code: 'NYK', name: 'Knicks', color: '#006bb6', logo: '' },
        },
      ],
    },
  },
  {
    name: 'Premier League',
    now: sampleMoment,
    data: {
      league: 'epl',
      name: '',
      unit: 'PTS',
      rows: [
        {
          seed: 1,
          record: '12-3-2',
          extra: '39',
          mine: true,
          club: { id: 'epl:359', code: 'ARS', name: 'Arsenal', color: '#ef0107', logo: '' },
        },
        {
          seed: 2,
          record: '11-4-2',
          extra: '37',
          mine: false,
          club: { id: 'epl:364', code: 'LIV', name: 'Liverpool', color: '#c8102e', logo: '' },
        },
      ],
    },
  },
];
