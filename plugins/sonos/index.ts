import { type Bitmap, Canvas, definePlugin, field, type ScreenItem, z } from '@flightdeck/sdk';
import { artSize, draw, type Track } from './draw.ts';
import { call, findSpeaker, type Group, topology, transport, type Transport } from './feed.ts';

const config = z.object({
  rooms: field.picks('Rooms to show', 'rooms', {
    description: 'Leave it empty to show every room.',
  }),
  linger: field.number('Keep paused music on the wall for', {
    fallback: 5,
    min: 0,
    max: 60,
    unit: 'min',
    description: '0 takes the page away as soon as the music pauses.',
  }),
  address: field.text('Address of one speaker', {
    placeholder: '192.168.1.40',
    max: 100,
    advanced: true,
    description: 'Only needed when the wall does not find the speakers by itself.',
  }),
});

interface Heard {
  readonly group: Group;
  readonly now: Transport;
  readonly track: Track | undefined;
  readonly pausedAt: number | undefined;
  readonly at: number;
}

interface Art {
  readonly picture: Bitmap | null;
  readonly at: number;
}

const minute = 60_000;
const freshFor = 45_000;
const mapFor = minute;
const artRoom = 12;
const retryArtAfter = 5 * minute;
const notFound =
  'No Sonos speaker answered. Check that the wall and the speakers are on the same network, and that UPnP is on in the Sonos app under Account, Privacy and security.';

function sampleArt(sky: readonly string[], sun: string): Bitmap {
  const art = new Canvas(artSize, artSize);
  art.gradient(0, 0, artSize, artSize, sky);
  art.circle(29, 17, 8, sun);
  art.polygon(
    [
      [0, 44],
      [0, 30],
      [12, 22],
      [22, 31],
      [33, 25],
      [44, 34],
      [44, 44],
    ],
    '#10131c',
  );
  return art.bitmap;
}

const sampleTime = '2026-12-25T18:00:00Z';
const heardAt = Date.parse(sampleTime) - 4000;
const song: Track = {
  rooms: ['Living Room'],
  state: 'playing',
  kind: 'track',
  title: 'Night Train',
  artist: 'The Loop Quartet',
  album: 'Lake Shore Sessions',
  duration: 225,
  position: 83,
  at: heardAt,
  art: sampleArt(['#ff9a3c', '#c2356b', '#2b1a5c'], '#ffe9a8'),
};
const samples = [
  { name: 'A song', data: song, now: sampleTime },
  {
    name: 'Long names in three rooms',
    now: sampleTime,
    data: {
      ...song,
      rooms: ['Living Room', 'Kitchen', 'Dining Room'],
      title: 'Symphony No. 9 in D minor, Op. 125: IV. Presto - Allegro assai',
      artist: 'Lakefront Festival Orchestra and Chorus',
      album: 'The Complete Symphonies, Recorded Live at the Pavilion',
      duration: 4525,
      position: 3723,
      art: sampleArt(['#1d2b64', '#3a6073', '#9fd3c7'], '#f4f7ff'),
    },
  },
  {
    name: 'Radio',
    now: sampleTime,
    data: {
      ...song,
      kind: 'radio',
      rooms: ['Kitchen'],
      title: 'Morning Edition',
      artist: '',
      album: 'Lakefront Public Radio',
      duration: 0,
      art: sampleArt(['#0b486b', '#3b8686', '#cff09e'], '#ffffff'),
    },
  },
  { name: 'No cover', now: sampleTime, data: { ...song, rooms: ['Office', 'Kitchen'], art: null } },
  { name: 'Paused', now: sampleTime, data: { ...song, state: 'paused' } },
  {
    name: 'Line-in, paused',
    now: sampleTime,
    data: {
      ...song,
      kind: 'line-in',
      state: 'paused',
      title: 'Line-in',
      artist: '',
      album: '',
      duration: 0,
      position: 0,
      art: null,
    },
  },
] satisfies readonly { name: string; data: Track; now: string }[];

