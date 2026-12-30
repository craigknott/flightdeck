import { createSocket, Socket } from 'node:dgram';
import { once } from 'node:events';
import type * as Os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAnnouncement,
  buildReply,
  interfacesFor,
  encodeQuery,
  discoveryState,
  MdnsAdvertiser,
  mdnsGroup,
  mdnsHostLabel,
  mdnsPort,
  parseQuery,
  privateInterfaces,
  type MdnsAdvertiserOptions,
  type MdnsInterface,
  type MdnsQuery,
  type MdnsService,
} from '../src/mdns.ts';

vi.mock('node:os', async (importOriginal) => {
  const entry = (address: string, internal = false, family = 'IPv4') => ({
    address,
    netmask: '255.255.255.0',
    family,
    internal,
  });
  return {
    ...(await importOriginal<typeof Os>()),
    networkInterfaces: () => ({
      lo0: [entry('127.0.0.1', true), entry('10.9.9.9', true)],
      en0: [
        entry('fe80::1', false, 'IPv6'),
        entry('192.168.1.20'),
        entry('10.0.0.2'),
        entry('172.31.0.2'),
        entry('169.254.3.4'),
        entry('172.32.0.2'),
        entry('100.64.0.2'),
        entry('8.8.8.8'),
      ],
      off0: undefined,
    }),
  };
});

const typeA = 1;
const typePtr = 12;
const typeTxt = 16;
const typeAaaa = 28;
const typeSrv = 33;
const typeAny = 255;

const serviceName = '_flightdeck._tcp.local';
const instanceName = 'Flightdeck._flightdeck._tcp.local';
const hostName = 'flightdeck-1a2b3c.local';
const enumerationName = '_services._dns-sd._udp.local';

const service: MdnsService = {
  instance: 'Flightdeck',
  host: 'flightdeck-1a2b3c',
  port: 8772,
  txt: { path: '/wall', version: '1' },
};

const home = { address: '192.168.1.20', netmask: '255.255.255.0' };
const lab = { address: '10.1.2.3', netmask: '255.255.0.0' };
const loopback = { address: '127.0.0.1', netmask: '255.0.0.0' };

interface ReadRecord {
  readonly section: 'answer' | 'authority' | 'additional';
  readonly name: string;
  readonly type: number;
  readonly klass: number;
  readonly ttl: number;
  readonly rdata: Buffer;
}

function readPlainName(packet: Buffer, start: number): { name: string; end: number } {
  const labels: string[] = [];
  let offset = start;
  for (;;) {
    const size = packet.readUInt8(offset);
    if (size === 0) return { name: labels.join('.'), end: offset + 1 };
    expect(size).toBeLessThanOrEqual(63);
    labels.push(packet.toString('utf8', offset + 1, offset + 1 + size));
    offset += 1 + size;
  }
}

function readReply(packet: Buffer) {
  const counts = [4, 6, 8, 10].map((offset) => packet.readUInt16BE(offset));
  const questions: { name: string; type: number; klass: number }[] = [];
  const records: ReadRecord[] = [];
  let offset = 12;
  for (let index = 0; index < (counts[0] ?? 0); index += 1) {
    const { name, end } = readPlainName(packet, offset);
    questions.push({ name, type: packet.readUInt16BE(end), klass: packet.readUInt16BE(end + 2) });
    offset = end + 4;
  }
  (['answer', 'authority', 'additional'] as const).forEach((section, position) => {
    for (let index = 0; index < (counts[position + 1] ?? 0); index += 1) {
      const { name, end } = readPlainName(packet, offset);
      const length = packet.readUInt16BE(end + 8);
      records.push({
        section,
        name,
        type: packet.readUInt16BE(end),
        klass: packet.readUInt16BE(end + 2),
        ttl: packet.readUInt32BE(end + 4),
        rdata: packet.subarray(end + 10, end + 10 + length),
      });
      offset = end + 10 + length;
    }
  });
  expect(offset).toBe(packet.length);
  return { id: packet.readUInt16BE(0), flags: packet.readUInt16BE(2), questions, records };
}

function reply(name: string, type: number, legacy: boolean, from = '192.168.1.77', id = 0x4242) {
  const query = parseQuery(encodeQuery(name, type, id));
  expect(query).toBeDefined();
  const packet = buildReply(query as MdnsQuery, service, [lab, home], { legacy, from });
  return packet === undefined ? undefined : readReply(packet);
}

