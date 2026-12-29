import { createHash, randomBytes } from 'node:crypto';
import { type Settings, settings as settingsShape } from '@flightdeck/engine';
import { z } from 'zod';
import type { DataFolder, Disk } from './disk.ts';
import { replaceFile } from './disk.ts';
import { fillRefs, type FormNode, isRef, mapForm, type Path, refsIn } from './secrets.ts';

export class VaultError extends Error {
  override readonly name = 'VaultError';
}

export class ConflictError extends Error {
  override readonly name = 'ConflictError';
}

export class SecretUseError extends Error {
  override readonly name = 'SecretUseError';
  readonly path: Path;

  constructor(path: Path, message: string) {
    super(message);
    this.path = path;
  }
}

type SecretBook = Readonly<Record<string, Readonly<Record<string, string>>>>;

const secretBook = z.record(z.string(), z.record(z.string(), z.string()));

const wallBook = '@walls';
const wallKeyPattern = /^[0-9a-f]{64}$/;
const waitingMark = 'waiting:';

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

const write = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function parse<Schema extends z.ZodType>(path: string, text: string, schema: Schema): z.output<Schema> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    const place = cause instanceof Error ? /line \d+ column \d+/.exec(cause.message)?.[0] : undefined;
    const where = place === undefined ? '' : ` at ${place}`;
    throw new VaultError(`${path} is not valid JSON${where}. Fix it, or move it away to start fresh.`);
  }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new VaultError(
    `${path} is not right at "${issue?.path.join('.') ?? ''}": ${issue?.message ?? 'unknown problem'}. ` +
      'Fix it, or move it away to start fresh.',
  );
}

export interface PreparedConfig {
  readonly stored: Record<string, unknown>;
  readonly plain: Record<string, unknown>;
  readonly added: Readonly<Record<string, string>>;
}

export interface SaveOptions {
  readonly revision?: string | undefined;
  readonly added?: SecretBook;
}

export class Vault {
  readonly epoch = randomBytes(8).toString('hex');
  private readonly disk: Disk;
  private readonly files: Pick<DataFolder, 'settings' | 'secrets'>;
  private current: Settings;
  private book: SecretBook;
  private settingsText: string | undefined;
  private secretsText: string | undefined;
  private generation = 0;

  constructor(files: Pick<DataFolder, 'settings' | 'secrets'>, disk: Disk) {
    this.files = files;
    this.disk = disk;
    this.settingsText = disk.read(files.settings);
    this.secretsText = disk.read(files.secrets);
    this.current =
      this.settingsText === undefined
        ? settingsShape.parse({})
        : parse(files.settings, this.settingsText, settingsShape);
    this.book = this.secretsText === undefined ? {} : parse(files.secrets, this.secretsText, secretBook);
    if (this.settingsText !== undefined) this.tidy();
  }

  get settings(): Settings {
    return this.current;
  }

  get revision(): string {
    return digest(this.settingsText ?? '');
  }

  get version(): number {
    return this.generation;
  }

  get resolved(): { settings: Settings; secrets: Record<string, string[]> } {
    const plugins = Object.entries(this.current.plugins).map(([id, { on, config }]) => {
      const filled = fillRefs(config, (ref) => this.find(id, ref)) as Record<string, unknown>;
      return [id, { on, config: filled }] as const;
    });
    const secrets = Object.entries(this.current.plugins).map(([id, { config }]) => {
      const known = refsIn(config).map((ref) => this.find(id, ref));
      return [id, known.filter((secret) => secret !== undefined)] as const;
    });
    return {
      settings: { ...this.current, plugins: Object.fromEntries(plugins) },
      secrets: Object.fromEntries(secrets),
    };
  }

  lost(plugin: string): string[] {
    const refs = refsIn(this.current.plugins[plugin]?.config);
    return refs.filter((ref) => this.find(plugin, ref) === undefined);
  }

  prepare(plugin: string, form: FormNode | null, config: Record<string, unknown>): PreparedConfig {
    const added: Record<string, string> = {};
    const stored = mapForm(form, config, {
      secret: (value, path) => {
        if (isRef(value)) return this.find(plugin, value.$secret) === undefined ? '' : value;
        if (value === null || value === undefined || value === '') return '';
        if (typeof value !== 'string') throw new SecretUseError(path, 'This must be text.');
        const id = randomBytes(9).toString('base64url');
        added[id] = value;
        return { $secret: id };
      },
      plain: (value, path) => {
        if (isRef(value)) throw new SecretUseError(path, 'A saved secret belongs only in its own field.');
        return value;
      },
    }) as Record<string, unknown>;
    const plain = fillRefs(stored, (id) => added[id] ?? this.find(plugin, id)) as Record<string, unknown>;
    return { stored, plain, added };
  }

