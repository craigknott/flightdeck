import { streamTag, streamTagBytes } from './wall-auth.ts';
import { pictureMessage, smallestPictureMessage, tagMessage } from './wire.ts';

export interface Pipe {
  write(data: Uint8Array): boolean;
  close(): void;
  finish?(): void;
  size?(data: Uint8Array): number;
}

const tagLength = tagMessage(new Uint8Array(streamTagBytes)).length;

export function taggedPipe(pipe: Pipe, session: Uint8Array, plainFirst = 0): Pipe {
  let number = 0;
  let plain = plainFirst;
  const tagged: Pipe = {
    write: (data) => {
      if (plain > 0) {
        plain -= 1;
        return pipe.write(data);
      }
      const tag = tagMessage(streamTag(session, number, data));
      number += 1;
      return pipe.write(Buffer.concat([data, tag]));
    },
    close: () => pipe.close(),
    size: (data) => (plain > 0 ? data.length : data.length + tagLength),
  };
  return pipe.finish ? { ...tagged, finish: () => pipe.finish?.() } : tagged;
}

export type Message = Uint8Array | (() => Uint8Array);

export interface LinkOptions {
  readonly gap?: number;
  readonly patience?: number;
  readonly packed?: boolean;
}

export class PictureLink {
  private readonly pipe: Pipe;
  private readonly gap: number;
  private readonly patience: number;
  private readonly packed: boolean;
  private readonly notes = new Map<string, Message>();
  private sent: Uint8Array | undefined;
  private newest: Uint8Array | undefined;
  private card: readonly Message[] | undefined;
  private sentAt = Number.NEGATIVE_INFINITY;
  private stuckSince: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  pictures = 0;
  cards = 0;
  bytes = 0;

  constructor(pipe: Pipe, { gap = 75, patience = 12_000, packed = false }: LinkOptions = {}) {
    this.pipe = pipe;
    this.gap = gap;
    this.patience = patience;
    this.packed = packed;
  }

  show(picture: Uint8Array): void {
    this.newest = picture;
    this.card = undefined;
    this.flush();
  }

  play(card: readonly Message[] | undefined): void {
    this.card = card;
    this.newest = undefined;
    this.flush();
  }

  tell(kind: string, message: Message): void {
    this.notes.set(kind, message);
    this.flush();
  }

  drop(kind: string): void {
    this.notes.delete(kind);
  }

  drained(): void {
    this.stuckSince = undefined;
    this.flush();
  }

  check(): void {
    if (this.stuckSince !== undefined && performance.now() - this.stuckSince > this.patience) this.close();
  }

  close(): void {
    if (this.closed) return;
    this.end();
    this.pipe.close();
  }

  finish(): void {
    if (this.closed) return;
    for (const note of this.notes.values()) this.write(note);
    this.notes.clear();
    this.end();
    if (this.pipe.finish) this.pipe.finish();
    else this.pipe.close();
  }

  end(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  private flush(): void {
    for (const [kind, note] of this.notes) {
      if (this.closed || this.stuckSince !== undefined) return;
      this.notes.delete(kind);
      this.write(note);
    }
    if (this.closed || this.stuckSince !== undefined || !(this.newest ?? this.card)) return;
    const wait = this.sentAt + this.gap - performance.now();
    if (wait > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, wait);
      return;
    }
    const { newest, sent, card } = this;
    this.newest = undefined;
    this.card = undefined;
    if (!newest) {
      if (!card) return;
      this.sent = undefined;
      this.sentAt = performance.now();
      this.cards += 1;
      for (const part of card) this.write(part);
      return;
    }
    const message = this.packed ? smallestPictureMessage(sent, newest) : pictureMessage(sent, newest);
    if (!message) return;
    this.sent = Uint8Array.from(newest);
    this.sentAt = performance.now();
    this.pictures += 1;
    this.write(message);
  }

  private write(message: Message): void {
    const data = typeof message === 'function' ? message() : message;
    this.bytes += this.pipe.size?.(data) ?? data.length;
    if (!this.pipe.write(data)) this.stuckSince = performance.now();
  }
}
