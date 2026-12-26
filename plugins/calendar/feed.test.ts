import { describe, expect, it } from 'vitest';
import { type Occurrence, readCalendar, type Scope } from './feed.ts';

const chicago: Scope = { from: '2026-12-25', to: '2027-01-01', zone: 'America/Chicago' };
const autumn: Scope = { from: '2026-10-26', to: '2026-11-20', zone: 'America/Chicago' };

const event = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const calendar = (...parts: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Flightdeck//Test//EN', ...parts, 'END:VCALENDAR'].join(
    '\r\n',
  );

const at = (zone: string) => (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(zone)
    .toPlainDateTime()
    .toString()
    .slice(0, 16);
const local = at('America/Chicago');
const starts = (events: readonly Occurrence[]) => events.map(({ start }) => local(start));

describe('times and zones', () => {
  it('reads a time in UTC, in its own zone and without a zone', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:utc', 'SUMMARY:Call', 'DTSTART:20261226T150000Z', 'DTEND:20261226T153000Z'),
        event(
          'UID:east',
          'SUMMARY:Flight',
          'DTSTART;TZID=America/New_York:20261226T090000',
          'DTEND;TZID=America/Los_Angeles:20261226T120000',
        ),
        event('UID:floating', 'SUMMARY:Run', 'DTSTART:20261226T183000', 'DURATION:PT45M'),
      ),
      chicago,
    );
    expect(events.map(({ title, start, end }) => [title, local(start), local(end)])).toEqual([
      ['Flight', '2026-12-26T08:00', '2026-12-26T14:00'],
      ['Call', '2026-12-26T09:00', '2026-12-26T09:30'],
      ['Run', '2026-12-26T18:30', '2026-12-26T19:15'],
    ]);
  });

  it('uses the zone that the calendar describes when its name is not a known one', () => {
    const zone = [
      'BEGIN:VTIMEZONE',
      'TZID:Mountain Standard Time',
      'BEGIN:STANDARD',
      'DTSTART:16011104T020000',
      'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11',
      'TZOFFSETFROM:-0600',
      'TZOFFSETTO:-0700',
      'END:STANDARD',
      'BEGIN:DAYLIGHT',
      'DTSTART:16010311T020000',
      'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3',
      'TZOFFSETFROM:-0700',
      'TZOFFSETTO:-0600',
      'END:DAYLIGHT',
      'END:VTIMEZONE',
    ].join('\r\n');
    const meeting = event(
      'UID:denver',
      'SUMMARY:Review',
      'DTSTART;TZID=Mountain Standard Time:20261228T100000',
      'DTEND;TZID=Mountain Standard Time:20261228T110000',
    );
    expect(starts(readCalendar(calendar(zone, meeting), chicago).events)).toEqual(['2026-12-28T11:00']);
    expect(starts(readCalendar(calendar(meeting), chicago).events)).toEqual(['2026-12-28T10:00']);
  });

  it('puts an event on the day it has at home, also just around midnight', () => {
    const late = event('UID:late', 'SUMMARY:Late', 'DTSTART:20261226T053000Z', 'DTEND:20261226T063000Z');
    const { events } = readCalendar(calendar(late), chicago);
    expect(events.map(({ day, lastDay }) => [day, lastDay])).toEqual([['2026-12-25', '2026-12-26']]);
    const london = readCalendar(calendar(late), { ...chicago, zone: 'Europe/London' });
    expect(london.events.map(({ day, lastDay }) => [day, lastDay])).toEqual([['2026-12-26', '2026-12-26']]);
  });

  it('leaves out an event that ended before the first day or starts after the last', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:before', 'SUMMARY:Before', 'DTSTART:20261225T040000Z', 'DTEND:20261225T055959Z'),
        event('UID:across', 'SUMMARY:Across', 'DTSTART:20261225T040000Z', 'DTEND:20261225T070000Z'),
        event('UID:after', 'SUMMARY:After', 'DTSTART:20270102T060000Z', 'DTEND:20270102T070000Z'),
      ),
      chicago,
    );
    expect(events.map(({ title }) => title)).toEqual(['Across']);
  });
});