  save(change: (settings: Settings) => Settings, { revision, added = {} }: SaveOptions = {}): void {
    if (revision !== undefined && revision !== this.revision) {
      throw new ConflictError(
        'The settings changed in the meantime. Load them again, then repeat your change.',
      );
    }
    const { disk, files } = this;
    if (disk.read(files.settings) !== this.settingsText || disk.read(files.secrets) !== this.secretsText) {
      throw new ConflictError(
        'The settings files were changed outside Flightdeck. Restart Flightdeck to use them.',
      );
    }
    const next = settingsShape.parse(change(this.current));
    const text = write(next);
    if (text === this.settingsText) return;
    const plugins = [...new Set([...Object.keys(this.book), ...Object.keys(added)])];
    const union = plugins.map((plugin) => [plugin, { ...this.book[plugin], ...added[plugin] }] as const);
    if (Object.keys(added).length > 0) this.writeSecrets(Object.fromEntries(union));
    this.replace(files.settings, text);
    this.settingsText = text;
    this.current = next;
    this.generation += 1;
    this.tidy();
  }

  adopt(forms: ReadonlyMap<string, FormNode>): void {
    const found = Object.entries(this.current.plugins).flatMap(([id, { config }]) => {
      const form = forms.get(id);
      if (!form) return [];
      try {
        const { stored, added } = this.prepare(id, form, config);
        return Object.keys(added).length > 0 ? [{ id, stored, added }] : [];
      } catch (cause) {
        if (cause instanceof SecretUseError) return [];
        throw cause;
      }
    });
    if (found.length === 0) return;
    this.save(
      (settings) => ({
        ...settings,
        plugins: {
          ...settings.plugins,
          ...Object.fromEntries(
            found.map(({ id, stored }) => [id, { on: settings.plugins[id]?.on ?? false, config: stored }]),
          ),
        },
      }),
      { added: Object.fromEntries(found.map(({ id, added }) => [id, added])) },
    );
  }

  wallKey(id: string): string | undefined {
    const key = this.find(wallBook, id);
    return key !== undefined && wallKeyPattern.test(key) ? key : undefined;
  }

  waitingWallKey(id: string): string | undefined {
    const entry = this.find(wallBook, id);
    if (entry?.startsWith(waitingMark) !== true) return undefined;
    const key = entry.slice(waitingMark.length);
    return wallKeyPattern.test(key) ? key : undefined;
  }

  setWallKey(id: string, key: string | undefined, waiting = false): void {
    if (key !== undefined && !wallKeyPattern.test(key)) throw new VaultError('A wall key has 64 hex digits.');
    const entry = key !== undefined && waiting ? `${waitingMark}${key}` : key;
    if (this.find(wallBook, id) === entry) return;
    if (this.disk.read(this.files.secrets) !== this.secretsText) {
      throw new ConflictError(
        'The settings files were changed outside Flightdeck. Restart Flightdeck to use them.',
      );
    }
    const walls = Object.entries(this.book[wallBook] ?? {}).filter(([other]) => other !== id);
    if (entry !== undefined) walls.push([id, entry]);
    const others = Object.entries(this.book).filter(([book]) => book !== wallBook);
    if (walls.length > 0) others.push([wallBook, Object.fromEntries(walls)]);
    const settles = !waiting && key !== undefined && this.waitingWallKey(id) === key;
    const enrols = key !== undefined && !waiting && !settles;
    this.writeSecrets(Object.fromEntries(others), waiting, !enrols);
  }

  private find(plugin: string, ref: string): string | undefined {
    const known = this.book[plugin];
    return known && Object.hasOwn(known, ref) ? known[ref] : undefined;
  }

  private replace(path: string, text: string): void {
    try {
      replaceFile(this.disk, path, text);
    } catch (cause) {
      if (this.disk.read(path) !== text) throw cause;
    }
  }

  private writeSecrets(book: SecretBook, mustLast = false, renamed = true): void {
    const text = write(book);
    let unsynced: unknown;
    let replaced = false;
    try {
      replaceFile(this.disk, this.files.secrets, text, () => {
        replaced = true;
      });
    } catch (cause) {
      if (!(renamed && replaced) && this.disk.read(this.files.secrets) !== text) throw cause;
      unsynced = cause;
    }
    this.secretsText = text;
    this.book = book;
    if (mustLast && unsynced !== undefined) {
      throw new VaultError('The key file was written, but its folder could not be synced.', {
        cause: unsynced,
      });
    }
  }

  private tidy(): void {
    const kept: Record<string, Record<string, string>> = {};
    for (const [plugin, { config }] of Object.entries(this.current.plugins)) {
      for (const ref of refsIn(config)) {
        const secret = this.find(plugin, ref);
        if (secret !== undefined) (kept[plugin] ??= {})[ref] = secret;
      }
    }
    const walls = this.book[wallBook];
    if (walls && Object.keys(walls).length > 0) kept[wallBook] = { ...walls };
    const count = (book: SecretBook) => Object.values(book).flatMap((refs) => Object.keys(refs)).length;
    if (count(kept) === count(this.book)) return;
    try {
      this.writeSecrets(kept);
    } catch {
      return;
    }
  }
}
