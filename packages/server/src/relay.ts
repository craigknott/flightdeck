import type { Audience, Film, PlainPage, Turn, WallCard } from '@flightdeck/engine';
import type { WallHub } from './hub.ts';
import { pictureBytes } from './wire.ts';

export interface Drawer {
  readonly audience: Audience;
  setAudience(audience: Audience): void;
}

const isSame = (one: Audience, two: Audience): boolean =>
  one.cards === two.cards &&
  one.pictures === two.pictures &&
  one.films?.worn === two.films?.worn &&
  (one.fades === true) === (two.fades === true);

export class Relay {
  private readonly drawer: Drawer;
  private readonly hub: WallHub;
  private lastFrame: Uint8Array | undefined;
  private onCard = false;
  private viewers = 0;
  private isWaiting = false;

  constructor(drawer: Drawer, hub: WallHub) {
    this.drawer = drawer;
    this.hub = hub;
    hub.on('changed', () => this.sync());
  }

  get liveFrame(): Uint8Array | undefined {
    const { pictures, cards, films } = this.drawer.audience;
    return pictures || (!this.onCard && (cards || !films?.worn)) ? this.lastFrame : undefined;
  }

  setViewers(count: number): void {
    this.viewers = count;
    this.sync();
  }

  takeAudience(audience: Audience): void {
    this.hub.answer(audience);
  }

  takeCard(card: WallCard | null): void {
    this.onCard = card !== null;
    this.lastFrame = undefined;
    this.hub.showCard(card);
  }

  takeFilm(film: Film | null): void {
    this.hub.setFilm(film);
  }

  takePage(page: PlainPage): void {
    this.isWaiting = false;
    if (page.picture.length === pictureBytes) this.hub.showPage(page);
  }

  takeFrame(frame: Uint8Array, turn?: Turn): void {
    this.isWaiting = false;
    this.lastFrame = frame;
    if (frame.length === pictureBytes) this.hub.show(frame, turn);
  }

  private sync(): void {
    const { cards, films, pictures: streaming, fades } = this.hub.audience;
    const wanted = {
      cards,
      pictures: streaming || this.viewers > 0,
      films,
      ...(fades === true && this.viewers === 0 && { fades }),
    };
    if (isSame(wanted, this.drawer.audience) && (this.isWaiting || !this.hub.isStarved)) return;
    if (this.liveFrame === undefined) this.lastFrame = undefined;
    this.isWaiting = true;
    this.drawer.setAudience(wanted);
  }
}
