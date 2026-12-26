import {
  type Canvas,
  type Color,
  during,
  type Format,
  header,
  measure,
  pickFont,
  type Scene,
  sprite,
  wave,
  wrap,
} from '@flightdeck/sdk';
import type { Failure, Inbox, Repository, Review } from './api.ts';
import { type Calendar, countOn, streakOf } from './calendar.ts';

const greens: readonly Color[] = ['#161c22', '#0c5a2c', '#14903e', '#2fc956', '#74ff8e'];
const [good, warm, bad] = ['#3ce16e', '#ffaa14', '#ff4a3c'] as const;
const day = 86_400_000;
const letters = 'JFMAMJJASOND';

const bigStar = sprite(
  [
    '......#......',
    '......#......',
    '.....###.....',
    '.....###.....',
    '#############',
    '.###########.',
    '..#########..',
    '...#######...',
    '...#######...',
    '..####.####..',
    '..###...###..',
    '.##.......##.',
  ],
  { '#': '#ffc21a' },
);

const dayNumber = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / day);
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const shortName = (repository: string) => repository.split('/').at(-1) ?? repository;

function fitText(value: string, room: number, fontName: 'sm' | 'xs' = 'sm'): string {
  if (room <= 0) return '';
  if (measure(value, fontName) <= room) return value;
  const dots = '...';
  let trimmed = value;
  while (trimmed.length > 0 && measure(`${trimmed}${dots}`, fontName) > room) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.length > 0 ? `${trimmed}${dots}` : '';
}

const compact = (value: number, format: Format) => {
  if (value < 10_000) return format.number(value);
  const [scaled, mark] = value < 1_000_000 ? [value / 1000, 'k'] : [value / 1_000_000, 'M'];
  return `${scaled >= 100 ? Math.round(scaled) : scaled.toFixed(1)}${mark}`;
};

function heatMap(canvas: Canvas, { data, t, format, now, theme }: Scene<Calendar>): void {
  const today = format.local(now).date;
  const shown = data.days.filter(({ date }) => date <= today).slice(-371);
  const [first] = shown;
  if (!first) return;
  const origin = dayNumber(first.date) - weekdayOf(first.date);
  const columns = Math.floor((dayNumber(shown.at(-1)?.date ?? first.date) - origin) / 7) + 1;
  const left = Math.round((128 - columns * 2) / 2);
  const reach = columns * during(t, 0, 1);
  let month = '';
  for (const { date, level } of shown) {
    const column = Math.floor((dayNumber(date) - origin) / 7);
    if (column > reach) break;
    const lit = date === today ? 0.55 + 0.45 * wave(t, 2.4) : 1;
    const tone = date === today && level === 0 ? theme.dim : (greens[level] ?? greens[0] ?? 'black');
    canvas.rect(left + column * 2, 34 + weekdayOf(date) * 4, 2, 3, tone, { alpha: lit });
    if (date.slice(0, 7) === month || date.slice(8) > '07') continue;
    month = date.slice(0, 7);
    const letter = letters[Number(date.slice(5, 7)) - 1] ?? '';
    if (column < columns - 1) canvas.text(letter, left + column * 2, 27, { font: 'xs', color: theme.dim });
  }
}

export function drawCalendar(canvas: Canvas, scene: Scene<Calendar>): void {
  const { data, format, now, theme } = scene;
  const today = format.local(now).date;
  const asideRoom = 126 - (11 + measure('CONTRIBUTIONS', 'sm') + 6);
  header(canvas, {
    title: 'CONTRIBUTIONS',
    icon: 'code',
    color: good,
    aside: fitText(data.login, asideRoom),
  });
  const wide = canvas.text(format.number(data.total), 2, 12, { font: 'xl', color: theme.text });
  const streak = streakOf(data.days, today);
  const made = countOn(data.days, today);
  const room = 126 - wide - 8;
  if (streak > 1)
    canvas.text(`${streak} DAY STREAK`, 126, 12, { font: 'sm', color: warm, align: 'right', max: room });
  if (made !== undefined && made > 0)
    canvas.text(`${made} TODAY`, 126, streak > 1 ? 19 : 15, {
      font: 'xs',
      color: good,
      align: 'right',
      max: room,
    });
  heatMap(canvas, scene);
}

