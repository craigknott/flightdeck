import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Canvas, header, toRgb565 } from '@flightdeck/sdk';
import type { Access } from './access.ts';
import { PictureLink, type Pipe } from './link.ts';
import { type FirmwareOffer, lightMessage, offerMessage, timeMessage } from './wire.ts';

export interface WallHello {
  readonly id: string;
  readonly address: string;
  readonly version: string;
  readonly signal: number | null;
  readonly heap: number | null;
  readonly starts: string;
}

export interface WallReport {
  readonly signal: number | null;
  readonly heap: number | null;
  readonly lowestHeap: number | null;
}

export interface WallInfo {
  readonly id: string;
  readonly name: string | null;
  readonly approved: boolean;
  readonly moved: boolean;
  readonly number: string | null;
  readonly connected: boolean;
  readonly seen: number;
  readonly address: string | null;
  readonly version: string | null;
  readonly signal: number | null;
  readonly heap: number | null;
  readonly lowestHeap: number | null;
  readonly starts: string | null;
  readonly update: string | null;
  readonly pictures: number;
  readonly bytes: number;
}

interface Known {
  hello: WallHello;
  report: WallReport | undefined;
  link: PictureLink | undefined;
  approved: boolean;
  seen: number;
  offered: FirmwareOffer | undefined;
}

export interface Light {
  readonly on: boolean;
  readonly brightness: number;
  readonly alert: boolean;
}

export interface HubOptions {
  readonly access: Access;
  readonly timezone: () => string;
  readonly firmware?: () => FirmwareOffer | undefined;
  readonly now?: () => number;
  readonly note?: (message: string) => void;
}

const timeGap = 5000;
const pairingLight = 40;
const alertLight = 40;
const mostStrangers = 8;
const strangerLife = 15 * 60_000;
const fetchWindow = 10 * 60_000;

export class WallHub extends EventEmitter<{ changed: [] }> {
  private readonly options: HubOptions;
  private readonly now: () => number;
  private readonly known = new Map<string, Known>();
  private readonly numbers = new Map<string, string>();
  private picture: Uint8Array | undefined;
  private light: Light = { on: true, brightness: 70, alert: false };
  private ticker: NodeJS.Timeout | undefined;
  private timeAt = 0;

  constructor(options: HubOptions) {
    super();
    this.options = options;
    this.now = options.now ?? Date.now;
    options.access.on('revoked', ({ kind, id }) => {
      if (kind !== 'wall') return;
      this.known.get(id)?.link?.close();
      this.known.delete(id);
      this.emit('changed');
    });
    options.access.on('changed', () => this.refresh());
  }

  start(): void {
    this.ticker = setInterval(() => this.tick(), 1000);
    this.ticker.unref();
  }

  stop(): void {
    clearInterval(this.ticker);
    for (const { link } of this.known.values()) link?.close();
  }

  connect(hello: WallHello, pipe: Pipe): PictureLink | undefined {
    const { access, note } = this.options;
    const approved = access.trustsWall(hello.id, hello.address);
    const before = this.known.get(hello.id);
    if (!approved && ((before?.link && before.approved) || !this.admits(hello.id))) return undefined;
    before?.link?.close();
    const link = new PictureLink(pipe);
    const known: Known = {
      hello,
      report: undefined,
      link,
      approved,
      seen: this.now(),
      offered: undefined,
    };
    this.known.set(hello.id, known);
    if (!before?.link) {
      note?.(this.welcomeOf(hello.id, approved));
    }
    this.greet(known);
    this.emit('changed');
    return link;
  }

  gone(id: string, link: PictureLink): void {
    link.end();
    const known = this.known.get(id);
    if (known?.link !== link) return;
    known.link = undefined;
    known.seen = this.now();
    this.emit('changed');
  }

  report(id: string, report: WallReport): void {
    const known = this.known.get(id);
    if (!known) return;
    known.report = report;
    known.seen = this.now();
    this.emit('changed');
  }

  show(picture: Uint8Array): void {
    this.picture = picture;
    for (const { link, approved } of this.known.values()) if (approved) link?.show(picture);
  }

  setLight(light: Light): void {
    const before = this.percent;
    this.light = light;
    if (this.percent === before) return;
    for (const { link, approved } of this.known.values()) {
      if (approved) link?.tell('light', lightMessage(this.percent));
    }
  }

  expectedFirmware(address: string): FirmwareOffer | undefined {
    const now = this.now();
    for (const { hello, seen, link, approved, offered } of this.known.values()) {
      if (!approved || hello.address !== address || !offered) continue;
      if (link === undefined && now - seen >= fetchWindow) continue;
      if (this.options.access.wall(hello.id)?.update !== offered.version) continue;
      if (hello.version === offered.version) continue;
      return offered;
    }
    return undefined;
  }