export default definePlugin({
  sdk: 1,
  id: 'sonos',
  name: 'Sonos',
  summary: 'The song that plays on your Sonos speakers, with its cover, the room, and how far along it is.',
  icon: 'music',
  category: 'media',
  network: ['home', '*'],
  credits: [{ name: 'Sonos speakers in your home', url: 'https://www.sonos.com' }],
  config,
  setup: (wall) => {
    const { rooms: chosen, linger, address } = wall.config;
    const fixed = address === '' ? undefined : `http://${address.replace(/^https?:\/\//, '')}`;
    const entry = fixed === undefined || /:\d+$/.test(fixed) ? fixed : `${fixed}:1400`;
    const heard = new Map<string, Heard>();
    const arts = new Map<string, Art>();
    let found: string | undefined;
    let groups: readonly Group[] = [];
    let mappedAt = 0;

    const wanted = ({ rooms }: Group) => chosen.length === 0 || rooms.some((room) => chosen.includes(room));
    const fresh = ({ at }: Heard) => wall.now().getTime() - at < freshFor;
    const lingers = ({ pausedAt }: Heard) =>
      pausedAt !== undefined && wall.now().getTime() - pausedAt < linger * minute;
    const shown = (one: Heard) => fresh(one) && (one.track?.state === 'playing' || lingers(one));
    const current = () =>
      [...heard.values()]
        .filter((one) => one.track !== undefined && shown(one))
        .sort((a, b) => Number(b.track?.state === 'playing') - Number(a.track?.state === 'playing'));

    wall.screen<Track>('now', {
      name: 'Now playing',
      summary: 'Cover, title, artist, room, and progress. One page for each group of rooms.',
      seconds: 12,
      samples,
      items: (): readonly ScreenItem<Track>[] =>
        current().flatMap(({ group, track }) => (track ? [{ id: group.id, data: track }] : [])),
      render: draw,
    });

    const playing = wall.signal('playing', { name: 'Music is playing', type: 'boolean' });
    const room = wall.signal('room', { name: 'Room where music plays', type: 'text' });
    const tv = wall.signal('tv-sound', { name: 'A speaker plays the sound of the TV', type: 'boolean' });

    async function map(signal: AbortSignal): Promise<readonly Group[]> {
      if (groups.length > 0 && wall.now().getTime() - mappedAt < mapFor) return groups;
      const origin = entry ?? found ?? (await findSpeaker(signal));
      if (origin === undefined) throw new Error(notFound);
      try {
        groups = await topology(wall.fetch, origin);
      } catch {
        found = undefined;
        groups = [];
        throw new Error(notFound);
      }
      found = origin;
      mappedAt = wall.now().getTime();
      return groups;
    }

    async function cover(origin: string, art: string): Promise<Bitmap | null> {
      if (art === '') return null;
      const url = new URL(art, origin).href;
      const known = arts.get(url);
      const now = wall.now().getTime();
      if (known && (known.picture !== null || now - known.at < retryArtAfter)) return known.picture;
      const picture = await wall.fetch
        .bytes(url, { timeout: '6s' })
        .then((bytes) =>
          wall.pictures.load(
            { bytes },
            { width: artSize, height: artSize, fit: 'cover', treatment: 'photo' },
          ),
        )
        .catch(() => null);
      if (arts.size >= artRoom) arts.delete(arts.keys().next().value ?? '');
      arts.set(url, { picture, at: now });
      return picture;
    }

    async function listen(group: Group): Promise<void> {
      const now = await transport(wall.fetch, group.origin);
      const before = heard.get(group.id);
      const at = wall.now().getTime();
      const audible = now.state !== 'stopped' && now.kind !== 'tv' && now.title !== '';
      if (!audible) {
        heard.set(group.id, { group, now, track: undefined, pausedAt: undefined, at });
        return;
      }
      const { state, kind, title, artist, album, duration, position } = now;
      const track: Track = {
        rooms: group.rooms,
        state: state === 'playing' ? 'playing' : 'paused',
        kind: kind === 'radio' ? 'radio' : kind === 'line-in' ? 'line-in' : 'track',
        title,
        artist,
        album,
        duration,
        position,
        at,
        art: await cover(group.origin, now.art),
      };
      const wasPlaying = before?.track?.state === 'playing';
      const pausedAt = state === 'playing' ? undefined : wasPlaying ? at : before?.pausedAt;
      heard.set(group.id, { group, now, track, pausedAt, at });
    }

    function report(): void {
      const known = [...heard.values()].filter(fresh);
      const music = known.filter(({ track }) => track?.state === 'playing');
      playing.set(known.length === 0 ? undefined : music.length > 0);
      room.set(music[0]?.group.rooms.join(' + '));
      tv.set(
        known.length === 0
          ? undefined
          : known.some(({ now }) => now.kind === 'tv' && now.state === 'playing'),
      );
    }

    const busy = () => [...heard.values()].some((one) => fresh(one) && one.now.state === 'playing');

    wall.job('listen', { every: () => (busy() ? '5s' : '20s'), whileOff: true }, async (signal) => {
      try {
        const all = (await map(signal)).filter(wanted);
        for (const id of heard.keys()) if (!all.some((group) => group.id === id)) heard.delete(id);
        const results = await Promise.allSettled(all.map(listen));
        if (all.length > 0 && results.every(({ status }) => status === 'rejected')) {
          mappedAt = 0;
          throw new Error('The Sonos speakers stopped answering. The wall keeps trying.');
        }
      } finally {
        report();
      }
    });

    wall.options('rooms', async (query) => {
      const all = groups.length > 0 ? groups : await map(wall.stopping).catch(() => []);
      const names = [...new Set(all.flatMap(({ rooms }) => rooms))].sort();
      return names
        .filter((name) => name.toLowerCase().includes(query.trim().toLowerCase()))
        .map((name) => ({ value: name, label: name }));
    });

    async function groupOf(name: string, signal: AbortSignal): Promise<Group> {
      const all = (await map(signal)).filter(wanted);
      const active = current()[0]?.group ?? all[0];
      const group = name === '' ? active : all.find(({ rooms }) => rooms.includes(name));
      if (group) return group;
      throw new Error(
        name === '' ? 'There is no Sonos room to control.' : `There is no Sonos room named "${name}".`,
      );
    }

    async function send(group: Group, run: () => Promise<unknown>): Promise<{ room: string }> {
      try {
        await run();
      } catch {
        throw new Error(
          `${group.rooms[0]} could not do that right now. Skipping does not work on radio, for example.`,
        );
      }
      mappedAt = 0;
      return { room: group.rooms.join(' + ') };
    }

    const target = z.object({
      room: field.pick('Room', 'rooms', { description: 'Leave it empty for the room that plays now.' }),
    });

    wall.action('play-pause', {
      name: 'Play or pause',
      input: target,
      run: async ({ room: name }, { signal }) => {
        const group = await groupOf(name, signal);
        const { state } = await transport(wall.fetch, group.origin);
        return send(group, () =>
          state === 'playing'
            ? call(wall.fetch, group.origin, 'AVTransport', 'Pause')
            : call(wall.fetch, group.origin, 'AVTransport', 'Play', { Speed: 1 }),
        );
      },
    });

    for (const [id, name, action] of [
      ['next', 'Next song', 'Next'],
      ['previous', 'Previous song', 'Previous'],
    ] as const) {
      wall.action(id, {
        name,
        input: target,
        run: async ({ room: where }, { signal }) => {
          const group = await groupOf(where, signal);
          return send(group, () => call(wall.fetch, group.origin, 'AVTransport', action));
        },
      });
    }

    wall.action('volume', {
      name: 'Set the volume',
      input: target.extend({ volume: field.number('Volume', { fallback: 20, min: 0, max: 100 }) }),
      run: async ({ room: where, volume }, { signal }) => {
        const group = await groupOf(where, signal);
        return send(group, () =>
          call(wall.fetch, group.origin, 'GroupRenderingControl', 'SetGroupVolume', {
            DesiredVolume: volume,
          }),
        );
      },
    });
  },
});
