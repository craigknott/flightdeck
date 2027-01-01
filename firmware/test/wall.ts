import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionKeys } from '../../packages/server/src/wall-auth.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import { buildScriptedWall } from './build.ts';
import { runWith } from './run.ts';

export const wallSession = sessionKeys(
  Buffer.alloc(32, 0x5a),
  'a1b2c3',
  '0123456789abcdef0123456789abcdef',
  '1122334411223344',
);

export interface Seen {
  readonly source: 'server' | 'wall';
  readonly drawn: boolean;
  readonly busy: boolean;
  readonly unread: number;
  readonly opens: number;
  readonly epoch: number;
  readonly linked: boolean;
  readonly proven: boolean;
  readonly credits: number;
  readonly asked: string;
  readonly films: string;
  readonly fetched: number;
  readonly told: number;
  readonly frame: number;
  readonly veil: number;
  readonly light: number;
  readonly seen: string;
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

const hosts = ['refuse', 'answer', 'stay silent'] as const;
export type Host = (typeof hosts)[number];

export class Script {
  readonly parts: Buffer[] = [];

  private add(
    at: number,
    event: 'O' | 'B' | 'X' | 'N' | 'R' | 'S' | 'H' | 'G' | 'L' | 'T' | 'D' | 'W',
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

  server(at: number, does: Host): this {
    return this.add(at, 'R', Buffer.from([hosts.indexOf(does)]));
  }

  press(at: number): this {
    return this.add(at, 'G');
  }

  readsTake(at: number, ms: number): this {
    return this.add(at, 'T', Buffer.from([ms]));
  }

  showsTake(at: number, ms: number): this {
    return this.add(at, 'D', Buffer.from([ms]));
  }

  pressLong(at: number): this {
    return this.add(at, 'L');
  }

  walk(to: number): this {
    return this.add(to, 'W');
  }

  look(at: number): this {
    return this.add(at, 'S');
  }
}

export class LiveWall {
  private readonly program: ChildProcessWithoutNullStreams;
  private readonly panel: number;
  private readonly waiting: ((line: string) => void)[] = [];
  private text = '';
  private errors = '';

  constructor(program: string, out: string, paired: boolean) {
    this.program = spawn(program, [out, paired ? 'paired' : 'new', 'live']);
    this.program.stdout.setEncoding('utf8').on('data', (text: string) => {
      const lines = (this.text + text).split('\n');
      this.text = lines.pop() ?? '';
      for (const line of lines) this.waiting.shift()?.(line);
    });
    this.program.stderr.setEncoding('utf8').on('data', (text: string) => (this.errors += text));
    this.panel = openSync(out, 'w+');
  }

  async play(script: Script): Promise<Seen> {
    const line = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error(`The wall stopped: ${this.errors}`));
      this.program.once('close', fail);
      this.waiting.push((line) => {
        this.program.off('close', fail);
        resolve(line);
      });
      this.program.stdin.write(Buffer.concat(script.parts));
    });
    const panel = Buffer.alloc(pictureBytes);
    readSync(this.panel, panel, 0, pictureBytes, 0);
    return { ...(JSON.parse(line) as Omit<Seen, 'panel'>), panel };
  }

  async close(): Promise<void> {
    closeSync(this.panel);
    const { promise, resolve } = Promise.withResolvers<number | null>();
    this.program.once('close', resolve);
    this.program.stdin.end();
    const code = await promise;
    if (code !== 0) throw new Error(`The wall ended with ${code}: ${this.errors}`);
  }
}

export class VirtualWall {
  private readonly folder = mkdtempSync(join(tmpdir(), 'flightdeck-virtual-wall-'));
  private readonly program: string;

  constructor(reference = false) {
    this.program = buildScriptedWall(this.folder, reference);
  }
  private started = 0;

  play(script: Script, paired = false): Seen[] {
    const out = join(this.folder, 'panel.raw');
    const words = [out, paired ? 'paired' : 'new'];
    const text = runWith(Buffer.concat(script.parts), this.program, words).toString('utf8');
    const raw = readFileSync(out);
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line, index) => ({
        ...(JSON.parse(line) as Omit<Seen, 'panel'>),
        panel: raw.subarray(index * pictureBytes, (index + 1) * pictureBytes),
      }));
  }

  start(paired: boolean): LiveWall {
    this.started += 1;
    return new LiveWall(this.program, join(this.folder, `live-${this.started}.raw`), paired);
  }

  close(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}
