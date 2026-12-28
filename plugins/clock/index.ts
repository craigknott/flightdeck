import {
  addDays,
  type Canvas,
  type ClockCard,
  createFormat,
  definePlugin,
  dim,
  field,
  icons,
  isSunUp,
  measure,
  type Scene,
  z,
} from '@flightdeck/sdk';

const zone = z.object({
  name: field.text('Name', { placeholder: 'London', max: 16 }),
  timezone: field.pick('Time zone', 'zones', { fallback: 'Europe/London' }),
});

const config = z.object({
  seconds: field.toggle('Show the seconds as a line', { fallback: true }),
  zones: field.list('World clocks', zone, {
    itemName: 'City',
    max: 8,
    fallback: [
      { name: 'London', timezone: 'Europe/London' },
      { name: 'Tokyo', timezone: 'Asia/Tokyo' },
      { name: 'Sydney', timezone: 'Australia/Sydney' },
    ],
  }),
});

type Zone = z.output<typeof zone>;

function digital(canvas: Canvas, { now, format, theme }: Scene<null>, seconds: boolean): void {
  const { hour, second } = format.local(now);
  const time = format.clock(now);
  const mark = format.place.hour12 ? (hour < 12 ? 'AM' : 'PM') : '';
  const room = mark === '' ? 0 : measure(mark, 'md') + 4;
  const width = measure(time, '4xl');
  const left = Math.round((canvas.width - width - room) / 2);
  canvas.text(format.weekday(now, 'long').toUpperCase(), 3, 3, { font: 'sm', color: theme.accent });
  canvas.text(format.date(now).toUpperCase(), canvas.width - 3, 3, {
    font: 'sm',
    color: theme.soft,
    align: 'right',
  });
  canvas.text(time, left, 20, { font: '4xl', color: theme.text, shade: dim(theme.accent, 0.9) });
  if (mark) canvas.text(mark, left + width + 5, 20, { font: 'md', color: theme.second });
  if (!seconds) return;
  canvas.rect(4, 57, 120, 2, dim(theme.accent, 0.22));
  canvas.rect(4, 57, Math.max(1, second * 2), 2, theme.accent);
}

function digitalCard({ now, format, place }: Scene<null>, seconds: boolean): ClockCard {
  const midnight = format.instant(addDays(format.local(now).date, 1)).getTime();
  const change = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(place.timezone)
    .getTimeZoneTransition('next');
  return {
    kind: 'clock',
    until: Math.min(midnight + 60_000, change?.epochMilliseconds ?? Number.POSITIVE_INFINITY),
    weekday: format.weekday(now, 'long').toUpperCase(),
    date: format.date(now).toUpperCase(),
    hour12: format.place.hour12,
    seconds,
  };
}

function analog(canvas: Canvas, { now, format, theme }: Scene<null>): void {
  const { hour, minute, second } = format.local(now);
  const [x, y, radius] = [31.5, 31.5, 29];
  const hand = (turn: number, length: number, color: Parameters<Canvas['line']>[4], width: number) => {
    const angle = turn * Math.PI * 2;
    canvas.line(x, y, x + Math.sin(angle) * length, y - Math.cos(angle) * length, color, { width });
  };
  for (let mark = 0; mark < 12; mark += 1) {
    const angle = (mark / 12) * Math.PI * 2;
    const inner = mark % 3 === 0 ? radius - 6 : radius - 3;
    canvas.line(
      x + Math.sin(angle) * inner,
      y - Math.cos(angle) * inner,
      x + Math.sin(angle) * radius,
      y - Math.cos(angle) * radius,
      mark % 3 === 0 ? theme.text : theme.dim,
      { width: mark % 3 === 0 ? 2 : 1 },
    );
  }
  hand(((hour % 12) + minute / 60) / 12, 15, theme.text, 3);
  hand((minute + second / 60) / 60, 23, theme.accent, 2);
  hand(second / 60, 25, theme.second, 1);
  canvas.circle(x, y, 2, theme.second);
  canvas.text(format.clock(now), 95, 12, { font: 'xl', color: theme.text, align: 'center' });
  canvas.text(format.weekday(now, 'long'), 95, 32, { font: 'thin', color: theme.accent, align: 'center' });
  canvas.text(format.date(now), 95, 45, { font: 'thin', color: theme.soft, align: 'center' });
}

