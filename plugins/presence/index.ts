import {
  type Canvas,
  definePlugin,
  field,
  header,
  icons,
  measure,
  pickFont,
  readable,
  type Scene,
  z,
} from '@flightdeck/sdk';

const personConfig = z.object({
  id: field.text('Key', { placeholder: 'alex', max: 24 }),
  name: field.text('Name', { placeholder: 'Alex', max: 20 }),
  color: field.color('Colour', { fallback: '#4ea8ff' }),
});

type PersonConfig = z.output<typeof personConfig>;

const config = z.object({
  people: field.list('People', personConfig, { itemName: 'Person', max: 8 }).superRefine((people, ctx) => {
    const seen = new Map<string, number>();
    people.forEach((person, index) => {
      const rawId = person.id.trim();
      const rawName = person.name.trim();
      if (rawId === '') {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: 'Enter a key for this person.',
        });
      }
      if (rawName === '') {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'name'],
          message: 'Enter a name for this person.',
        });
      }
      if (rawId === '') return;
      const slug = safeSlug(rawId);
      if (slug === '') {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: 'Use letters or digits in the key.',
        });
        return;
      }
      if (seen.has(slug)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: `Two people cannot share the key "${slug}".`,
        });
        return;
      }
      seen.set(slug, index);
    });
  }),
  radiusMeters: field.number('Home radius', { fallback: 150, min: 30, max: 2000, unit: 'm' }),
  announce: field.toggle('Announce arrivals and departures', { fallback: true }),
  household: field.toggle('Track household occupancy', { fallback: false }),
});

const homeState = z.enum(['home', 'away']);
const statusRecord = z.object({
  status: homeState,
  since: z.number(),
  updated: z.number(),
});

const storeSchema = z.record(z.string(), statusRecord);

type StatusRecord = z.output<typeof statusRecord>;

interface PersonRow {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly status: 'home' | 'away';
  readonly since: number;
}

interface BoardPage {
  readonly rows: readonly PersonRow[];
  readonly homeCount: number;
  readonly total: number;
  readonly page: number;
  readonly pages: number;
}

interface EventCard {
  readonly name: string;
  readonly color: string;
  readonly status: 'home' | 'away';
  readonly at: number;
}

const earthMeters = 6_371_008.8;
const toRadians = Math.PI / 180;

function distanceMeters(
  one: { readonly latitude: number; readonly longitude: number },
  two: { readonly latitude: number; readonly longitude: number },
): number {
  const lat1 = one.latitude * toRadians;
  const lat2 = two.latitude * toRadians;
  const dLat = (two.latitude - one.latitude) * toRadians;
  const dLon = (two.longitude - one.longitude) * toRadians;
  const half = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return earthMeters * 2 * Math.asin(Math.min(1, Math.sqrt(half)));
}

function safeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function ownRecord(records: Readonly<Record<string, StatusRecord>>, slug: string): StatusRecord | undefined {
  return Object.hasOwn(records, slug) ? records[slug] : undefined;
}

function resolvePerson(
  people: readonly PersonConfig[],
  raw: string,
): { readonly person?: PersonConfig; readonly error?: string } {
  const needle = raw.trim().toLowerCase();
  const exactId = people.find((entry) => entry.id.trim().toLowerCase() === needle);
  if (exactId) return { person: exactId };
  const nameMatches = people.filter((entry) => entry.name.trim().toLowerCase() === needle);
  if (nameMatches.length === 1) return { person: nameMatches[0] };
  if (nameMatches.length > 1) {
    return { error: `Ambiguous name "${raw}". Use the person's key instead.` };
  }
  const slugNeedle = safeSlug(raw);
  if (slugNeedle !== '') {
    const slugMatch = people.find((entry) => safeSlug(entry.id) === slugNeedle);
    if (slugMatch) return { person: slugMatch };
  }
  return { error: `Unknown person "${raw}". Check your Presence settings.` };
}

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function drawBoard(canvas: Canvas, { data, format, now, theme }: Scene<BoardPage>): void {
  const aside = data.pages > 1 ? `${data.page + 1}/${data.pages}` : `${data.homeCount}/${data.total}`;
  header(canvas, { title: 'HOME', icon: 'home', color: theme.accent, aside: fitAside(aside, 'HOME') });
  data.rows.slice(0, 4).forEach((person, row) => {
    const y = 14 + row * 12;
    const isHome = person.status === 'home';
    const statusColor = isHome ? '#3ce16e' : theme.soft;
    const ago = format.ago(person.since, now);
    const badge = isHome ? 'HOME' : 'AWAY';
    const agoWide = canvas.text(ago, 126, y + 1, { font: 'xs', color: theme.dim, align: 'right' });
    const badgeX = 126 - agoWide - 4;
    const badgeWide = canvas.text(badge, badgeX, y + 1, {
      font: 'xs',
      color: statusColor,
      align: 'right',
    });
    canvas.circle(5, y + 3.5, 2.2, isHome ? readable(person.color) : theme.dim);
    const room = Math.max(16, badgeX - badgeWide - 14);
    canvas.text(person.name, 11, y, { font: 'thin', color: isHome ? theme.text : theme.soft, max: room });
  });
}

