import { createSocket } from 'node:dgram';
import { setTimeout as pause } from 'node:timers/promises';
import type { Fetcher } from '@flightdeck/sdk';
import { XMLParser } from 'fast-xml-parser';

export interface Group {
  readonly id: string;
  readonly origin: string;
  readonly rooms: readonly string[];
}

export interface Transport {
  readonly state: 'playing' | 'paused' | 'stopped';
  readonly kind: 'track' | 'radio' | 'line-in' | 'tv';
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly duration: number;
  readonly position: number;
  readonly art: string;
}

export interface Target {
  readonly address: string;
  readonly port: number;
}

type Service = 'ZoneGroupTopology' | 'AVTransport' | 'GroupRenderingControl';

const paths: Record<Service, string> = {
  ZoneGroupTopology: '/ZoneGroupTopology/Control',
  AVTransport: '/MediaRenderer/AVTransport/Control',
  GroupRenderingControl: '/MediaRenderer/GroupRenderingControl/Control',
};

const everySpeaker: Target = { address: '239.255.255.250', port: 1900 };
const search = [
  'M-SEARCH * HTTP/1.1',
  'HOST: 239.255.255.250:1900',
  'MAN: "ssdp:discover"',
  'MX: 1',
  'ST: urn:schemas-upnp-org:device:ZonePlayer:1',
  '',
  '',
].join('\r\n');

const lists = new Set(['ZoneGroup', 'ZoneGroupMember']);
const outer = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false });
const inner = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  parseTagValue: false,
  isArray: (name) => lists.has(name),
});

const entities: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const plain = (escaped: string) =>
  escaped.replace(/&(lt|gt|quot|apos|amp);/g, (_whole, name: string) => entities[name] ?? '');

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function originOf(answer: string): string | undefined {
  const location = /^LOCATION:\s*(\S+)/im.exec(answer)?.[1];
  if (!/sonos|ZonePlayer/i.test(answer) || location === undefined || !URL.canParse(location))
    return undefined;
  return new URL(location).origin;
}

export async function findSpeaker(
  signal: AbortSignal,
  target: Target = everySpeaker,
  wait = 1500,
): Promise<string | undefined> {
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  const found = Promise.withResolvers<string | undefined>();
  const done = new AbortController();
  socket.on('error', () => found.resolve(undefined));
  socket.on('message', (message) => {
    const origin = originOf(message.toString());
    if (origin !== undefined) found.resolve(origin);
  });
  try {
    socket.bind(() => {
      socket.send(search, target.port, target.address);
      socket.send(search, target.port, target.address);
    });
    const late = pause(wait, undefined, { signal: AbortSignal.any([signal, done.signal]) });
    return await Promise.race([found.promise, late]);
  } finally {
    done.abort();
    socket.close();
  }
}

export async function call(
  fetch: Fetcher,
  origin: string,
  service: Service,
  action: string,
  values: Readonly<Record<string, string | number>> = {},
): Promise<Record<string, unknown>> {
  const type = `urn:schemas-upnp-org:service:${service}:1`;
  const fields = Object.entries({ InstanceID: 0, ...values })
    .map(([name, value]) => `<${name}>${value}</${name}>`)
    .join('');
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${type}">${service === 'ZoneGroupTopology' ? '' : fields}</u:${action}>` +
    '</s:Body></s:Envelope>';
  const answer = await fetch.text(`${origin}${paths[service]}`, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${type}#${action}"` },
    body,
    timeout: '4s',
  });
  const parsed: unknown = outer.parse(answer);
  return record(record(record(record(parsed).Envelope).Body)[`${action}Response`]);
}

