import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Audience, Film, PlainPage, Turn, WallCard, Wears } from '@flightdeck/engine';
import { Canvas, header, toRgb565 } from '@flightdeck/sdk';
import type { Access, Wall, WallSaved } from './access.ts';
import { PictureLink, taggedPipe, type Pipe } from './link.ts';
import { NumberBook, spoken } from './numbers.ts';
import {
  Challenges,
  counterOf,
  isWallNonce,
  newWallKey,
  seal,
  type SessionKeys,
  sessionKeys,
  signedPart,
} from './wall-auth.ts';
import {
  cardMessage,
  type ClockStyle,
  dressMessage,
  filmMessage,
  type FirmwareOffer,
  keyMessage,
  lightMessage,
  offerMessage,
  offerText,
  pieceMessage,
  proofMessage,
  sealedMessage,
  styleMessage,
  timeMessage,
} from './wire.ts';

export const wallCaps = ['rle', 'state', 'btn', 'hmac', 'card', 'film', 'fade'] as const;
export type WallCap = (typeof wallCaps)[number];

export interface WallHello {
  readonly id: string;
  readonly address: string;
  readonly version: string;
  readonly signal: number | null;
  readonly heap: number | null;
  readonly starts: string;
  readonly caps?: readonly WallCap[];
  readonly keys?: SessionKeys;
  readonly films?: readonly string[];
}

export interface WallReport {
  readonly signal: number | null;
  readonly heap: number | null;
  readonly lowestHeap: number | null;
  readonly largestBlock?: number | null;
  readonly channel?: number | null;
  readonly rejoins?: number | null;
  readonly dropReason?: number | null;
  readonly uptime?: number | null;
  readonly films?: readonly string[] | undefined;
  readonly slowest?: number | null;
}

export interface WallInfo {
  readonly id: string;
  readonly name: string | null;
  readonly location: Wall['location'];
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
  readonly largestBlock: number | null;
  readonly channel: number | null;
  readonly rejoins: number | null;
  readonly dropReason: number | null;
  readonly uptime: number | null;
  readonly slowest: number | null;
  readonly theme: 'stored' | 'streamed' | null;
  readonly starts: string | null;
  readonly update: string | null;
  readonly pictures: number;
  readonly cards: number | null;
  readonly bytes: number;
  readonly caps: readonly WallCap[];
  readonly secured: boolean;
  readonly lostKey: boolean;
  readonly bound: boolean;
  readonly pairing: 'waiting' | 'stalled' | null;
}

export interface WallKeys {
  get(id: string): string | undefined;
  set(id: string, key: string | undefined): void;
  waiting?(id: string): string | undefined;
  hold?(id: string, key: string): void;
}

export type Pairing =
  | { readonly state: 'sent'; readonly id: string }
  | { readonly state: 'unknown' }
  | { readonly state: 'confirm'; readonly id: string; readonly name: string }
  | { readonly state: 'failed' };

export interface WaitingWalls {
  readonly total: number;
  readonly numbered: number;
}

interface Guest {
  readonly hello: WallHello;
  readonly link: PictureLink;
  readonly since: number;
  number: string | undefined;
  style: number | undefined;
}

interface Known {
  hello: WallHello;
  report: WallReport | undefined;
  link: PictureLink | undefined;
  approved: boolean;
  verified: boolean;
  seen: number;
  offered: FirmwareOffer | undefined;
  style: number | undefined;
  keyed: boolean;
  films: readonly string[];
}

interface Session {
  readonly key: Buffer;
  readonly version: string;
  counter: number;
  offered: FirmwareOffer | undefined;
  link: PictureLink | undefined;
  seen: number;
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
  readonly streamOnly?: boolean;
  readonly now?: () => number;
  readonly note?: (message: string) => void;
  readonly keys?: WallKeys;
  readonly style?: () => ClockStyle;
  readonly pairByNumber?: boolean;
  readonly numbers?: NumberBook;
}

export interface WallEntry {
  readonly signed: string;
  readonly keys: SessionKeys;
}

