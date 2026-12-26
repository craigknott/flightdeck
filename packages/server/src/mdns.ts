import { createHash } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isPrivateIp } from './hosts.ts';

export const mdnsGroup = '224.0.0.251';
export const mdnsPort = 5353;
export const flightdeckServiceType = '_flightdeck._tcp';

const typeA = 1;
const typePtr = 12;
const typeTxt = 16;
const typeSrv = 33;
const typeAny = 255;
const classIn = 1;
const classAny = 255;
const topBit = 0x8000;
const responseFlags = 0x8400;
const refusedQueryFlags = 0xf80f;

const headerBytes = 12;
const recordFixedBytes = 10;
const maxPacketBytes = 1500;
const maxQuestions = 8;
const maxJumps = 16;
const maxLabelBytes = 63;
const maxNameBytes = 255;
const maxTextBytes = 255;

const legacyTtl = 10;
const multicastTtl = 120;
const repliesPerSecond = 20;
const repeatDelayMs = 1000;
const recheckDelayMs = 15_000;

const serviceLabels = [...flightdeckServiceType.split('.'), 'local'];
const enumerationLabels = ['_services', '_dns-sd', '_udp', 'local'];

const homeRanges = new BlockList();
homeRanges.addSubnet('10.0.0.0', 8);
homeRanges.addSubnet('172.16.0.0', 12);
homeRanges.addSubnet('192.168.0.0', 16);
homeRanges.addSubnet('169.254.0.0', 16);

export interface MdnsService {
  readonly instance: string;
  readonly host: string;
  readonly port: number;
  readonly txt: Readonly<Record<string, string>>;
}

export interface MdnsInterface {
  readonly address: string;
  readonly netmask: string;
}

export interface MdnsQuestion {
  readonly name: string;
  readonly type: number;
  readonly unicast: boolean;
  readonly klass: number;
}

export interface MdnsQuery {
  readonly id: number;
  readonly questions: readonly MdnsQuestion[];
}

export interface MdnsReplyOptions {
  readonly legacy: boolean;
  readonly from: string;
}

export interface MdnsAdvertiserOptions {
  readonly service: MdnsService;
  readonly interfaces?: () => readonly MdnsInterface[];
  readonly port?: number;
  readonly bind?: string;
  readonly multicast?: boolean;
  readonly recheckMs?: number;
  readonly note?: (message: string) => void;
}

interface DnsRecord {
  readonly labels: readonly string[];
  readonly type: number;
  readonly unique: boolean;
  readonly rdata: Buffer;
}

type RecordKind = 'ptr' | 'enumeration' | 'srv' | 'txt' | 'a';

interface Wanted {
  readonly answers: readonly RecordKind[];
  readonly additionals: readonly RecordKind[];
}

interface Message {
  readonly id: number;
  readonly questions: readonly MdnsQuestion[];
  readonly answers: readonly DnsRecord[];
  readonly additionals: readonly DnsRecord[];
  readonly ttl: number;
  readonly flush: boolean;
}

const joinLabels = (labels: readonly string[]) =>
  labels.map((label) => label.replace(/[\\.]/g, '\\$&')).join('.');

const splitName = (name: string) =>
  (name.match(/(?:\\.|[^\\.])+/g) ?? []).map((label) => label.replace(/\\(.)/g, '$1'));

const foldCase = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function words(...values: readonly number[]): Buffer {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => out.writeUInt16BE(value, index * 2));
  return out;
}

function encodeName(labels: readonly string[]): Buffer {
  const parts = labels.flatMap((label) => {
    const bytes = Buffer.from(label, 'utf8');
    if (bytes.length === 0 || bytes.length > maxLabelBytes) {
      throw new RangeError('a DNS label must be 1 to 63 bytes');
    }
    return [Buffer.from([bytes.length]), bytes];
  });
  return Buffer.concat([...parts, Buffer.alloc(1)]);
}

