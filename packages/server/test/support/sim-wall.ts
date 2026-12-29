import { randomBytes } from 'node:crypto';
import { connect as tcpConnect, type Socket } from 'node:net';
import { mac, sessionKeys, signTarget } from '../../src/wall-auth.ts';
import { TagCheck, type Heard } from './wall.ts';

export interface RawReply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

function parseHead(
  all: Buffer,
): { status: number; headers: Record<string, string>; rest: Buffer } | undefined {
  const split = all.indexOf('\r\n\r\n');
  if (split < 0) return undefined;
  const lines = all.subarray(0, split).toString('latin1').split('\r\n');
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(lines[0]?.split(' ')[1]), headers, rest: all.subarray(split + 4) };
}

export function rawGet(
  port: number,
  path: string,
  extraHeaders: readonly string[] = [],
  host = `127.0.0.1:${port}`,
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.write([`GET ${path} HTTP/1.0`, `Host: ${host}`, ...extraHeaders, '', ''].join('\r\n'));
    });
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const parsed = parseHead(Buffer.concat(chunks));
      if (!parsed) reject(new Error('The reply has no headers.'));
      else resolve({ status: parsed.status, headers: parsed.headers, body: parsed.rest });
    });
    socket.on('error', reject);
  });
}

export interface Feed {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly heard: Heard[];
  readonly target: string;
  readonly tags: TagCheck | undefined;
  ended: boolean;
  of(kind: string): Buffer[];
  until(check: () => boolean, patience?: number): Promise<void>;
  close(): Promise<void>;
}

export class SimWall {
  readonly port: number;
  readonly id: string;
  version: string;
  key: Buffer | undefined;
  session: Buffer | undefined;
  proof: Buffer | undefined;
  counter = 0;
  at: string | undefined;
  host: string | undefined;
  single = false;
  private socket: Socket | undefined;

  constructor(port: number, id: string, version: string) {
    this.port = port;
    this.id = id;
    this.version = version;
  }

  async target(caps: string | undefined): Promise<string> {
    const plain = `/wall?id=${this.id}&v=${this.version}&rssi=-61&heap=41000&starts=${caps === undefined ? '' : `&caps=${caps}`}`;
    if (!this.key) return plain;
    const challenge = await rawGet(this.port, `/challenge?id=${this.id}`, [], this.host);
    if (challenge.status !== 200) throw new Error(`The server gave no challenge: ${challenge.status}`);
    const nonce = challenge.body.toString('latin1');
    const wallNonce = randomBytes(8).toString('hex');
    const keys = sessionKeys(this.key, this.id, nonce, wallNonce);
    this.session = keys.session;
    this.proof = keys.proof;
    this.counter = 0;
    const named = this.at === undefined ? '' : `&at=${this.at}`;
    return signTarget(this.key, `${plain}&n=${nonce}&wn=${wallNonce}${named}`);
  }

  async open(caps?: string, exact?: string): Promise<Feed> {
    const target = exact ?? (await this.target(caps));
    if (!this.key && exact === undefined) this.session = undefined;
    return new Promise((resolve, reject) => {
      const socket = tcpConnect(this.port, '127.0.0.1');
      this.socket = socket;
      let pending: Buffer = Buffer.alloc(0);
      let feed: Feed | undefined;
      const tags = this.session && target.includes('&sig=') ? new TagCheck(this.session) : undefined;
      const waiting: (() => void)[] = [];
      const wake = () => {
        for (const check of waiting.splice(0)) check();
      };
      const read = () => {
        if (!feed) return;
        while (pending.length >= 3) {
          const size = pending.readUInt16LE(1);
          if (pending.length < 3 + size) break;
          const each = { kind: pending.toString('latin1', 0, 1), body: pending.subarray(3, 3 + size) };
          const message = tags ? tags.take(each) : each;
          if (message) feed.heard.push(message);
          pending = pending.subarray(3 + size);
        }
        wake();
      };
      socket.on('connect', () => {
        const asks = this.single
          ? [`GET ${target} HTTP/1.1`, 'Connection: Upgrade', 'Upgrade: flightdeck-wall']
          : [`GET ${target} HTTP/1.0`];
        socket.write([...asks, `Host: ${this.host ?? `127.0.0.1:${this.port}`}`, '', ''].join('\r\n'));
      });
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        if (!feed) {
          const parsed = parseHead(pending);
          if (!parsed) return;
          pending = parsed.status === (this.single ? 101 : 200) ? parsed.rest : Buffer.alloc(0);
          const heard: Heard[] = [];
          const summaryOf = (): string => {
            const counts = new Map<string, number>();
            for (const { kind } of heard) counts.set(kind, (counts.get(kind) ?? 0) + 1);
            const parts = [...counts].map(([kind, count]) => `${kind}:${count}`);
            return `${parts.length > 0 ? parts.join(' ') : 'none'}, ended=${feed?.ended === true}`;
          };
          feed = {
            status: parsed.status,
            headers: parsed.headers,
            heard,
            target,
            tags,
            ended: false,
            of: (kind) => heard.filter((message) => message.kind === kind).map(({ body }) => body),
            until: (check, patience = 10_000) => {
              const timeout = new Error('The wall waited too long.');
              return new Promise<void>((done, fail) => {
                const timer = setTimeout(() => {
                  timeout.message = `The wall waited too long. (${summaryOf()})`;
                  fail(timeout);
                }, patience);
                const look = () => {
                  if (!check()) {
                    waiting.push(look);
                    return;
                  }
                  clearTimeout(timer);
                  done();
                };
                look();
              });
            },
            close: () =>
              new Promise<void>((done) => {
                if (socket.destroyed) done();
                else socket.once('close', () => done()).destroy();
              }),
          };
          resolve(feed);
        }
        read();
      });
      socket.on('close', () => {
        if (feed) feed.ended = true;
        wake();
      });
      socket.on('error', reject);
    });
  }

  sign(path: string): string {
    if (!this.session) return path;
    this.counter += 1;
    return signTarget(this.session, `${path}&c=${this.counter}`);
  }

  part(text: string): void {
    this.socket?.write(text, 'latin1');
  }

  say(...lines: readonly string[]): void {
    this.part(lines.map((line) => `${line}\n`).join(''));
  }

  pause(): () => void {
    const { socket } = this;
    socket?.pause();
    return () => socket?.resume();
  }

  end(): void {
    this.socket?.end();
  }

  get(path: string): Promise<RawReply> {
    return rawGet(this.port, this.sign(path), [], this.host);
  }

  unsealed(feed: Feed): { kind: string; body: Buffer }[] {
    const { session } = this;
    if (!session) return [];
    return feed.of('S').flatMap((body) => {
      const inner = body.subarray(32);
      if (!mac(session, inner).equals(body.subarray(0, 32))) return [];
      return [{ kind: inner.toString('latin1', 0, 1), body: inner.subarray(1) }];
    });
  }

  drop(): void {
    this.socket?.destroy();
  }
}