export function readGroups(state: string): Group[] {
  const parsed: unknown = inner.parse(state);
  const root = record(parsed);
  const zones = record(record(root.ZoneGroupState ?? root).ZoneGroups);
  return list(zones.ZoneGroup).flatMap((entry) => {
    const group = record(entry);
    const members = list(group.ZoneGroupMember).map(record);
    const shown = members.filter((member) => member.Invisible !== '1' && member.IsZoneBridge !== '1');
    const lead = members.find((member) => member.UUID === group.Coordinator);
    const location = text(lead?.Location);
    if (lead === undefined || shown.length === 0 || !URL.canParse(location)) return [];
    const names = [lead, ...shown]
      .filter((member) => shown.includes(member))
      .map((one) => text(one.ZoneName));
    const rooms = [...new Set(names.filter(Boolean))];
    return rooms.length === 0
      ? []
      : [{ id: text(group.Coordinator), origin: new URL(location).origin, rooms }];
  });
}

export async function topology(fetch: Fetcher, origin: string): Promise<Group[]> {
  const answer = await call(fetch, origin, 'ZoneGroupTopology', 'GetZoneGroupState');
  return readGroups(plain(text(answer.ZoneGroupState)));
}

const secondsOf = (clock: string): number => {
  const parts = clock.split(':').map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return 0;
  const [hours = 0, minutes = 0, seconds = 0] = parts;
  return hours * 3600 + minutes * 60 + Math.floor(seconds);
};

const states: Record<string, Transport['state']> = {
  PLAYING: 'playing',
  TRANSITIONING: 'playing',
  PAUSED_PLAYBACK: 'paused',
};

function kindOf(uri: string, duration: number): Transport['kind'] {
  if (uri.startsWith('x-sonos-htastream:')) return 'tv';
  if (uri.startsWith('x-rincon-stream:')) return 'line-in';
  return duration > 0 ? 'track' : 'radio';
}

function describe(metadata: string): Record<string, unknown> {
  if (!metadata.startsWith('<')) return {};
  const parsed: unknown = inner.parse(metadata);
  return record(record(record(parsed)['DIDL-Lite']).item);
}

const placeholders = /^ZPSTR_/;

export function readStream(content: string): { title: string; artist: string } {
  if (content === '' || placeholders.test(content)) return { title: '', artist: '' };
  if (content.includes('|') && /TITLE /.test(content)) {
    const parts = new Map(
      content.split('|').map((part) => {
        const [name = '', ...rest] = part.trim().split(' ');
        return [name, rest.join(' ')] as const;
      }),
    );
    return { title: parts.get('TITLE') ?? '', artist: parts.get('ARTIST') ?? '' };
  }
  const [artist = '', ...rest] = content.split(' - ');
  return rest.length === 0 ? { title: content, artist: '' } : { title: rest.join(' - '), artist };
}

export async function transport(fetch: Fetcher, origin: string): Promise<Transport> {
  const info = await call(fetch, origin, 'AVTransport', 'GetTransportInfo');
  const place = await call(fetch, origin, 'AVTransport', 'GetPositionInfo');
  const state = states[text(info.CurrentTransportState)] ?? 'stopped';
  const duration = secondsOf(text(place.TrackDuration));
  const kind = kindOf(plain(text(place.TrackURI)), duration);
  const item = describe(plain(text(place.TrackMetaData)));
  const art = text(item.albumArtURI);
  const common = { state, kind, duration, position: secondsOf(text(place.RelTime)) };
  if (state === 'stopped' || kind === 'tv') return { ...common, title: '', artist: '', album: '', art: '' };
  if (kind === 'line-in') return { ...common, title: 'Line-in', artist: '', album: '', art: '' };
  if (kind === 'track')
    return { ...common, title: text(item.title), artist: text(item.creator), album: text(item.album), art };
  const media = await call(fetch, origin, 'AVTransport', 'GetMediaInfo');
  const station = text(describe(plain(text(media.CurrentURIMetaData))).title);
  const song = readStream(text(item.streamContent));
  return {
    ...common,
    title: song.title || station || text(item.title),
    artist: song.artist,
    album: song.title === '' ? '' : station,
    art,
  };
}
