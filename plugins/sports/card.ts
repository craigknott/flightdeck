import {
  type Bitmap,
  type Canvas,
  type Color,
  dim,
  during,
  ease,
  type Format,
  header,
  icons,
  ink,
  measure,
  mix,
  pickFont,
  readable,
  type Rgb,
  type Scene,
  wave,
  wrap,
} from '@flightdeck/sdk';
import { type Card, type Club, type Game, leagues, type Side, startOf } from './model.ts';

const minute = 60_000;
const middle = 64;

export const tint = ({ color }: Club): Rgb => (color === '' ? ink.soft : readable(color));

export const sidesFor = (game: Game): readonly [left: Side, right: Side] =>
  leagues[game.league].sport === 'soccer' ? ['home', 'away'] : ['away', 'home'];

export function top(canvas: Canvas, title: string, aside: string, color: Color): void {
  const room = canvas.width - 16 - measure(title, 'sm');
  header(canvas, { title, icon: 'ball', color, aside: measure(aside, 'sm') <= room ? aside : null });
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function crest(canvas: Canvas, club: Club, logo: Bitmap | undefined, box: Box, alpha = 1): boolean {
  if (logo) {
    const left = box.x + Math.floor((box.width - logo.width) / 2);
    canvas.draw(logo, left, box.y + Math.floor((box.height - logo.height) / 2), { alpha });
    return true;
  }
  const color = tint(club);
  const font = pickFont(club.code, box.width - 6, ['lg', 'md', 'sm', 'xs']);
  const tall = font === 'lg' ? 19 : 16;
  const up = box.y + Math.floor((box.height - tall) / 2);
  canvas.pill(box.x, up, box.width, tall, color, { alpha });
  canvas.pill(box.x + 1, up + 1, box.width - 2, tall - 2, dim(color, 0.16), { alpha });
  canvas.text(club.code, box.x + box.width / 2, up + (font === 'lg' ? 4 : 4), {
    font,
    color,
    align: 'center',
    alpha,
  });
  return false;
}

export function dayWord(game: Game, now: Date, format: Format): string {
  const days = format.daysUntil(game.start, now);
  if (days === 0) return game.timed && format.local(game.start).hour >= 17 ? 'TONIGHT' : 'TODAY';
  return format.day(game.start, now).toUpperCase();
}

const pad = (value: number) => String(value).padStart(2, '0');

function preview(canvas: Canvas, { data, now, t, format, theme }: Scene<Card>): void {
  const { game, hide } = data;
  const enter = ease.out(during(t, 0, 0.6));
  sidesFor(game).forEach((side, index) => {
    const team = game[side];
    const left = index === 0 ? 0 : 92;
    const slide = Math.round((1 - enter) * (index === 0 ? -10 : 10));
    const drawn = crest(
      canvas,
      team,
      data[side],
      data[side]
        ? { x: left + 5 + slide, y: 13, width: 26, height: 26 }
        : { x: left + 1 + slide, y: 17, width: 34, height: 26 },
      enter,
    );
    if (drawn) canvas.text(team.code, left + 18, 42, { font: 'md', color: tint(team), align: 'center' });
    const line = [team.rank === undefined ? '' : `#${team.rank}`, team.record].filter(Boolean).join(' ');
    canvas.text(line, left + 18, 54, {
      font: pickFont(line, 36, ['sm', 'xs']),
      color: theme.soft,
      align: 'center',
      max: 36,
    });
  });
  const left = startOf(game) - now.getTime();
  const counting = game.phase === 'before' && game.timed && left > 0 && left < 10 * minute;
  const label =
    game.phase === 'live'
      ? 'ON NOW'
      : counting
        ? 'STARTS IN'
        : game.phase === 'after'
          ? ''
          : dayWord(game, now, format);
  canvas.text(label, middle, 14, { font: 'sm', color: theme.soft, align: 'center' });
  const center = (value: string, y: number, color: Color, fonts: Parameters<typeof pickFont>[2]) =>
    canvas.text(value, middle, y, { font: pickFont(value, 54, fonts), color, align: 'center', max: 54 });
  if (hide && game.phase === 'live') center('LIVE', 24, ink.red, ['2xl']);
  else if (hide && game.phase === 'after') center('FINAL', 26, theme.text, ['xl', 'lg']);
  else if (game.phase === 'off') center(game.stage || 'CALLED OFF', 27, ink.amber, ['lg', 'md', 'sm']);
  else if (!game.timed) center('TIME TBD', 27, theme.text, ['md', 'sm']);
  else if (counting) {
    const seconds = Math.ceil(left / 1000);
    center(`${Math.floor(seconds / 60)}:${pad(seconds % 60)}`, 24, ink.amber, ['2xl']);
  } else {
    const time = format.clock(game.start);
    const mark = format.place.hour12 ? (format.local(game.start).hour < 12 ? 'AM' : 'PM') : '';
    const wide = measure(time, '2xl') + (mark ? measure(mark, 'sm') + 2 : 0);
    const start = Math.round(middle - wide / 2);
    canvas.text(time, start, 24, { font: '2xl', color: theme.text });
    if (mark) canvas.text(mark, start + wide, 24, { font: 'sm', color: theme.second, align: 'right' });
  }
  const soon = left > 0 ? format.until(game.start, now).toUpperCase() : 'STARTS SOON';
  const under =
    hide && game.phase !== 'before' ? 'SCORE HIDDEN' : game.stage === 'DELAYED' ? 'DELAYED' : soon;
  const quiet =
    game.phase === 'off' || (game.phase === 'before' && (counting || !game.timed || left > 360 * minute));
  if (!quiet) center(under, 43, hide && game.phase !== 'before' ? theme.dim : ink.amber, ['sm', 'xs']);
  if (game.note !== '' && game.phase !== 'live')
    canvas.text(game.note.toUpperCase(), middle, 55, {
      font: 'xs',
      color: theme.dim,
      align: 'center',
      max: 52,
    });
}

function diamond(canvas: Canvas, x: number, y: number, color: Color): void {
  canvas.polygon(
    [
      [x, y - 3.5],
      [x + 3.5, y],
      [x, y + 3.5],
      [x - 3.5, y],
    ],
    color,
  );
}

function situation(canvas: Canvas, { data: { game }, theme }: Scene<Card>): void {
  const { down, spot, bases, outs, possession } = game.situation;
  if (bases) {
    const lit = (on: boolean) => (on ? ink.amber : dim(theme.dim, 0.6));
    diamond(canvas, middle, 44, lit(bases[1]));
    diamond(canvas, middle - 7, 51, lit(bases[2]));
    diamond(canvas, middle + 7, 51, lit(bases[0]));
    [0, 1, 2].forEach((out) =>
      canvas.rect(middle - 6 + out * 5, 58, 3, 2, out < (outs ?? 0) ? theme.text : dim(theme.dim, 0.6)),
    );
    return;
  }
  if (possession) {
    const [leftSide] = sidesFor(game);
    const x = possession === leftSide ? 44 : 83;
    const way = possession === leftSide ? 1 : -1;
    canvas.polygon(
      [
        [x, 24],
        [x + 4 * way, 21],
        [x + 4 * way, 27],
      ],
      ink.amber,
    );
  }
  if (down)
    canvas.text(down.toUpperCase(), middle, 44, {
      font: pickFont(down, 42, ['sm', 'xs']),
      color: theme.soft,
      align: 'center',
      max: 42,
    });
  if (spot)
    canvas.text(spot.toUpperCase(), middle, 54, { font: 'xs', color: theme.dim, align: 'center', max: 42 });
}

function scores(canvas: Canvas, scene: Scene<Card>): void {
  const { data, t, theme } = scene;
  const { game } = data;
  const live = game.phase === 'live';
  const sides = sidesFor(game);
  const decided = game.home.winner || game.away.winner;
  sides.forEach((side, index) => {
    const team = game[side];
    const left = index === 0 ? 0 : 86;
    crest(
      canvas,
      team,
      data[side],
      data[side]
        ? { x: left + 8, y: 11, width: 26, height: 26 }
        : { x: left + 4, y: 13, width: 34, height: 22 },
    );
    const faded = !live && decided && !team.winner;
    canvas.text(team.score ?? 0, left + 21, 40, {
      font: '3xl',
      color: faded ? theme.dim : theme.text,
      shade: faded ? theme.dim : mix(theme.text, tint(team), 0.55),
      align: 'center',
    });
  });
  const center = (value: string, y: number, color: Color, fonts: Parameters<typeof pickFont>[2]) =>
    canvas.text(value, middle, y, { font: pickFont(value, 42, fonts), color, align: 'center', max: 42 });
  if (!live) {
    center(game.stage || 'FINAL', 15, theme.soft, ['md', 'sm', 'xs']);
    const [first] = sides;
    if (decided)
      canvas.draw(icons[game[first].winner ? 'left' : 'right'], middle - 3, 27, { tint: theme.accent });
    const [one, two] = sides.map((side) => game[side].shootout);
    const lines =
      one !== undefined && two !== undefined
        ? [`${one}-${two} PENS`]
        : wrap(game.note.toUpperCase(), 42, 'xs', 3);
    lines.forEach((line, row) =>
      canvas.text(line, middle, 39 + row * 7, { font: 'xs', color: theme.dim, align: 'center' }),
    );
    return;
  }
  const beat = 0.5 + 0.5 * wave(t, 2.4);
  canvas.circle(middle, 13, 1.6, ink.red, { alpha: 0.45 + 0.55 * beat });
  if (game.clock === '') center(game.stage, 22, theme.second, ['md', 'sm', 'xs']);
  else {
    if (game.stage !== '') center(game.stage, 18, theme.second, ['sm', 'xs']);
    center(game.clock, game.stage === '' ? 22 : 27, theme.text, ['xl', 'lg', 'md', 'sm']);
  }
  situation(canvas, scene);
  const chance = game.situation.homeChance;
  if (chance === undefined || !(chance >= 0 && chance <= 1)) return;
  const share = sides[0] === 'home' ? chance : 1 - chance;
  const split = 2 + Math.round(124 * Math.min(0.96, Math.max(0.04, share)));
  canvas.rect(2, 62, split - 3, 1, tint(game[sides[0]]));
  canvas.rect(split + 1, 62, 125 - split, 1, tint(game[sides[1]]));
}

export function drawCard(canvas: Canvas, scene: Scene<Card>): void {
  const { game, hide } = scene.data;
  const scored = game.home.score !== undefined && game.away.score !== undefined;
  const open = !hide && scored && (game.phase === 'live' || game.phase === 'after');
  top(
    canvas,
    leagues[game.league].tag,
    game.phase === 'after' || game.phase === 'off' ? '' : game.tv,
    scene.theme.accent,
  );
  if (open) scores(canvas, scene);
  else preview(canvas, scene);
}
