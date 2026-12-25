import { definePlugin, field, type IconName, type Signal, z } from '@flightdeck/sdk';
import { drawTile, secondsFor, type View } from './draw.ts';
import { asNumber, asText, parsePath, readPath, type Step } from './path.ts';

const iconLabels = {
  chart: 'Chart',
  star: 'Star',
  home: 'House',
  bolt: 'Bolt',
  drop: 'Drop',
  thermometer: 'Thermometer',
  leaf: 'Leaf',
  sun: 'Sun',
  cloud: 'Cloud',
  wind: 'Wind',
  globe: 'Globe',
  coin: 'Coin',
  heart: 'Heart',
  person: 'Person',
  people: 'People',
  car: 'Car',
  mail: 'Letter',
  bell: 'Bell',
  alert: 'Warning',
  check: 'Check mark',
  clock: 'Clock',
  wifi: 'Wi-Fi',
  code: 'Code',
  trophy: 'Trophy',
  book: 'Book',
  music: 'Music',
  gear: 'Gear',
} as const satisfies Partial<Record<IconName, string>>;

const tone = z.object({
  from: field.number('From this value up', { fallback: 0, min: -1e9, max: 1e9, step: 0.01 }),
  color: field.color('Color', { fallback: '#ff3e32' }),
});

const tile = z.object({
  title: field.text('Title', { placeholder: 'Steps today', max: 24 }),
  icon: field.choice('Icon', iconLabels, { fallback: 'chart' }),
  address: field.text('Web address', {
    placeholder: 'https://example.com/data.json',
    max: 600,
    description:
      'An address that answers with JSON or plain text. Leave it empty when a script sends the value.',
  }),
  path: field.text('Path to the value', {
    placeholder: 'data.items[0].price',
    max: 200,
    description:
      'Names joined with dots, a position in brackets, or a filter such as items[name=Total].value. Leave it empty to use the whole answer.',
  }),
  layout: field.choice(
    'Layout',
    {
      number: 'Big number',
      chart: 'Number with a chart of the last readings',
      goal: 'Progress to a goal',
      text: 'Text',
    },
    { fallback: 'number' },
  ),
  goal: field.number('Goal', { fallback: 100, min: 1, max: 1e9, showWhen: { layout: 'goal' } }),
  label: field.text('Label', { placeholder: 'of 10,000', max: 30 }),
  unit: field.text('Unit', { placeholder: '$ or kWh', max: 6 }),
  digits: field.number('Digits after the point', { fallback: 0, min: 0, max: 4 }),
  color: field.color('Color'),
  minutes: field.number('Read every', { fallback: 15, min: 1, max: 1440, unit: 'min' }),
  header: field.secret('Header with a key', {
    advanced: true,
    description: 'For addresses that want a key, one line such as "Authorization: Bearer abc123".',
  }),
  tones: field.list('Colors by value', tone, { itemName: 'Color', max: 6, advanced: true }),
  alert: field.choice(
    'Interrupt the wall',
    { off: 'Never', above: 'When the value rises above the limit', below: 'When it falls below the limit' },
    { fallback: 'off', advanced: true },
  ),
  limit: field.number('Limit', { fallback: 0, min: -1e9, max: 1e9, step: 0.01, advanced: true }),
});

type Tile = z.output<typeof tile>;

const examples: z.input<typeof tile>[] = [
  {
    title: 'Air quality',
    icon: 'leaf',
    address:
      'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=41.88&longitude=-87.63&current=us_aqi',
    path: 'current.us_aqi',
    layout: 'chart',
    label: 'Chicago Loop',
    unit: 'AQI',
    minutes: 30,
    color: '#3ce16e',
    tones: [
      { from: 51, color: '#ffe040' },
      { from: 101, color: '#ff7c20' },
      { from: 151, color: '#ff3e32' },
    ],
  },
  {
    title: 'Red Line',
    icon: 'car',
    address: 'https://www.transitchicago.com/api/1.0/routes.aspx?type=rail&outputType=JSON',
    path: 'CTARoutes.RouteInfo[Route=Red Line].RouteStatus',
    layout: 'text',
    minutes: 10,
    color: '#c60c30',
  },
  {
    title: 'Earthquakes',
    icon: 'globe',
    address: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson',
    path: 'metadata.count',
    layout: 'number',
    label: 'magnitude 4.5+ today',
    minutes: 30,
    color: '#ffaa14',
  },
];