const shape = (result: ReturnType<typeof reply>) =>
  result?.records.map((record) => `${record.section} ${record.type} ${record.name}`);

const addressIn = (result: ReturnType<typeof reply>) =>
  result?.records.find((record) => record.type === typeA)?.rdata.join('.');

function header(questions: number, flags = 0, answers = 0): Buffer {
  const out = Buffer.alloc(12);
  out.writeUInt16BE(flags, 2);
  out.writeUInt16BE(questions, 4);
  out.writeUInt16BE(answers, 6);
  return out;
}

const tail = Buffer.from([0, typePtr, 0, 1]);
const labelOf = (size: number) => Buffer.concat([Buffer.from([size]), Buffer.alloc(size, 0x61)]);
const oneQuestion = (...name: (Buffer | number[])[]) =>
  Buffer.concat([header(1), ...name.map((part) => Buffer.from(part)), tail]);
const encodedName = encodeQuery(serviceName, typePtr).subarray(12, -4);

describe('parseQuery', () => {
  it('round-trips an encoded query', () => {
    expect(parseQuery(encodeQuery(serviceName, typePtr, 7))).toEqual({
      id: 7,
      questions: [{ name: serviceName, type: typePtr, unicast: false, klass: 1 }],
    });
  });

  it('masks the unicast response bit and keeps dots inside a label distinct', () => {
    const packet = oneQuestion([3], Buffer.from('a.b'), [0]);
    packet.writeUInt16BE(0x8001, packet.length - 2);
    expect(parseQuery(packet)?.questions[0]).toEqual({
      name: 'a\\.b',
      type: typePtr,
      unicast: true,
      klass: 1,
    });
  });

  it('rejects a packet cut at every length', () => {
    const packet = encodeQuery(serviceName, typePtr);
    for (let length = 0; length < packet.length; length += 1) {
      expect(parseQuery(packet.subarray(0, length))).toBeUndefined();
    }
  });

  it('accepts a backward compression pointer', () => {
    const packet = Buffer.concat([header(2), encodedName, tail, Buffer.from([0xc0, 12]), tail]);
    expect(parseQuery(packet)?.questions.map((question) => question.name)).toEqual([
      serviceName,
      serviceName,
    ]);
  });

  it.each([
    ['a response', header(1, 0x8400)],
    ['a non-zero opcode', header(1, 0x0800)],
    ['a non-zero response code', header(1, 0x0003)],
  ])('rejects %s', (_label, start) => {
    expect(parseQuery(Buffer.concat([start, encodedName, tail]))).toBeUndefined();
  });

  it.each([
    ['a self-pointing pointer', oneQuestion([0xc0, 12])],
    ['a forward pointer', oneQuestion([0xc0, 18], [0, typePtr, 0, 1], encodedName)],
    ['a pointer into the header', oneQuestion([0xc0, 0])],
    ['a pointer loop', oneQuestion([1, 0x61, 0xc0, 12])],
    ['a 64-byte label', oneQuestion(labelOf(64), [0])],
    ['a 256-byte name', oneQuestion(labelOf(63), labelOf(63), labelOf(63), labelOf(62), [0])],
    ['a label that is not UTF-8', oneQuestion([1, 0xff, 0])],
    ['no questions', header(0)],
    ['an oversized packet', Buffer.concat([oneQuestion(encodedName), Buffer.alloc(1500)])],
    ['a missing known answer', Buffer.concat([header(1, 0, 1), encodedName, tail])],
  ])('rejects %s', (_label, packet) => {
    expect(parseQuery(packet)).toBeUndefined();
  });

  it('accepts a 255-byte name', () => {
    expect(parseQuery(oneQuestion(labelOf(63), labelOf(63), labelOf(63), labelOf(61), [0]))).toBeDefined();
  });

  it('accepts a complete known-answer record', () => {
    const known = Buffer.from([0xc0, 12, 0, typePtr, 0, 1, 0, 0, 0, 120, 0, 2, 0xc0, 12]);
    expect(parseQuery(Buffer.concat([header(1, 0, 1), encodedName, tail, known]))).toBeDefined();
  });

  it('accepts eight questions and rejects nine', () => {
    const questions = (count: number) =>
      Buffer.concat([
        header(count),
        ...Array.from({ length: count }, () => Buffer.concat([encodedName, tail])),
      ]);
    expect(parseQuery(questions(8))?.questions).toHaveLength(8);
    expect(parseQuery(questions(9))).toBeUndefined();
  });

  it('never throws on random bytes', () => {
    let state = 0x2f6e2b1;
    const random = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % limit;
    };
    for (let round = 0; round < 2000; round += 1) {
      const body = Buffer.from(
        Array.from({ length: random(90) }, () => (random(4) === 0 ? 0xc0 : random(256))),
      );
      const packet = round % 2 === 0 ? body : Buffer.concat([header(1 + random(3), 0, random(2)), body]);
      expect(() => {
        const query = parseQuery(packet);
        if (query) buildReply(query, service, [home], { legacy: true, from: '192.168.1.2' });
      }).not.toThrow();
    }
  });
});

