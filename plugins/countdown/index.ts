import {
  type Canvas,
  definePlugin,
  dim,
  field,
  header,
  type IconName,
  measure,
  nextDate,
  pickFont,
  readable,
  type Scene,
  z,
} from '@flightdeck/sdk';

const iconLabels = {
  calendar: 'Calendar',
  plane: 'Trip',
  cake: 'Birthday',
  heart: 'Anniversary',
  star: 'Special',
  gift: 'Gift',
  trophy: 'Event',
  rocket: 'Launch',
} as const;

const eventItem = z.object({
  name: field.text('Event name', { placeholder: 'Hawaii trip', max: 32 }),
  date: field.date('Date'),
  color: field.color('Colour', { fallback: '#4ea8ff' }),
  icon: field.choice('Icon', iconLabels, { fallback: 'calendar' }),
});

const config = z.object({
  events: field.list('Events', eventItem, { itemName: 'Event', max: 20 }),
  windowDays: field.number('Show events within', { fallback: 365, min: 1, max: 3650, unit: 'days' }),
});

interface CountdownItem {
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly days: number;
  readonly color: string;
  readonly icon: IconName;
}

function drawCountdown(canvas: Canvas, { data, format, theme }: Scene<CountdownItem>): void {
  const accent = data.color ? readable(data.color) : theme.accent;
  const dateText = format.date(format.instant(data.target)).toUpperCase();
  const room = 126 - (11 + measure('COUNTDOWN', 'sm') + 6);
  header(canvas, {
    title: 'COUNTDOWN',
    icon: data.icon,
    color: accent,
    aside: measure(dateText, 'sm') <= room ? dateText : null,
  });

  if (data.days === 0) {
    canvas.pill(28, 17, 72, 24, dim(accent, 0.25));
    canvas.text('TODAY!', 64, 22, { font: 'xl', color: accent, align: 'center' });
  } else {
    const num = String(data.days);
    const numFont = pickFont(num, 82, ['4xl', '3xl', '2xl', 'xl']);
    const unit = data.days === 1 ? 'DAY' : 'DAYS';
    const totalWide = measure(num, numFont) + 5 + measure(unit, 'sm');
    const left = Math.round(64 - totalWide / 2);
    const numTop = numFont === '4xl' ? 16 : numFont === '3xl' ? 19 : 22;
    canvas.text(num, left, numTop, { font: numFont, color: theme.text });
    canvas.text(unit, left + measure(num, numFont) + 5, numTop + (numFont === '4xl' ? 17 : 11), {
      font: 'sm',
      color: accent,
    });
  }

  canvas.text(data.name, 64, 49, {
    font: pickFont(data.name, 122, ['md', 'thin', 'sm']),
    color: theme.soft,
    align: 'center',
    max: 122,
  });
}

function upcomingItems(
  events: z.output<typeof config>['events'],
  windowDays: number,
  today: string,
  daysUntil: (target: string, from: string) => number,
): CountdownItem[] {
  return events
    .flatMap((event, index): CountdownItem[] => {
      if (!event.name || !event.date) return [];
      const target = nextDate(event.date, today);
      if (!target) return [];
      const days = daysUntil(target, today);
      if (days < 0 || days > windowDays) return [];
      return [
        {
          id: `event-${index}-${event.date}`,
          name: event.name,
          target,
          days,
          color: event.color || '#4ea8ff',
          icon: event.icon,
        },
      ];
    })
    .sort((left, right) => left.days - right.days || left.name.localeCompare(right.name));
}

export default definePlugin({
  sdk: 1,
  id: 'countdown',
  name: 'Countdown',
  summary: 'Days remaining until trips, birthdays, and upcoming events.',
  icon: 'calendar',
  category: 'time',
  config,
  setup: (wall) => {
    const { events, windowDays } = wall.config;
    if (events.length === 0) wall.needs('Add an event date in the settings.');

    const nextDays = wall.signal('next-days', {
      name: 'Days until next event',
      type: 'number',
      unit: 'days',
    });

    const list = () => {
      const today = wall.format.local(wall.now()).date;
      return upcomingItems(events, windowDays, today, (target, from) => wall.format.daysUntil(target, from));
    };

    wall.screen<CountdownItem>('countdown', {
      name: 'Countdown',
      still: true,
      summary: 'A big counter for each upcoming event.',
      samples: [
        {
          name: 'Trip ahead',
          now: '2026-12-25T18:00:00Z',
          data: {
            id: 'trip',
            name: 'Tokyo trip',
            target: '2027-02-05',
            days: 42,
            color: '#4ea8ff',
            icon: 'plane',
          },
        },
        {
          name: 'Today',
          now: '2026-12-25T18:00:00Z',
          data: {
            id: 'today',
            name: "Alexandria's birthday party",
            target: '2026-12-25',
            days: 0,
            color: '#ff8cb2',
            icon: 'cake',
          },
        },
        {
          name: 'One day left',
          now: '2026-12-25T18:00:00Z',
          data: {
            id: 'one',
            name: 'Launch day',
            target: '2026-12-26',
            days: 1,
            color: '#3ce16e',
            icon: 'rocket',
          },
        },
      ],
      items: () => list().map((item) => ({ id: item.id, data: item })),
      render: drawCountdown,
    });

    wall.job('watch', { every: '15m', whileOff: true }, () => {
      const first = list()[0];
      nextDays.set(first?.days);
    });
  },
});