function drawEvent(canvas: Canvas, { data, format, theme }: Scene<EventCard>): void {
  const arrived = data.status === 'home';
  const accent = arrived ? '#3ce16e' : '#ffaa14';
  const title = arrived ? 'ARRIVED HOME' : 'LEFT HOME';
  header(canvas, {
    title,
    icon: arrived ? 'home' : 'right',
    color: accent,
    aside: fitAside(format.shortTime(data.at), title),
  });
  canvas.draw(icons[arrived ? 'home' : 'right'], 64 - 7, 16, { scale: 2, tint: accent });
  const nameFont = pickFont(data.name, 122, ['xl', 'lg', 'md']);
  canvas.text(data.name, 64, 37, { font: nameFont, color: theme.text, align: 'center', max: 122 });
  canvas.text(arrived ? 'Welcome back' : 'Now away', 64, 52, {
    font: 'thin',
    color: theme.soft,
    align: 'center',
    max: 122,
  });
}

function drawHousehold(canvas: Canvas, { data, theme }: Scene<z.output<typeof homeState>>): void {
  const home = data === 'home';
  const color = home ? '#3ce16e' : theme.soft;
  header(canvas, { title: 'HOUSEHOLD', icon: 'home', color: theme.accent });
  canvas.draw(icons.home, 57, 17, { scale: 2, tint: color });
  canvas.text(home ? 'Someone home' : 'Everyone away', 64, 44, {
    font: 'md',
    color,
    align: 'center',
    max: 124,
  });
}

const sampleMoment = '2026-12-25T20:00:00Z';
const ms = (iso: string) => Date.parse(iso);