const timeGap = 5000;
const pairingLight = 40;
const alertLight = 40;
const mostStrangers = 8;
const strangerLife = 15 * 60_000;
const fetchWindow = 10 * 60_000;
const stallAfter = 2 * 60_000;
const noStyle: ClockStyle = { hour24: false, dayFirst: false };

export class WallHub extends EventEmitter<{ changed: []; button: [id: string, presses: 1 | 2] }> {
  private readonly options: HubOptions;
  private readonly now: () => number;
  private readonly known = new Map<string, Known>();
  private readonly sessions = new Map<string, Session>();
  private readonly numbers = new Map<string, string>();
  private readonly guests: Guest[] = [];
  private readonly book: NumberBook;
  private readonly keySent = new Map<string, number>();
  private readonly flushing = new Set<Promise<void>>();
  private readonly challenges: Challenges;
  private picture: Uint8Array | undefined;
  private turn: number | undefined;
  private page: PlainPage | undefined;
  private card: Uint8Array | undefined;
  private cardEnds = 0;
  private cardWears: Wears = 'none';
  private film: Film | undefined;
  private light: Light = { on: true, brightness: 70, alert: false };
  private ticker: NodeJS.Timeout | undefined;
  private timeAt = 0;
  private securing = false;
  private drawnForCards = false;
  private readonly time = (): Uint8Array => timeMessage(this.now(), this.options.timezone());

  constructor(options: HubOptions) {
    super();
    this.options = options;
    this.now = options.now ?? Date.now;
    this.challenges = new Challenges(this.now);
    this.book = options.numbers ?? new NumberBook({ now: this.now });
    if (options.pairByNumber === true && !(options.keys?.waiting && options.keys.hold)) {
      throw new Error('Pairing by number needs a place for waiting keys.');
    }
    options.access.on('revoked', (revoked) => {
      if (revoked.kind !== 'wall') return;
      const { id } = revoked;
      const link = this.known.get(id)?.link;
      if (revoked.saved && this.forget(id) && link) {
        const done = link.finish();
        this.flushing.add(done);
        void done.finally(() => this.flushing.delete(done));
      } else link?.close();
      this.sessions.delete(id);
      this.known.delete(id);
      this.keySent.delete(id);
      this.changed();
    });
    options.access.on('changed', () => {
      if (!this.securing) this.refresh();
    });
  }

  start(): void {
    this.ticker = setInterval(() => this.tick(), 1000);
    this.ticker.unref();
  }

  stop(): void {
    clearInterval(this.ticker);
    for (const { link } of this.known.values()) link?.close();
    for (const { link } of [...this.guests]) {
      link.close();
      this.leave(link);
    }
  }

  async flush(): Promise<void> {
    while (this.flushing.size > 0) {
      await Promise.allSettled([...this.flushing]);
    }
  }

  get pairsByNumber(): boolean {
    return this.options.pairByNumber === true;
  }

  get waiting(): WaitingWalls {
    const numbered = this.guests.filter(({ number }) => number !== undefined).length;
    return { total: this.guests.length, numbered };
  }

  challenge(id: string): string | undefined {
    if (this.keyOf(id) === undefined || !this.options.access.wall(id)) return undefined;
    return this.challenges.issue(id);
  }

  enter(id: string, target: string): WallEntry | undefined {
    const key = this.keyOf(id);
    if (key === undefined || !this.options.access.wall(id)) return undefined;
    const signed = signedPart(key, target);
    if (signed === undefined) return undefined;
    const params = new URLSearchParams(signed.slice(signed.indexOf('?') + 1));
    const [nonce, wallNonce] = [params.get('n') ?? '', params.get('wn') ?? ''];
    if (params.get('id') !== id || !isWallNonce(wallNonce) || !this.challenges.spend(id, nonce)) {
      return undefined;
    }
    return { signed, keys: sessionKeys(key, id, nonce, wallNonce) };
  }

