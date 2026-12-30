import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { type Disk, replaceFile } from './disk.ts';
import {
  hashPassword,
  isPassword,
  longestPassword,
  passwordRecord,
  type PasswordRecord,
  shortestPassword,
} from './password.ts';
import { Throttle } from './throttle.ts';

const hookScope = z
  .string()
  .regex(/^hook:[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/)
  .transform((scope) => scope as `hook:${string}/${string}`);
export const scope = z.union([z.enum(['read', 'control', 'hooks']), hookScope]);
export type Scope = z.output<typeof scope>;

export const wallId = z.string().regex(/^[0-9a-f]{6}$/, 'A wall has a number of six digits from 0 to f.');
export const wallLocation = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const sessionRecord = z.object({ id: z.string(), label: z.string(), created: z.number(), seen: z.number() });
const tokenRecord = z.object({
  id: z.string(),
  hash: z.string(),
  name: z.string(),
  scope,
  input: z.record(z.string(), z.json()),
  inUrl: z.boolean(),
  created: z.number(),
  used: z.number().nullable(),
  expires: z.number().nullable(),
});
const wallRecord = z.object({
  id: wallId,
  name: z.string(),
  approved: z.number(),
  address: z.string().nullable().default(null),
  update: z.string().nullable().default(null),
  secured: z.boolean().default(false),
  location: wallLocation.nullable().default(null),
});
const accessFile = z.object({
  version: z.literal(1),
  password: passwordRecord.nullable(),
  sessions: z.array(sessionRecord),
  tokens: z.array(tokenRecord),
  walls: z.array(wallRecord),
});

type AccessFile = z.output<typeof accessFile>;
export type Session = z.output<typeof sessionRecord>;
export type Token = z.output<typeof tokenRecord>;
export type Wall = z.output<typeof wallRecord>;
export type WallChange = Partial<Pick<Wall, 'name' | 'update' | 'location'>>;

export type Caller =
  { readonly kind: 'owner'; readonly session: Session } | { readonly kind: 'token'; readonly token: Token };

export type Revocation =
  | { readonly kind: 'session' | 'token'; readonly id: string }
  | { readonly kind: 'wall'; readonly id: string; readonly saved: boolean };

export type WallSaved = 'saved' | 'landed' | 'absent' | 'unknown';

export class AccessError extends Error {
  override readonly name = 'AccessError';
}

export class ThrottledError extends Error {
  override readonly name = 'ThrottledError';
  readonly seconds: number;

  constructor(ms: number) {
    const seconds = Math.ceil(ms / 1000);
    super(`Too many wrong tries. Wait ${seconds} seconds, then try again.`);
    this.seconds = seconds;
  }
}

export interface AccessOptions {
  readonly file: string;
  readonly codeFile: string;
  readonly disk: Disk;
  readonly now?: () => number;
  readonly cost?: number;
  readonly hosted?: boolean;
}

const day = 86_400_000;
const sessionLife = 90 * day;
const noteEvery = 3_600_000;
const mostSessions = 50;
const mostTokens = 100;
const codeLetters = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const tokenStart = 'fd_';
const everyone = 'everyone';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const textOf = (file: AccessFile) => `${JSON.stringify(file, null, 2)}\n`;

const newCode = () => {
  const letters = Array.from({ length: 8 }, () => codeLetters[randomInt(codeLetters.length)]).join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
};

const sameText = (one: string, two: string) =>
  timingSafeEqual(Buffer.from(digest(one)), Buffer.from(digest(two)));

export class Access extends EventEmitter<{ revoked: [Revocation]; changed: [] }> {
  private readonly options: AccessOptions;
  private readonly now: () => number;
  private readonly cost: number;
  private readonly hosted: boolean;
  private readonly tries: Throttle;
  private readonly allTries: Throttle;
  private file: AccessFile;
  private code: string | undefined;

  constructor(options: AccessOptions) {
    super();
    const { disk, file, now = Date.now, cost = 2 ** 17, hosted = false } = options;
    this.options = options;
    this.now = now;
    this.cost = cost;
    this.hosted = hosted;
    this.tries = new Throttle({ free: 5, first: 5000, longest: 15 * 60_000 }, now);
    this.allTries = new Throttle({ free: 60, first: 1000, longest: 60_000 }, now);
    const text = disk.read(file);
    this.file = text === undefined ? this.empty() : this.parse(text);
    if (!hosted && this.file.password === null) {
      this.code = newCode();
      replaceFile(disk, options.codeFile, `${this.code}\n`);
    }
  }

  get setupCode(): string | undefined {
    return this.code;
  }

  get sessions(): readonly Session[] {
    return this.file.sessions.filter((session) => this.isFresh(session));
  }

  get tokens(): readonly Token[] {
    return this.file.tokens;
  }

  get walls(): readonly Wall[] {
    return this.file.walls;
  }

  async setUp(code: string, password: string, label: string, client: string): Promise<string> {
    if (this.hosted) throw new AccessError('Passwords are not used in a hosted home.');
    const wanted = this.code;
    if (wanted === undefined) throw new AccessError('Flightdeck already has a password. Sign in instead.');
    this.checkTries(client);
    const typed = code.toUpperCase().replaceAll(/[^0-9A-Z]/g, '');
    if (!sameText(typed, wanted.replace('-', ''))) {
      this.failed(client);
      throw new AccessError('This is not the setup code. It is in the terminal where Flightdeck started.');
    }
    const record = await this.newPassword(password);
    if (this.code !== wanted) throw new AccessError('Flightdeck already has a password. Sign in instead.');
    this.write({ ...this.file, password: record });
    this.code = undefined;
    this.tries.pass(client);
    this.options.disk.remove(this.options.codeFile);
    return this.startSession(label);
  }

  async signIn(password: string, label: string, client: string): Promise<string> {
    if (this.hosted) throw new AccessError('Passwords are not used in a hosted home.');
    await this.checkPassword(password, client);
    return this.startSession(label);
  }

  createSession(label: string): string {
    return this.startSession(label);
  }

  async changePassword(before: string, after: string, keep: string, client: string): Promise<void> {
    if (this.hosted) throw new AccessError('Passwords are not used in a hosted home.');
    await this.checkPassword(before, client);
    const password = await this.newPassword(after);
    const leaving = this.file.sessions.filter(({ id }) => id !== keep);
    this.write({ ...this.file, password, sessions: this.file.sessions.filter(({ id }) => id === keep) });
    for (const { id } of leaving) this.emit('revoked', { kind: 'session', id });
    this.emit('changed');
  }

  session(secret: string): Session | undefined {
    const id = digest(secret);
    const found = this.file.sessions.find((session) => session.id === id);
    if (!found || !this.isFresh(found)) return undefined;
    const now = this.now();
    if (now - found.seen < noteEvery) return found;
    const seen = { ...found, seen: now };
    this.note({
      ...this.file,
      sessions: this.file.sessions.map((other) => (other === found ? seen : other)),
    });
    return seen;
  }

  token(secret: string): Token | undefined {
    if (!secret.startsWith(tokenStart)) return undefined;
    const hash = digest(secret);
    const found = this.file.tokens.find((token) => token.hash === hash);
    const now = this.now();
    if (!found || (found.expires !== null && found.expires <= now)) return undefined;
    if (found.used !== null && now - found.used < noteEvery) return found;
    const used = { ...found, used: now };
    this.note({ ...this.file, tokens: this.file.tokens.map((other) => (other === found ? used : other)) });
    return used;
  }

  isValid(caller: Caller): boolean {
    if (caller.kind === 'owner') return this.sessions.some(({ id }) => id === caller.session.id);
    const token = this.file.tokens.find(({ id }) => id === caller.token.id);
    return token !== undefined && (token.expires === null || token.expires > this.now());
  }

  signOut(id: string): void {
    this.revoke('session', id, {
      ...this.file,
      sessions: this.file.sessions.filter((session) => session.id !== id),
    });
  }

  signOutOthers(keep: string): void {
    const leaving = this.file.sessions.filter(({ id }) => id !== keep);
    this.file = { ...this.file, sessions: this.file.sessions.filter(({ id }) => id === keep) };
    for (const { id } of leaving) this.emit('revoked', { kind: 'session', id });
    this.write(this.file);
  }

  signOutAll(): void {
    const leaving = this.file.sessions;
    if (leaving.length === 0) return;
    this.file = { ...this.file, sessions: [] };
    for (const { id } of leaving) this.emit('revoked', { kind: 'session', id });
    this.emit('changed');
    this.write(this.file);
  }

  createToken(wish: Pick<Token, 'name' | 'scope' | 'input' | 'inUrl' | 'expires'>): {
    secret: string;
    token: Token;
  } {
    if (this.file.tokens.length >= mostTokens) {
      throw new AccessError(`There are ${mostTokens} keys already. Remove one that you no longer use.`);
    }
    const secret = tokenStart + randomBytes(32).toString('base64url');
    const token: Token = {
      ...wish,
      id: randomBytes(6).toString('hex'),
      hash: digest(secret),
      created: this.now(),
      used: null,
    };
    this.write({ ...this.file, tokens: [...this.file.tokens, token] });
    this.emit('changed');
    return { secret, token };
  }

  revokeToken(id: string): void {
    this.revoke('token', id, { ...this.file, tokens: this.file.tokens.filter((token) => token.id !== id) });
  }

  wall(id: string): Wall | undefined {
    return this.file.walls.find((wall) => wall.id === id);
  }

  approveWall(
    id: string,
    name: string,
    address: string | null,
    secured = false,
    update: string | null = null,
  ): void {
    const location = this.wall(id)?.location ?? null;
    const wall: Wall = { id, name, approved: this.now(), address, update, secured, location };
    this.write({ ...this.file, walls: [...this.file.walls.filter((other) => other.id !== id), wall] });
    this.emit('changed');
  }

  recordWall(id: string, name: string): WallSaved {
    const location = this.wall(id)?.location ?? null;
    const wall: Wall = {
      id,
      name,
      approved: this.now(),
      address: null,
      update: null,
      secured: true,
      location,
    };
    const next = { ...this.file, walls: [...this.file.walls.filter((other) => other.id !== id), wall] };
    let saved: WallSaved = 'saved';
    try {
      this.write(next);
    } catch {
      saved = this.found(id, textOf(next));
      if (saved !== 'landed') return saved;
      this.file = next;
    }
    this.emit('changed');
    return saved;
  }

  private found(id: string, text: string): 'landed' | 'absent' | 'unknown' {
    try {
      const onDisk = this.options.disk.read(this.options.file);
      if (onDisk === text) return 'landed';
      if (onDisk === undefined) return 'absent';
      const { walls } = accessFile.parse(JSON.parse(onDisk));
      return walls.some((wall) => wall.id === id) ? 'unknown' : 'absent';
    } catch {
      return 'unknown';
    }
  }

  trustsWall(id: string, address: string): boolean {
    const wall = this.wall(id);
    return wall !== undefined && (wall.address === null || wall.address === address);
  }

  changeWall(id: string, change: WallChange): void {
    if (!this.wall(id)) throw new AccessError('This wall is not approved.');
    this.write({
      ...this.file,
      walls: this.file.walls.map((wall) => (wall.id === id ? { ...wall, ...change } : wall)),
    });
    this.emit('changed');
  }

  secureWall(id: string, secured: boolean): void {
    const wall = this.wall(id);
    if (!wall || wall.secured === secured) return;
    this.write({
      ...this.file,
      walls: this.file.walls.map((other) => (other.id === id ? { ...other, secured } : other)),
    });
    this.emit('changed');
  }

  removeWall(id: string): void {
    const next = { ...this.file, walls: this.file.walls.filter((wall) => wall.id !== id) };
    let saved = false;
    this.file = next;
    try {
      this.write(next);
      saved = true;
    } finally {
      this.emit('revoked', { kind: 'wall', id, saved });
      this.emit('changed');
    }
  }

  forgetPassword(): void {
    this.write({ ...this.file, password: null, sessions: [] });
  }

  attempt<T>(client: string, run: () => T, outcome: (result: T) => 'pass' | 'fail' | 'keep'): T {
    this.checkTries(client);
    const result = run();
    const verdict = outcome(result);
    if (verdict === 'fail') this.failed(client);
    else if (verdict === 'pass') this.tries.pass(client);
    return result;
  }

  private empty(): AccessFile {
    return { version: 1, password: null, sessions: [], tokens: [], walls: [] };
  }

  private parse(text: string): AccessFile {
    const { file } = this.options;
    try {
      return accessFile.parse(JSON.parse(text));
    } catch {
      throw new AccessError(
        `${file} cannot be read. Move it away to start with a new password, new keys, and new walls.`,
      );
    }
  }

  private isFresh({ seen }: Session): boolean {
    return this.now() - seen < sessionLife;
  }

  private checkTries(client: string): void {
    const wait = Math.max(this.tries.wait(client), this.allTries.wait(everyone));
    if (wait > 0) throw new ThrottledError(wait);
  }

  private failed(client: string): void {
    this.tries.fail(client);
    this.allTries.fail(everyone);
  }

  private async checkPassword(password: string, client: string): Promise<void> {
    const record = this.file.password;
    if (record === null) throw new AccessError('Flightdeck has no password yet. Set it up first.');
    this.checkTries(client);
    this.failed(client);
    const right = password.length <= longestPassword && (await isPassword(password, record));
    if (!right) throw new AccessError('This password is not right.');
    if (this.file.password !== record) throw new AccessError('The password was changed just now.');
    this.tries.pass(client);
    this.allTries.pass(everyone);
  }

  private async newPassword(password: string): Promise<PasswordRecord> {
    if (password.length < shortestPassword) {
      throw new AccessError(`Use a password with at least ${shortestPassword} characters.`);
    }
    if (password.length > longestPassword) {
      throw new AccessError(`Use a password with at most ${longestPassword} characters.`);
    }
    return hashPassword(password, this.cost);
  }

  private startSession(label: string): string {
    const secret = randomBytes(32).toString('base64url');
    const now = this.now();
    const session: Session = { id: digest(secret), label: label.slice(0, 120), created: now, seen: now };
    const kept = this.sessions.toSorted((a, b) => b.seen - a.seen).slice(0, mostSessions - 1);
    this.write({ ...this.file, sessions: [...kept, session] });
    this.emit('changed');
    return secret;
  }

  private revoke(kind: 'session' | 'token', id: string, next: AccessFile): void {
    this.file = next;
    this.emit('revoked', { kind, id });
    this.emit('changed');
    this.write(next);
  }

  private write(next: AccessFile): void {
    replaceFile(this.options.disk, this.options.file, textOf(next));
    this.file = next;
  }

  private note(next: AccessFile): void {
    this.file = next;
    try {
      this.write(next);
    } catch {
      return;
    }
  }
}
