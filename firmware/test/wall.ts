import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionKeys } from '../../packages/server/src/wall-auth.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import { buildScriptedWall, patience } from './build.ts';

export const wallSession = sessionKeys(
  Buffer.alloc(32, 0x5a),
  'a1b2c3',
  '0123456789abcdef0123456789abcdef',
  '1122334411223344',
);

export interface Seen {
  readonly source: 'server' | 'wall';
  readonly epoch: number;
  readonly linked: boolean;
  readonly proven: boolean;
  readonly credits: number;
  readonly asked: string;
  readonly films: string;
  readonly fetched: number;
  readonly frame: number;
  readonly card: {
    readonly kind: number;
    readonly until: number;
    readonly colors: readonly number[];
    readonly hour12: boolean;
    readonly seconds: boolean;
    readonly look: number;
    readonly degrees: readonly number[];
    readonly feels: boolean;
    readonly range: boolean;
    readonly left: string;
    readonly right: string;
  };
  readonly panel: Buffer;
}

export class Script {
  readonly parts: Buffer[] = [];

  private add(
    at: number,
    event: 'O' | 'B' | 'X' | 'N' | 'S' | 'H',
    bytes: Uint8Array = Buffer.alloc(0),
  ): this {
    const head = Buffer.alloc(9);
    head.writeUInt32LE(at, 0);
    head.write(event, 4, 'latin1');
    head.writeUInt32LE(bytes.length, 5);
    this.parts.push(head, Buffer.from(bytes));
    return this;
  }

  open(at: number): this {
    return this.add(at, 'O');
  }

  bytes(at: number, bytes: Uint8Array): this {
    return this.add(at, 'B', bytes);
  }

  cut(at: number): this {
    return this.add(at, 'X');
  }

  wifi(at: number, near: boolean): this {
    return this.add(at, 'N', Buffer.from([near ? 1 : 0]));
  }

  hold(at: number, film: Uint8Array): this {
    return this.add(at, 'H', film);
  }

  look(at: number): this {
    return this.add(at, 'S');
  }
}

export class VirtualWall {
  private readonly folder = mkdtempSync(join(tmpdir(), 'flightdeck-virtual-wall-'));
  private readonly program = buildScriptedWall(this.folder);

  play(script: Script, paired = false): Seen[] {
    const out = join(this.folder, 'panel.raw');
    const text = execFileSync(this.program, [out, paired ? 'paired' : 'new'], {
      input: Buffer.concat(script.parts),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: patience,
    });
    const raw = readFileSync(out);
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line, index) => ({
        ...(JSON.parse(line) as Omit<Seen, 'panel'>),
        panel: raw.subarray(index * pictureBytes, (index + 1) * pictureBytes),
      }));
  }

  close(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}