function readName(packet: Buffer, start: number): { labels: string[]; end: number } | undefined {
  const labels: string[] = [];
  let offset = start;
  let end: number | undefined;
  let jumps = 0;
  let length = 1;
  for (;;) {
    const size = packet[offset];
    if (size === undefined) return undefined;
    if (size === 0) return { labels, end: end ?? offset + 1 };
    if ((size & 0xc0) === 0xc0) {
      const low = packet[offset + 1];
      if (low === undefined) return undefined;
      const target = ((size & 0x3f) << 8) | low;
      jumps += 1;
      if (target < headerBytes || target >= offset || jumps > maxJumps) return undefined;
      end ??= offset + 2;
      offset = target;
      continue;
    }
    if (size > maxLabelBytes || offset + 1 + size > packet.length) return undefined;
    length += size + 1;
    if (length > maxNameBytes) return undefined;
    const bytes = packet.subarray(offset + 1, offset + 1 + size);
    const label = bytes.toString('utf8');
    if (!Buffer.from(label, 'utf8').equals(bytes)) return undefined;
    labels.push(label);
    offset += 1 + size;
  }
}

function skipRecord(packet: Buffer, offset: number): number | undefined {
  const owner = readName(packet, offset);
  if (!owner || owner.end + recordFixedBytes > packet.length) return undefined;
  const end = owner.end + recordFixedBytes + packet.readUInt16BE(owner.end + 8);
  return end > packet.length ? undefined : end;
}

export function parseQuery(packet: Uint8Array): MdnsQuery | undefined {
  if (packet.byteLength < headerBytes || packet.byteLength > maxPacketBytes) return undefined;
  const data = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
  if ((data.readUInt16BE(2) & refusedQueryFlags) !== 0) return undefined;
  const count = data.readUInt16BE(4);
  if (count === 0 || count > maxQuestions) return undefined;
  const questions: MdnsQuestion[] = [];
  let offset = headerBytes;
  for (let index = 0; index < count; index += 1) {
    const name = readName(data, offset);
    if (!name || name.end + 4 > data.length) return undefined;
    const klass = data.readUInt16BE(name.end + 2);
    questions.push({
      name: joinLabels(name.labels),
      type: data.readUInt16BE(name.end),
      unicast: (klass & topBit) !== 0,
      klass: klass & ~topBit,
    });
    offset = name.end + 4;
  }
  const records = data.readUInt16BE(6) + data.readUInt16BE(8) + data.readUInt16BE(10);
  for (let index = 0; index < records; index += 1) {
    const next = skipRecord(data, offset);
    if (next === undefined) return undefined;
    offset = next;
  }
  return { id: data.readUInt16BE(0), questions };
}

function encodeQuestion({ name, type, unicast, klass }: MdnsQuestion): Buffer {
  return Buffer.concat([encodeName(splitName(name)), words(type, unicast ? klass | topBit : klass)]);
}

export function encodeQuery(name: string, type: number, id = 0): Buffer {
  return Buffer.concat([
    words(id, 0, 1, 0, 0, 0),
    encodeQuestion({ name, type, unicast: false, klass: classIn }),
  ]);
}

function encodeRecord(record: DnsRecord, ttl: number, flush: boolean): Buffer {
  const fixed = Buffer.alloc(recordFixedBytes);
  fixed.writeUInt16BE(record.type, 0);
  fixed.writeUInt16BE(flush && record.unique ? classIn | topBit : classIn, 2);
  fixed.writeUInt32BE(ttl, 4);
  fixed.writeUInt16BE(record.rdata.length, 8);
  return Buffer.concat([encodeName(record.labels), fixed, record.rdata]);
}

function encodeMessage({ id, questions, answers, additionals, ttl, flush }: Message): Buffer {
  return Buffer.concat([
    words(id, responseFlags, questions.length, answers.length, 0, additionals.length),
    ...questions.map(encodeQuestion),
    ...[...answers, ...additionals].map((record) => encodeRecord(record, ttl, flush)),
  ]);
}

function encodeText(txt: Readonly<Record<string, string>>): Buffer {
  const strings = Object.entries(txt)
    .map(([key, value]) => Buffer.from(`${key}=${value}`, 'utf8'))
    .filter((bytes) => bytes.length <= maxTextBytes);
  if (strings.length === 0) return Buffer.alloc(1);
  return Buffer.concat(strings.flatMap((bytes) => [Buffer.from([bytes.length]), bytes]));
}

const instanceLabels = (service: MdnsService) => [service.instance, ...serviceLabels];
const hostLabels = (service: MdnsService) => [service.host, 'local'];