describe('whole days', () => {
  it('ends a whole-day event on the day before its end date', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:one', 'SUMMARY:One day', 'DTSTART;VALUE=DATE:20261226', 'DTEND;VALUE=DATE:20261227'),
        event('UID:bare', 'SUMMARY:No end', 'DTSTART;VALUE=DATE:20261227'),
        event('UID:trip', 'SUMMARY:Trip', 'DTSTART;VALUE=DATE:20261228', 'DTEND;VALUE=DATE:20261231'),
        event('UID:same', 'SUMMARY:Same', 'DTSTART;VALUE=DATE:20261229', 'DTEND;VALUE=DATE:20261229'),
      ),
      chicago,
    );
    expect(events.map(({ title, allDay, day, lastDay }) => [title, allDay, day, lastDay])).toEqual([
      ['One day', true, '2026-12-26', '2026-12-26'],
      ['No end', true, '2026-12-27', '2026-12-27'],
      ['Trip', true, '2026-12-28', '2026-12-30'],
      ['Same', true, '2026-12-29', '2026-12-29'],
    ]);
  });

  it('keeps a whole day at home midnight to midnight when the clocks change', () => {
    const scope = { from: '2026-11-01', to: '2026-11-01', zone: 'America/Chicago' };
    const [day] = readCalendar(
      calendar(event('UID:long', 'SUMMARY:Long day', 'DTSTART;VALUE=DATE:20261101')),
      scope,
    ).events;
    expect((Number(day?.end) - Number(day?.start)) / 3_600_000).toBe(25);
  });

  it('shows a holiday that started before the first day while it lasts', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:break', 'SUMMARY:Break', 'DTSTART;VALUE=DATE:20261219', 'DTEND;VALUE=DATE:20270104'),
      ),
      chicago,
    );
    expect(events.map(({ day, lastDay }) => [day, lastDay])).toEqual([['2026-12-19', '2027-01-03']]);
  });

  it('repeats a birthday from long ago every year', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:born', 'SUMMARY:Ann birthday', 'DTSTART;VALUE=DATE:19901229', 'RRULE:FREQ=YEARLY'),
        event('UID:leap', 'SUMMARY:Leap day', 'DTSTART;VALUE=DATE:20160229', 'RRULE:FREQ=YEARLY'),
      ),
      chicago,
    );
    expect(events.map(({ title, day }) => [title, day])).toEqual([['Ann birthday', '2026-12-29']]);
  });
});