const config = z.object({
  tiles: field.list('Tiles', tile, {
    itemName: 'Tile',
    max: 12,
    fallback: examples,
    description:
      'Each tile shows one value from a web address, or one that a script sends with the action "Send a value". The three examples read the air quality from Open-Meteo, the state of a train line from the CTA, and the number of earthquakes from the USGS.',
  }),
});

const reading = z.object({
  value: z.number().optional(),
  text: z.string().optional(),
  at: z.number(),
  pushed: z.boolean(),
  history: z.array(z.number()),
  beyond: z.boolean(),
});

type Reading = z.output<typeof reading>;

interface Slot {
  readonly id: string;
  readonly tile: Tile;
  readonly steps: readonly Step[];
  readonly signal: Signal<'number'> | Signal<'text'>;
  reading: Reading | undefined;
}

const minute = 60_000;
const kept = 60;
const largest = 2_000_000;
const pushedFor = 24 * 60 * minute;

const slug = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

const headerOf = ({ title, header }: Tile): Record<string, string> => {
  if (header === '') return {};
  const cut = header.indexOf(':');
  const [name, value] = [header.slice(0, cut).trim(), header.slice(cut + 1).trim()];
  if (cut < 1 || value === '' || !/^[\w-]+$/.test(name))
    throw new Error(`The header of "${title}" must look like "Authorization: Bearer abc123".`);
  return { [name]: value };
};

const viewOf = ({ tile, reading: last }: Slot & { reading: Reading }): View => ({
  title: tile.title,
  icon: tile.icon,
  layout: tile.layout,
  color: tile.color,
  tones: [...tile.tones].sort((a, b) => a.from - b.from),
  label: tile.label,
  unit: tile.unit,
  digits: tile.digits,
  goal: tile.goal,
  value: last.value,
  text: last.text,
  history: last.history,
  at: last.at,
  pushed: last.pushed,
});

const sample = (view: Partial<View> & Pick<View, 'title' | 'layout'>): View => ({
  icon: 'chart',
  color: '',
  tones: [],
  label: '',
  unit: '',
  digits: 0,
  goal: 100,
  history: [],
  at: Date.parse('2026-12-25T18:00:00Z'),
  pushed: false,
  ...view,
});

const walk = [41, 44, 48, 46, 52, 58, 63, 61, 55, 49, 47, 52, 57, 66, 74, 71, 64, 58, 53, 48];