function world(canvas: Canvas, { data, now, place, format, theme }: Scene<readonly Zone[]>): void {
  const rows = data.slice(0, 4);
  const step = 64 / rows.length;
  rows.forEach(({ name, timezone }, index) => {
    const there = createFormat({ ...place, timezone });
    const { hour, date } = there.local(now);
    const days = date.localeCompare(format.local(now).date);
    const day = hour >= 7 && hour < 19;
    const top = Math.round(step * index + (step - 11) / 2);
    const mark = place.hour12 ? (hour < 12 ? 'A' : 'P') : '';
    const markWidth = mark
      ? canvas.text(mark, 126, top + 5, { font: 'sm', color: theme.soft, align: 'right' }) + 2
      : 0;
    const width = canvas.text(there.clock(now), 126 - markWidth, top, {
      font: 'lg',
      color: theme.text,
      align: 'right',
    });
    canvas.draw(icons[day ? 'sun' : 'moon'], 2, top + 2, { tint: day ? 'amber' : 'violet' });
    const room = 126 - markWidth - width - 17 - (days === 0 ? 0 : 12);
    const label = canvas.text(name, 13, top + 2, { font: 'thin', color: theme.accent, max: room });
    if (days !== 0)
      canvas.text(days > 0 ? '+1' : '-1', 13 + label + 4, top + 1, { font: 'xs', color: theme.second });
  });
}

export default definePlugin({
  sdk: 1,
  id: 'clock',
  name: 'Clock',
  summary: 'The time and date in several styles, and the time in other cities.',
  icon: 'clock',
  category: 'time',
  config,
  setup: (wall) => {
    const { zones, seconds } = wall.config;
    const always = [{ id: 'now', data: null }];
    const evening = '2026-12-26T01:42:27Z';

    wall.screen<null>('digital', {
      name: 'Digital clock',
      summary: 'Large digits with the date.',
      samples: [
        { name: 'Evening', data: null, now: evening },
        { name: 'Two digits', data: null, now: '2026-09-23T17:58:51Z' },
      ],
      items: () => always,
      render: (canvas, scene) => digital(canvas, scene, seconds),
      card: (scene) => digitalCard(scene, seconds),
    });

    wall.screen<null>('analog', {
      name: 'Clock with hands',
      samples: [{ name: 'Evening', data: null, now: evening }],
      items: () => always,
      render: analog,
    });

    wall.screen<readonly Zone[]>('world', {
      name: 'World clocks',
      still: true,
      summary: 'The time in up to eight cities, four at a time.',
      samples: [
        { name: 'Three cities', data: config.parse({}).zones, now: evening },
        {
          name: 'Four cities',
          now: evening,
          data: [
            { name: 'Honolulu', timezone: 'Pacific/Honolulu' },
            { name: 'New York', timezone: 'America/New_York' },
            { name: 'Mumbai', timezone: 'Asia/Kolkata' },
            { name: 'Auckland', timezone: 'Pacific/Auckland' },
          ],
        },
      ],
      items: () => {
        const pages = Array.from({ length: Math.ceil(zones.length / 4) }, (_, page) => page);
        return pages.map((page) => ({ id: `page-${page}`, data: zones.slice(page * 4, page * 4 + 4) }));
      },
      render: world,
    });

    const daylight = wall.signal('daylight', { name: 'The sun is up at home', type: 'boolean' });
    wall.job('daylight', { every: '1m', whileOff: true }, () => {
      const { located, latitude, longitude } = wall.place;
      daylight.set(located ? isSunUp(wall.now(), latitude, longitude) : undefined);
    });

    wall.options('zones', (query) => {
      const wanted = query.trim().toLowerCase().replaceAll(' ', '_');
      return Intl.supportedValuesOf('timeZone')
        .filter((name) => name.toLowerCase().includes(wanted))
        .slice(0, 50)
        .map((name) => ({ value: name, label: name.replaceAll('_', ' ') }));
    });
  },
});
