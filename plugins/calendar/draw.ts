import { type Canvas, dim, header, icons, measure, readable, type Scene, wrap } from '@flightdeck/sdk';
import type { AgendaPage, Entry, Week } from './pages.ts';

const [dayStartMin, dayEndMin] = [6 * 60, 22 * 60];
const [weekTop, weekBottom] = [23, 62];

function fitAside(value: string, title: string, room = 126): string | null {
  const left = 11 + measure(title, 'sm') + 6;
  const available = room - left;
  if (available <= 0 || measure(value, 'sm') > available) return null;
  return value;
}

export function drawAgenda(canvas: Canvas, { data, format, now, theme }: Scene<AgendaPage>): void {
  const title = format.day(data.date, now).toUpperCase();
  const aside = data.pages > 1 ? `${data.page + 1}/${data.pages}` : format.date(data.date);
  header(canvas, { title, icon: 'calendar', color: theme.accent, aside: fitAside(aside, title) });
  data.rows.slice(0, 4).forEach((entry, row) => {
    const y = 13 + row * 12;
    const tone = readable(entry.color);
    canvas.rect(2, y + 1, 2, 7, tone);
    if (entry.kind === 'birthday') {
      canvas.draw(icons.cake, 7, y + 1, { tint: '#ffd76a' });
      canvas.text(entry.title, 17, y, { font: 'thin', color: theme.text, max: 109 });
      return;
    }
    const when = entry.allDay ? 'ALL DAY' : format.shortTime(entry.start);
    const taken = canvas.text(when, 7, y + 1, { font: 'xs', color: theme.soft });
    canvas.text(entry.title, Math.max(33, 7 + taken + 4), y, {
      font: 'thin',
      color: theme.text,
      max: 126 - Math.max(33, 7 + taken + 4),
    });
  });
}

export function drawNext(canvas: Canvas, { data, format, now, theme }: Scene<Entry>): void {
  const active = !data.allDay && data.start <= now.getTime() && data.end > now.getTime();
  const title = data.kind === 'birthday' ? 'BIRTHDAY' : active ? 'NOW' : 'UP NEXT';
  const rawAside = active
    ? 'NOW'
    : data.allDay
      ? format.day(data.day, now).toUpperCase()
      : format.until(data.start, now).toUpperCase();
  header(canvas, {
    title,
    icon: data.kind === 'birthday' ? 'cake' : 'calendar',
    color: readable(data.color),
    aside: fitAside(rawAside, title),
  });
  const lines = wrap(data.title, 122, 'lg', 2);
  const useLg = lines.length <= 2 && lines.every((line) => measure(line, 'lg') <= 122);
  const drawn = useLg ? lines : wrap(data.title, 122, 'md', 2);
  drawn.forEach((line, index) =>
    canvas.text(line, 3, 14 + index * 12, { font: useLg ? 'lg' : 'md', color: theme.text }),
  );
  const when = data.allDay
    ? format.day(data.day, now)
    : `${format.time(data.start)} – ${format.time(data.end)}`;
  canvas.text(when, 3, data.place ? 41 : 48, { font: 'thin', color: theme.accent, max: 122 });
  if (data.place) {
    canvas.text(data.place, 3, 52, { font: 'thin', color: theme.soft, max: 122 });
  }
}

export function drawWeek(canvas: Canvas, { data, format, now, theme }: Scene<Week>): void {
  const span = dayEndMin - dayStartMin;
  const colWidth = 16;
  const pitch = 18;
  data.dates.slice(0, 7).forEach((date, col) => {
    const x = 2 + col * pitch;
    const isToday = col === 0;
    const label = format.weekday(format.instant(date), 'short').slice(0, 1).toUpperCase();
    const num = String(Number(date.slice(8, 10)));
    canvas.text(label, x + colWidth / 2, 1, {
      font: 'xs',
      color: isToday ? theme.accent : theme.dim,
      align: 'center',
    });
    canvas.text(num, x + colWidth / 2, 8, {
      font: 'xs',
      color: isToday ? theme.text : theme.soft,
      align: 'center',
    });
    canvas.rect(x, weekTop, colWidth, weekBottom - weekTop, dim(theme.dim, isToday ? 0.2 : 0.08));
    const blocks = data.blocks[col] ?? [];
    for (const block of blocks) {
      const topMin = Math.max(dayStartMin, Math.min(dayEndMin, block.from));
      const endMin = Math.max(topMin + 30, Math.min(dayEndMin, block.to));
      const y1 = weekTop + Math.round(((topMin - dayStartMin) / span) * (weekBottom - weekTop));
      const y2 = weekTop + Math.round(((endMin - dayStartMin) / span) * (weekBottom - weekTop));
      const laneW = Math.max(2, Math.floor((colWidth - 2) / Math.max(1, block.lanes)));
      canvas.rect(
        x + 1 + block.lane * laneW,
        y1,
        Math.max(1, laneW - 1),
        Math.max(2, y2 - y1),
        readable(block.color),
      );
    }
  });

  for (const band of data.bands) {
    const left = 2 + band.from * pitch;
    const right = 2 + band.to * pitch + colWidth;
    canvas.rect(left, 16 + band.row * 3, right - left, 2, readable(band.color));
  }

  const local = format.local(now);
  const nowMin = local.hour * 60 + local.minute;
  if (nowMin >= dayStartMin && nowMin <= dayEndMin) {
    const y = weekTop + Math.round(((nowMin - dayStartMin) / span) * (weekBottom - weekTop));
    canvas.rect(1, y, colWidth + 2, 1, '#ff5a4d');
  }
}