describe('buildReply for a legacy unicast query', () => {
  it('repeats the query and answers with PTR, then SRV, TXT and A', () => {
    const result = reply(serviceName, typePtr, true);
    expect(result?.id).toBe(0x4242);
    expect(result?.flags).toBe(0x8400);
    expect(result?.questions).toEqual([{ name: serviceName, type: typePtr, klass: 1 }]);
    expect(shape(result)).toEqual([
      `answer ${typePtr} ${serviceName}`,
      `additional ${typeSrv} ${instanceName}`,
      `additional ${typeTxt} ${instanceName}`,
      `additional ${typeA} ${hostName}`,
    ]);
    const [ptr, srv, txt, a] = result?.records ?? [];
    expect(readPlainName(ptr?.rdata ?? Buffer.alloc(0), 0).name).toBe(instanceName);
    expect([0, 2, 4].map((offset) => srv?.rdata.readUInt16BE(offset))).toEqual([0, 0, 8772]);
    expect(readPlainName(srv?.rdata ?? Buffer.alloc(0), 6).name).toBe(hostName);
    expect(txt?.rdata).toEqual(Buffer.from('\x0apath=/wall\x09version=1'));
    expect(a?.rdata.join('.')).toBe(home.address);
    for (const record of result?.records ?? []) {
      expect(record.ttl).toBeLessThanOrEqual(10);
      expect(record.klass).toBe(1);
    }
  });

  it('picks the A address by the querier subnet and stays silent for one that is not on a local network', () => {
    expect(addressIn(reply(serviceName, typePtr, true, '192.168.1.99'))).toBe(home.address);
    expect(addressIn(reply(serviceName, typePtr, true, '10.1.200.4'))).toBe(lab.address);
    const query = parseQuery(encodeQuery(serviceName, typePtr)) as MdnsQuery;
    expect(buildReply(query, service, [lab, home], { legacy: true, from: '172.16.0.4' })).toBeUndefined();
    expect(buildReply(query, service, [], { legacy: true, from: '192.168.1.2' })).toBeUndefined();
  });

  it('builds no multicast reply for a querier on another subnet or when there is no interface', () => {
    const query = parseQuery(encodeQuery(serviceName, typePtr)) as MdnsQuery;
    const hostQuery = parseQuery(encodeQuery(hostName, typeA)) as MdnsQuery;
    for (const asked of [query, hostQuery]) {
      expect(buildReply(asked, service, [lab, home], { legacy: false, from: '172.16.0.4' })).toBeUndefined();
      expect(buildReply(asked, service, [lab], { legacy: false, from: '192.168.1.2' })).toBeUndefined();
      expect(buildReply(asked, service, [], { legacy: false, from: '192.168.1.2' })).toBeUndefined();
    }
    const packet = buildReply(query, service, [lab, home], { legacy: false, from: '192.168.1.2' });
    expect(addressIn(readReply(packet as Buffer))).toBe(home.address);
  });

  it('prefers the longest matching prefix and breaks ties deterministically regardless of order', () => {
    const broad: MdnsInterface = { address: '10.1.2.3', netmask: '255.0.0.0' };
    const narrow: MdnsInterface = { address: '10.20.30.1', netmask: '255.255.255.0' };
    const high: MdnsInterface = { address: '10.20.30.9', netmask: '255.255.255.0' };
    const low: MdnsInterface = { address: '10.20.30.2', netmask: '255.255.255.0' };
    const query = parseQuery(encodeQuery(serviceName, typePtr)) as MdnsQuery;
    for (const list of [
      [broad, narrow],
      [narrow, broad],
    ]) {
      const packet = buildReply(query, service, list, { legacy: false, from: '10.20.30.42' });
      expect(addressIn(readReply(packet as Buffer))).toBe(narrow.address);
    }
    for (const list of [
      [high, low],
      [low, high],
    ]) {
      const packet = buildReply(query, service, list, { legacy: false, from: '10.20.30.42' });
      expect(addressIn(readReply(packet as Buffer))).toBe(low.address);
      const exactPacket = buildReply(query, service, list, { legacy: false, from: high.address });
      expect(addressIn(readReply(exactPacket as Buffer))).toBe(high.address);
    }
  });

  it('announces only on the address the wall server listens on', () => {
    expect(interfacesFor('0.0.0.0', [lab, home])).toEqual([lab, home]);
    expect(interfacesFor(home.address, [lab, home])).toEqual([home]);
    expect(interfacesFor('127.0.0.1', [lab, home])).toEqual([]);
  });

  it('encodes an empty TXT record as one zero byte and skips oversized strings', () => {
    const query = parseQuery(encodeQuery(instanceName, typeTxt)) as MdnsQuery;
    const unusable: MdnsService['txt'][] = [{}, { long: 'x'.repeat(251) }];
    for (const txt of unusable) {
      const packet = buildReply(query, { ...service, txt }, [home], { legacy: true, from: home.address });
      expect(readReply(packet as Buffer).records[0]?.rdata).toEqual(Buffer.from([0]));
    }
  });
});