export default definePlugin({
  sdk: 1,
  id: 'tiles',
  name: 'Tiles',
  summary: 'Your own numbers and texts from any web address or script, without writing a plugin.',
  icon: 'gear',
  category: 'tools',
  network: ['*', 'home'],
  credits: [
    { name: 'Open-Meteo (example tile)', url: 'https://open-meteo.com' },
    { name: 'Chicago Transit Authority (example tile)', url: 'https://www.transitchicago.com/developers/' },
    { name: 'U.S. Geological Survey (example tile)', url: 'https://earthquake.usgs.gov/earthquakes/feed/' },
  ],
  config,
  setup: (wall) => {
    const used = new Set<string>();
    const nameOf = (title: string, index: number) => {
      const base = slug(title) || `tile-${index + 1}`;
      const free = used.has(base) ? `${base}-${index + 1}` : base;
      used.add(free);
      return free;
    };
    const problems: string[] = [];
    const slots = wall.config.tiles.map((one, index): Slot => {
      const id = nameOf(one.title, index);
      const title = one.title || `Tile ${index + 1}`;
      let steps: Step[] = [];
      try {
        steps = parsePath(one.path);
      } catch (cause) {
        problems.push(`${title}: ${cause instanceof Error ? cause.message : 'the path cannot be read'}`);
      }
      if (one.address !== '' && !/^https?:\/\//i.test(one.address))
        problems.push(`The web address of "${title}" must start with https:// or http://.`);
      const text = one.layout === 'text';
      return {
        id,
        tile: { ...one, title },
        steps,
        signal: text
          ? wall.signal(id, { name: title, type: 'text' })
          : wall.signal(id, { name: title, type: 'number', unit: one.unit }),
        reading: wall.storage.get(`tile:${id}`, reading),
      };
    });
    if (slots.length === 0) wall.needs('Add a tile in the settings.');
    else if (problems[0] !== undefined) wall.needs(problems[0]);

    const lifetime = ({ tile: { minutes }, reading: last }: Slot) =>
      last?.pushed ? pushedFor : (3 * minutes + 2) * minute;
    const isFresh = (slot: Slot): slot is Slot & { reading: Reading } =>
      slot.reading !== undefined && wall.now().getTime() - slot.reading.at < lifetime(slot);

    const screen = wall.screen<View>('tile', {
      name: 'Tile',
      summary: 'One page for each tile that has a value.',
      seconds: 10,
      samples: [
        {
          name: 'Number with a chart',
          data: sample({
            title: 'Air quality',
            layout: 'chart',
            icon: 'leaf',
            color: '#3ce16e',
            value: 48,
            unit: 'AQI',
            label: 'Chicago Loop',
            history: walk,
          }),
        },
        {
          name: 'Big number',
          data: sample({
            title: 'Earthquakes',
            layout: 'number',
            icon: 'globe',
            color: '#ffaa14',
            value: 8,
            label: 'magnitude 4.5+ today',
          }),
        },
        {
          name: 'Progress to a goal, pushed',
          now: '2026-12-25T21:10:00Z',
          data: sample({
            title: 'Steps today',
            layout: 'goal',
            icon: 'person',
            color: '#ff6eb4',
            value: 8421,
            goal: 10_000,
            label: 'Ann',
            pushed: true,
          }),
        },
        {
          name: 'Short text',
          data: sample({
            title: 'Red Line',
            layout: 'text',
            icon: 'car',
            color: '#c60c30',
            text: 'Normal Service',
          }),
        },
        {
          name: 'Large number, unit and warning color',
          data: sample({
            title: 'Power right now at home',
            layout: 'number',
            icon: 'bolt',
            value: 12_480.5,
            digits: 1,
            unit: 'W',
            label: 'A long label that does not fit on one line',
            tones: [{ from: 10_000, color: '#ff3e32' }],
          }),
        },
        {
          name: 'Long text',
          data: sample({
            title: 'Blue Line',
            layout: 'text',
            icon: 'car',
            color: '#00a1de',
            label: 'since 4:10 PM',
            text: 'Trains are running with residual delays after an earlier signal problem near Clark/Lake, and shuttle buses run between UIC-Halsted and Racine.',
          }),
        },
        {
          name: 'Money over the goal',
          data: sample({
            title: 'Vacation fund',
            layout: 'goal',
            icon: 'coin',
            value: 5210,
            goal: 5000,
            unit: '$',
          }),
        },
        {
          name: 'Chart with negative values',
          data: sample({
            title: 'Freezer',
            layout: 'chart',
            icon: 'thermometer',
            color: '#5ac3ff',
            value: -18.4,
            digits: 1,
            unit: '°C',
            history: walk.map((value) => -24 + value / 10),
          }),
        },
      ],
      items: () =>
        slots.filter(isFresh).map((slot) => {
          const data = viewOf(slot);
          const seconds = secondsFor(data);
          return seconds === undefined ? { id: slot.id, data } : { id: slot.id, data, seconds };
        }),
      render: drawTile,
    });

    const publish = (slot: Slot) => {
      const last = isFresh(slot) ? slot.reading : undefined;
      if (slot.tile.layout === 'text') (slot.signal as Signal<'text'>).set(last?.text);
      else (slot.signal as Signal<'number'>).set(last?.value);
    };

    const record = (slot: Slot, found: unknown, pushed: boolean) => {
      const { tile: one } = slot;
      const value = one.layout === 'text' ? undefined : asNumber(found);
      const text = asText(found);
      if (value === undefined && text === undefined)
        throw new Error(`"${one.title}" has no value at "${one.path}". Check the path in the settings.`);
      if (value === undefined && one.layout !== 'text')
        throw new Error(`"${one.title}" found "${(text ?? '').slice(0, 40)}", which is not a number.`);
      const before = slot.reading;
      const beyond =
        value !== undefined &&
        (one.alert === 'above' ? value > one.limit : one.alert === 'below' && value < one.limit);
      slot.reading = {
        value,
        text,
        at: wall.now().getTime(),
        pushed,
        history: value === undefined ? [] : [...(before?.history ?? []), value].slice(-kept),
        beyond,
      };
      wall.storage.set(`tile:${slot.id}`, slot.reading);
      publish(slot);
      if (beyond && before?.beyond !== true && isFresh(slot))
        screen.alert(viewOf(slot), { id: `${slot.id}-limit`, seconds: 15, cooldown: '30m' });
    };

    const parse = ({ tile: one, steps }: Slot, body: string): unknown => {
      if (body.length > largest) throw new Error(`"${one.title}" sent more than 2 MB, so it was not read.`);
      if (steps.length === 0) return body;
      try {
        return readPath(JSON.parse(body), steps);
      } catch {
        throw new Error(`"${one.title}" did not send JSON. Leave the path empty to show plain text.`);
      }
    };

    for (const slot of slots.filter(({ tile: one }) => one.address !== '')) {
      const { tile: one } = slot;
      wall.job(`read-${slot.id}`, { every: `${one.minutes}m` }, async () => {
        const headers = headerOf(one);
        const body = await wall.fetch.text(one.address, { headers }).catch((cause: unknown) => {
          throw new Error(`${one.title}: ${cause instanceof Error ? cause.message : 'the address failed'}`);
        });
        record(slot, parse(slot, body), false);
      });
    }

    wall.job('expire', { every: '1m' }, () => slots.forEach(publish));

    wall.action('push', {
      name: 'Send a value',
      summary: 'Sets the value of a tile from a script, an automation, or a phone.',
      input: z.object({
        tile: field.text('Tile', { max: 60, description: 'The title of the tile.' }),
        value: z.number().optional().meta({ title: 'Number' }),
        text: field.text('Text', { max: 300 }),
      }),
      hook: {
        guide:
          'Send a number or a text to the tile with this title. A pushed value stays on the wall for a day.',
        example: { tile: 'Steps today', value: 8421 },
      },
      run: ({ tile: wanted, value, text }) => {
        const slot = slots.find(({ id, tile: one }) => id === slug(wanted) || one.title === wanted);
        const titles = slots.map(({ tile: one }) => `"${one.title}"`).join(', ');
        if (!slot) throw new Error(`There is no tile named "${wanted}". The tiles are ${titles}.`);
        if (value === undefined && text === '') throw new Error('Send a "value" (a number) or a "text".');
        if (value !== undefined && !Number.isFinite(value)) throw new Error('The value is not a number.');
        record(slot, slot.tile.layout === 'text' && text !== '' ? text : (value ?? text), true);
        return { tile: slot.tile.title, value: slot.reading?.value, text: slot.reading?.text };
      },
    });
  },
});