describe('events that repeat', () => {
  const weekly = [
    'UID:choir',
    'SUMMARY:Choir',
    'DTSTART;TZID=America/Chicago:20261006T183000',
    'DTEND;TZID=America/Chicago:20261006T193000',
    'RRULE:FREQ=WEEKLY',
  ];

  it('keeps the local time when the clocks change', () => {
    const { events } = readCalendar(calendar(event(...weekly)), autumn);
    expect(starts(events)).toEqual([
      '2026-10-27T18:30',
      '2026-11-03T18:30',
      '2026-11-10T18:30',
      '2026-11-17T18:30',
    ]);
    expect(events.map(({ end, start }) => (end - start) / 60_000)).toEqual([60, 60, 60, 60]);
  });

  it('leaves out a date that was removed, and moves a date that was changed', () => {
    const moved = event(
      'UID:choir',
      'SUMMARY:Choir in the hall',
      'RECURRENCE-ID;TZID=America/Chicago:20261117T183000',
      'DTSTART;TZID=America/Chicago:20261118T190000',
      'DTEND;TZID=America/Chicago:20261118T203000',
    );
    const { events } = readCalendar(
      calendar(event(...weekly, 'EXDATE;TZID=America/Chicago:20261110T183000'), moved),
      autumn,
    );
    expect(events.map(({ title, start }) => [title, local(start)])).toEqual([
      ['Choir', '2026-10-27T18:30'],
      ['Choir', '2026-11-03T18:30'],
      ['Choir in the hall', '2026-11-18T19:00'],
    ]);
  });

  it('finds a moved date when the change names it in UTC', () => {
    const moved = event(
      'UID:choir',
      'SUMMARY:Choir',
      'RECURRENCE-ID:20261104T003000Z',
      'DTSTART:20261104T020000Z',
      'DTEND:20261104T030000Z',
    );
    const zone = [
      'BEGIN:VTIMEZONE',
      'TZID:America/Chicago',
      'BEGIN:STANDARD',
      'DTSTART:19701101T020000',
      'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
      'TZOFFSETFROM:-0500',
      'TZOFFSETTO:-0600',
      'END:STANDARD',
      'BEGIN:DAYLIGHT',
      'DTSTART:19700308T020000',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
      'TZOFFSETFROM:-0600',
      'TZOFFSETTO:-0500',
      'END:DAYLIGHT',
      'END:VTIMEZONE',
    ].join('\r\n');
    const { events } = readCalendar(calendar(zone, event(...weekly), moved), {
      ...autumn,
      from: '2026-11-01',
      to: '2026-11-08',
    });
    expect(starts(events)).toEqual(['2026-11-03T20:00']);
  });

  it('brings in a date that was moved into the days from far outside them', () => {
    const moved = event(
      'UID:choir',
      'SUMMARY:Choir early',
      'RECURRENCE-ID;TZID=America/Chicago:20270105T183000',
      'DTSTART;TZID=America/Chicago:20261230T170000',
      'DTEND;TZID=America/Chicago:20261230T180000',
    );
    const { events } = readCalendar(calendar(event(...weekly), moved), {
      ...chicago,
      from: '2026-12-30',
      to: '2026-12-31',
    });
    expect(events.map(({ title, start }) => [title, local(start)])).toEqual([
      ['Choir early', '2026-12-30T17:00'],
    ]);
  });

  it('moves every later date when a change says "this and future"', () => {
    const later = event(
      'UID:choir',
      'SUMMARY:Choir, new time',
      'RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=America/Chicago:20261103T183000',
      'DTSTART;TZID=America/Chicago:20261103T200000',
      'DTEND;TZID=America/Chicago:20261103T213000',
    );
    const { events } = readCalendar(calendar(event(...weekly), later), autumn);
    expect(events.map(({ title, start, end }) => [title, local(start), (end - start) / 60_000])).toEqual([
      ['Choir', '2026-10-27T18:30', 60],
      ['Choir, new time', '2026-11-03T20:00', 90],
      ['Choir, new time', '2026-11-10T20:00', 90],
      ['Choir, new time', '2026-11-17T20:00', 90],
    ]);
  });

  it('adds extra dates', () => {
    const { events } = readCalendar(
      calendar(
        event(
          'UID:match',
          'SUMMARY:Match',
          'DTSTART;TZID=America/Chicago:20261226T100000',
          'DTEND;TZID=America/Chicago:20261226T113000',
          'RDATE;TZID=America/Chicago:20261228T100000,20261230T140000',
        ),
      ),
      chicago,
    );
    expect(starts(events)).toEqual(['2026-12-26T10:00', '2026-12-28T10:00', '2026-12-30T14:00']);
  });

  it('stops at the last date of a rule, and at its count', () => {
    const { events } = readCalendar(
      calendar(
        event(
          'UID:until',
          'SUMMARY:Until',
          'DTSTART:20261224T150000Z',
          'RRULE:FREQ=DAILY;UNTIL=20261227T150000Z',
        ),
        event('UID:count', 'SUMMARY:Count', 'DTSTART:20261224T160000Z', 'RRULE:FREQ=DAILY;COUNT=3'),
      ),
      chicago,
    );
    expect(events.map(({ title, day }) => `${title} ${day.slice(8)}`)).toEqual([
      'Until 25',
      'Count 25',
      'Until 26',
      'Count 26',
      'Until 27',
    ]);
  });

  it('shows a change whose series is not in the calendar', () => {
    const orphan = event(
      'UID:gone',
      'SUMMARY:Left over',
      'RECURRENCE-ID:20261226T150000Z',
      'DTSTART:20261226T170000Z',
      'DTEND:20261226T180000Z',
    );
    expect(starts(readCalendar(calendar(orphan), chicago).events)).toEqual(['2026-12-26T11:00']);
  });
});

