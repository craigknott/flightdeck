import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import calendar from './index.ts';

const ics = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:private-1',
  'SUMMARY:Doctor appointment',
  'LOCATION:Clinic',
  'CLASS:PRIVATE',
  'DTSTART:20261225T180800Z',
  'DTEND:20261225T190000Z',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:public-1',
  'SUMMARY:Team standup',
  'DTSTART:20261225T193000Z',
  'DTEND:20261225T200000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

describe('calendar plugin', () => {
  it('asks for a calendar link when unconfigured', () => {
    expect(hostPlugin(calendar).instance.needs).toMatch(/calendar link/i);
  });

  it('hides private event details, sets signals, reminds once, and expires past events', async () => {
    const host = hostPlugin(calendar, {
      now: '2026-12-25T18:00:00Z',
      config: {
        calendars: [
          { name: 'Home', url: 'https://example.com/private.ics', color: '#4ea8ff', birthdays: false },
        ],
        hidePersonal: true,
        remindMinutes: 10,
      },
      answer: () => new Response(ics, { status: 200, headers: { 'content-type': 'text/calendar' } }),
    });

    await host.run('sync');
    const agenda = host.items('agenda');
    expect(agenda).toHaveLength(1);
    const rows = (agenda[0]?.data as { rows: Array<{ title: string; place: string }> }).rows;
    expect(rows[0]).toMatchObject({ title: 'Busy', place: '' });
    expect(rows[1]).toMatchObject({ title: 'Team standup' });
    expect(host.signal('in-meeting')).toBe(false);
    expect(host.signal('busy-today')).toBe(2);
    expect(host.signal('minutes-until-next')).toBe(8);
    expect(host.alerts).toHaveLength(1);

    await host.run('remind');
    expect(host.alerts).toHaveLength(1);

    host.setNow('2026-12-25T18:15:00Z');
    await host.run('remind');
    expect(host.signal('in-meeting')).toBe(true);

    host.setNow('2026-12-26T00:00:00Z');
    expect(host.items('agenda')).toEqual([]);
  });

  it('shows private event titles when hidePersonal is false', async () => {
    const host = hostPlugin(calendar, {
      now: '2026-12-25T18:00:00Z',
      config: {
        calendars: [
          { name: 'Home', url: 'https://example.com/private.ics', color: '#4ea8ff', birthdays: false },
        ],
        hidePersonal: false,
      },
      answer: () => new Response(ics, { status: 200 }),
    });
    await host.run('sync');
    const rows = (host.items('agenda')[0]?.data as { rows: Array<{ title: string }> }).rows;
    expect(rows[0]?.title).toBe('Doctor appointment');
  });
});
