import { createSocket } from 'node:dgram';
import { hostPlugin, type TestRequest } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import { clockOf, elapsedOf, roomsLine, type Track } from './draw.ts';
import { findSpeaker, readGroups, readStream } from './feed.ts';
import sonos from './index.ts';

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const soap = (action: string, fields: Record<string, string>) =>
  `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">${Object.entries(
    fields,
  )
    .map(([name, value]) => `<${name}>${escape(value)}</${name}>`)
    .join('')}</u:${action}Response></s:Body></s:Envelope>`;

const didl = (fields: Record<string, string>) =>
  `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="-1" parentID="-1" restricted="true"><res protocolInfo="sonos.com-http:*:audio/mp4:*" duration="0:03:45">x-sonos-http:song.mp4?sid=204&amp;flags=8232</res>${Object.entries(
    fields,
  )
    .map(([name, value]) => `<${name}>${escape(value)}</${name}>`)
    .join('')}</item></DIDL-Lite>`;

const member = (uuid: string, address: string, name: string, extra = '') =>
  `<ZoneGroupMember UUID="${uuid}" Location="http://${address}:1400/xml/device_description.xml" ZoneName="${name}" ${extra}/>`;

const zones = `<ZoneGroupState><ZoneGroups><ZoneGroup Coordinator="RINCON_A" ID="RINCON_A:1">${member('RINCON_B', '10.0.0.41', 'Kitchen')}${member('RINCON_A', '10.0.0.40', 'Living Room')}</ZoneGroup><ZoneGroup Coordinator="RINCON_C" ID="RINCON_C:7">${member('RINCON_C', '10.0.0.42', 'Office')}${member('RINCON_D', '10.0.0.43', 'Office', 'Invisible="1"')}</ZoneGroup><ZoneGroup Coordinator="RINCON_E" ID="RINCON_E:9">${member('RINCON_E', '10.0.0.44', 'Den')}</ZoneGroup></ZoneGroups><VanishedDevices></VanishedDevices></ZoneGroupState>`;

interface Speaker {
  state: string;
  uri: string;
  duration: string;
  position: string;
  meta: string;
  media: string;
}

const silent: Speaker = {
  state: 'STOPPED',
  uri: '',
  duration: '0:00:00',
  position: '0:00:00',
  meta: '',
  media: '',
};

const song = (extra: Partial<Speaker> = {}): Speaker => ({
  state: 'PLAYING',
  uri: 'x-sonos-http:song.mp4?sid=204&flags=8232',
  duration: '0:03:45',
  position: '0:01:23',
  media: '',
  meta: didl({
    'upnp:albumArtURI': '/getaa?s=1&u=x-sonos-http%3asong.mp4',
    'dc:title': 'Night Train',
    'dc:creator': 'The Loop Quartet & Friends',
    'upnp:album': 'Lake Shore Sessions',
  }),
  ...extra,
});

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const start = '2026-12-25T18:00:00Z';
const later = (seconds: number) => Date.parse(start) + seconds * 1000;

function home(speakers: Record<string, Speaker>, config: Record<string, unknown> = {}) {
  const state = { speakers, down: false, cover: true, fault: false };
  const answer = ({ url, headers, method }: TestRequest) => {
    if (state.down) return undefined;
    if (url.pathname === '/getaa')
      return state.cover ? new Response(pixel, { headers: { 'content-type': 'image/png' } }) : undefined;
    const action = headers.get('soapaction')?.replaceAll('"', '').split('#')[1] ?? '';
    const speaker = state.speakers[url.hostname] ?? silent;
    if (method !== 'POST') return undefined;
    if (action === 'GetZoneGroupState') return soap(action, { ZoneGroupState: zones });
    if (action === 'GetTransportInfo') return soap(action, { CurrentTransportState: speaker.state });
    if (action === 'GetPositionInfo')
      return soap(action, {
        TrackDuration: speaker.duration,
        TrackMetaData: speaker.meta,
        TrackURI: speaker.uri,
        RelTime: speaker.position,
      });
    if (action === 'GetMediaInfo') return soap(action, { CurrentURIMetaData: speaker.media });
    return state.fault ? new Response('fault', { status: 500 }) : soap(action, {});
  };
  const plugin = hostPlugin(sonos, { config: { address: '10.0.0.40', ...config }, now: start, answer });
  const sent = (action: string) =>
    plugin.requests.filter(({ headers }) => headers.get('soapaction')?.endsWith(`#${action}"`));
  return { plugin, state, sent };
}

const tracks = (plugin: ReturnType<typeof home>['plugin']) =>
  plugin.items('now').map(({ id, data }) => ({ id, ...(data as Track) }));

