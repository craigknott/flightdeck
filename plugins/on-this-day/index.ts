import {
  type Canvas,
  type Color,
  definePlugin,
  during,
  ease,
  field,
  type FontName,
  type Format,
  measure,
  pickFont,
  type Scene,
  type ScreenItem,
  wrap,
  z,
} from '@flightdeck/sdk';
import {
  type Birth,
  choose,
  type Chosen,
  creditRoom,
  fits,
  type Happening,
  type Holiday,
  room,
  textLines,
  without,
  yearsAgo,
} from './choose.ts';

const config = z.object({
  show: field.choices(
    'Show',
    { events: 'Events', births: 'Round birthdays', holidays: 'Holidays' },
    { fallback: ['events', 'births', 'holidays'] },
  ),
  count: field.number('Events a day', { fallback: 4, min: 1, max: 12 }),
  hide: field.text('Words to hide', {
    placeholder: 'election, football',
    description:
      'Entries with one of these words are left out. Wars, disasters, and crimes are always left out.',
  }),
});

const entry = z.object({ text: z.string(), year: z.number().nullish() });
const answer = z.object({
  selected: z.array(entry).nullish(),
  events: z.array(entry).nullish(),
  births: z.array(entry).nullish(),
  holidays: z.array(entry).nullish(),
});

const saved = z.object({
  date: z.string(),
  events: z.array(z.object({ year: z.number(), text: z.string() })),
  births: z.array(z.object({ year: z.number(), name: z.string(), about: z.string() })),
  holidays: z.array(z.object({ name: z.string(), where: z.string() })),
});

type Day = z.output<typeof saved>;

const source = 'https://en.wikipedia.org/api/rest_v1/feed/onthisday/all';
const pad = (value: number) => String(value).padStart(2, '0');
const yearName = (year: number) => (year < 0 ? `${-year} BC` : String(year));

function leaf(canvas: Canvas, { now, format, theme }: Scene<unknown>): void {
  const [left, top] = [105, 2];
  canvas.rect(left, top, 21, 7, '#c8322c');
  canvas.rect(left, top + 7, 21, 14, theme.dim, { alpha: 0.28 });
  canvas.text(format.month(now).toUpperCase(), left + 11, top + 1, {
    font: 'xs',
    color: 'white',
    align: 'center',
  });
  canvas.text(format.local(now).day, left + 11, top + 10, { font: 'md', color: theme.text, align: 'center' });
}

function counter(
  canvas: Canvas,
  years: number,
  label: string,
  { t, format, theme }: Scene<unknown>,
  color: Color,
): void {
  const whole = format.number(years);
  const font = pickFont(whole, 50, ['3xl', '2xl', 'xl']);
  const shown = format.number(Math.round(years * ease.out(during(t, 0, 0.8))));
  const top = font === '3xl' ? 3 : font === '2xl' ? 6 : 7;
  canvas.text(shown, 3 + measure(whole, font), top, { font, color, align: 'right' });
  const left = 3 + measure(whole, font) + 5;
  canvas.text(years === 1 ? 'YEAR AGO' : 'YEARS AGO', left, 4, { font: 'sm', color: theme.text });
  canvas.text(label, left, 13, { font: 'sm', color: theme.soft });
}

const credit = (canvas: Canvas, { theme }: Scene<unknown>) =>
  canvas.text('WIKIPEDIA', 125, 58, { font: 'xs', color: theme.dim, align: 'right' });

const thisYear = ({ now, format }: { now: Date; format: Format }) => format.local(now).year;

function drawEvent(canvas: Canvas, scene: Scene<Happening>): void {
  const { data, theme, t } = scene;
  counter(canvas, yearsAgo(data.year, thisYear(scene)), `IN ${yearName(data.year)}`, scene, theme.accent);
  leaf(canvas, scene);
  const font: FontName = fits(data.text, 'md', textLines) ? 'md' : 'thin';
  wrap(data.text, room, font, textLines).forEach((line, row) =>
    canvas.text(line, 3, 27 + row * 10, {
      font,
      color: theme.text,
      alpha: during(t, 0.15 + row * 0.12, 0.4),
    }),
  );
  credit(canvas, scene);
}

