import {
  type Canvas,
  definePlugin,
  field,
  header,
  noise,
  type Scene,
  type ScreenItem,
  sprite,
  z,
} from '@flightdeck/sdk';

const config = z.object({
  count: field.number('Launches to show', { fallback: 2, min: 1, max: 5 }),
  heads: field.number('Announce a launch this many minutes before', {
    fallback: 10,
    min: 0,
    max: 120,
    unit: 'min',
    description: '0 turns the announcement off.',
  }),
  only: field.text('Only launches from', {
    placeholder: 'Florida, Vandenberg',
    description:
      'Words from the name of the place, the company or the rocket. Leave it empty for all launches.',
  }),
});

const answer = z.object({
  result: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      provider: z.object({ name: z.string() }),
      vehicle: z.object({ name: z.string() }),
      pad: z.object({
        location: z.object({ name: z.string(), statename: z.string().nullish(), country: z.string() }),
      }),
      t0: z.string().nullable(),
      win_open: z.string().nullable(),
      est_date: z.object({ month: z.number().nullable() }),
    }),
  ),
});

interface Launch {
  readonly id: string;
  readonly mission: string;
  readonly rocket: string;
  readonly company: string;
  readonly place: string;
  readonly at: string;
  readonly exact: boolean;
}

const minute = 60_000;

const rocket = sprite(
  [
    '....W....',
    '...WWW...',
    '...WWW...',
    '..WWWWW..',
    '..WBBBW..',
    '..WBBBW..',
    '..WWWWW..',
    '..WWWWW..',
    '..WWWWW..',
    '..WWWWW..',
    '.RWWWWWR.',
    'RRWWWWWRR',
    'RRWWWWWRR',
    'R.GGGGG.R',
  ],
  { W: '#e8ecf4', B: '#3aa0ff', R: '#ff4a3a', G: '#707888' },
);

function flame(canvas: Canvas, x: number, y: number, t: number, length: number): void {
  for (let row = 0; row < length; row += 1) {
    const reach = 2.4 * (1 - row / length) + noise(t * 9, row * 0.7) * 1.2;
    const color = row < length * 0.35 ? '#fff0a0' : row < length * 0.7 ? '#ffaa20' : '#ff5010';
    for (let column = -Math.floor(reach); column <= Math.floor(reach); column += 1) {
      canvas.pixel(x + column, y + row, color, { alpha: 1 - (row / length) * 0.6 });
    }
  }
}