describe('buildReply for a multicast query', () => {
  it('drops id and question and flushes only the unique records', () => {
    const result = reply(serviceName, typePtr, false);
    expect(result?.id).toBe(0);
    expect(result?.flags).toBe(0x8400);
    expect(result?.questions).toEqual([]);
    expect(result?.records.map((record) => [record.type, record.klass, record.ttl])).toEqual([
      [typePtr, 1, 120],
      [typeSrv, 0x8001, 120],
      [typeTxt, 0x8001, 120],
      [typeA, 0x8001, 120],
    ]);
  });

  it.each([
    [
      serviceName,
      typeAny,
      [`answer ${typePtr}`, `additional ${typeSrv}`, `additional ${typeTxt}`, `additional ${typeA}`],
    ],
    [instanceName, typeSrv, [`answer ${typeSrv}`, `additional ${typeA}`]],
    [instanceName, typeTxt, [`answer ${typeTxt}`, `additional ${typeA}`]],
    [instanceName, typeAny, [`answer ${typeSrv}`, `answer ${typeTxt}`, `additional ${typeA}`]],
    [hostName, typeA, [`answer ${typeA}`]],
    [hostName, typeAny, [`answer ${typeA}`]],
    [enumerationName, typePtr, [`answer ${typePtr}`]],
    [enumerationName, typeAny, [`answer ${typePtr}`]],
  ])('answers %s type %i', (name, type, expected) => {
    expect(reply(name, type, false)?.records.map((record) => `${record.section} ${record.type}`)).toEqual(
      expected,
    );
  });

  it('points the enumeration name at the service type', () => {
    const record = reply(enumerationName, typePtr, false)?.records[0];
    expect(readPlainName(record?.rdata ?? Buffer.alloc(0), 0).name).toBe(serviceName);
    expect(record?.klass).toBe(1);
  });

  it('compares names without regard to ASCII case', () => {
    expect(reply('_FlightDeck._TCP.Local', typePtr, false)?.records).toHaveLength(4);
    expect(reply(instanceName.toUpperCase(), typeSrv, false)).toBeDefined();
    expect(reply(hostName.toUpperCase(), typeA, false)).toBeDefined();
  });

  it.each([
    [serviceName, typeA],
    [instanceName, typePtr],
    [hostName, typeAaaa],
    [enumerationName, typeSrv],
    ['_http._tcp.local', typePtr],
    ['_flightdeck\\._tcp.local', typePtr],
    ['other.local', typeA],
  ])('stays silent for %s type %i', (name, type) => {
    expect(reply(name, type, false)).toBeUndefined();
  });

  it('accepts class ANY and ignores other classes', () => {
    const ask = (klass: number) =>
      buildReply(
        { id: 0, questions: [{ name: serviceName, type: typePtr, unicast: false, klass }] },
        service,
        [home],
        { legacy: false, from: home.address },
      );
    expect(ask(255)).toBeDefined();
    expect(ask(3)).toBeUndefined();
  });
});

