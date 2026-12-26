import {
  addDays,
  type Canvas,
  type DateRange,
  definePlugin,
  field,
  inYear,
  insideDates,
  pickFont,
  type Scene,
  wrap,
  yearsSince,
  z,
} from '@flightdeck/sdk';
import {
  anniversary,
  birthday,
  diwaliLook,
  easterLook,
  eid,
  halloween,
  independence,
  lunarNewYearLook,
  passoverLook,
  stPatricks,
  thanksgiving,
  valentines,
} from './celebrations.ts';
import {
  day,
  diwali,
  easter,
  eidAlFitr,
  hanukkah,
  lunarNewYear,
  nthWeekday,
  passover,
  zodiac,
} from './dates.ts';
import type { Level } from './effects.ts';
import { type Look, showcase } from './look.ts';
import { autumn, spring, summer, winter } from './seasons.ts';
import { christmas, hanukkah as hanukkahLook, kwanzaa, newYear } from './winter.ts';

const customEvent = z.object({
  name: field.text('Name', { placeholder: 'Sam', max: 32 }),
  date: field.date('Date'),
  kind: field.choice(
    'Style',
    { birthday: 'Birthday', anniversary: 'Anniversary', celebration: 'Celebration' },
    { fallback: 'birthday' },
  ),
  year: field.number('Start year (0 for none)', { fallback: 0, min: 0, max: 2100 }),
});

const config = z.object({
  intensity: field.choice(
    'Decoration level',
    { calm: 'Calm', normal: 'Normal', festive: 'Festive' },
    { fallback: 'normal' },
  ),
  seasons: field.toggle('Show calm seasonal themes between holidays', { fallback: true }),
  custom: field.list('Household dates', customEvent, { itemName: 'Date', max: 20 }),
});

type CustomEvent = z.output<typeof customEvent>;

interface HolidaySpec {
  readonly id: string;
  readonly name: string;
  readonly greeting: string;
  readonly look: Look;
  readonly dates: (year: number, timezone: string) => readonly DateRange[];
  readonly note?: (year: number) => string;
}

interface GreetingItem {
  readonly id: string;
  readonly look: Look;
  readonly title: string;
  readonly subtitle: string;
  readonly index: number;
  readonly year: number;
}

const intensityLevel: Readonly<Record<'calm' | 'normal' | 'festive', Level>> = {
  calm: 0,
  normal: 1,
  festive: 2,
};

const safeDiwali = (year: number, timezone: string): readonly DateRange[] => {
  try {
    const center = diwali(year, timezone);
    const from = addDays(center, -1);
    const clampedFrom = from.startsWith(`${year}-`) ? from : center;
    return [{ from: clampedFrom, to: addDays(center, 1) }];
  } catch {
    return [];
  }
};

const holidays: readonly HolidaySpec[] = [
  {
    id: 'new-year',
    name: "New Year's",
    greeting: 'Happy New Year',
    look: newYear,
    dates: (year) => [
      { from: day(year, 1, 1), to: day(year, 1, 1) },
      { from: day(year, 12, 31), to: day(year + 1, 1, 1) },
    ],
  },
  {
    id: 'lunar-new-year',
    name: 'Lunar New Year',
    greeting: 'Happy Lunar New Year',
    look: lunarNewYearLook,
    dates: (year) => {
      const start = lunarNewYear(year);
      return [{ from: start, to: addDays(start, 2) }];
    },
    note: (year) => `Year of the ${zodiac(year)}`,
  },
  {
    id: 'valentines',
    name: "Valentine's Day",
    greeting: "Happy Valentine's",
    look: valentines,
    dates: (year) => [{ from: day(year, 2, 13), to: day(year, 2, 14) }],
  },
  {
    id: 'st-patricks',
    name: "St. Patrick's Day",
    greeting: "Happy St. Patrick's",
    look: stPatricks,
    dates: (year) => [{ from: day(year, 3, 17), to: day(year, 3, 17) }],
  },
  {
    id: 'passover',
    name: 'Passover',
    greeting: 'Chag Sameach',
    look: passoverLook,
    dates: (year) => {
      const start = passover(year);
      return [{ from: start, to: addDays(start, 7) }];
    },
  },
  {
    id: 'easter',
    name: 'Easter',
    greeting: 'Happy Easter',
    look: easterLook,
    dates: (year) => {
      const sunday = easter(year);
      return [{ from: addDays(sunday, -1), to: sunday }];
    },
  },
  {
    id: 'eid',
    name: 'Eid al-Fitr',
    greeting: 'Eid Mubarak',
    look: eid,
    dates: (year) => eidAlFitr(year).map((start) => ({ from: start, to: addDays(start, 2) })),
  },
  {
    id: 'independence',
    name: 'July 4th',
    greeting: 'Happy 4th of July',
    look: independence,
    dates: (year) => [{ from: day(year, 7, 3), to: day(year, 7, 4) }],
  },
  {
    id: 'halloween',
    name: 'Halloween',
    greeting: 'Happy Halloween',
    look: halloween,
    dates: (year) => [{ from: day(year, 10, 25), to: day(year, 10, 31) }],
  },
  {
    id: 'diwali',
    name: 'Diwali',
    greeting: 'Happy Diwali',
    look: diwaliLook,
    dates: safeDiwali,
  },
  {
    id: 'thanksgiving',
    name: 'Thanksgiving',
    greeting: 'Happy Thanksgiving',
    look: thanksgiving,
    dates: (year) => {
      const thursday = nthWeekday(year, 11, 4, 4);
      return [{ from: addDays(thursday, -1), to: thursday }];
    },
  },
  {
    id: 'hanukkah',
    name: 'Hanukkah',
    greeting: 'Happy Hanukkah',
    look: hanukkahLook,
    dates: (year) => {
      const start = hanukkah(year);
      return [{ from: start, to: addDays(start, 7) }];
    },
  },
  {
    id: 'christmas',
    name: 'Christmas',
    greeting: 'Merry Christmas',
    look: christmas,
    dates: (year) => [{ from: day(year, 12, 18), to: day(year, 12, 25) }],
  },
  {
    id: 'kwanzaa',
    name: 'Kwanzaa',
    greeting: 'Joyous Kwanzaa',
    look: kwanzaa,
    dates: (year) => [{ from: day(year, 12, 26), to: day(year + 1, 1, 1) }],
  },
];

