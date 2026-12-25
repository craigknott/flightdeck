import { hostPlugin } from '@flightdeck/engine/testing';
import { openStore } from '../../packages/engine/src/store.ts';
import { describe, expect, it } from 'vitest';
import { choose, fits, fitsAbout, isGrim, shortenAt, textLines } from './choose.ts';
import onThisDay from './index.ts';

const upTo = (most: number) => (text: string) => text.length <= most;

const feed = {
  selected: [
    { year: 1990, text: 'Ann Example (pictured) introduced the first browser for the wall.', pages: [{}] },
    { year: 1944, text: 'World War II: Forces captured the town of Sample.' },
    { year: 1950, text: 'A fire destroyed the old theater.' },
    {
      year: 1900,
      text: 'In Springfield, the city council opened the first public library of the whole county, announcing that every child would get a card of their own.',
    },
    {
      year: 1850,
      text: 'The committee of the society for the encouragement of useful knowledge among the people of the northern counties met for a very long discussion without any end',
    },
  ],
  events: [
    { year: 1990, text: 'Another thing happened in the same year.' },
    { year: 2021, text: 'The Example Space Telescope was launched.' },
    { year: 2026, text: 'Something happened earlier this year.' },
    { year: null, text: 'An event without a year.' },
  ],
  births: [
    { year: 1826, text: 'Stephen Sample, American songwriter and composer (died 1864)' },
    { year: 1976, text: 'Ben Example, Canadian skier' },
    { year: 1977, text: 'Cy Example, Canadian skier' },
    { year: 1926, text: 'Di Example, American serial killer (died 1990)' },
    { year: 1951, text: 'Nameless' },
  ],
  holidays: [
    { text: 'Christian feast day:\nSaint Example' },
    { text: 'Liberation Day (Rwanda)' },
    { text: 'Independence Day (United States)' },
    { text: 'Sample Day' },
    { text: 'Constitution Day (Republic of China (Taiwan))' },
    { text: "Children's Day (Cameroon, Central African Republic, Chad, Equatorial Guinea, Gabon)" },
    { text: 'Martyrs Day (Example Land)' },
  ],
};

describe('shortening a text', () => {
  it('keeps a text that fits, without the note about a picture', () => {
    expect(shortenAt('The bridge (pictured) opened.', upTo(80))).toBe('The bridge opened.');
    expect(shortenAt('The bridge (north tower pictured) opened.', upTo(80))).toBe('The bridge opened.');
  });

  it('drops the opening phrase before it cuts anything else', () => {
    expect(shortenAt('In Springfield, the council opened a library.', upTo(32))).toBe(
      'The council opened a library.',
    );
  });

  it('cuts at the first clause and never inside a list of names', () => {
    const text =
      'Ann Example announced the invention of the lamp, for which she, Ben Sample, and Cy Model later won a prize.';
    expect(shortenAt(text, upTo(60))).toBe('Ann Example announced the invention of the lamp.');
    expect(shortenAt(text, upTo(100))).toBe('Ann Example announced the invention of the lamp.');
    expect(shortenAt(text, upTo(40))).toBeUndefined();
  });

  it('ends at a sentence, and does not take "St." for the end of one', () => {
    const text = 'The choir sang at St. Example Hall in the evening. Many people came to listen to it.';
    expect(shortenAt(text, upTo(60))).toBe('The choir sang at St. Example Hall in the evening.');
    expect(shortenAt(text, upTo(30))).toBeUndefined();
  });

  it('gives up on a text without any clause to cut at', () => {
    expect(shortenAt('One two three four five six seven eight nine ten', upTo(20))).toBeUndefined();
  });

  it('never returns a cut that is only an opening phrase', () => {
    const text = 'After a long day in the old town, which was founded early, the mayor went home very late.';
    expect(shortenAt(text, upTo(40))).toBeUndefined();
  });

  it('drops the topic in front when the text is too long with it', () => {
    expect(shortenAt('Space Race: The first probe landed.', upTo(80))).toBe(
      'Space Race: The first probe landed.',
    );
    expect(shortenAt('Space Race: The first probe landed.', upTo(25))).toBe('The first probe landed.');
  });
});