  mayFetchFirmware(address: string): boolean {
    return this.expectedFirmware(address) !== undefined;
  }

  list(): WallInfo[] {
    const { access } = this.options;
    const approved = access.walls.map(({ id }) => id);
    const strangers = [...this.known.keys()].filter((id) => !approved.includes(id));
    return [...approved, ...strangers].map((id) => {
      const wall = access.wall(id);
      const known = this.known.get(id);
      const news = known?.report ?? known?.hello;
      const isTrusted = known ? known.approved : wall !== undefined;
      return {
        id,
        name: wall?.name ?? null,
        approved: isTrusted,
        moved: wall !== undefined && !isTrusted,
        number: isTrusted ? null : this.numberOf(id),
        connected: known?.link !== undefined,
        seen: known?.seen ?? wall?.approved ?? 0,
        address: known?.hello.address ?? null,
        version: known?.hello.version ?? null,
        signal: news?.signal ?? null,
        heap: news?.heap ?? null,
        lowestHeap: known?.report?.lowestHeap ?? null,
        starts: known?.hello.starts ?? null,
        update: wall?.update ?? null,
        pictures: known?.link?.pictures ?? 0,
        bytes: known?.link?.bytes ?? 0,
      };
    });
  }

  private get percent(): number {
    const { on, brightness, alert } = this.light;
    if (on) return brightness;
    return alert ? Math.max(brightness, alertLight) : 0;
  }

  private tick(): void {
    const now = this.now();
    const time = now - this.timeAt >= timeGap || now < this.timeAt;
    if (time) this.timeAt = now;
    for (const [id, { link, approved, seen }] of this.known) {
      if (time) link?.tell('time', timeMessage(now, this.options.timezone()));
      link?.check();
      if (!link && !approved && now - seen > strangerLife) {
        this.known.delete(id);
        this.numbers.delete(id);
      }
    }
  }

  private refresh(): void {
    for (const known of this.known.values()) {
      const { hello, approved, link } = known;
      const trusted = this.options.access.trustsWall(hello.id, hello.address);
      if (trusted && approved) this.offer(known);
      else if (trusted) {
        known.approved = true;
        this.greet(known);
      } else if (approved) link?.close();
    }
    this.emit('changed');
  }

  private greet(known: Known): void {
    const { link, hello, approved } = known;
    if (!link) return;
    link.tell('time', timeMessage(this.now(), this.options.timezone()));
    link.tell('light', lightMessage(approved ? this.percent : pairingLight));
    if (!approved) link.show(pairingPicture(this.numberOf(hello.id)));
    else if (this.picture) link.show(this.picture);
    if (approved) this.offer(known);
  }

  private offer(known: Known): void {
    if (!known.link) return;
    const offer = this.offerFor(known.hello);
    known.offered = offer;
    if (offer) known.link.tell('offer', offerMessage(offer));
  }

  private offerFor({ id, version }: WallHello): FirmwareOffer | undefined {
    const wanted = this.options.access.wall(id)?.update;
    const offer = this.options.firmware?.();
    return offer && wanted === offer.version && version !== offer.version ? offer : undefined;
  }

  private admits(id: string): boolean {
    if (this.known.has(id)) return true;
    const strangers = [...this.known].filter(([, { approved }]) => !approved);
    if (strangers.length < mostStrangers) return true;
    const idle = strangers.find(([, { link }]) => !link);
    if (!idle) return false;
    this.known.delete(idle[0]);
    this.numbers.delete(idle[0]);
    return true;
  }

  private numberOf(id: string): string {
    const known = this.numbers.get(id);
    if (known !== undefined) return known;
    const fresh = String(randomInt(1_000_000)).padStart(6, '0');
    const number = `${fresh.slice(0, 3)} ${fresh.slice(3)}`;
    this.numbers.set(id, number);
    return number;
  }

  private welcomeOf(id: string, approved: boolean): string {
    const name = this.options.access.wall(id)?.name;
    if (approved) return `The wall "${name ?? id}" is connected.`;
    if (name === undefined) return 'A new wall wants to connect.';
    return `The wall "${name}" wants to connect from a new address.`;
  }
}

export function pairingPicture(number: string): Uint8Array {
  const canvas = new Canvas(128, 64);
  const top = header(canvas, { title: 'NEW WALL', icon: 'wifi', color: 'amber' });
  canvas.text(number, 64, top + 7, { font: '3xl', align: 'center' });
  canvas.text('Approve this number', 64, 45, { font: 'thin', color: 'soft', align: 'center' });
  canvas.text('in Flightdeck', 64, 55, { font: 'xs', color: 'soft', align: 'center' });
  return toRgb565(canvas.bitmap);
}