function recordsFor(service: MdnsService, address: string | undefined) {
  const instance = instanceLabels(service);
  const host = hostLabels(service);
  const records: Partial<Record<RecordKind, DnsRecord>> = {
    ptr: { labels: serviceLabels, type: typePtr, unique: false, rdata: encodeName(instance) },
    enumeration: {
      labels: enumerationLabels,
      type: typePtr,
      unique: false,
      rdata: encodeName(serviceLabels),
    },
    srv: {
      labels: instance,
      type: typeSrv,
      unique: true,
      rdata: Buffer.concat([words(0, 0, service.port), encodeName(host)]),
    },
    txt: { labels: instance, type: typeTxt, unique: true, rdata: encodeText(service.txt) },
  };
  if (address !== undefined && isIP(address) === 4) {
    records.a = {
      labels: host,
      type: typeA,
      unique: true,
      rdata: Buffer.from(address.split('.').map(Number)),
    };
  }
  return records;
}

function wantedFor(question: MdnsQuestion, service: MdnsService): Wanted {
  const none: Wanted = { answers: [], additionals: [] };
  if (question.klass !== classIn && question.klass !== classAny) return none;
  const name = foldCase(question.name);
  const names = (labels: readonly string[]) => name === foldCase(joinLabels(labels));
  const asks = (type: number) => question.type === type || question.type === typeAny;
  if (names(serviceLabels) && asks(typePtr)) return { answers: ['ptr'], additionals: ['srv', 'txt', 'a'] };
  if (names(enumerationLabels) && asks(typePtr)) return { answers: ['enumeration'], additionals: [] };
  if (names(instanceLabels(service))) {
    const answers: RecordKind[] = [];
    if (asks(typeSrv)) answers.push('srv');
    if (asks(typeTxt)) answers.push('txt');
    return answers.length > 0 ? { answers, additionals: ['a'] } : none;
  }
  if (names(hostLabels(service)) && asks(typeA)) return { answers: ['a'], additionals: [] };
  return none;
}

function ipv4Number(address: string): number | undefined {
  if (isIP(address) !== 4) return undefined;
  return address.split('.').reduce((total, part) => total * 256 + Number(part), 0);
}

function maskPrefixLength(mask: number): number | undefined {
  const unsigned = mask >>> 0;
  const inverted = ~unsigned >>> 0;
  if (inverted !== 0xffffffff && (inverted & (inverted + 1)) !== 0) return undefined;
  return inverted === 0 ? 32 : Math.clz32(inverted);
}

function interfaceOnLink(interfaces: readonly MdnsInterface[], from: string): MdnsInterface | undefined {
  const source = ipv4Number(from);
  if (source === undefined) return undefined;
  let best: MdnsInterface | undefined;
  let bestPrefix = -1;
  let bestExact = false;
  let bestOwn = 0;
  for (const candidate of interfaces) {
    const own = ipv4Number(candidate.address);
    const mask = ipv4Number(candidate.netmask);
    if (own === undefined || mask === undefined) continue;
    const prefix = maskPrefixLength(mask);
    if (prefix === undefined || (source & mask) >>> 0 !== (own & mask) >>> 0) continue;
    const exact = own === source;
    if (
      prefix > bestPrefix ||
      (prefix === bestPrefix && exact && !bestExact) ||
      (prefix === bestPrefix && exact === bestExact && own < bestOwn)
    ) {
      best = candidate;
      bestPrefix = prefix;
      bestExact = exact;
      bestOwn = own;
    }
  }
  return best;
}

export function buildReply(
  query: MdnsQuery,
  service: MdnsService,
  interfaces: readonly MdnsInterface[],
  { legacy, from }: MdnsReplyOptions,
): Buffer | undefined {
  const wanted = query.questions.map((question) => wantedFor(question, service));
  const answerKinds = new Set(wanted.flatMap((entry) => entry.answers));
  if (answerKinds.size === 0) return undefined;
  const additionalKinds = new Set(
    wanted.flatMap((entry) => entry.additionals).filter((kind) => !answerKinds.has(kind)),
  );
  const via = interfaceOnLink(interfaces, from);
  if (!via) return undefined;
  const records = recordsFor(service, via.address);
  const pick = (kinds: ReadonlySet<RecordKind>) => [...kinds].flatMap((kind) => records[kind] ?? []);
  const answers = pick(answerKinds);
  if (answers.length === 0) return undefined;
  return encodeMessage({
    id: legacy ? query.id : 0,
    questions: legacy ? query.questions : [],
    answers,
    additionals: pick(additionalKinds),
    ttl: legacy ? legacyTtl : multicastTtl,
    flush: !legacy,
  });
}

