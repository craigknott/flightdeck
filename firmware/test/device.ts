import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import type { Server, ServerResponse } from 'node:http';
import { createServer as createPlainServer, type Server as PlainServer, type Socket } from 'node:net';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';

const patience = 10_000;
const leftOff = 0;
const leftRestart = 10;
const leftRollback = 11;
const leftWatchdog = 12;
const reasons = new Map([
  [leftOff, 'off'],
  [leftRestart, 'restart'],
  [leftRollback, 'rollback'],
  [leftWatchdog, 'watchdog'],
]);

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function until(done: () => boolean, what: string): Promise<void> {
  const start = performance.now();
  while (!done()) {
    if (performance.now() - start > patience) throw new Error(`The bench waited too long ${what}.`);
    await turn();
  }
}

export interface Asked {
  readonly at: number;
  readonly target: string;
  readonly encrypted?: boolean;
  readonly status: number;
  readonly write: (bytes: Uint8Array) => void;
}

interface Line {
  readonly socket: Socket;
  readonly port: number;
  readonly plain: boolean;
  greeting: number;
  response: ServerResponse | undefined;
  closed: boolean;
  retired: boolean;
}

const over = (line: Line) =>
  line.closed || line.socket.destroyed || line.socket.writableEnded || line.response?.writableEnded === true;
const answered = (line: Line) =>
  line.greeting > 0 ? line.socket.bytesWritten > 1 : line.plain || line.response?.headersSent === true;
const flushed = (line: Line) =>
  over(line) || (line.socket.writableLength === 0 && !line.socket.writableNeedDrain);

export class Wires {
  readonly asked: Asked[] = [];
  private readonly lines: Line[] = [];
  private held = 0;

  hold(): () => void {
    this.held += 1;
    return () => {
      this.held -= 1;
    };
  }

  watch(server: Server): void {
    server.on('connection', (socket) => this.add(socket, false));
    server.on('request', (request, response) => {
      const line = this.lines.findLast((each) => each.socket === request.socket);
      if (line) line.response = response;
      this.asked.push({
        at: request.socket.localPort ?? 0,
        encrypted: request.socket instanceof TLSSocket,
        target: request.url ?? '',
        get status() {
          return response.statusCode;
        },
        write: (bytes) => {
          response.write(bytes);
        },
      });
    });
  }

  safeDoor(
    server: Server,
    name: string,
    isTrusted: () => boolean,
    certificate?: { cert: Buffer; key: Buffer },
  ): PlainServer {
    server.prependListener('upgrade', (request, socket) => {
      let status = 0;
      const read =
        <Parts extends unknown[]>(send: (...parts: Parts) => unknown) =>
        (...parts: Parts) => {
          status ||= Number(/^HTTP\/1\.1 (\d{3})/.exec(String(parts[0]))?.[1] ?? 0);
          return send(...parts);
        };
      Object.assign(socket, { write: read(socket.write.bind(socket)), end: read(socket.end.bind(socket)) });
      const at = request.socket.localPort ?? 0;
      socket.on('data', (part: Buffer) => {
        for (const target of part.toString('latin1').split('\n').filter(Boolean)) {
          if (!/&from=[1-9]/.test(target))
            this.asked.push({ at, target, status: 200, write: () => undefined });
        }
      });
      this.asked.push({
        at,
        encrypted: request.socket instanceof TLSSocket,
        target: request.url ?? '',
        get status() {
          return status === 101 ? 200 : status;
        },
        write: (bytes) => {
          socket.write(bytes);
        },
      });
    });
    if (certificate)
      return createTlsServer({ ...certificate, minVersion: 'TLSv1.2' }, (socket) => {
        this.add(socket, true);
        socket.on('error', () => undefined);
        if (!isTrusted() || socket.servername !== name) return socket.destroy();
        server.emit('connection', socket);
      });
    const door = createPlainServer((socket) => {
      const line = this.add(socket, true);
      socket.on('error', () => undefined);
      socket.once('data', (part: Buffer) => {
        const hello = `TLS ${name}\n`;
        line.greeting = hello.length;
        if (part.toString('latin1') !== hello || !isTrusted()) {
          socket.end('N');
          return;
        }
        socket.write('Y');
        server.emit('connection', socket);
      });
    });
    return door;
  }

  watchPlain(server: PlainServer): void {
    server.on('connection', (socket) => this.add(socket, true));
  }

  paths(at?: number): string[] {
    return this.asked
      .filter((each) => at === undefined || each.at === at)
      .map(({ target, status }) => `${target.split('?')[0] ?? ''} ${status}`);
  }

  last(path: string, at?: number): Asked | undefined {
    return this.asked.findLast(
      (each) => each.target.split('?')[0] === path && (at === undefined || each.at === at),
    );
  }