describe('choosing entries', () => {
  const chosen = choose(feed, 2026, 'United States');

  it('leaves out wars, disasters, and crimes', () => {
    expect(isGrim('The army won the battle.')).toBe(true);
    expect(isGrim('The first library opened.')).toBe(false);
    expect(isGrim('She won an award for her firefly drawings.')).toBe(false);
    expect(chosen.events.map(({ year }) => year)).not.toContain(1944);
    expect(chosen.events.map(({ year }) => year)).not.toContain(1950);
    expect(chosen.births.map(({ name }) => name)).not.toContain('Di Example');
    expect(chosen.holidays.map(({ name }) => name)).not.toContain('Martyrs Day');
  });

  it('prefers the list that editors selected, one entry for each year, none from this year', () => {
    expect(chosen.events[0]).toEqual({
      year: 1990,
      text: 'Ann Example introduced the first browser for the wall.',
    });
    expect(chosen.events.map(({ year }) => year).sort()).toEqual([1900, 1990, 2021]);
  });

  it('shortens a long event at a clause so that it fits the page, or leaves it out', () => {
    const library = chosen.events.find(({ year }) => year === 1900);
    expect(library?.text).toBe('The city council opened the first public library of the whole county.');
    for (const { text } of chosen.events) expect(fits(text, 'thin', textLines)).toBe(true);
    expect(chosen.events.map(({ year }) => year)).not.toContain(1850);
  });

  it('keeps births of a round number of years ago, without the note about the death', () => {
    expect(chosen.births).toEqual([
      { year: 1826, name: 'Stephen Sample', about: 'American songwriter and composer' },
      { year: 1976, name: 'Ben Example', about: 'Canadian skier' },
    ]);
    for (const { about } of chosen.births) expect(fitsAbout(about)).toBe(true);
  });

  it('puts the holidays of the home country first and reads the place', () => {
    expect(chosen.holidays.map(({ name }) => name)).toEqual([
      'Independence Day',
      'Sample Day',
      'Liberation Day',
      'Constitution Day',
      "Children's Day",
    ]);
    expect(chosen.holidays[0]?.where).toBe('United States');
    expect(chosen.holidays.find(({ name }) => name === 'Constitution Day')?.where).toBe(
      'Republic of China (Taiwan)',
    );
    expect(chosen.holidays.at(-1)?.where).toBe('Cameroon and more');
  });

  it('copes with an answer that has no lists at all', () => {
    expect(choose({}, 2026, '')).toEqual({ events: [], births: [], holidays: [] });
    expect(choose({ selected: null, events: [], births: null }, 2026, '')).toEqual({
      events: [],
      births: [],
      holidays: [],
    });
  });

  it('counts years before year 1 without a year zero', () => {
    const old = choose({ births: [{ year: -75, text: 'Old Example, Roman poet' }] }, 2026, '');
    expect(old.births).toEqual([{ year: -75, name: 'Old Example', about: 'Roman poet' }]);
  });
});