const pad = (value: number) => String(value).padStart(2, '0');

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [days, hours, minutes] = [
    Math.floor(seconds / 86_400),
    Math.floor(seconds / 3600) % 24,
    Math.floor(seconds / 60) % 60,
  ];
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${minutes}:${pad(seconds % 60)}`;
}

function draw(canvas: Canvas, { data, t, now, format, theme }: Scene<Launch>): void {
  const left = Date.parse(data.at) - now.getTime();
  const close = left < 60 * minute;
  const title = left <= 0 ? 'LIFTOFF' : close ? 'LAUNCHING SOON' : 'NEXT LAUNCH';
  const day = format.day(data.at, now);
  const top = header(canvas, {
    title,
    icon: 'rocket',
    color: close ? '#ff7030' : theme.accent,
    aside: data.exact ? `${day === 'Today' ? '' : `${day} `}${format.shortTime(data.at)}` : day,
  });
  const lift = left <= 0 ? Math.min(60, (-left / 1000) ** 1.6) : 0;
  const shake = close && left > 0 ? Math.round(noise(t * 11) - 0.5) : 0;
  const rocketTop = 29 - lift;
  canvas.region(104, top, 24, 64 - top).draw(rocket, 8 + shake, rocketTop - top);
  if (close)
    flame(canvas.region(104, top, 24, 64 - top), 12 + shake, rocketTop + 14 - top, t, left <= 0 ? 18 : 6);
  else canvas.rect(106, 60, 20, 1, theme.dim).rect(109, 44, 1, 16, theme.dim).rect(124, 48, 1, 12, theme.dim);
  canvas.marquee(data.mission, 2, top + 3, 98, t, { font: 'md', color: theme.text });
  canvas.text(data.rocket, 2, top + 15, { font: 'thin', color: theme.second, max: 98 });
  canvas.text(data.place, 2, top + 27, { font: 'xs', color: theme.soft, max: 98 });
  if (left > 0 && data.exact)
    canvas.text(countdown(left), 2, 49, { font: 'xl', color: close ? '#ffb040' : theme.accent });
  else
    canvas.text(left > 0 ? format.date(data.at) : 'We have liftoff', 2, 51, {
      font: 'md',
      color: theme.accent,
    });
}

const samples = {
  starlink: {
    id: '1',
    mission: 'Starlink (15-21)',
    rocket: 'Falcon 9',
    company: 'SpaceX',
    place: 'Vandenberg SFB',
    at: '2026-12-26T20:00:00Z',
    exact: true,
  },
  moon: {
    id: '2',
    mission: 'Artemis: crewed landing at the lunar south pole',
    rocket: 'Space Launch System',
    company: 'NASA',
    place: 'Kennedy Space Center',
    at: '2026-12-25T18:04:12Z',
    exact: true,
  },
} satisfies Record<string, Launch>;

export default definePlugin({
  sdk: 1,
  id: 'launches',
  name: 'Rocket launches',
  summary: 'The next rocket launches with a countdown, and a warning shortly before liftoff.',
  icon: 'rocket',
  category: 'sky',
  network: ['fdo.rocketlaunch.live'],
  credits: [{ name: 'RocketLaunch.Live', url: 'https://www.rocketlaunch.live' }],
  config,
  setup: (wall) => {
    const { count, heads, only } = wall.config;
    const words = only
      .toLowerCase()
      .split(',')
      .map((word) => word.trim())
      .filter(Boolean);
    let launches: readonly Launch[] = [];

    const screen = wall.screen<Launch>('next', {
      name: 'Next launch',
      summary: 'Mission, rocket, place and countdown.',
      seconds: 12,
      samples: [
        { name: 'Tomorrow', data: samples.starlink, now: '2026-12-25T18:00:00Z' },
        { name: 'In four minutes', data: samples.moon, now: '2026-12-25T18:00:00Z' },
        { name: 'Liftoff', data: samples.moon, now: '2026-12-25T18:04:14Z' },
        { name: 'Day only', data: { ...samples.starlink, exact: false }, now: '2026-12-20T18:00:00Z' },
      ],
      items: (): readonly ScreenItem<Launch>[] =>
        launches
          .filter(({ at }) => Date.parse(at) > wall.now().getTime() - 2 * minute)
          .slice(0, count)
          .map((launch) => ({ id: launch.id, data: launch })),
      render: draw,
    });

    const soon = wall.signal('minutes', {
      name: 'Minutes until the next launch',
      type: 'number',
      unit: 'min',
    });

    wall.job('launches', { every: '20m' }, async () => {
      const { result } = await wall.fetch.json('https://fdo.rocketlaunch.live/json/launches/next/5', answer, {
        maxAge: '15m',
        staleFor: '12h',
      });
      launches = result.flatMap(
        ({ id, name, provider, vehicle, pad: { location }, t0, win_open, est_date }) => {
          const at = t0 ?? win_open;
          const text = [
            name,
            provider.name,
            vehicle.name,
            location.name,
            location.statename ?? '',
            location.country,
          ];
          const wanted =
            words.length === 0 || words.some((word) => text.join(' ').toLowerCase().includes(word));
          if (at === null || !wanted) return [];
          const mission = name === 'TBD' ? `${provider.name} mission` : name;
          const known = vehicle.name === 'Unconfirmed Vehicle' ? provider.name : vehicle.name;
          return [
            {
              id: String(id),
              mission,
              rocket: known,
              company: provider.name,
              place: location.name,
              at,
              exact: est_date.month === null,
            },
          ];
        },
      );
    });

    wall.job('watch', { every: '20s' }, () => {
      const now = wall.now().getTime();
      const next = launches.find(({ at }) => Date.parse(at) > now);
      soon.set(next ? Math.round((Date.parse(next.at) - now) / minute) : undefined);
      if (!next?.exact || heads === 0 || Date.parse(next.at) - now > heads * minute) return;
      screen.alert(next, { id: next.id, seconds: 15, cooldown: '6h' });
    });
  },
});