  async heard(port: number, sent: number): Promise<void> {
    await until(() => {
      const line = this.line(port);
      if (!line) return false;
      if (over(line)) return true;
      if (line.plain && line.socket.bytesRead < sent) return false;
      return (line.greeting > 0 && sent <= line.greeting) || answered(line);
    }, `for the server to read the ${sent} bytes that port ${port} sent`);
  }

  async shut(port: number): Promise<void> {
    await until(() => this.line(port)?.closed === true, `for the server to see port ${port} close`);
    const line = this.line(port);
    if (line) line.retired = true;
    await turn();
  }

  async table(ports: readonly number[]): Promise<string> {
    const rows: string[] = [];
    for (const port of ports) {
      const line = this.line(port);
      if (!line) {
        rows.push(`${port}:0:0`);
        continue;
      }
      await until(
        () => this.held === 0 && flushed(line),
        `for the server to finish what it writes to port ${port}`,
      );
      rows.push(`${port}:${line.socket.bytesWritten}:${over(line) ? 1 : 0}`);
    }
    return rows.join(' ');
  }

  private add(socket: Socket, plain: boolean): Line {
    const known = this.lines.find((each) => each.socket === socket);
    if (known) return known;
    const line: Line = {
      socket,
      port: socket.remotePort ?? 0,
      plain,
      greeting: 0,
      response: undefined,
      closed: false,
      retired: false,
    };
    socket.on('close', () => {
      line.closed = true;
    });
    this.lines.push(line);
    return line;
  }

  private line(port: number): Line | undefined {
    return this.lines.find((each) => each.port === port && !each.retired);
  }
}

class Lines {
  private readonly ready: string[] = [];
  private rest = '';
  private over = false;
  private waiting: (() => void) | undefined;

  add(text: string): void {
    const parts = (this.rest + text).split('\n');
    this.rest = parts.pop() ?? '';
    this.ready.push(...parts);
    this.wake();
  }

  end(): void {
    this.over = true;
    this.wake();
  }

  async next(): Promise<string | undefined> {
    while (this.ready.length === 0 && !this.over) {
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
      });
    }
    return this.ready.shift();
  }

  private wake(): void {
    const { waiting } = this;
    this.waiting = undefined;
    waiting?.();
  }
}

export interface Ran {
  readonly t: number;
  readonly gap: number;
  readonly panel: string;
  readonly light: number;
  readonly veil: number;
  readonly shows: number;
  readonly setup: boolean;
}

export interface Shown {
  readonly t: number;
  readonly sum: string;
}

export type Left = 'off' | 'restart' | 'rollback' | 'watchdog';

export class Wall {
  readonly said: string[] = [];
  readonly shown: Shown[] = [];
  readonly trail: string[] = [];
  readonly sought: string[] = [];
  readonly dialled: string[] = [];
  readonly page: string[] = [];
  state: Ran = { t: 0, gap: 0, panel: 'nothing', light: -1, veil: 256, shows: 0, setup: false };
  left: Left | undefined;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly wires: Wires;
  private readonly lines = new Lines();
  private readonly open: number[] = [];
  private readonly output: Buffer[] = [];
  private readonly errors: Buffer[] = [];
  private readonly ended: Promise<number | null>;
  private stopped = false;
  private why = '';

  private constructor(child: ChildProcessWithoutNullStreams, wires: Wires) {
    this.child = child;
    this.wires = wires;
    child.stdout.on('data', (chunk: Buffer) => {
      this.output.push(chunk);
      this.lines.add(chunk.toString('latin1'));
    });
    child.stderr.on('data', (chunk: Buffer) => this.errors.push(chunk));
    child.stdin.on('error', () => undefined);
    this.ended = new Promise((resolve) => {
      child.on('close', (code) => {
        this.lines.end();
        resolve(code);
      });
    });
  }

  static fromProcess(child: ChildProcessWithoutNullStreams, wires: Wires): Wall {
    return new Wall(child, wires);
  }

  static async start(program: string, state: string, id: string, wires: Wires): Promise<Wall> {
    const wall = new Wall(spawn(program, ['run', state, id]), wires);
    await wall.listen();
    return wall;
  }

  get printed(): Buffer {
    return Buffer.concat([...this.output, ...this.errors]);
  }

  order(text: string): void {
    this.child.stdin.write(`${text}\n`);
  }

  async run(ms: number): Promise<Ran> {
    if (this.left) throw new Error(`The wall cannot run, it left: ${this.left}.`);
    this.order(`go ${ms} ${await this.wires.table(this.open)}`.trimEnd());
    return this.listen();
  }

  async off(): Promise<void> {
    if (this.stopped) return;
    this.child.stdin.end();
    await this.listen();
  }