export default definePlugin({
  sdk: 1,
  id: 'presence',
  name: 'Presence',
  summary: 'Home and away updates for people and households.',
  icon: 'home',
  category: 'home',
  config,
  setup: (wall) => {
    const { people, radiusMeters, announce, household } = wall.config;
    const configured: PersonConfig[] = [];
    const seenSlugs = new Set<string>();
    for (const person of people) {
      if (person.id.trim() === '' || person.name.trim() === '') continue;
      const slug = safeSlug(person.id);
      if (slug === '' || seenSlugs.has(slug)) continue;
      seenSlugs.add(slug);
      configured.push(person);
    }
    if (configured.length === 0 && !household) {
      wall.needs('Add at least one person or enable household occupancy in the settings.');
    }

    const readHousehold = () => wall.storage.get('household', homeState);
    const householdHome = household
      ? wall.signal('household-home', { name: 'Household occupied', type: 'boolean' })
      : undefined;

    if (householdHome) {
      wall.screen<z.output<typeof homeState>>('household', {
        name: 'Household occupancy',
        summary: 'Whether someone is home or everyone is away.',
        samples: [
          { name: 'Someone home', now: sampleMoment, data: 'home' },
          { name: 'Everyone away', now: sampleMoment, data: 'away' },
        ],
        items: () => {
          const status = readHousehold();
          return status === undefined ? [] : [{ id: 'status', data: status }];
        },
        render: drawHousehold,
      });

      wall.action('update-household', {
        name: 'Update household occupancy',
        hidden: true,
        input: z.object({ state: homeState }),
        hook: { guide: 'Send "home" or "away" from a household automation.', example: { state: 'home' } },
        run: ({ state }) => {
          if (readHousehold() !== state) wall.storage.set('household', state);
          householdHome.set(state === 'home');
          return { status: state };
        },
      });
    }

    const anyoneHome = wall.signal('anyone-home', { name: 'Someone is home', type: 'boolean' });
    const everyoneHome = wall.signal('everyone-home', { name: 'Everyone is home', type: 'boolean' });
    const homeCount = wall.signal('home-count', { name: 'People home', type: 'number' });

    const personSignals = new Map<string, ReturnType<typeof wall.signal<'boolean'>>>();
    for (const person of configured) {
      const slug = safeSlug(person.id);
      personSignals.set(
        slug,
        wall.signal(`person-${slug}`, { name: `${person.name} is home`, type: 'boolean' }),
      );
    }

    const readRecords = (): Record<string, StatusRecord> => wall.storage.get('statuses', storeSchema) ?? {};

    const syncSignals = (records: Readonly<Record<string, StatusRecord>>) => {
      const known = configured.map((person) => ownRecord(records, safeSlug(person.id)));
      const reported = known.filter((entry): entry is StatusRecord => entry !== undefined);
      const count = reported.filter((entry) => entry.status === 'home').length;
      if (reported.length === 0) {
        anyoneHome.set(undefined);
        everyoneHome.set(undefined);
        homeCount.set(undefined);
      } else {
        anyoneHome.set(count > 0);
        everyoneHome.set(configured.length > 0 && count === configured.length);
        homeCount.set(count);
      }
      for (const person of configured) {
        const slug = safeSlug(person.id);
        const signal = personSignals.get(slug);
        if (!signal) continue;
        const entry = ownRecord(records, slug);
        signal.set(entry === undefined ? undefined : entry.status === 'home');
      }
    };

    wall.screen<BoardPage>('board', {
      name: 'Who is home',
      still: true,
      summary: 'Home and away status for everyone in the house.',
      samples: [
        {
          name: 'Two people',
          now: sampleMoment,
          data: {
            homeCount: 1,
            total: 2,
            page: 0,
            pages: 1,
            rows: [
              {
                id: 'alex',
                name: 'Alex',
                color: '#4ea8ff',
                status: 'home',
                since: ms('2026-12-25T18:30:00Z'),
              },
              { id: 'sam', name: 'Sam', color: '#ff8cb2', status: 'away', since: ms('2026-12-25T16:15:00Z') },
            ],
          },
        },
        {
          name: 'Four long names',
          now: sampleMoment,
          data: {
            homeCount: 3,
            total: 4,
            page: 0,
            pages: 1,
            rows: [
              {
                id: 'a',
                name: 'Alexandria',
                color: '#4ea8ff',
                status: 'home',
                since: ms('2026-12-25T19:50:00Z'),
              },
              {
                id: 'b',
                name: 'Bartholomew',
                color: '#3ce16e',
                status: 'home',
                since: ms('2026-12-25T14:00:00Z'),
              },
              {
                id: 'c',
                name: 'Christopher',
                color: '#ffd76a',
                status: 'away',
                since: ms('2026-12-24T19:00:00Z'),
              },
              {
                id: 'd',
                name: 'Dominique',
                color: '#c9a2ff',
                status: 'home',
                since: ms('2026-12-25T19:58:00Z'),
              },
            ],
          },
        },
      ],
      items: () => {
        const records = readRecords();
        const rows: PersonRow[] = configured.flatMap((person) => {
          const entry = ownRecord(records, safeSlug(person.id));
          if (!entry) return [];
          return [
            {
              id: person.id,
              name: person.name,
              color: person.color || '#4ea8ff',
              status: entry.status,
              since: entry.since,
            },
          ];
        });
        if (rows.length === 0) return [];
        const totalHome = rows.filter((row) => row.status === 'home').length;
        const pages = Math.ceil(rows.length / 4);
        return Array.from({ length: pages }, (_, page) => ({
          id: `page-${page + 1}`,
          data: {
            rows: rows.slice(page * 4, page * 4 + 4),
            homeCount: totalHome,
            total: configured.length,
            page,
            pages,
          },
        }));
      },
      render: drawBoard,
    });

    const eventScreen = wall.screen<EventCard>('event', {
      name: 'Arrival and departure',
      still: true,
      summary: 'Shown when someone arrives home or leaves.',
      samples: [
        {
          name: 'Arrived home',
          now: sampleMoment,
          data: { name: 'Alex', color: '#4ea8ff', status: 'home', at: ms(sampleMoment) },
        },
        {
          name: 'Left home',
          now: sampleMoment,
          data: { name: 'Alexandria', color: '#ff8cb2', status: 'away', at: ms(sampleMoment) },
        },
      ],
      items: () => [],
      render: drawEvent,
    });

    wall.action('update', {
      name: 'Update presence',
      input: z
        .object({
          person: field.text('Person', { placeholder: 'alex', max: 40 }),
          state: field.choice(
            'State',
            { auto: 'Use coordinates', home: 'Home', away: 'Away' },
            { fallback: 'auto' },
          ),
          latitude: z.number().min(-90).max(90).optional().meta({ title: 'Latitude' }),
          longitude: z.number().min(-180).max(180).optional().meta({ title: 'Longitude' }),
        })
        .superRefine((value, ctx) => {
          if (configured.length > 0) {
            const resolved = resolvePerson(configured, value.person);
            if (resolved.error) {
              ctx.addIssue({ code: 'custom', path: ['person'], message: resolved.error });
            }
          }
          if (value.state === 'auto') {
            if (!wall.place.located) {
              ctx.addIssue({
                code: 'custom',
                path: ['state'],
                message: 'Set your home location under Settings before using coordinates.',
              });
            } else if (
              value.latitude === undefined ||
              value.longitude === undefined ||
              !Number.isFinite(value.latitude) ||
              !Number.isFinite(value.longitude)
            ) {
              ctx.addIssue({
                code: 'custom',
                path: ['latitude'],
                message: 'Provide either state ("home" or "away") or both latitude and longitude.',
              });
            }
          }
        }),
      hook: {
        guide:
          'Send state ("home" or "away") or phone coordinates from an iOS Shortcut. Coordinates are checked once and discarded.',
        example: { person: 'alex', state: 'home' },
      },
      run: ({ person, state, latitude, longitude }) => {
        const match = resolvePerson(configured, person).person;
        if (!match) throw new Error(`Unknown person "${person}". Check your Presence settings.`);

        let nextStatus: 'home' | 'away';
        if (state === 'home' || state === 'away') {
          nextStatus = state;
        } else {
          if (
            !wall.place.located ||
            latitude === undefined ||
            longitude === undefined ||
            !Number.isFinite(latitude) ||
            !Number.isFinite(longitude)
          ) {
            throw new Error('Provide either state ("home" or "away") or both latitude and longitude.');
          }
          const inside = distanceMeters(wall.place, { latitude, longitude }) <= radiusMeters;
          nextStatus = inside ? 'home' : 'away';
        }

        const slug = safeSlug(match.id);
        const now = wall.now().getTime();
        const existing = readRecords();
        const previous = ownRecord(existing, slug);
        const changed = previous?.status !== nextStatus;
        const nextRecords: Record<string, StatusRecord> = {
          ...existing,
          [slug]: {
            status: nextStatus,
            since: changed || !previous ? now : previous.since,
            updated: now,
          },
        };
        wall.storage.set('statuses', nextRecords);
        syncSignals(nextRecords);

        if (announce && changed) {
          eventScreen.alert(
            { name: match.name, color: match.color || '#4ea8ff', status: nextStatus, at: now },
            { id: `presence-${slug}-${nextStatus}`, seconds: 12, cooldown: '1m' },
          );
        }

        return { person: match.id, status: nextStatus, changed };
      },
    });

    wall.job('sync', { every: '15m', whileOff: true }, () => {
      syncSignals(readRecords());
      if (householdHome) {
        const status = readHousehold();
        householdHome.set(status === undefined ? undefined : status === 'home');
      }
    });
  },
});