const seasonSpecs = [
  {
    id: 'spring',
    name: 'Spring',
    look: spring,
    dates: (year: number): readonly DateRange[] => [{ from: day(year, 3, 20), to: day(year, 6, 20) }],
  },
  {
    id: 'summer',
    name: 'Summer',
    look: summer,
    dates: (year: number): readonly DateRange[] => [{ from: day(year, 6, 21), to: day(year, 9, 21) }],
  },
  {
    id: 'autumn',
    name: 'Autumn',
    look: autumn,
    dates: (year: number): readonly DateRange[] => [{ from: day(year, 9, 22), to: day(year, 12, 20) }],
  },
  {
    id: 'winter',
    name: 'Winter',
    look: winter,
    dates: (year: number): readonly DateRange[] => [
      { from: day(year, 1, 1), to: day(year, 3, 19) },
      { from: day(year, 12, 21), to: day(year, 12, 31) },
    ],
  },
] as const;

const customLook = (kind: CustomEvent['kind']): Look => (kind === 'anniversary' ? anniversary : birthday);

function activeGreetings(today: string, timezone: string, custom: readonly CustomEvent[]): GreetingItem[] {
  const year = Number(today.slice(0, 4));
  const found: GreetingItem[] = [];
  for (const holiday of holidays) {
    const ranges = [...holiday.dates(year - 1, timezone), ...holiday.dates(year, timezone)];
    const hit = ranges.find((range) => insideDates(today, range.from, range.to));
    if (!hit) continue;
    const dayIndex = Math.max(
      0,
      Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${hit.from}T00:00:00Z`)) / 86_400_000),
    );
    found.push({
      id: `holiday-${holiday.id}`,
      look: holiday.look,
      title: holiday.greeting,
      subtitle: holiday.note?.(Number(hit.from.slice(0, 4))) ?? holiday.name,
      index: dayIndex,
      year,
    });
  }

  for (const [idx, item] of custom.entries()) {
    if (!item.date || !item.name) continue;
    const isFull = item.date.length === 10;
    const matches = isFull ? item.date === today : inYear(item.date, year) === today;
    if (!matches) continue;
    const startYear = item.year > 0 ? `${item.year}-${item.date.slice(-5)}` : isFull ? item.date : '';
    const count = startYear ? yearsSince(startYear, today) : undefined;
    const title =
      item.kind === 'birthday'
        ? `Happy Birthday ${item.name}`
        : item.kind === 'anniversary'
          ? `Happy Anniversary`
          : item.name;
    const subtitle =
      item.kind === 'birthday'
        ? count && count > 0
          ? `Turning ${count}`
          : today
        : item.kind === 'anniversary'
          ? count && count > 0
            ? `${item.name} · ${count} yr`
            : item.name
          : count && count > 0
            ? `${count} years`
            : 'Celebrating today';
    found.push({
      id: `custom-${idx}`,
      look: customLook(item.kind),
      title,
      subtitle,
      index: showcase,
      year,
    });
  }
  return found;
}

function drawGreeting(canvas: Canvas, { data, t, now, format, place, theme }: Scene<GreetingItem>): void {
  const evening = format.local(now).hour >= 17;
  data.look.hero(
    canvas,
    3,
    8,
    1,
    { t, now, place, format, theme, level: 1 },
    { index: data.index, year: data.year, evening },
  );
  const room = 68;
  const lines = wrap(data.title, room, 'md', 2);
  const yStart = lines.length === 1 ? 20 : 14;
  lines.forEach((line, index) => {
    canvas.text(line, 56, yStart + index * 12, {
      font: 'md',
      color: data.look.palette.accent,
      max: room,
    });
  });
  const subFont = pickFont(data.subtitle, room, ['thin', 'sm', 'xs']);
  canvas.text(data.subtitle, 56, yStart + lines.length * 12 + 4, {
    font: subFont,
    color: theme.text,
    max: room,
  });
}

export default definePlugin({
  sdk: 1,
  id: 'holidays',
  name: 'Holidays & seasons',
  summary: 'Festive themes, seasonal looks, and household celebration greetings throughout the year.',
  icon: 'star',
  category: 'looks',
  config,
  setup: (wall) => {
    const level = intensityLevel[wall.config.intensity];
    const timezone = wall.place.timezone;

    for (const holiday of holidays) {
      wall.theme(holiday.id, {
        name: holiday.name,
        palette: holiday.look.palette,
        dates: (year) => holiday.dates(year, timezone),
        background: holiday.look.background
          ? (canvas, scene) =>
              holiday.look.background?.(
                canvas,
                { ...scene, level },
                {
                  index: showcase,
                  year: Number(wall.format.local(scene.now).date.slice(0, 4)),
                  evening: wall.format.local(scene.now).hour >= 17,
                },
              )
          : undefined,
        decorate: holiday.look.decorate
          ? (canvas, scene) =>
              holiday.look.decorate?.(
                canvas,
                { ...scene, level },
                {
                  index: showcase,
                  year: Number(wall.format.local(scene.now).date.slice(0, 4)),
                  evening: wall.format.local(scene.now).hour >= 17,
                },
              )
          : undefined,
      });
    }

    if (wall.config.seasons) {
      for (const season of seasonSpecs) {
        wall.theme(season.id, {
          name: season.name,
          palette: season.look.palette,
          dates: season.dates,
          background: season.look.background
            ? (canvas, scene) =>
                season.look.background?.(
                  canvas,
                  { ...scene, level },
                  {
                    index: showcase,
                    year: Number(wall.format.local(scene.now).date.slice(0, 4)),
                    evening: false,
                  },
                )
            : undefined,
          decorate: season.look.decorate
            ? (canvas, scene) =>
                season.look.decorate?.(
                  canvas,
                  { ...scene, level },
                  {
                    index: showcase,
                    year: Number(wall.format.local(scene.now).date.slice(0, 4)),
                    evening: false,
                  },
                )
            : undefined,
        });
      }
    }

    wall.screen<GreetingItem>('greeting', {
      name: 'Greeting',
      summary: 'A festive card on holidays and household dates.',
      samples: [
        {
          name: 'Christmas',
          now: '2026-12-25T18:00:00Z',
          data: {
            id: 'christmas',
            look: christmas,
            title: 'Merry Christmas',
            subtitle: 'Christmas',
            index: showcase,
            year: 2026,
          },
        },
        {
          name: 'Lunar New Year',
          now: '2026-02-17T18:00:00Z',
          data: {
            id: 'lunar',
            look: lunarNewYearLook,
            title: 'Happy Lunar New Year',
            subtitle: 'Year of the Horse',
            index: 0,
            year: 2026,
          },
        },
        {
          name: 'Household birthday',
          now: '2026-06-14T18:00:00Z',
          data: {
            id: 'bday',
            look: birthday,
            title: 'Happy Birthday Alexandria',
            subtitle: 'Turning 34',
            index: showcase,
            year: 2026,
          },
        },
      ],
      items: () => {
        const today = wall.format.local(wall.now()).date;
        return activeGreetings(today, timezone, wall.config.custom).map((item) => ({
          id: item.id,
          data: item,
        }));
      },
      render: drawGreeting,
    });

    const holidaySignal = wall.signal('holiday', { name: 'Current holiday', type: 'text' });
    wall.job('today', { every: '15m', whileOff: true }, () => {
      const today = wall.format.local(wall.now()).date;
      const first = activeGreetings(today, timezone, wall.config.custom)[0];
      holidaySignal.set(first?.title);
    });
  },
});