describe('on this day', () => {
  const host = (options: Parameters<typeof hostPlugin>[1] = {}) =>
    hostPlugin(onThisDay, { now: '2026-12-25T18:00:00Z', answer: () => feed, ...options });
  const paths = (plugin: ReturnType<typeof host>) => plugin.requests.map(({ url }) => url.pathname);

  it('asks for the date of the home, also just before and after midnight', async () => {
    const chicago = host({ now: '2026-12-26T05:59:00Z' });
    await chicago.run();
    chicago.setNow('2026-12-26T06:01:00Z');
    await chicago.run();
    expect(paths(chicago)).toEqual([
      '/api/rest_v1/feed/onthisday/all/12/25',
      '/api/rest_v1/feed/onthisday/all/12/26',
    ]);
    const london = host({
      now: '2026-12-26T00:30:00Z',
      place: { timezone: 'Europe/London', locale: 'en-GB' },
    });
    await london.run();
    expect(paths(london)).toEqual(['/api/rest_v1/feed/onthisday/all/12/26']);
  });

  it('uses the local date on the night the clocks change', async () => {
    const plugin = host({ now: '2026-03-08T07:30:00Z' });
    await plugin.run();
    plugin.setNow('2026-11-01T05:30:00Z');
    await plugin.run();
    expect(paths(plugin)).toEqual([
      '/api/rest_v1/feed/onthisday/all/03/08',
      '/api/rest_v1/feed/onthisday/all/11/01',
    ]);
  });

  it('asks once a day, and not again after a restart', async () => {
    const store = openStore(':memory:');
    const first = host({ store });
    await first.run();
    await first.run();
    expect(first.requests).toHaveLength(1);
    const second = host({ store });
    await second.run();
    expect(second.requests).toHaveLength(0);
    expect(second.items('events')).toHaveLength(3);
  });

  it('shows nothing of yesterday after midnight', async () => {
    const plugin = host({ now: '2026-12-26T05:59:00Z' });
    await plugin.run();
    expect(plugin.items('events').length).toBeGreaterThan(0);
    expect(plugin.items('holidays').length).toBeGreaterThan(0);
    plugin.setNow('2026-12-26T06:00:30Z');
    expect(plugin.items('events')).toEqual([]);
    expect(plugin.items('births')).toEqual([]);
    expect(plugin.items('holidays')).toEqual([]);
  });

  it('reports a source that fails in plain words, and shows nothing old', async () => {
    let fail = false;
    const plugin = host({
      now: '2026-12-25T18:00:00Z',
      answer: () => (fail ? new Response('busy', { status: 503 }) : feed),
    });
    await plugin.run();
    fail = true;
    plugin.setNow('2026-12-26T18:00:00Z');
    await expect(plugin.run()).rejects.toThrow(/Wikipedia could not be read .*503.*tries again/);
    expect(plugin.items('events')).toEqual([]);
  });

  it('refuses an answer in another shape', async () => {
    const plugin = host({ answer: () => ({ selected: [{ text: 5 }] }) });
    await expect(plugin.run()).rejects.toThrow(/Wikipedia could not be read/);
    expect(plugin.items('events')).toEqual([]);
  });

  it('shows the kinds and the number that the settings ask for', async () => {
    const plugin = host({ config: { show: ['events'], count: 2, hide: 'library, Telescope' } });
    await plugin.run();
    expect(plugin.items('events').map(({ id }) => id)).toEqual(['event-1990']);
    expect(plugin.items('births')).toEqual([]);
    expect(plugin.items('holidays')).toEqual([]);
    const two = host({ config: { count: 2 } });
    await two.run();
    expect(two.items('events')).toHaveLength(2);
    expect(two.items('holidays').map(({ id }) => id)).toEqual(['Independence Day', 'Sample Day']);
  });

  it('puts the holidays of another home country first there', async () => {
    const plugin = host({
      place: { locale: 'en-RW' },
      answer: () => ({ holidays: feed.holidays }),
    });
    await plugin.run();
    expect(plugin.items('holidays')[0]?.id).toBe('Liberation Day');
  });

  it('has samples that keep the rules of real entries', () => {
    const plugin = host();
    const samples = (screen: string) =>
      plugin.instance.screens.get(screen)?.samples.map(({ data }) => data as Record<string, string>) ?? [];
    for (const { text = '' } of samples('events')) expect(fits(text, 'thin', textLines)).toBe(true);
    for (const { about = '' } of samples('births')) expect(fitsAbout(about)).toBe(true);
    for (const { name = '' } of samples('holidays')) expect(fits(name, 'md', 2)).toBe(true);
  });
});