function drawBirth(canvas: Canvas, scene: Scene<Birth>): void {
  const { data, theme, t } = scene;
  counter(canvas, yearsAgo(data.year, thisYear(scene)), `BORN ${yearName(data.year)}`, scene, theme.second);
  leaf(canvas, scene);
  const font = pickFont(data.name, room, ['lg', 'md', 'thin']);
  canvas.text(data.name, 3, font === 'lg' ? 26 : 28, { font, color: theme.text, max: room });
  wrap(data.about, room, 'thin', 2).forEach((line, row) =>
    canvas.text(line, 3, 40 + row * 10, { font: 'thin', color: theme.soft, alpha: during(t, 0.2, 0.4) }),
  );
  credit(canvas, scene);
}

interface NameLayout {
  readonly font: FontName;
  readonly tops: readonly number[];
  readonly whereTop: number;
}

function layoutOf({ name, where }: Holiday): NameLayout {
  const one = (['2xl', 'xl', 'lg'] as const).find((font) => fits(name, font, 1));
  if (one) return { font: one, tops: [one === '2xl' ? 28 : 30], whereTop: 48 };
  if (fits(name, 'lg', 2) && measure(where, 'thin') <= room - creditRoom)
    return { font: 'lg', tops: [25, 39], whereTop: 55 };
  return { font: 'md', tops: [27, 37], whereTop: 48 };
}

function drawHoliday(canvas: Canvas, scene: Scene<Holiday>): void {
  const { data, theme, t, format, now } = scene;
  canvas.text('TODAY IS', 3, 4, { font: 'sm', color: theme.accent });
  canvas.text(format.weekday(now, 'long').toUpperCase(), 3, 13, { font: 'sm', color: theme.soft });
  leaf(canvas, scene);
  const { font, tops, whereTop } = layoutOf(data);
  const enter = ease.out(during(t, 0, 0.6));
  wrap(data.name, room, font, tops.length).forEach((line, row) =>
    canvas.text(line, 3 - Math.round((1 - enter) * 4), tops[row] ?? 27, {
      font,
      color: theme.text,
      alpha: enter,
    }),
  );
  if (data.where) canvas.text(data.where, 3, whereTop, { font: 'thin', color: theme.second, max: room });
  credit(canvas, scene);
}

const sampleEvents = {
  web: { year: 1990, text: 'Tim Berners-Lee introduced the first web browser.' },
  crown: {
    year: 800,
    text: 'Charlemagne was crowned emperor of the Romans by Pope Leo III.',
  },
  recent: { year: 2025, text: 'A new telescope opened.' },
  ancient: { year: -44, text: 'The first known leap year began under the new Julian calendar.' },
} satisfies Record<string, Happening>;

const sampleBirths = {
  foster: { year: 1826, name: 'Stephen Foster', about: 'American songwriter and composer' },
  long: {
    year: 1776,
    name: 'Alexandria Featherstone',
    about: 'English mathematician and astronomer',
  },
} satisfies Record<string, Birth>;

const sampleHolidays = {
  christmas: { name: 'Christmas Day', where: 'Internationally observed' },
  king: { name: 'Martin Luther King Jr. Day', where: 'United States' },
  long: { name: 'International Day of Human Space Flight', where: 'Internationally observed' },
  plain: { name: 'Pi Day', where: '' },
} satisfies Record<string, Holiday>;