describe('sonos', () => {
  it('shows the song with every room of its group, the leading room first', async () => {
    const { plugin } = home({ '10.0.0.40': song() });
    await plugin.run();
    expect(tracks(plugin)).toMatchObject([
      {
        id: 'RINCON_A',
        rooms: ['Living Room', 'Kitchen'],
        state: 'playing',
        kind: 'track',
        title: 'Night Train',
        artist: 'The Loop Quartet & Friends',
        duration: 225,
        position: 83,
      },
    ]);
    expect(plugin.signal('playing')).toBe(true);
    expect(plugin.signal('room')).toBe('Living Room + Kitchen');
    expect(plugin.signal('tv-sound')).toBe(false);
  });

  it('counts a stereo pair as one room', async () => {
    const { plugin } = home({ '10.0.0.42': song() });
    await plugin.run();
    expect(tracks(plugin).map(({ rooms }) => rooms)).toEqual([['Office']]);
  });

  it('reads the song and the station of a radio stream', async () => {
    const radio = song({
      uri: 'x-sonosapi-stream:s1?sid=254',
      duration: '0:00:00',
      meta: didl({ 'r:streamContent': 'Ann Example - Lakefront Blues', 'dc:title': 'stream.mp3' }),
      media: didl({ 'dc:title': 'Lakefront Public Radio' }),
    });
    const { plugin, state } = home({ '10.0.0.40': radio });
    await plugin.run();
    expect(tracks(plugin)).toMatchObject([
      { kind: 'radio', title: 'Lakefront Blues', artist: 'Ann Example', album: 'Lakefront Public Radio' },
    ]);
    state.speakers['10.0.0.40'] = { ...radio, meta: didl({ 'r:streamContent': 'ZPSTR_BUFFERING' }) };
    await plugin.run();
    expect(tracks(plugin)).toMatchObject([{ title: 'Lakefront Public Radio', artist: '', album: '' }]);
  });

  it('understands the stream formats that stations send', () => {
    expect(readStream('TYPE=SNG|TITLE Night Train|ARTIST The Loop Quartet|ALBUM Live')).toEqual({
      title: 'Night Train',
      artist: 'The Loop Quartet',
    });
    expect(readStream('Traffic and weather together')).toEqual({
      title: 'Traffic and weather together',
      artist: '',
    });
    expect(readStream('')).toEqual({ title: '', artist: '' });
  });

  it('shows no page for the sound of the TV and says so in a signal', async () => {
    const { plugin } = home({
      '10.0.0.44': song({ uri: 'x-sonos-htastream:RINCON_E:spdif', duration: 'NOT_IMPLEMENTED', meta: '' }),
    });
    await plugin.run();
    expect(plugin.items('now')).toEqual([]);
    expect(plugin.signal('playing')).toBe(false);
    expect(plugin.signal('tv-sound')).toBe(true);
  });

  it('names a line-in source', async () => {
    const { plugin } = home({
      '10.0.0.40': song({ uri: 'x-rincon-stream:RINCON_A', duration: '0:00:00', meta: 'NOT_IMPLEMENTED' }),
    });
    await plugin.run();
    expect(tracks(plugin)).toMatchObject([{ kind: 'line-in', title: 'Line-in', art: null }]);
  });

  it('keeps a paused song for a few minutes, then takes it away', async () => {
    const { plugin, state } = home({ '10.0.0.40': song() });
    await plugin.run();
    state.speakers['10.0.0.40'] = song({ state: 'PAUSED_PLAYBACK' });
    plugin.setNow(later(10));
    await plugin.run();
    expect(tracks(plugin)).toMatchObject([{ state: 'paused' }]);
    expect(plugin.signal('playing')).toBe(false);
    expect(plugin.signal('room')).toBeUndefined();
    plugin.setNow(later(4 * 60));
    await plugin.run();
    expect(tracks(plugin)).toHaveLength(1);
    plugin.setNow(later(5 * 60 + 11));
    await plugin.run();
    expect(plugin.items('now')).toEqual([]);
  });

  it('never shows a song that was already paused when the wall first looked', async () => {
    const { plugin } = home({ '10.0.0.40': song({ state: 'PAUSED_PLAYBACK' }) });
    await plugin.run();
    expect(plugin.items('now')).toEqual([]);
    expect(plugin.signal('playing')).toBe(false);
  });

  it('hides paused music at once when the setting says so', async () => {
    const { plugin, state } = home({ '10.0.0.40': song() }, { linger: 0 });
    await plugin.run();
    state.speakers['10.0.0.40'] = song({ state: 'PAUSED_PLAYBACK' });
    await plugin.run();
    expect(plugin.items('now')).toEqual([]);
  });

  it('puts the room that plays before the one that is paused', async () => {
    const { plugin, state } = home({ '10.0.0.40': song(), '10.0.0.42': song() });
    await plugin.run();
    state.speakers['10.0.0.40'] = song({ state: 'PAUSED_PLAYBACK' });
    await plugin.run();
    expect(tracks(plugin).map(({ id, state: now }) => [id, now])).toEqual([
      ['RINCON_C', 'playing'],
      ['RINCON_A', 'paused'],
    ]);
  });

  it('shows only the chosen rooms', async () => {
    const { plugin } = home({ '10.0.0.40': song(), '10.0.0.42': song() }, { rooms: ['Office'] });
    await plugin.run();
    expect(tracks(plugin).map(({ id }) => id)).toEqual(['RINCON_C']);
    expect(plugin.signal('room')).toBe('Office');
  });

  it('shows nothing when a speaker says nothing about the song', async () => {
    const { plugin } = home({ '10.0.0.40': song({ meta: 'NOT_IMPLEMENTED' }) });
    await plugin.run();
    expect(plugin.items('now')).toEqual([]);
    expect(plugin.signal('playing')).toBe(false);
  });

  it('stops showing the song when the speakers stop answering', async () => {
    const { plugin, state } = home({ '10.0.0.40': song() });
    await plugin.run();
    state.down = true;
    plugin.setNow(later(20));
    await expect(plugin.run()).rejects.toThrow('stopped answering');
    expect(tracks(plugin)).toHaveLength(1);
    plugin.setNow(later(70));
    await expect(plugin.run()).rejects.toThrow('No Sonos speaker answered');
    expect(plugin.items('now')).toEqual([]);
    expect(plugin.signal('playing')).toBeUndefined();
    expect(plugin.signal('tv-sound')).toBeUndefined();
  });

  it('loads the cover from the speaker, and draws a record when there is none', async () => {
    const { plugin } = home({ '10.0.0.40': song() });
    await plugin.run();
    expect(tracks(plugin)[0]?.art).toMatchObject({ width: 44, height: 44 });
    expect(plugin.requests.filter(({ url }) => url.pathname === '/getaa')).toHaveLength(1);
    await plugin.run();
    expect(plugin.requests.filter(({ url }) => url.pathname === '/getaa')).toHaveLength(1);

    const bare = home({ '10.0.0.40': song() });
    bare.state.cover = false;
    await bare.plugin.run();
    expect(tracks(bare.plugin)[0]?.art).toBeNull();
    expect(() => bare.plugin.render('now')).not.toThrow();
  });

  it('pauses the room that plays and starts one that is paused', async () => {
    const { plugin, state, sent } = home({ '10.0.0.40': song() });
    await plugin.run();
    await expect(plugin.act('play-pause')).resolves.toEqual({ room: 'Living Room + Kitchen' });
    expect(sent('Pause').map(({ url }) => url.hostname)).toEqual(['10.0.0.40']);
    state.speakers['10.0.0.42'] = song({ state: 'PAUSED_PLAYBACK' });
    await plugin.act('play-pause', { room: 'Office' });
    expect(sent('Play')[0]).toMatchObject({ url: { hostname: '10.0.0.42' } });
    expect(sent('Play')[0]?.body).toContain('<Speed>1</Speed>');
  });

  it('skips forward and back, and sets the volume of the whole group', async () => {
    const { plugin, sent } = home({ '10.0.0.40': song() });
    await plugin.run();
    await plugin.act('next');
    await plugin.act('previous', { room: 'Kitchen' });
    await plugin.act('volume', { volume: 15 });
    expect(sent('Next')).toHaveLength(1);
    expect(sent('Previous').map(({ url }) => url.hostname)).toEqual(['10.0.0.40']);
    expect(sent('SetGroupVolume')[0]?.body).toContain('<DesiredVolume>15</DesiredVolume>');
    expect(sent('SetGroupVolume')[0]?.url.pathname).toBe('/MediaRenderer/GroupRenderingControl/Control');
  });

  it('refuses a volume that no speaker has, and a room that does not exist', async () => {
    const { plugin, sent } = home({ '10.0.0.40': song() });
    await expect(plugin.act('volume', { volume: 150 })).rejects.toThrow();
    await expect(plugin.act('volume', { volume: 'loud' })).rejects.toThrow();
    await expect(plugin.act('next', { room: 'Garage' })).rejects.toThrow(
      'There is no Sonos room named "Garage".',
    );
    expect(sent('SetGroupVolume')).toHaveLength(0);
    expect(sent('Next')).toHaveLength(0);
  });

  it('says in plain words when a speaker refuses', async () => {
    const { plugin, state } = home({ '10.0.0.40': song() });
    state.fault = true;
    await expect(plugin.act('next')).rejects.toThrow('Living Room could not do that right now');
  });

  it('offers the rooms it found as choices', async () => {
    const { plugin } = home({});
    expect(await plugin.search('rooms')).toEqual([
      { value: 'Den', label: 'Den' },
      { value: 'Kitchen', label: 'Kitchen' },
      { value: 'Living Room', label: 'Living Room' },
      { value: 'Office', label: 'Office' },
    ]);
    expect(await plugin.search('rooms', 'kit')).toEqual([{ value: 'Kitchen', label: 'Kitchen' }]);
  });

  it('reads the older form of the room list, and skips a bridge', () => {
    const old = `<ZoneGroups><ZoneGroup Coordinator="RINCON_A" ID="RINCON_A:1">${member('RINCON_A', '10.0.0.40', 'Patio')}</ZoneGroup><ZoneGroup Coordinator="RINCON_Z" ID="RINCON_Z:2">${member('RINCON_Z', '10.0.0.50', 'Boost', 'IsZoneBridge="1"')}</ZoneGroup><ZoneGroup Coordinator="RINCON_Y" ID="RINCON_Y:3">${member('RINCON_Y', '10.0.0.51', 'Sub', 'Invisible="1"')}</ZoneGroup></ZoneGroups>`;
    expect(readGroups(old)).toEqual([{ id: 'RINCON_A', origin: 'http://10.0.0.40:1400', rooms: ['Patio'] }]);
    expect(readGroups('')).toEqual([]);
    expect(readGroups('<ZoneGroupState><ZoneGroups></ZoneGroups></ZoneGroupState>')).toEqual([]);
  });
});