  signedBy(id: string, target: string): string | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    const signed = signedPart(session.key, target);
    const counter = signed === undefined ? undefined : counterOf(signed);
    if (signed === undefined || counter === undefined || counter <= session.counter) return undefined;
    session.counter = counter;
    return signed;
  }

  secures(id: string): boolean {
    return this.sessions.has(id) || this.options.access.wall(id)?.secured === true;
  }

  press(id: string, presses: 1 | 2): void {
    const known = this.known.get(id);
    if (!known?.verified || !known.link || !known.approved) return;
    this.emit('button', id, presses);
  }

  connect(hello: WallHello, pipe: Pipe): PictureLink | undefined {
    const { access, note } = this.options;
    if (this.pairsByNumber && hello.keys === undefined) return this.wait(hello, pipe);
    const verified = hello.keys !== undefined && access.wall(hello.id) !== undefined;
    if (this.pairsByNumber && !verified) return undefined;
    if (verified) {
      this.securing = true;
      try {
        access.secureWall(hello.id, true);
      } catch {
        note?.('A wall could not connect: its record could not be saved in access.json.');
        return undefined;
      } finally {
        this.securing = false;
      }
    }
    if (verified && !this.settle(hello.id)) return undefined;
    const approved = verified || this.trusts(hello, false);
    const before = this.known.get(hello.id);
    if (!approved && ((before?.link && before.approved) || !this.admits(hello.id))) return undefined;
    before?.link?.close();
    const proven = hello.keys !== undefined && verified;
    const link = new PictureLink(proven ? taggedPipe(pipe, hello.keys.session, 1) : pipe, {
      packed: hello.caps?.includes('rle') === true,
    });
    if (proven) link.tell('proof', proofMessage(hello.keys.proof));
    const known: Known = {
      hello,
      report: undefined,
      link,
      approved,
      verified,
      seen: this.now(),
      offered: undefined,
      style: undefined,
      keyed: false,
      films: hello.films ?? [],
    };
    this.known.set(hello.id, known);
    if (hello.keys && verified) {
      this.sessions.set(hello.id, {
        key: hello.keys.session,
        version: hello.version,
        counter: 0,
        offered: undefined,
        link,
        seen: this.now(),
      });
    }
    try {
      if (!before?.link) note?.(this.welcomeOf(hello.id, approved));
      this.greet(known);
      this.changed();
    } catch (cause) {
      link.close();
      this.release(hello.id, link);
      throw new Error('A wall could not be greeted.', { cause });
    }
    return link;
  }

  gone(id: string, link: PictureLink): void {
    if (this.leave(link) || this.release(id, link)) this.changed();
  }

  pair(number: string, name: string, again: boolean): Pairing {
    const { access, keys, note } = this.options;
    if (this.sweep()) this.changed();
    const guest = this.guests.find((other) => other.number === number);
    if (!guest || !keys?.hold) return { state: 'unknown' };
    const { id } = guest.hello;
    const wall = access.wall(id);
    if (wall && !again) return { state: 'confirm', id, name: wall.name };
    if (wall) this.revoke(id);
    const key = newWallKey();
    const held = keys.waiting?.(id);
    try {
      keys.hold(id, key);
    } catch {
      if (keys.waiting?.(id) !== held) this.keySent.delete(id);
      note?.('A wall was not paired: its key could not be saved in secrets.json.');
      this.changed();
      return { state: 'failed' };
    }
    if (!wall && !this.record(id, name)) {
      this.changed();
      return { state: 'failed' };
    }
    this.guests.splice(this.guests.indexOf(guest), 1);
    this.book.retire(number);
    this.keySent.set(id, this.now());
    guest.link.tell('key', keyMessage(Buffer.from(key, 'hex')));
    void guest.link.finish();
    note?.(`The wall "${wall?.name ?? name}" got its key. It is paired when it connects with it.`);
    this.changed();
    return { state: 'sent', id };
  }

  private record(id: string, name: string): boolean {
    const { access, keys, note } = this.options;
    let saved: WallSaved;
    this.securing = true;
    try {
      saved = access.recordWall(id, name);
    } finally {
      this.securing = false;
    }
    if (saved === 'saved') return true;
    note?.('A wall was not paired: its record could not be saved in access.json.');
    if (saved !== 'absent') return false;
    try {
      keys?.set(id, undefined);
    } catch {
      note?.('The key of the wall that was not paired could not be deleted from secrets.json.');
    }
    return false;
  }

  private revoke(id: string): void {
    const known = this.known.get(id);
    known?.link?.drop('offer');
    known?.link?.close();
    this.known.delete(id);
    this.sessions.delete(id);
  }

  private settle(id: string): boolean {
    const { keys, note } = this.options;
    const key = this.pairsByNumber ? keys?.waiting?.(id) : undefined;
    if (key === undefined) return true;
    try {
      keys?.set(id, key);
    } catch {
      note?.('A wall could not connect: its key could not be saved in secrets.json.');
      return false;
    }
    this.keySent.delete(id);
    return true;
  }

  private wait(hello: WallHello, pipe: Pipe): PictureLink | undefined {
    if (this.guests.length >= mostStrangers) return undefined;
    const link = new PictureLink(pipe, { packed: hello.caps?.includes('rle') === true });
    const guest: Guest = { hello, link, since: this.now(), number: undefined, style: undefined };
    this.guests.push(guest);
    try {
      link.tell('time', this.time());
      link.tell('light', lightMessage(pairingLight));
      this.restyle(guest, true);
      this.allot();
      if (guest.number === undefined) link.show(waitingPicture(undefined, canTakeKey(hello)));
      this.changed();
    } catch (cause) {
      link.close();
      this.leave(link);
      throw new Error('A wall could not be greeted.', { cause });
    }
    return link;
  }

  private allot(): boolean {
    let allotted = false;
    for (const guest of this.guests) {
      if (guest.number !== undefined || !canTakeKey(guest.hello)) continue;
      const number = this.book.issue();
      if (number === undefined) break;
      guest.number = number;
      guest.link.show(waitingPicture(number, true));
      allotted = true;
    }
    return allotted;
  }

  private sweep(): boolean {
    const closed = this.guests.filter(({ link }) => !link.isOpen);
    for (const { link } of closed) this.leave(link);
    return closed.length > 0;
  }

  private leave(link: PictureLink): boolean {
    const at = this.guests.findIndex((guest) => guest.link === link);
    const guest = this.guests[at];
    if (!guest) return false;
    this.guests.splice(at, 1);
    link.end();
    if (guest.number !== undefined) this.book.retire(guest.number);
    return true;
  }

  private release(id: string, link: PictureLink): boolean {
    link.end();
    const session = this.sessions.get(id);
    if (session?.link === link) {
      session.link = undefined;
      session.seen = this.now();
    }
    const known = this.known.get(id);
    if (known?.link !== link) return false;
    known.link = undefined;
    known.seen = this.now();
    return true;
  }

  report(id: string, report: WallReport): void {
    const known = this.known.get(id);
    if (!known) return;
    known.report = report;
    known.seen = this.now();
    this.stock(known, report.films ?? known.films);
    this.changed();
  }

  private stock(known: Known, films: readonly string[]): void {
    const before = this.wearing(known);
    known.films = films;
    if (this.wearing(known) === before) return;
    this.present(known);
    this.nameFilm(known);
  }

  private changed(): void {
    this.forgetOld();
    this.emit('changed');
  }

  private forgetOld(): void {
    const { pictures, cards, films } = this.audience;
    if (!pictures && !(cards && !this.card)) this.picture = undefined;
    if (films?.worn !== true) this.page = undefined;
  }

  private forgetDrawn(): void {
    this.picture = this.page = undefined;
  }

  answer({ cards, films }: Audience): void {
    this.forgetDrawn();
    this.drawnForCards = cards || films?.worn === true;
  }

  private getsPictures(known: Known): boolean {
    return !this.draws(known) || (this.drawnForCards && !this.card);
  }

  show(picture: Uint8Array, turn?: Turn): void {
    this.picture = picture;
    this.turn = turn?.turn ?? this.turn;
    this.forgetOld();
    for (const known of this.known.values()) {
      if (known.approved && !this.wearing(known) && this.getsPictures(known)) {
        known.link?.show(picture, this.dressFor(known, 'none'), this.turnFor(known, turn));
      }
    }
  }

  showPage(page: PlainPage): void {
    this.picture = undefined;
    this.page = page;
    this.turn = page.turn?.turn ?? this.turn;
    this.forgetOld();
    for (const known of this.known.values()) {
      if (this.wearing(known))
        known.link?.show(page.picture, this.dressFor(known, page.wears), this.turnFor(known, page.turn));
    }
  }

  showCard(card: WallCard | null): void {
    const [before, wasWithdrawn] = [this.card, this.cardEnds === 0];
    this.card = card ? cardMessage(card) : undefined;
    this.cardEnds = card?.card.until ?? 0;
    const isSame =
      before !== undefined &&
      this.card !== undefined &&
      !wasWithdrawn &&
      Buffer.compare(before, this.card) === 0;
    this.cardWears = card?.wears ?? 'none';
    this.picture = undefined;
    this.page = undefined;
    for (const known of this.known.values()) {
      if (!known.approved || !this.draws(known)) continue;
      if (!isSame || this.stores(known)) this.playCard(known);
    }
  }

  setFilm(film: Film | null): void {
    const before = [...this.known.values()].filter((known) => this.wearing(known));
    this.film = film ?? undefined;
    if (!film) this.cardEnds = 0;
    this.forgetDrawn();
    for (const known of this.known.values()) {
      if (before.includes(known) || this.wearing(known)) this.present(known);
      this.nameFilm(known);
    }
    this.changed();
  }

  giveFilm(id: string, film: string): Uint8Array | undefined {
    const known = this.known.get(id);
    const body = this.filmFor(known, film);
    if (!known || !body) return undefined;
    this.stock(known, []);
    this.changed();
    return body;
  }

  sendPiece(id: string, film: string, from: number): void {
    const known = this.known.get(id);
    const body = from === 0 ? this.giveFilm(id, film) : this.filmFor(known, film);
    known?.link?.tell('piece', pieceMessage(film, from, body ?? Buffer.alloc(0)));
  }

  private filmFor(known: Known | undefined, film: string): Uint8Array | undefined {
    if (!known?.link || !known.approved || !this.stores(known) || this.film?.id !== film) return undefined;
    return this.film.body;
  }

  get isStarved(): boolean {
    return [...this.known.values()].some((known) => {
      if (!known.approved || !known.link || (this.card && this.draws(known))) return false;
      return (this.wearing(known) ? this.page : this.picture) === undefined;
    });
  }

  get audience(): Audience {
    const watching = [...this.known.values()].filter(({ approved, link }) => approved && link);
    const worn = watching.some((known) => this.wearing(known));
    const others = watching.filter((known) => !this.wearing(known));
    const cards = others.some((known) => this.draws(known));
    const pictures = others.some((known) => !this.draws(known)) || (!cards && !worn);
    const films = watching.some((known) => this.stores(known)) ? { worn } : undefined;
    const fades = watching.length > 0 && watching.every((known) => this.fades(known));
    return { cards, pictures, films, ...(fades && { fades }) };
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
      if (this.secures(hello.id)) continue;
      if (link === undefined && now - seen >= fetchWindow) continue;
      if (this.options.access.wall(hello.id)?.update !== offered.version) continue;
      if (hello.version === offered.version) continue;
      return offered;
    }
    return undefined;
  }

  signedFirmware(id: string): FirmwareOffer | undefined {
    const session = this.sessions.get(id);
    if (!session?.offered) return undefined;
    if (session.link === undefined && this.now() - session.seen >= fetchWindow) return undefined;
    if (this.options.access.wall(id)?.update !== session.offered.version) return undefined;
    return session.version === session.offered.version ? undefined : session.offered;
  }

  mayFetchFirmware(address: string): boolean {
    return this.expectedFirmware(address) !== undefined;
  }

  resetKey(id: string): void {
    const known = this.known.get(id);
    if (known?.verified) known.link?.close();
    if (known) known.keyed = false;
    this.sessions.delete(id);
    this.keySent.delete(id);
    this.options.keys?.set(id, undefined);
  }

  private forget(id: string): boolean {
    const session = this.sessions.get(id);
    const known = this.known.get(id);
    const told = session !== undefined && known?.verified === true && session.link === known.link;
    known?.link?.drop('offer');
    if (told) known.link?.tell('key', sealedMessage(seal(session.key, 'K', new Uint8Array())));
    this.sessions.delete(id);
    try {
      this.options.keys?.set(id, undefined);
    } catch {
      this.options.note?.('The key of the removed wall could not be deleted from secrets.json.');
    }
    return told;
  }

  dismiss(id: string): void {
    const known = this.known.get(id);
    if (!known || known.approved) return;
    known.link?.close();
    this.known.delete(id);
    this.changed();
  }

  lostKey(id: string): boolean {
    const known = this.known.get(id);
    return this.options.access.wall(id)?.secured === true && known !== undefined && !known.verified;
  }

  list(): WallInfo[] {
    const { access } = this.options;
    const approved = access.walls.map(({ id }) => id);
    const strangers = this.pairsByNumber ? [] : [...this.known.keys()].filter((id) => !approved.includes(id));
    return [...approved, ...strangers].map((id) => {
      const wall = access.wall(id);
      const known = this.known.get(id);
      const news = known?.report ?? known?.hello;
      const isTrusted = known ? known.approved : wall !== undefined;
      const report = known?.report;
      return {
        id,
        name: wall?.name ?? null,
        location: wall?.location ?? null,
        approved: isTrusted,
        moved: wall !== undefined && !isTrusted,
        number: isTrusted ? null : this.numberOf(id),
        connected: known?.link !== undefined,
        seen: known?.seen ?? wall?.approved ?? 0,
        address: known?.hello.address ?? null,
        version: known?.hello.version ?? null,
        signal: news?.signal ?? null,
        heap: news?.heap ?? null,
        lowestHeap: report?.lowestHeap ?? null,
        largestBlock: report?.largestBlock ?? null,
        channel: report?.channel ?? null,
        rejoins: report?.rejoins ?? null,
        dropReason: report?.dropReason ?? null,
        uptime: report?.uptime ?? null,
        slowest: report?.slowest ?? null,
        theme:
          !known?.link || !this.film || !this.stores(known)
            ? null
            : this.wearing(known)
              ? 'stored'
              : 'streamed',
        starts: known?.hello.starts ?? null,
        update: wall?.update ?? null,
        pictures: known?.link?.pictures ?? 0,
        cards: known && this.draws(known) ? (known.link?.cards ?? 0) : null,
        bytes: known?.link?.bytes ?? 0,
        caps: known?.hello.caps ?? [],
        secured: known ? known.verified : wall?.secured === true && this.holdsKey(id),
        lostKey: this.lostKey(id),
        bound: wall !== undefined && known !== undefined && wall.address === known.hello.address,
        pairing: this.pairingOf(id),
      };
    });
  }

  private holdsKey(id: string): boolean {
    return !this.pairsByNumber || this.options.keys?.get(id) !== undefined;
  }

  private pairingOf(id: string): WallInfo['pairing'] {
    if (!this.pairsByNumber || this.options.keys?.waiting?.(id) === undefined) return null;
    const sent = this.keySent.get(id);
    return sent !== undefined && this.now() - sent < stallAfter ? 'waiting' : 'stalled';
  }

  private draws({ hello }: Known): boolean {
    return this.options.streamOnly !== true && hello.caps?.includes('card') === true;
  }

  private stores(known: Known): boolean {
    return this.draws(known) && known.verified && known.hello.caps?.includes('film') === true;
  }

  private wearing(known: Known): boolean {
    const { film } = this;
    return film !== undefined && known.approved && this.stores(known) && known.films.includes(film.id);
  }

  private fades({ hello }: Known): boolean {
    return hello.caps?.includes('fade') === true;
  }

  private turnFor(known: Known, turn: Turn | undefined): Turn | undefined {
    return turn && !this.fades(known) ? { turn: turn.turn } : turn;
  }

  private dressFor(known: Known, wears: Wears): Uint8Array | undefined {
    if (!this.stores(known)) return undefined;
    return dressMessage(this.wearing(known) ? this.film : undefined, wears);
  }

  private playCard(known: Known): void {
    known.link?.play(this.card && [this.time, this.card], this.dressFor(known, this.cardWears));
  }

  private present(known: Known): void {
    const { link } = known;
    const turn = this.turn === undefined ? undefined : { turn: this.turn };
    if (this.card && this.draws(known)) {
      if (this.now() < this.cardEnds) this.playCard(known);
    } else if (this.wearing(known)) {
      if (this.page) link?.show(this.page.picture, this.dressFor(known, this.page.wears), turn);
    } else if (this.picture && this.getsPictures(known))
      link?.show(this.picture, this.dressFor(known, 'none'), turn);
  }

  private nameFilm(known: Known): void {
    const { film } = this;
    known.link?.drop('film');
    if (film && known.approved && this.stores(known) && !known.films.includes(film.id))
      known.link?.tell('film', filmMessage(film));
  }

  private get percent(): number {
    const { on, brightness, alert } = this.light;
    if (on) return brightness;
    return alert ? Math.max(brightness, alertLight) : 0;
  }

  private keyOf(id: string): Buffer | undefined {
    const { keys } = this.options;
    const key = keys?.get(id) ?? (this.pairsByNumber ? keys?.waiting?.(id) : undefined);
    return key === undefined ? undefined : Buffer.from(key, 'hex');
  }

  private trusts({ id, address }: WallHello, verified: boolean): boolean {
    const wall = this.options.access.wall(id);
    if (!wall) return false;
    if (verified) return wall.secured;
    return !wall.secured && this.options.access.trustsWall(id, address);
  }

  private tick(): void {
    const now = this.now();
    const time = now - this.timeAt >= timeGap || now < this.timeAt;
    if (time) this.timeAt = now;
    for (const [id, known] of this.known) {
      const { link, approved, seen } = known;
      if (time) this.tellTime(known);
      this.restyle(known, !known.approved);
      link?.check();
      if (!link && !approved && now - seen > strangerLife) {
        this.known.delete(id);
        this.numbers.delete(id);
      }
    }
    for (const [id, session] of this.sessions) {
      if (!session.link && now - session.seen >= fetchWindow) this.sessions.delete(id);
    }
    this.tend(now, time);
  }

  private tend(now: number, time: boolean): void {
    let isChanged = false;
    for (const guest of [...this.guests]) {
      if (now - guest.since >= strangerLife) {
        guest.link.close();
        isChanged = this.leave(guest.link) || isChanged;
        continue;
      }
      if (time) guest.link.tell('time', this.time());
      this.restyle(guest, true);
      guest.link.check();
    }
    isChanged = this.sweep() || isChanged;
    for (const [id, sent] of this.keySent) {
      if (now - sent < stallAfter) continue;
      this.keySent.delete(id);
      isChanged = true;
    }
    if (this.allot() || isChanged) this.changed();
  }

  private refresh(): void {
    for (const known of this.known.values()) {
      const { hello, approved, verified, link } = known;
      const trusted = this.trusts(hello, verified);
      if (trusted && approved) {
        this.offer(known);
        this.enrol(known);
      } else if (trusted) {
        known.approved = true;
        this.greet(known);
      } else if (approved) {
        link?.close();
        known.approved = false;
        known.offered = undefined;
      }
    }
    this.changed();
  }

  private greet(known: Known): void {
    const { link, hello, approved } = known;
    if (!link) return;
    this.tellTime(known);
    link.tell('light', lightMessage(approved ? this.percent : pairingLight));
    this.restyle(known, !approved);
    if (!approved) {
      const again = this.options.access.wall(hello.id)?.secured === true;
      link.show(pairingPicture(this.numberOf(hello.id), again));
    } else this.present(known);
    if (approved) {
      this.nameFilm(known);
      this.offer(known);
      this.enrol(known);
    }
  }

  private tellTime(known: Known): void {
    known.link?.tell('time', this.draws(known) ? this.time : this.time());
  }

  private restyle(known: Pick<Known, 'link' | 'hello' | 'style'>, pairing: boolean): void {
    if (!known.link || known.hello.caps?.includes('state') !== true) return;
    const message = styleMessage(this.options.style?.() ?? noStyle, pairing);
    const style = message.at(-1);
    if (style === known.style) return;
    known.style = style;
    known.link.tell('style', message);
  }

  private enrol(known: Known): void {
    const { link, hello, verified, keyed, offered } = known;
    const { keys, access, note } = this.options;
    if (!keys || !link || verified || keyed || offered || hello.caps?.includes('hmac') !== true) return;
    const wall = access.wall(hello.id);
    if (!wall || wall.secured || wall.address === null || wall.address !== hello.address) return;
    try {
      const key = newWallKey();
      keys.set(hello.id, key);
      known.keyed = true;
      link.tell('key', keyMessage(Buffer.from(key, 'hex')));
    } catch {
      note?.(`The wall "${wall.name}" keeps its old way to connect: its key could not be saved.`);
    }
  }

  private offer(known: Known): void {
    if (!known.link) return;
    const offer = this.offerFor(known.hello);
    known.offered = offer;
    const session = known.verified ? this.sessions.get(known.hello.id) : undefined;
    if (session?.link === known.link) {
      session.offered = offer;
      if (offer) known.link.tell('offer', sealedMessage(seal(session.key, 'U', offerText(offer))));
      else known.link.drop('offer');
    } else if (offer && !known.verified) known.link.tell('offer', offerMessage(offer));
    else if (!offer) known.link.drop('offer');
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
    const wall = this.options.access.wall(id);
    if (approved) return `The wall "${wall?.name ?? id}" is connected.`;
    if (wall === undefined) return 'A new wall wants to connect.';
    if (wall.secured) return `The wall "${wall.name}" wants to connect without its key.`;
    return `The wall "${wall.name}" wants to connect from a new address.`;
  }
}

