import { addDays, definePlugin, field, z } from '@flightdeck/sdk';
import { drawAgenda, drawNext, drawWeek } from './draw.ts';
import { agendaPages, type AgendaPage, type Entry, nextPages, type Week, weekPages } from './pages.ts';
import { readInBackground } from './reader.ts';

const calendarItem = z.object({
  name: field.text('Calendar name', { placeholder: 'Family', max: 24 }),
  url: field.secret('Private ICS link'),
  color: field.color('Colour', { fallback: '#4ea8ff' }),
  birthdays: field.toggle('Treat all-day entries as birthdays', { fallback: false }),
});

const config = z.object({
  calendars: field.list('Calendars', calendarItem, { itemName: 'Calendar', max: 8 }),
  hidePersonal: field.toggle('Hide private event titles', { fallback: true }),
  remindMinutes: field.number('Reminder lead time', { fallback: 10, min: 0, max: 60, unit: 'min' }),
  lookAheadDays: field.number('Days ahead', {
    fallback: 7,
    min: 1,
    max: 30,
    unit: 'days',
    advanced: true,
  }),
});

const sampleMoment = '2026-12-25T15:30:00Z';
const ms = (iso: string) => Date.parse(iso);

const sampleEntries: readonly Entry[] = [
  {
    id: 'e1',
    calendar: 'Family',
    color: '#4ea8ff',
    kind: 'birthday',
    title: "Sam's Birthday",
    place: '',
    personal: false,
    allDay: true,
    start: ms('2026-12-25T06:00:00Z'),
    end: ms('2026-12-26T06:00:00Z'),
    day: '2026-12-25',
    lastDay: '2026-12-25',
  },
  {
    id: 'e2',
    calendar: 'Work',
    color: '#ffaa14',
    kind: 'timed',
    title: 'Design sync',
    place: 'Room 4B',
    personal: false,
    allDay: false,
    start: ms('2026-12-25T16:00:00Z'),
    end: ms('2026-12-25T17:00:00Z'),
    day: '2026-12-25',
    lastDay: '2026-12-25',
  },
  {
    id: 'e3',
    calendar: 'Home',
    color: '#3ce16e',
    kind: 'timed',
    title: 'Busy',
    place: '',
    personal: true,
    allDay: false,
    start: ms('2026-12-25T19:00:00Z'),
    end: ms('2026-12-25T20:00:00Z'),
    day: '2026-12-25',
    lastDay: '2026-12-25',
  },
  {
    id: 'e4',
    calendar: 'Family',
    color: '#c9a2ff',
    kind: 'timed',
    title: 'Dinner at the park pavilion with everyone',
    place: 'North Pavilion',
    personal: false,
    allDay: false,
    start: ms('2026-12-26T00:00:00Z'),
    end: ms('2026-12-26T02:00:00Z'),
    day: '2026-12-25',
    lastDay: '2026-12-25',
  },
];

const sampleWeek: Week = {
  dates: ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31'],
  bands: [
    { from: 0, to: 2, row: 0, color: '#4ea8ff', kind: 'day' },
    { from: 4, to: 4, row: 1, color: '#ffd76a', kind: 'birthday' },
  ],
  blocks: [
    [
      { from: 540, to: 630, color: '#ffaa14', lane: 0, lanes: 2, until: ms('2026-12-25T16:30:00Z') },
      { from: 570, to: 690, color: '#4ea8ff', lane: 1, lanes: 2, until: ms('2026-12-25T17:30:00Z') },
    ],
    [{ from: 720, to: 840, color: '#3ce16e', lane: 0, lanes: 1, until: ms('2026-12-26T20:00:00Z') }],
    [],
    [{ from: 600, to: 780, color: '#ffaa14', lane: 0, lanes: 1, until: ms('2026-12-28T19:00:00Z') }],
    [{ from: 900, to: 1020, color: '#c9a2ff', lane: 0, lanes: 1, until: ms('2026-12-29T23:00:00Z') }],
    [],
    [{ from: 1080, to: 1260, color: '#ff5a4d', lane: 0, lanes: 1, until: ms('2026-12-31T23:00:00Z') }],
  ],
};