  private async listen(): Promise<Ran> {
    for (;;) {
      const line = await this.lines.next();
      if (line === undefined) return this.leave();
      const space = line.indexOf(' ');
      const word = space < 0 ? line : line.slice(0, space);
      const rest = space < 0 ? '' : line.slice(space + 1);
      if (word === '#') this.said.push(rest);
      else if (word === 'show') {
        this.shown.push({ t: Number(rest.split(' ')[0]), sum: rest.split(' ')[1] ?? '' });
        this.trail.push(`show ${rest.split(' ')[1] ?? ''}`);
      } else if (word === 'veil') this.trail.push(`veil ${rest.split(' ')[1] ?? ''}`);
      else if (word === 'seek') this.sought.push(rest);
      else if (word === 'dial') this.dialled.push(rest);
      else if (word === 'tell') this.page.push(rest);
      else if (word === 'open') this.open.push(Number(rest));
      else if (word === 'gone') {
        const [why = '', t = '', gap = ''] = rest.split(' ');
        this.why = why;
        this.state = { ...this.state, t: Number(t), gap: Number(gap) };
      } else if (word === 'sync') {
        const [port = 0, sent = 0] = rest.split(' ').map(Number);
        await this.wires.heard(port, sent);
        this.order(`ok ${await this.wires.table(this.open)}`.trimEnd());
      } else if (word === 'shut') {
        const port = Number(rest);
        if (this.open.includes(port)) this.open.splice(this.open.indexOf(port), 1);
        await this.wires.shut(port);
        this.order(`ok ${await this.wires.table(this.open)}`.trimEnd());
      } else if (word === 'ran') {
        this.state = JSON.parse(rest) as Ran;
        return this.state;
      } else {
        this.stopped = true;
        const primary = new Error(`The bench said: ${line}`);
        await this.shutOpen();
        await this.ended;
        throw primary;
      }
    }
  }

  private async shutOpen(): Promise<{ readonly failed: boolean; readonly error: unknown }> {
    let failed = false;
    let error: unknown;
    for (const port of this.open.splice(0)) {
      try {
        await this.wires.shut(port);
      } catch (cause) {
        if (!failed) {
          failed = true;
          error = cause;
        }
      }
    }
    return { failed, error };
  }

  private async leave(): Promise<Ran> {
    this.stopped = true;
    let failed = false;
    let failure: unknown;
    try {
      const code = await this.ended;
      const why = code === null ? undefined : reasons.get(code);
      if (why === undefined || why !== this.why) {
        const errors = Buffer.concat(this.errors).toString('utf8');
        throw new Error(`The wall stopped with ${String(code)} after "${this.why}".\n${errors}`);
      }
      this.left = why as Left;
    } catch (error) {
      failed = true;
      failure = error;
    }
    const shutdown = await this.shutOpen();
    if (failed) throw failure;
    if (shutdown.failed) throw shutdown.error;
    return this.state;
  }
}

export async function settleBench(
  walls: readonly { off(): Promise<void> }[],
  closers: readonly (() => Promise<void>)[],
  finish: () => void,
): Promise<void> {
  let failure: unknown;
  let failed = false;
  const record = (error: unknown) => {
    if (!failed) {
      failed = true;
      failure = error;
    }
  };
  const run = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      record(error);
    }
  };
  for (const wall of walls) await run(() => wall.off());
  for (const close of [...closers].reverse()) await run(close);
  try {
    finish();
  } catch (error) {
    record(error);
  }
  if (failed) throw failure;
}

export interface Kept {
  readonly bytes: number;
  readonly sum: string;
}

export interface Flash {
  readonly slot: number;
  readonly boots: number;
  readonly reset: number;
  readonly images: readonly string[];
  readonly records: readonly {
    readonly state: string;
    readonly slot: number | null;
    readonly bytes: string;
  }[];
  readonly kept: Readonly<Record<string, string | number | Kept>>;
}

const tool = (program: string, words: readonly string[]) =>
  execFileSync(program, words, { encoding: 'utf8' }).trimEnd();

export function startUp(program: string, state: string, power = false): { slot: number; image: string } {
  const [slot = '', image = ''] = tool(program, ['boot', state, ...(power ? ['power'] : [])]).split(' ');
  return { slot: Number(slot), image };
}

export function keep(program: string, state: string, values: Readonly<Record<string, string>>): void {
  tool(program, ['keep', state, ...Object.entries(values).map(([name, value]) => `${name}=${value}`)]);
}

export function flashOf(program: string, state: string): Flash {
  return JSON.parse(tool(program, ['dump', state])) as Flash;
}

export function awayScreen(program: string, status: string, first: string, second: string): string {
  return tool(program, ['screen', 'away', '0', '0', '0', status, first, second]);
}