describe('finding a speaker', () => {
  const reply = (location: string) =>
    [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age = 1800',
      `LOCATION: ${location}`,
      'SERVER: Linux UPnP/1.0 Sonos/98.1-83231 (ZPS17)',
      'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
      '',
      '',
    ].join('\r\n');

  async function network(answer: string | undefined) {
    const socket = createSocket('udp4');
    const asked: string[] = [];
    socket.on('message', (message, { port, address }) => {
      asked.push(message.toString());
      if (answer !== undefined) socket.send(answer, port, address);
    });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    return {
      asked,
      target: { address: '127.0.0.1', port: socket.address().port },
      close: () => socket.close(),
    };
  }

  it('asks for Sonos players and takes the address from the answer', async () => {
    const { asked, target, close } = await network(reply('http://10.0.0.40:1400/xml/device_description.xml'));
    const found = await findSpeaker(AbortSignal.timeout(5000), target, 2000);
    close();
    expect(found).toBe('http://10.0.0.40:1400');
    expect(asked[0]).toContain('ST: urn:schemas-upnp-org:device:ZonePlayer:1');
  });

  it('gives up quietly when nothing answers or the answer is not a speaker', async () => {
    const quiet = await network(undefined);
    expect(await findSpeaker(AbortSignal.timeout(5000), quiet.target, 150)).toBeUndefined();
    quiet.close();
    const other = await network('HTTP/1.1 200 OK\r\nLOCATION: http://10.0.0.1:5000/rootDesc.xml\r\n\r\n');
    expect(await findSpeaker(AbortSignal.timeout(5000), other.target, 150)).toBeUndefined();
    other.close();
  });
});