export function buildAnnouncement(service: MdnsService, address: string | undefined, ttl: number): Buffer {
  const { ptr, srv, txt, a } = recordsFor(service, address);
  return encodeMessage({
    id: 0,
    questions: [],
    answers: [ptr, srv, txt, a].filter((record) => record !== undefined),
    additionals: [],
    ttl,
    flush: true,
  });
}

export function privateInterfaces(): MdnsInterface[] {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && homeRanges.check(entry.address))
    .map(({ address, netmask }) => ({ address, netmask }));
}

export function interfacesFor(wallHost: string, all: readonly MdnsInterface[]): MdnsInterface[] {
  if (wallHost === '0.0.0.0' || wallHost === '::') return [...all];
  return all.filter(({ address }) => address === wallHost);
}

export function discoveryState(
  started: boolean,
  advertiser: Pick<MdnsAdvertiser, 'port' | 'announcing'> | undefined,
): 'off' | 'waiting' | 'on' {
  if (!started || advertiser?.port === undefined) return 'off';
  return advertiser.announcing ? 'on' : 'waiting';
}

export function mdnsHostLabel(seed: string): string {
  return `flightdeck-${createHash('sha256').update(seed).digest('hex').slice(0, 6)}`;
}

function errorCode(cause: unknown): string {
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') return cause.code;
  return 'unknown error';
}

function bindSocket(socket: Socket, port: number, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, address, () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });
}

function closeSocket(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    socket.close(() => resolve());
  });
}

export class MdnsAdvertiser {
  readonly #options: MdnsAdvertiserOptions;
  readonly #repliedAt: number[] = [];
  #socket: Socket | undefined;
  #starting: Promise<boolean> | undefined;
  #stopping: Promise<void> | undefined;
  #repeat: NodeJS.Timeout | undefined;
  #recheck: NodeJS.Timeout | undefined;
  #retry: NodeJS.Timeout | undefined;
  #stopped = false;
  #joined = new Set<string>();
  #waiting = false;
  #announced: readonly MdnsInterface[] = [];
  #outbox: Promise<void> = Promise.resolve();

  constructor(options: MdnsAdvertiserOptions) {
    this.#options = options;
  }

  get port(): number | undefined {
    return this.#socket?.address().port;
  }

  get announcing(): boolean {
    return this.#socket !== undefined && this.#announced.length > 0;
  }