const waitTone = (ms: number) => (ms < day ? good : ms < 3 * day ? warm : bad);

export function drawReview(canvas: Canvas, { data, format, now, theme }: Scene<Review>): void {
  header(canvas, {
    title: 'REVIEW REQUESTED',
    icon: 'chat',
    color: warm,
    aside: data.total > 1 ? `${data.place}/${data.total}` : undefined,
  });
  wrap(data.title, 124, 'md', 2).forEach((line, row) =>
    canvas.text(line, 2, 14 + row * 12, { color: theme.text }),
  );
  canvas.text(`${shortName(data.repository)} #${data.number}`, 2, 40, {
    font: 'thin',
    color: theme.accent,
    max: 124,
  });
  const waited = canvas.text(format.ago(data.since, now), 126, 53, {
    font: 'sm',
    color: waitTone(now.getTime() - Date.parse(data.since)),
    align: 'right',
  });
  if (data.author !== '')
    canvas.text(`by ${data.author}`, 2, 52, { font: 'thin', color: theme.soft, max: 120 - waited });
}

export function drawInbox(canvas: Canvas, { data, theme }: Scene<Inbox>): void {
  header(canvas, { title: 'NOTIFICATIONS', icon: 'bell', color: theme.accent });
  const count = `${data.unread}${data.more ? '+' : ''}`;
  canvas.text(count, 22, 16, {
    font: pickFont(count, 40, ['3xl', '2xl', 'xl']),
    color: theme.text,
    align: 'center',
  });
  canvas.text('UNREAD', 22, 40, { font: 'xs', color: theme.soft, align: 'center' });
  data.busiest.slice(0, 3).forEach(({ repository, count: some }, row) => {
    const y = 14 + row * 12;
    const wide = canvas.text(String(some), 126, y, { color: theme.accent, align: 'right' });
    canvas.text(shortName(repository), 50, y, { font: 'thin', color: theme.text, max: 72 - wide });
  });
  if (data.newest !== '') canvas.text(data.newest, 2, 53, { font: 'thin', color: theme.soft, max: 124 });
}

const briefAge = (ms: number) =>
  ms < 3_600_000
    ? `${Math.max(1, Math.round(ms / 60_000))} MIN`
    : ms < 2 * day
      ? `${Math.round(ms / 3_600_000)} H`
      : `${Math.round(ms / day)} D`;

export function drawFailure(canvas: Canvas, { data, now, theme, t }: Scene<Failure>): void {
  header(canvas, {
    title: 'CHECKS FAILING',
    icon: 'alert',
    color: bad,
    aside: briefAge(now.getTime() - Date.parse(data.since)),
    asideColor: theme.soft,
  });
  const name = shortName(data.repository);
  canvas.text(name, 2, 15, { font: pickFont(name, 124, ['xl', 'lg', 'md']), color: theme.text, max: 124 });
  canvas.marquee(data.workflows.join(', '), 2, 35, 124, t, { font: 'thin', color: '#ff8f84' });
  canvas.text(`on ${data.branch}`, 2, 52, { font: 'thin', color: theme.soft, max: 124 });
}

export function drawRepository(canvas: Canvas, { data, format, now, theme }: Scene<Repository>): void {
  header(canvas, { title: data.name.toUpperCase(), icon: 'star', color: theme.accent });
  canvas.draw(bigStar, 4, 19);
  canvas.text(compact(data.stars, format), 24, 15, { font: '3xl', color: theme.text });
  if (data.release === undefined) return;
  const age = canvas.text(format.ago(data.release.at, now), 126, 47, {
    font: 'thin',
    color: theme.soft,
    align: 'right',
  });
  canvas.text(data.release.tag, 4, 47, { color: theme.accent, max: 116 - age });
}