export default definePlugin({
  sdk: 1,
  id: 'calendar',
  name: 'Calendar',
  summary: 'Today, up next, and a week overview from your private ICS calendar links.',
  icon: 'calendar',
  category: 'home',
  network: ['*'],
  credits: [{ name: 'iCalendar (ICS)', url: 'https://icalendar.org' }],
  config,
  setup: (wall) => {
    const configured = wall.config.calendars.filter((item) => item.url !== '');
    const { hidePersonal, remindMinutes, lookAheadDays } = wall.config;
    if (configured.length === 0) wall.needs('Add a private calendar link in the settings.');

    let entries: Entry[] = [];
    const reminded = new Set<string>();

    wall.screen<AgendaPage>('agenda', {
      name: 'Agenda',
      still: true,
      summary: 'Today and tomorrow, four entries per page.',
      samples: [
        {
          name: 'Mixed day',
          now: sampleMoment,
          data: { date: '2026-12-25', rows: sampleEntries, page: 0, pages: 2 },
        },
        {
          name: 'Private entry',
          now: sampleMoment,
          data: { date: '2026-12-25', rows: [sampleEntries[2]!], page: 0, pages: 1 },
        },
      ],
      items: () => agendaPages(entries, wall.now(), wall.format),
      render: drawAgenda,
    });

    const nextScreen = wall.screen<Entry>('next', {
      name: 'Up next',
      still: true,
      summary: 'The current or next upcoming event.',
      samples: [
        { name: 'Upcoming meeting', now: sampleMoment, data: sampleEntries[1]! },
        { name: 'Long title', now: sampleMoment, data: sampleEntries[3]! },
        { name: 'Birthday', now: sampleMoment, data: sampleEntries[0]! },
      ],
      items: () => nextPages(entries, wall.now(), wall.format, lookAheadDays),
      render: drawNext,
    });

    wall.screen<Week>('week', {
      name: 'Week overview',
      still: true,
      summary: 'A seven-day timeline of busy blocks and all-day bands.',
      samples: [
        { name: 'Busy week', now: sampleMoment, data: sampleWeek },
        {
          name: 'Quiet week',
          now: sampleMoment,
          data: { ...sampleWeek, bands: [], blocks: [[], [], [], [], [], [], []] },
        },
      ],
      items: () => weekPages(entries, wall.now(), wall.format),
      render: drawWeek,
    });

    const inMeeting = wall.signal('in-meeting', { name: 'In a meeting right now', type: 'boolean' });
    const busyToday = wall.signal('busy-today', { name: 'Events left today', type: 'number' });
    const untilNext = wall.signal('minutes-until-next', {
      name: 'Minutes until next event',
      type: 'number',
      unit: 'min',
    });

    const evaluate = () => {
      const now = wall.now();
      const msNow = now.getTime();
      const today = wall.format.local(now).date;
      const timed = entries.filter((entry) => !entry.allDay && entry.end > msNow);
      const active = timed.some((entry) => entry.start <= msNow);
      const remainingToday = entries.filter(
        (entry) => entry.day <= today && entry.lastDay >= today && entry.end > msNow,
      ).length;
      const upcoming = timed.find((entry) => entry.start > msNow);
      inMeeting.set(active);
      busyToday.set(remainingToday);
      untilNext.set(upcoming ? Math.max(0, Math.round((upcoming.start - msNow) / 60_000)) : undefined);
      if (remindMinutes > 0 && upcoming) {
        const delta = upcoming.start - msNow;
        if (delta > 0 && delta <= remindMinutes * 60_000 && !reminded.has(upcoming.id)) {
          reminded.add(upcoming.id);
          nextScreen.alert(upcoming, {
            id: `remind-${upcoming.id}`,
            seconds: 15,
            cooldown: '60m',
          });
        }
      }
    };

    if (configured.length > 0) {
      wall.job('sync', { every: '15m' }, async (signal) => {
        const today = wall.format.local(wall.now()).date;
        const scope = {
          from: today,
          to: addDays(today, Math.max(7, lookAheadDays)),
          zone: wall.place.timezone,
        };
        const collected: Entry[] = [];
        for (const item of configured) {
          const bytes = await wall.fetch.bytes(item.url, {
            private: true,
            maxAge: '5m',
            staleFor: '6h',
          });
          const reading = await readInBackground(bytes, scope, signal);
          for (const event of reading.events) {
            const masked = event.personal && hidePersonal;
            collected.push({
              ...event,
              title: masked ? 'Busy' : event.title,
              place: masked ? '' : event.place,
              calendar: item.name || 'Calendar',
              color: item.color || '#4ea8ff',
              kind: item.birthdays && event.allDay ? 'birthday' : event.allDay ? 'day' : 'timed',
            });
          }
        }
        entries = collected.sort((left, right) => left.start - right.start);
        evaluate();
      });

      wall.job('remind', { every: '1m' }, evaluate);
    }
  },
});