export default definePlugin({
  sdk: 1,
  id: 'on-this-day',
  name: 'On this day',
  summary: 'Cheerful events, round birthdays, and holidays of today, from Wikipedia.',
  icon: 'book',
  category: 'news',
  network: ['en.wikipedia.org'],
  pace: { 'en.wikipedia.org': '6s' },
  credits: [
    {
      name: 'Wikipedia, text under CC BY-SA 4.0, shortened for the wall',
      url: 'https://en.wikipedia.org/wiki/Wikipedia:Copyrights',
    },
  ],
  config,
  setup: (wall) => {
    const { show, count } = wall.config;
    const hidden = wall.config.hide.split(',');
    let day: Day | undefined;

    const today = () => wall.format.local(wall.now());
    const current = (): Chosen | undefined => (day?.date === today().date ? day : undefined);
    const pages = <Item extends Happening | Birth | Holiday>(
      kind: (typeof show)[number],
      list: (chosen: Chosen) => readonly Item[],
      most: number,
      idOf: (item: Item) => string,
    ): readonly ScreenItem<Item>[] => {
      const chosen = current();
      if (!chosen || !show.includes(kind)) return [];
      return without(list(chosen), hidden)
        .slice(0, most)
        .map((item) => ({ id: idOf(item), data: item }));
    };

    wall.screen<Happening>('events', {
      name: 'On this day',
      still: { after: 1 },
      summary: 'What happened on this date, with the number of years since then.',
      seconds: 12,
      samples: [
        { name: 'An event', data: sampleEvents.web },
        { name: 'Long ago, three lines', data: sampleEvents.crown },
        { name: 'Last year', data: sampleEvents.recent },
        { name: 'Before year 1', data: sampleEvents.ancient, now: '2026-01-01T18:00:00Z' },
      ],
      items: () =>
        pages(
          'events',
          (chosen) => chosen.events,
          count,
          ({ year }) => `event-${year}`,
        ),
      render: drawEvent,
    });

    wall.screen<Birth>('births', {
      name: 'Born on this day',
      still: { after: 1 },
      summary: 'People born on this date a round number of years ago.',
      seconds: 10,
      samples: [
        { name: 'Two hundred years', data: sampleBirths.foster },
        { name: 'Long name and words', data: sampleBirths.long, now: '2026-09-07T18:00:00Z' },
      ],
      items: () =>
        pages(
          'births',
          (chosen) => chosen.births,
          2,
          ({ year, name }) => `${year}-${name}`,
        ),
      render: drawBirth,
    });

    wall.screen<Holiday>('holidays', {
      name: 'Holidays today',
      still: { after: 1 },
      summary: 'Holidays and observances of today, yours first.',
      seconds: 8,
      samples: [
        { name: 'Christmas', data: sampleHolidays.christmas },
        { name: 'Two lines', data: sampleHolidays.king, now: '2027-01-18T18:00:00Z' },
        { name: 'Long name and place', data: sampleHolidays.long, now: '2026-04-12T18:00:00Z' },
        { name: 'No place', data: sampleHolidays.plain, now: '2026-03-14T18:00:00Z' },
      ],
      items: () =>
        pages(
          'holidays',
          (chosen) => chosen.holidays,
          2,
          ({ name }) => name,
        ),
      render: drawHoliday,
    });

    wall.job('today', { every: '15m', timeout: '45s' }, async () => {
      const { date, year, month, day: dayOfMonth } = today();
      if (day?.date === date) return;
      const kept = wall.storage.get('day', saved);
      if (kept?.date === date) {
        day = kept;
        return;
      }
      const feed = await wall.fetch
        .json(`${source}/${pad(month)}/${pad(dayOfMonth)}`, answer, { timeout: '30s' })
        .catch((cause: unknown) => {
          const reason = cause instanceof Error ? cause.message : 'unknown reason';
          throw new Error(`Wikipedia could not be read (${reason}). The wall tries again by itself.`);
        });
      const region = new Intl.Locale(wall.place.locale).maximize().region;
      const home = region ? (new Intl.DisplayNames(['en'], { type: 'region' }).of(region) ?? '') : '';
      const chosen = choose(feed, year, home);
      const fresh: Day = {
        date,
        events: [...chosen.events],
        births: [...chosen.births],
        holidays: [...chosen.holidays],
      };
      day = fresh;
      wall.storage.set('day', fresh);
    });
  },
});
