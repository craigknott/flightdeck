import type { WallCard } from '@flightdeck/engine';
import type { ClockCard, WeatherCard } from '@flightdeck/sdk';
import type { Pipe } from '../../src/link.ts';
import { streamTag } from '../../src/wall-auth.ts';
import { pictureBytes } from '../../src/wire.ts';

export interface Heard {
  readonly kind: string;
  readonly body: Buffer;
}

export function listen(stream: Buffer): Heard[] {
  const heard: Heard[] = [];
  let at = 0;
  while (at < stream.length) {
    const size = stream.readUInt16LE(at + 1);
    const body = stream.subarray(at + 3, at + 3 + size);
    if (body.length !== size) throw new Error('The last message is cut off.');
    heard.push({ kind: stream.toString('latin1', at, at + 1), body });
    at += 3 + size;
  }
  return heard;
}

export function messageBytes({ kind, body }: Heard): Buffer {
  const head = Buffer.alloc(3);
  head.write(kind, 0, 'latin1');
  head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, body]);
}

export class TagCheck {
  private readonly session: Uint8Array;
  private held: Heard | undefined;
  private number = 0;
  private opened = false;
  tagged = 0;
  wrong = 0;

  constructor(session: Uint8Array) {
    this.session = session;
  }

  take(message: Heard): Heard | undefined {
    if (!this.opened) {
      this.opened = true;
      if (message.kind !== 'A') this.wrong += 1;
      return message;
    }
    if (!this.held) {
      if (message.kind === 'M') this.wrong += 1;
      else this.held = message;
      return undefined;
    }
    const { held } = this;
    this.held = undefined;
    const right = streamTag(this.session, this.number, messageBytes(held));
    this.number += 1;
    if (message.kind !== 'M' || !right.equals(message.body)) {
      this.wrong += 1;
      return undefined;
    }
    this.tagged += 1;
    return held;
  }

  get waiting(): boolean {
    return this.held !== undefined;
  }
}

export function rowsIn(body: Buffer): number[] {
  const mask = body.readBigUInt64LE(0);
  return Array.from({ length: 64 }, (_, row) => row).filter((row) => (mask >> BigInt(row)) & 1n);
}

export class FakeWall implements Pipe {
  readonly picture = Buffer.alloc(pictureBytes, 0xaa);
  readonly heard: Heard[] = [];
  readonly raw: Heard[] = [];
  slow = false;
  closed = 0;
  check: TagCheck | undefined;
  onHeard: (message: Heard) => void = () => undefined;

  expect(session: Uint8Array): void {
    this.check = new TagCheck(session);
  }

  write(data: Uint8Array): boolean {
    for (const each of listen(Buffer.from(data))) {
      this.raw.push(each);
      const message = this.check ? this.check.take(each) : each;
      if (!message) continue;
      this.heard.push(message);
      if (message.kind === 'F') {
        rowsIn(message.body).forEach((row, index) => {
          message.body.copy(this.picture, row * 256, 8 + index * 256, 8 + (index + 1) * 256);
        });
      }
      this.onHeard(message);
    }
    return !this.slow;
  }

  close(): void {
    this.closed += 1;
  }

  of(kind: string): Buffer[] {
    return this.heard.filter((message) => message.kind === kind).map(({ body }) => body);
  }

  get lights(): number[] {
    return this.of('L').map((body) => body.readUInt8(0));
  }

  get offers(): string[] {
    return this.of('U').map((body) => body.toString('latin1'));
  }
}

export function plainPicture(value: number): Uint8Array {
  return new Uint8Array(pictureBytes).fill(value);
}

export function withRow(picture: Uint8Array, row: number, value: number): Uint8Array {
  const next = Uint8Array.from(picture);
  next.fill(value, row * 256, (row + 1) * 256);
  return next;
}

const palette: WallCard['palette'] = {
  text: [255, 255, 255],
  accent: [255, 0, 0],
  second: [0, 255, 0],
  soft: [0, 0, 255],
};

export const clockCard = (changes: Partial<ClockCard> = {}): WallCard => ({
  palette,
  card: {
    kind: 'clock',
    until: Date.parse('2026-12-26T06:01:00Z'),
    weekday: 'FRIDAY',
    date: 'DEC 25',
    hour12: true,
    seconds: true,
    ...changes,
  },
});

export const weatherCard = (changes: Partial<WeatherCard> = {}): WallCard => ({
  palette,
  card: {
    kind: 'weather',
    until: Date.parse('2026-12-25T19:30:00Z'),
    look: 'snow',
    temperature: -18,
    feels: -40,
    high: -12,
    low: -25,
    words: 'Heavy snow',
    wind: 'NW 73 mph',
    ...changes,
  },
});
