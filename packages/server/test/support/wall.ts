import type { Pipe } from '../../src/link.ts';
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

export function rowsIn(body: Buffer): number[] {
  const mask = body.readBigUInt64LE(0);
  return Array.from({ length: 64 }, (_, row) => row).filter((row) => (mask >> BigInt(row)) & 1n);
}

export class FakeWall implements Pipe {
  readonly picture = Buffer.alloc(pictureBytes, 0xaa);
  readonly heard: Heard[] = [];
  slow = false;
  closed = 0;

  write(data: Uint8Array): boolean {
    for (const message of listen(Buffer.from(data))) {
      this.heard.push(message);
      if (message.kind !== 'F') continue;
      rowsIn(message.body).forEach((row, index) => {
        message.body.copy(this.picture, row * 256, 8 + index * 256, 8 + (index + 1) * 256);
      });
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