describe('events to leave out', () => {
  it('drops cancelled events and cancelled dates of a series', () => {
    const { events } = readCalendar(
      calendar(
        event('UID:off', 'SUMMARY:Off', 'STATUS:CANCELLED', 'DTSTART:20261226T150000Z'),
        event('UID:daily', 'SUMMARY:Walk', 'DTSTART:20261225T150000Z', 'RRULE:FREQ=DAILY;COUNT=3'),
        event(
          'UID:daily',
          'SUMMARY:Walk',
          'STATUS:CANCELLED',
          'RECURRENCE-ID:20261226T150000Z',
          'DTSTART:20261226T150000Z',
        ),
      ),
      chicago,
    );
    expect(events.map(({ title, day }) => `${title} ${day.slice(8)}`)).toEqual(['Walk 25', 'Walk 27']);
  });

  it('skips a broken event and keeps the rest', () => {
    const reading = readCalendar(
      calendar(
        event('UID:good', 'SUMMARY:Good', 'DTSTART:20261226T150000Z'),
        event('UID:bad-date', 'SUMMARY:Bad', 'DTSTART:garbage'),
        event('UID:no-date', 'SUMMARY:Bad'),
        event('UID:bad-line', 'DTSTART:20261226T150000Z', 'this line means nothing'),
        event('UID:bad-rule', 'SUMMARY:Bad', 'DTSTART:20261226T150000Z', 'RRULE:FREQ=SOMETIMES'),
        event('UID:also-good', 'SUMMARY:Also good', 'DTSTART:20261227T150000Z'),
      ),
      chicago,
    );
    expect(reading.events.map(({ title }) => title)).toEqual(['Good', 'Also good']);
    expect(reading.skipped).toBe(4);
  });

  it('keeps a series when one of its changes is broken', () => {
    const reading = readCalendar(
      calendar(
        event('UID:daily', 'SUMMARY:Walk', 'DTSTART:20261225T150000Z', 'RRULE:FREQ=DAILY;COUNT=2'),
        event('UID:daily', 'SUMMARY:Walk', 'RECURRENCE-ID:nonsense', 'DTSTART:20261226T150000Z'),
      ),
      chicago,
    );
    expect(reading.events).toHaveLength(2);
    expect(reading.skipped).toBe(1);
  });

  it('gives up on a rule that repeats every second for years, and keeps the rest', () => {
    const reading = readCalendar(
      calendar(
        event('UID:tick', 'SUMMARY:Tick', 'DTSTART:20160101T000000Z', 'RRULE:FREQ=SECONDLY'),
        event('UID:good', 'SUMMARY:Good', 'DTSTART:20261226T150000Z'),
      ),
      chicago,
    );
    expect(reading.events.map(({ title }) => title)).toEqual(['Good']);
    expect(reading.skipped).toBe(1);
  });

  it('leaves out the events it is told to skip', () => {
    const reading = readCalendar(
      calendar(
        event('UID:one', 'SUMMARY:One', 'DTSTART:20261226T150000Z'),
        event('UID:two', 'SUMMARY:Two', 'DTSTART:20261226T160000Z'),
      ),
      chicago,
      { skip: ['one'] },
    );
    expect(reading.events.map(({ title }) => title)).toEqual(['Two']);
  });

  it('says so when the link leads to something else', () => {
    expect(() => readCalendar('<!doctype html><title>Sign in</title>', chicago)).toThrow('web page');
    expect(() => readCalendar('', chicago)).toThrow('does not lead to a calendar');
  });
});