describe('buildAnnouncement', () => {
  it('puts every record in the answer section with the given TTL', () => {
    for (const ttl of [120, 0]) {
      const result = readReply(buildAnnouncement(service, home.address, ttl));
      expect(result.id).toBe(0);
      expect(result.flags).toBe(0x8400);
      expect(result.records.map((record) => [record.section, record.type, record.klass, record.ttl])).toEqual(
        [
          ['answer', typePtr, 1, ttl],
          ['answer', typeSrv, 0x8001, ttl],
          ['answer', typeTxt, 0x8001, ttl],
          ['answer', typeA, 0x8001, ttl],
        ],
      );
    }
  });
});

describe('interfaces and host label', () => {
  it('keeps only external IPv4 addresses in private and link-local ranges', () => {
    expect(privateInterfaces().map((entry) => entry.address)).toEqual([
      '192.168.1.20',
      '10.0.0.2',
      '172.31.0.2',
      '169.254.3.4',
    ]);
  });

  it('derives a stable label from a seed', () => {
    expect(mdnsHostLabel('abc')).toBe('flightdeck-ba7816');
  });
});

describe('MdnsAdvertiser', () => {
  const advertisers: MdnsAdvertiser[] = [];
  const sockets: Socket[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(advertisers.splice(0).map((advertiser) => advertiser.stop()));
    for (const socket of sockets.splice(0)) socket.close();
  });

  function advertiser(extra: Partial<MdnsAdvertiserOptions> = {}): MdnsAdvertiser {
    const made = new MdnsAdvertiser({
      service,
      port: 0,
      bind: '127.0.0.1',
      multicast: false,
      interfaces: () => [loopback],
      ...extra,
    });
    advertisers.push(made);
    return made;
  }

  async function client(reuseAddr = false): Promise<Socket> {
    const socket = createSocket({ type: 'udp4', reuseAddr });
    sockets.push(socket);
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    return socket;
  }

  async function ask(socket: Socket, port: number): Promise<Buffer> {
    const answer = once(socket, 'message', { signal: AbortSignal.timeout(2000) });
    socket.send(encodeQuery(serviceName, typePtr, 99), port, '127.0.0.1');
    const [packet] = (await answer) as [Buffer];
    return packet;
  }

  it('answers a legacy query by unicast', async () => {
    const running = advertiser();
    expect(await running.start()).toBe(true);
    const result = readReply(await ask(await client(), running.port as number));
    expect(result.id).toBe(99);
    const srv = result.records.find((record) => record.type === typeSrv);
    expect(srv?.rdata.readUInt16BE(4)).toBe(8772);
    expect(addressIn(result)).toBe('127.0.0.1');
  });

  it('ignores garbage, keeps answering, and stops twice', async () => {
    const running = advertiser();
    await running.start();
    const socket = await client();
    const heard = vi.fn();
    socket.on('message', heard);
    socket.send(Buffer.from('not a dns packet at all'), running.port as number, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(heard).not.toHaveBeenCalled();
    expect(readReply(await ask(socket, running.port as number)).id).toBe(99);
    await Promise.all([running.stop(), running.stop()]);
    await expect(running.stop()).resolves.toBeUndefined();
    expect(running.port).toBeUndefined();
  });

  it('stops without having started', async () => {
    await expect(advertiser().stop()).resolves.toBeUndefined();
  });

  it('sends at most 20 replies in a second', async () => {
    const running = advertiser();
    await running.start();
    const socket = await client();
    const heard = vi.fn();
    socket.on('message', heard);
    for (let index = 0; index < 30; index += 1) {
      socket.send(encodeQuery(serviceName, typePtr, index), running.port as number, '127.0.0.1');
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard).toHaveBeenCalledTimes(20);
  });

  it('resolves false and notes once when the port is taken', async () => {
    const blocker = await client(false);
    const note = vi.fn();
    const running = advertiser({ port: blocker.address().port, note });
    await expect(running.start()).resolves.toBe(false);
    expect(note).toHaveBeenCalledTimes(1);
    expect(note.mock.calls[0]?.[0]).toContain('EADDRINUSE');
    expect(running.port).toBeUndefined();
  });

  it('resolves false for a service that cannot be encoded', async () => {
    const note = vi.fn();
    await expect(
      advertiser({ service: { ...service, instance: 'x'.repeat(64) }, note }).start(),
    ).resolves.toBe(false);
    expect(note).toHaveBeenCalledTimes(1);
  });

  function fakeMulticast() {
    const events: string[] = [];
    const join = vi.spyOn(Socket.prototype, 'addMembership').mockImplementation(() => undefined);
    vi.spyOn(Socket.prototype, 'setMulticastTTL').mockImplementation((ttl) => ttl);
    vi.spyOn(Socket.prototype, 'setMulticastLoopback').mockImplementation(() => true);
    vi.spyOn(Socket.prototype, 'setMulticastInterface').mockImplementation((address) => {
      events.push(`via ${address}`);
    });
    vi.spyOn(Socket.prototype, 'send').mockImplementation((...args: unknown[]) => {
      const [packet, port, address] = args as [Buffer, number, string];
      const ttl = readReply(packet).records[0]?.ttl;
      events.push(`send ${address}:${port} ttl ${ttl}`);
      const done = args.at(-1) as () => void;
      setImmediate(() => {
        events.push('sent');
        done();
      });
    });
    return { events, join };
  }

  const burst = (ttl: number) =>
    [lab, home].flatMap(({ address }) => [
      `via ${address}`,
      `send ${mdnsGroup}:${mdnsPort} ttl ${ttl}`,
      'sent',
    ]);

  it('announces twice and says goodbye, one interface at a time', async () => {
    const { events, join } = fakeMulticast();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = advertiser({ multicast: true, interfaces: () => [lab, home] });
    expect(await running.start()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await running.stop();
    expect(join.mock.calls).toEqual([
      [mdnsGroup, lab.address],
      [mdnsGroup, home.address],
    ]);
    expect(events).toEqual([...burst(120), ...burst(120), ...burst(0)]);
  });

  it('keeps running and notes once when no interface can join', async () => {
    const { join } = fakeMulticast();
    join.mockImplementation(() => {
      throw new Error('no multicast');
    });
    const note = vi.fn();
    const running = advertiser({ multicast: true, interfaces: () => [lab, home], note });
    expect(await running.start()).toBe(true);
    expect(note).toHaveBeenCalledTimes(1);
    expect(running.port).toBeGreaterThan(0);
  });

  it('starts announcing by itself when a network appears after the server started', async () => {
    const { events, join } = fakeMulticast();
    const note = vi.fn();
    const present: MdnsInterface[] = [];
    const running = advertiser({ multicast: true, interfaces: () => present, note, recheckMs: 20 });
    expect(await running.start()).toBe(true);
    expect(running.announcing).toBe(false);
    expect(discoveryState(true, running)).toBe('waiting');
    expect(discoveryState(false, running)).toBe('off');
    expect(discoveryState(true, undefined)).toBe('off');
    expect(note.mock.calls).toEqual([
      ['Network discovery is waiting: it could not join the multicast group on any network yet.'],
    ]);
    expect(join).not.toHaveBeenCalled();
    present.push(home);
    await vi.waitFor(() => expect(running.announcing).toBe(true), { timeout: 5_000 });
    expect(discoveryState(true, running)).toBe('on');
    expect(join.mock.calls[0]).toEqual([mdnsGroup, home.address]);
    expect(note.mock.calls.at(-1)).toEqual([
      'Network discovery is on: walls can find this server by themselves.',
    ]);
    await vi.waitFor(() => expect(events).toContain(`via ${home.address}`), { timeout: 5_000 });
    present.length = 0;
    await vi.waitFor(() => expect(running.announcing).toBe(false), { timeout: 5_000 });
    expect(note).toHaveBeenCalledTimes(2);
  });

  it('announces again only on a network it had to join again', async () => {
    const { events, join } = fakeMulticast();
    let member = false;
    join.mockImplementation(() => {
      if (member) throw Object.assign(new Error('already a member'), { code: 'EADDRINUSE' });
      member = true;
    });
    const running = advertiser({ multicast: true, interfaces: () => [home], recheckMs: 20 });
    await running.start();
    await vi.waitFor(() => expect(join.mock.calls.length).toBeGreaterThanOrEqual(4), { timeout: 5_000 });
    await vi.waitFor(() => expect(events.filter((event) => event.startsWith('send'))).toHaveLength(2), {
      timeout: 5000,
    });
    expect(running.announcing).toBe(true);
    member = false;
    await vi.waitFor(() => expect(events.filter((event) => event.startsWith('send'))).toHaveLength(3), {
      timeout: 5000,
    });
  });

  it('counts a network that came back with its membership kept as joined, and announces on it', async () => {
    const { events, join } = fakeMulticast();
    let member = false;
    join.mockImplementation(() => {
      if (member) throw Object.assign(new Error('already a member'), { code: 'EADDRINUSE' });
      member = true;
    });
    const present: MdnsInterface[] = [home];
    const running = advertiser({ multicast: true, interfaces: () => present, recheckMs: 20 });
    await running.start();
    await vi.waitFor(() => expect(events.filter((event) => event.startsWith('send'))).toHaveLength(2), {
      timeout: 5000,
    });
    present.length = 0;
    await vi.waitFor(() => expect(running.announcing).toBe(false), { timeout: 5_000 });
    present.push(home);
    await vi.waitFor(() => expect(running.announcing).toBe(true), { timeout: 5_000 });
    await vi.waitFor(() => expect(events.filter((event) => event.startsWith('send'))).toHaveLength(3), {
      timeout: 5000,
    });
  });

  it('multicasts to port 5353 queriers on their subnet and ignores public sources', async () => {
    const { events, join } = fakeMulticast();
    const running = advertiser({ multicast: true, interfaces: () => [lab, home] });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    await vi.waitFor(() => expect(events).toHaveLength(burst(120).length), { timeout: 5_000 });
    events.length = 0;
    const query = encodeQuery(serviceName, typePtr);
    socket.emit('message', query, { address: '8.8.8.8', port: 40_000 });
    socket.emit('message', query, { address: '8.8.8.8', port: mdnsPort });
    socket.emit('message', query, { address: '192.168.1.50', port: mdnsPort });
    await vi.waitFor(() => expect(events).toContain('sent'), { timeout: 5_000 });
    expect(events).toEqual([`via ${home.address}`, `send ${mdnsGroup}:${mdnsPort} ttl 120`, 'sent']);
  });

  it('sends nothing to the group for a querier whose subnet none of its interfaces is on', async () => {
    const { events, join } = fakeMulticast();
    const running = advertiser({ multicast: true, interfaces: () => [lab, home] });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    await vi.waitFor(() => expect(events).toHaveLength(burst(120).length), { timeout: 5_000 });
    events.length = 0;
    const query = encodeQuery(serviceName, typePtr);
    socket.emit('message', query, { address: '172.16.0.4', port: mdnsPort });
    socket.emit('message', query, { address: '192.168.77.5', port: mdnsPort });
    socket.emit('message', query, { address: '172.16.0.4', port: 40_000 });
    socket.emit('message', query, { address: '10.1.200.4', port: mdnsPort });
    await vi.waitFor(() => expect(events).toContain('sent'), { timeout: 5_000 });
    await new Promise((done) => setTimeout(done, 20));
    expect(events).toEqual([`via ${lab.address}`, `send ${mdnsGroup}:${mdnsPort} ttl 120`, 'sent']);
  });

  it('sends nothing to the group while no interface is left', async () => {
    const { events, join } = fakeMulticast();
    const present: MdnsInterface[] = [home];
    const running = advertiser({ multicast: true, interfaces: () => present });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    await vi.waitFor(() => expect(events).toContain('sent'), { timeout: 5_000 });
    events.length = 0;
    const query = encodeQuery(serviceName, typePtr);
    present.length = 0;
    socket.emit('message', query, { address: '192.168.1.50', port: mdnsPort });
    socket.emit('message', query, { address: '192.168.1.50', port: 40_000 });
    await new Promise((done) => setTimeout(done, 20));
    expect(events).toEqual([]);
    present.push(home);
    socket.emit('message', query, { address: '192.168.1.50', port: mdnsPort });
    await vi.waitFor(() => expect(events).toContain('sent'), { timeout: 5_000 });
    expect(events).toEqual([`via ${home.address}`, `send ${mdnsGroup}:${mdnsPort} ttl 120`, 'sent']);
  });

  it.each<[string, readonly MdnsInterface[]]>([
    [
      'broad before narrow',
      [
        { address: '10.1.2.3', netmask: '255.0.0.0' },
        { address: '10.20.30.1', netmask: '255.255.255.0' },
      ],
    ],
    [
      'narrow before broad',
      [
        { address: '10.20.30.1', netmask: '255.255.255.0' },
        { address: '10.1.2.3', netmask: '255.0.0.0' },
      ],
    ],
  ])('selects the longest matching subnet for multicast replies (%s)', async (_order, list) => {
    const { events, join } = fakeMulticast();
    const running = advertiser({ multicast: true, interfaces: () => list });
    await running.start();
    const socket = join.mock.contexts.at(-1) as Socket;
    expect(socket.address().port).toBe(running.port);
    await vi.waitFor(() => expect(events).toHaveLength(burst(120).length), { timeout: 5_000 });
    events.length = 0;
    const query = encodeQuery(serviceName, typePtr);
    socket.emit('message', query, { address: '10.20.30.42', port: mdnsPort });
    await vi.waitFor(() => expect(events).toContain('sent'), { timeout: 5_000 });
    expect(events).toEqual(['via 10.20.30.1', `send ${mdnsGroup}:${mdnsPort} ttl 120`, 'sent']);
  });

  it('notes once and closes on a socket error, then opens again by itself and says so', async () => {
    const { join } = fakeMulticast();
    const note = vi.fn();
    const running = advertiser({ multicast: true, note, recheckMs: 20 });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    const failure = Object.assign(new Error('boom'), { code: 'ENETDOWN' });
    socket.emit('error', failure);
    socket.emit('error', failure);
    expect(note.mock.calls).toEqual([
      ['Network discovery stopped working (ENETDOWN). It tries again by itself.'],
    ]);
    expect(running.port).toBeUndefined();
    expect(discoveryState(true, running)).toBe('off');
    await vi.waitFor(() => expect(running.port).toBeDefined(), { timeout: 5_000 });
    expect(note.mock.calls.at(-1)).toEqual(['Network discovery is working again.']);
    expect(join.mock.contexts.at(-1)).not.toBe(socket);
    expect(running.announcing).toBe(true);
    expect(discoveryState(true, running)).toBe('on');
  });

  it('keeps trying quietly while the socket cannot be opened again', async () => {
    const { join } = fakeMulticast();
    const note = vi.fn();
    const running = advertiser({ multicast: true, note, recheckMs: 10 });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    let refusals = 3;
    const bind = vi.spyOn(Socket.prototype, 'bind').mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      if (refusals === 0) {
        bind.mockRestore();
        const real = Reflect.get(Socket.prototype, 'bind') as (...given: unknown[]) => Socket;
        return Reflect.apply(real, this, args);
      }
      refusals -= 1;
      setImmediate(() => this.emit('error', Object.assign(new Error('down'), { code: 'EADDRNOTAVAIL' })));
      return this;
    });
    socket.emit('error', Object.assign(new Error('boom'), { code: 'ENETDOWN' }));
    await vi.waitFor(() => expect(running.port).toBeDefined(), { timeout: 5_000 });
    expect(refusals).toBe(0);
    expect(note.mock.calls.map(([text]) => text as string)).toEqual([
      'Network discovery stopped working (ENETDOWN). It tries again by itself.',
      'Network discovery is working again.',
    ]);
  });

  it('does not open again after it was stopped', async () => {
    const { join } = fakeMulticast();
    const note = vi.fn();
    const running = advertiser({ multicast: true, note, recheckMs: 10 });
    await running.start();
    const socket = join.mock.contexts[0] as Socket;
    socket.emit('error', Object.assign(new Error('boom'), { code: 'ENETDOWN' }));
    await running.stop();
    await new Promise((done) => setTimeout(done, 60));
    expect(running.port).toBeUndefined();
    expect(join.mock.contexts).toHaveLength(1);
    expect(note).toHaveBeenCalledTimes(1);
  });

  it('opens at once when it is started again after a socket error', async () => {
    const { join } = fakeMulticast();
    const running = advertiser({ multicast: true, recheckMs: 60_000 });
    await running.start();
    (join.mock.contexts[0] as Socket).emit('error', Object.assign(new Error('boom'), { code: 'ENETDOWN' }));
    expect(running.port).toBeUndefined();
    expect(await running.start()).toBe(true);
    expect(running.port).toBeDefined();
  });
});