const canTakeKey = ({ caps }: WallHello): boolean => caps?.includes('hmac') === true;

export function waitingPicture(number: string | undefined, canTake: boolean): Uint8Array {
  const canvas = new Canvas(128, 64);
  const top = header(canvas, { title: canTake ? 'PAIR WALL' : 'PLEASE WAIT', icon: 'wifi', color: 'amber' });
  if (number !== undefined) {
    canvas.text(spoken(number), 64, top + 7, { font: '3xl', align: 'center' });
    canvas.text('Type this number', 64, 45, { font: 'thin', color: 'soft', align: 'center' });
    canvas.text('in Flightdeck', 64, 55, { font: 'xs', color: 'soft', align: 'center' });
  } else {
    const [first, second] = canTake
      ? ['A number comes', 'in a moment']
      : ['The update settles', 'Pairing starts after it'];
    canvas.text(first, 64, top + 12, { font: 'thin', color: 'soft', align: 'center' });
    canvas.text(second, 64, top + 24, { font: 'thin', color: 'soft', align: 'center' });
  }
  return toRgb565(canvas.bitmap);
}

export function pairingPicture(number: string, again = false): Uint8Array {
  const canvas = new Canvas(128, 64);
  const top = header(canvas, { title: again ? 'PAIR AGAIN' : 'NEW WALL', icon: 'wifi', color: 'amber' });
  canvas.text(number, 64, top + 7, { font: '3xl', align: 'center' });
  canvas.text('Approve this number', 64, 45, { font: 'thin', color: 'soft', align: 'center' });
  canvas.text('in Flightdeck', 64, 55, { font: 'xs', color: 'soft', align: 'center' });
  return toRgb565(canvas.bitmap);
}