  start(): Promise<boolean> {
    this.#stopped = false;
    clearTimeout(this.#retry);
    this.#starting ??= this.#open(false);
    return this.#starting;
  }

  stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#stopping ??= this.#shutDown().finally(() => {
      this.#starting = undefined;
      this.#stopping = undefined;
    });
    return this.#stopping;
  }

  #reopenLater(): void {
    if (this.#stopped) return;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => {
      if (this.#stopped || this.#socket || this.#starting) return;
      this.#starting = this.#open(true);
    }, this.#options.recheckMs ?? recheckDelayMs);
    this.#retry.unref();
  }

  async #open(again: boolean): Promise<boolean> {
    const { service, port = mdnsPort, bind = '0.0.0.0', multicast = true } = this.#options;
    let socket: Socket | undefined;
    try {
      buildAnnouncement(service, undefined, 0);
      socket = createSocket({ type: 'udp4', reuseAddr: true });
      await bindSocket(socket, port, bind);
      if (this.#stopped && again) {
        await closeSocket(socket);
        this.#starting = undefined;
        return false;
      }
      this.#listen(socket);
      if (multicast) this.#join(socket);
      if (again) this.#note('Network discovery is working again.');
      return true;
    } catch (cause) {
      this.#socket = undefined;
      if (socket) await closeSocket(socket);
      if (again) {
        this.#starting = undefined;
        this.#reopenLater();
      } else this.#note(`Network discovery could not start (${errorCode(cause)}).`);
      return false;
    }
  }

  #listen(socket: Socket): void {
    this.#socket = socket;
    socket.on('error', (cause) => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      clearTimeout(this.#repeat);
      clearInterval(this.#recheck);
      this.#announced = [];
      this.#joined.clear();
      this.#starting = undefined;
      socket.close();
      this.#note(`Network discovery stopped working (${errorCode(cause)}). It tries again by itself.`);
      this.#reopenLater();
    });
    socket.on('message', (message, from) => this.#receive(socket, message, from));
  }

  #join(socket: Socket): void {
    socket.setMulticastTTL(255);
    socket.setMulticastLoopback(true);
    this.#reconcile(socket);
    this.#waiting = this.#announced.length === 0;
    if (this.#waiting) {
      this.#note('Network discovery is waiting: it could not join the multicast group on any network yet.');
    }
    this.#repeat = setTimeout(() => this.#announce(multicastTtl), repeatDelayMs);
    this.#repeat.unref();
    this.#recheck = setInterval(() => this.#reconcile(socket), this.#options.recheckMs ?? recheckDelayMs);
    this.#recheck.unref();
  }

  #reconcile(socket: Socket): void {
    if (this.#socket !== socket) return;
    const interfaces = this.#interfaces();
    const present = new Set(interfaces.map(({ address }) => address));
    for (const address of this.#joined) if (!present.has(address)) this.#joined.delete(address);
    const fresh: string[] = [];
    for (const { address } of interfaces) {
      const known = this.#joined.has(address);
      try {
        socket.addMembership(mdnsGroup, address);
      } catch (cause) {
        if (errorCode(cause) !== 'EADDRINUSE') continue;
        this.#joined.add(address);
        if (!known) fresh.push(address);
        continue;
      }
      this.#joined.add(address);
      fresh.push(address);
    }
    this.#announced = interfaces.filter(({ address }) => this.#joined.has(address));
    for (const address of fresh) {
      this.#multicast(buildAnnouncement(this.#options.service, address, multicastTtl), address);
    }
    if (this.#waiting && this.#announced.length > 0) {
      this.#waiting = false;
      this.#note('Network discovery is on: walls can find this server by themselves.');
    }
  }

  #announce(ttl: number): void {
    for (const { address } of this.#announced) {
      this.#multicast(buildAnnouncement(this.#options.service, address, ttl), address);
    }
  }

  #multicast(packet: Buffer, via: string): void {
    this.#outbox = this.#outbox.then(
      () =>
        new Promise<void>((resolve) => {
          const socket = this.#socket;
          if (!socket) {
            resolve();
            return;
          }
          const done = () => {
            socket.removeListener('close', done);
            resolve();
          };
          socket.once('close', done);
          try {
            socket.setMulticastInterface(via);
            socket.send(packet, mdnsPort, mdnsGroup, done);
          } catch {
            done();
          }
        }),
    );
  }

  #receive(socket: Socket, message: Buffer, from: RemoteInfo): void {
    if (this.#stopping || !isPrivateIp(from.address)) return;
    const query = parseQuery(message);
    if (!query) return;
    const interfaces = this.#interfaces();
    const legacy = from.port !== mdnsPort;
    const via = interfaceOnLink(interfaces, from.address);
    if (!via) return;
    const reply = buildReply(query, this.#options.service, [via], { legacy, from: from.address });
    if (!reply || !this.#allowReply()) return;
    if (!legacy) {
      this.#multicast(reply, via.address);
      return;
    }
    try {
      socket.send(reply, from.port, from.address, () => undefined);
    } catch {
      return;
    }
  }

  #allowReply(): boolean {
    const now = performance.now();
    while (now - (this.#repliedAt[0] ?? now) >= 1000) this.#repliedAt.shift();
    if (this.#repliedAt.length >= repliesPerSecond) return false;
    this.#repliedAt.push(now);
    return true;
  }

  #interfaces(): readonly MdnsInterface[] {
    try {
      return (this.#options.interfaces ?? privateInterfaces)();
    } catch {
      return [];
    }
  }

  #note(message: string): void {
    this.#options.note?.(message);
  }

  async #shutDown(): Promise<void> {
    await this.#starting;
    clearTimeout(this.#repeat);
    clearInterval(this.#recheck);
    if (!this.#socket) return;
    this.#announce(0);
    await this.#outbox;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#announced = [];
    this.#joined.clear();
    if (socket) await closeSocket(socket);
  }
}
