import { describe, expect, it } from 'vitest';
import type { Scope } from './feed.ts';
import { readInBackground } from './reader.ts';

const scope: Scope = { from: '2026-12-25', to: '2027-01-01', zone: 'America/Chicago' };
const event = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const bytes = (...events: string[]) =>
  new TextEncoder().encode(['BEGIN:VCALENDAR', ...events, 'END:VCALENDAR'].join('\r\n'));
const never = new AbortController().signal;
const endless = (uid: string) =>
  event(
    `UID:${uid}`,
    'SUMMARY:Never',
    'DTSTART:20261225T150000Z',
    'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
  );

describe('reading in the background', () => {
  it('reads a calendar', async () => {
    const reading = await readInBackground(
      bytes(event('UID:one', 'SUMMARY:Lunch', 'DTSTART:20261226T180000Z')),
      scope,
      never,
    );
    expect(reading.events.map(({ title }) => title)).toEqual(['Lunch']);
  });

  it('leaves out an event whose rule never ends, and keeps the rest', async () => {
    const reading = await readInBackground(
      bytes(
        event('UID:daily', 'SUMMARY:Walk', 'DTSTART:20261225T150000Z', 'RRULE:FREQ=DAILY;COUNT=2'),
        endless('stuck'),
        event('UID:one', 'SUMMARY:Lunch', 'DTSTART:20261226T180000Z'),
      ),
      scope,
      never,
      500,
    );
    expect(reading.events.map(({ title }) => title)).toEqual(['Walk', 'Walk', 'Lunch']);
    expect(reading.skipped).toBe(1);
  });

  it('gives up on a calendar with many such events', async () => {
    const reading = readInBackground(bytes(...['a', 'b', 'c', 'd'].map(endless)), scope, never, 300);
    await expect(reading).rejects.toThrow('too long');
  });

  it('passes on what is wrong with the calendar', async () => {
    const page = new TextEncoder().encode('<html>Sign in</html>');
    await expect(readInBackground(page, scope, never)).rejects.toThrow('web page');
  });

  it('stops when the job is stopped', async () => {
    const stop = new AbortController();
    const reading = readInBackground(bytes(endless('stuck')), scope, stop.signal, 60_000);
    stop.abort(new Error('stopped'));
    await expect(reading).rejects.toThrow('stopped');
  });
});