describe('the page', () => {
  const track: Track = {
    rooms: ['Living Room'],
    state: 'playing',
    kind: 'track',
    title: 'Night Train',
    artist: '',
    album: '',
    duration: 225,
    position: 220,
    at: Date.parse(start),
    art: null,
  };

  it('never runs past the end of the song, and stands still while paused', () => {
    expect(elapsedOf(track, new Date(later(3)))).toBe(223);
    expect(elapsedOf(track, new Date(later(60)))).toBe(225);
    expect(elapsedOf({ ...track, state: 'paused' }, new Date(later(60)))).toBe(220);
    expect(elapsedOf({ ...track, duration: 0 }, new Date(later(-5)))).toBe(220);
  });

  it('writes hours only for long pieces', () => {
    expect(clockOf(83)).toBe('1:23');
    expect(clockOf(3723)).toBe('1:02:03');
    expect(clockOf(-4)).toBe('0:00');
  });

  it('shortens a long list of rooms to the first and a count', () => {
    expect(roomsLine(['Den'], 76)).toBe('DEN');
    expect(roomsLine(['Den', 'Office'], 76)).toBe('DEN + OFFICE');
    expect(roomsLine(['Living Room', 'Kitchen', 'Dining Room'], 76)).toBe('LIVING ROOM +2');
  });
});