describe('what it reads from an event', () => {
  it('joins folded lines and reads the place and the privacy mark', () => {
    const { events } = readCalendar(
      calendar(
        event(
          'UID:folded',
          'SUMMARY:Parent and teacher eve\r\n ning',
          'DTSTART;TZID=America\r\n /Chicago:20261226T180000',
          'LOCATION:Lincoln Park Zoo\\, 2001 N Clark St\\, Chicago',
          'CLASS:PRIVATE',
        ),
        event('UID:online', 'DTSTART:20261227T150000Z', 'LOCATION:https://example.com/room/1'),
      ),
      chicago,
    );
    expect(events).toMatchObject([
      { title: 'Parent and teacher evening', place: 'Lincoln Park Zoo', personal: true },
      { title: '', place: '', personal: false },
    ]);
    expect(starts(events)[0]).toBe('2026-12-26T18:00');
  });

  it('accepts a whole day that is written without saying that it is a date', () => {
    const { events } = readCalendar(
      calendar(event('UID:loose', 'SUMMARY:Loose', 'DTSTART:20261226')),
      chicago,
    );
    expect(events).toMatchObject([{ allDay: true, day: '2026-12-26', lastDay: '2026-12-26' }]);
  });

  it('counts the first date of a series that only lists extra dates once', () => {
    const { events } = readCalendar(
      calendar(event('UID:twice', 'DTSTART:20261226T150000Z', 'RDATE:20261226T150000Z,20261227T150000Z')),
      chicago,
    );
    expect(events.map(({ day }) => day)).toEqual(['2026-12-26', '2026-12-27']);
  });

  it('names each date of a series differently, and the same on every reading', () => {
    const text = calendar(event('UID:daily', 'DTSTART:20261225T150000Z', 'RRULE:FREQ=DAILY;COUNT=3'));
    const ids = readCalendar(text, chicago).events.map(({ id }) => id);
    expect(new Set(ids).size).toBe(3);
    expect(readCalendar(text, chicago).events.map(({ id }) => id)).toEqual(ids);
  });
});

describe('large calendars', () => {
  it('reads only the events that can matter from ten years of history', () => {
    const old = Array.from({ length: 12_000 }, (_, index) => {
      const day = Temporal.PlainDate.from('2016-01-01').add({ days: index % 3600 });
      const date = day.toString().replaceAll('-', '');
      return event(
        `UID:old-${index}`,
        `SUMMARY:Old ${index}`,
        `DTSTART:${date}T150000Z`,
        `DTEND:${date}T160000Z`,
        `DESCRIPTION:${'Notes that nobody shows. '.repeat(8)}`,
      );
    });
    const ended = event(
      'UID:ended',
      'SUMMARY:Ended',
      'DTSTART:20180101T150000Z',
      'RRULE:FREQ=DAILY;UNTIL=20190101T000000Z',
    );
    const current = event('UID:now', 'SUMMARY:Now', 'DTSTART:20261226T150000Z');
    const reading = readCalendar(calendar(...old, ended, current), chicago);
    expect(reading.found).toBe(12_002);
    expect(reading.read).toBeLessThan(10);
    expect(reading.events.map(({ title }) => title)).toEqual(['Now']);
  });

  it('announces each repeating event before it works out its dates', () => {
    const announced: string[] = [];
    readCalendar(
      calendar(
        event('UID:single', 'DTSTART:20261226T150000Z'),
        event('UID:daily', 'DTSTART:20261225T150000Z', 'RRULE:FREQ=DAILY'),
      ),
      chicago,
      { onRule: (uid) => announced.push(uid) },
    );
    expect(announced).toEqual(['daily']);
  });
});
