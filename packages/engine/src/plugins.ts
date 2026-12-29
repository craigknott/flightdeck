import {
  type ActionSource,
  type ActionSpec,
  type AlertOptions,
  type Choice,
  type Format,
  type JobOptions,
  type Json,
  type Log,
  type PanelSize,
  type Place,
  type Plugin,
  type Screen,
  type ScreenItem,
  type ScreenSpec,
  sdkVersion,
  type SignalSpec,
  type SignalType,
  type SignalTypes,
  type ThemeSpec,
  type TransitionSpec,
  type Wall,
  z,
} from '@flightdeck/sdk';
import { createFetcher, type Lanes } from './fetcher.ts';
import { JobRunner, type JobState } from './jobs.ts';
import type { Requester } from './network.ts';
import { createPictures, type Media } from './pictures.ts';
import { pluginId } from './settings.ts';
import { isStillMark } from './show.ts';
import type { SignalBoard } from './signals.ts';
import type { Store } from './store.ts';
import type { Watch } from './watch.ts';
import { messageOf, Secrets, work } from './work.ts';

export interface AlertRequest {
  readonly screen: string;
  readonly data: unknown;
  readonly options: AlertOptions;
}

export interface Services {
  readonly store: Store;
  readonly lanes: Lanes;
  readonly media: Media;
  readonly signals: SignalBoard;
  readonly panel: PanelSize;
  readonly place: Place;
  readonly format: Format;
  readonly request: Requester;
  readonly publicOnly?: boolean;
  readonly watch: Watch;
  readonly now: () => Date;
  readonly isOff: () => boolean;
  readonly alert: (request: AlertRequest) => void;
  readonly log: (plugin: string, level: 'info' | 'warn' | 'error', message: string) => void;
  readonly changed: () => void;
}

type Phase = 'setup' | 'listed' | 'running' | 'stopped';

export type PluginStatus = 'off' | 'needs-setup' | 'running' | 'broken' | 'held';

interface RegisteredJob {
  readonly options: JobOptions;
  readonly run: (signal: AbortSignal) => unknown;
}

const thingId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'Use small letters, digits and dashes.');
const pluginShape = z.object({
  sdk: z.literal(
    sdkVersion,
    `This plugin was made for another version of Flightdeck. It needs "sdk: ${sdkVersion}".`,
  ),
  id: pluginId,
  name: z.string().trim().min(1).max(60),
  summary: z.string().trim().min(1).max(300),
  icon: z.string().min(1),
  category: z.string().min(1),
  network: z.array(z.string().min(1)),
  config: z.instanceof(z.ZodObject, { error: 'The plugin needs "config: z.object({...})".' }),
  setup: z.function(),
});

export function checkPlugin(value: unknown, source: string): Plugin {
  const result = pluginShape.safeParse(value);
  if (result.success) return value as Plugin;
  const issue = result.error.issues[0];
  const place = issue?.path.join('.');
  throw new Error(
    `${source} is not a plugin${place ? ` (${place})` : ''}: ${issue?.message ?? 'unknown problem'}`,
  );
}

export interface ReadConfig {
  readonly config: Record<string, unknown>;
  readonly problems: readonly string[];
}

export function readConfig(plugin: Plugin, stored: Readonly<Record<string, unknown>>): ReadConfig {
  const problems: string[] = [];
  let answers: Record<string, unknown> = { ...stored };
  if (plugin.upgrade) {
    try {
      answers = plugin.upgrade(structuredClone(answers));
    } catch (cause) {
      problems.push(`Older settings could not be upgraded: ${messageOf(cause)}`);
    }
  }
  const whole = plugin.config.safeParse(answers);
  if (whole.success) return { config: whole.data, problems };
  for (const issue of whole.error.issues) {
    const name = String(issue.path[0] ?? '');
    if (!(name in answers)) continue;
    delete answers[name];
    problems.push(`"${name}" was not usable and has its default value: ${issue.message}`);
  }
  return { config: plugin.config.parse(answers), problems };
}

export interface ConfigIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export function checkConfig(plugin: Plugin, config: Readonly<Record<string, unknown>>): ConfigIssue[] {
  const result = plugin.config.safeParse(config);
  if (result.success) return [];
  return result.error.issues.map(({ path, message }) => ({
    path: path.map((part) => (typeof part === 'number' ? part : String(part))),
    message,
  }));
}

const longestMessage = 400;
const setupName = 'setup()';

export class PluginInstance {
  readonly plugin: Plugin;
  readonly screens = new Map<string, ScreenSpec<unknown>>();
  readonly signals = new Map<string, SignalSpec<SignalType>>();
  readonly actions = new Map<string, ActionSpec<z.ZodType>>();
  readonly searches = new Map<string, (query: string) => Promise<readonly Choice[]> | readonly Choice[]>();
  readonly themes = new Map<string, ThemeSpec>();
  readonly transitions = new Map<string, TransitionSpec>();
  readonly problems: string[] = [];
  private readonly jobs = new Map<string, RegisteredJob>();
  private readonly runners = new Map<string, JobRunner>();
  private readonly stops: (() => unknown)[] = [];
  private readonly services: Services;
  private readonly stopper = new AbortController();
  private readonly secrets: Secrets;
  private phase: Phase = 'setup';
  private missing: string | null = null;
  private failure: string | null = null;

  constructor(
    plugin: Plugin,
    stored: Readonly<Record<string, unknown>>,
    services: Services,
    secrets: readonly string[],
  ) {
    this.plugin = plugin;
    this.services = services;
    this.secrets = new Secrets(secrets);
    try {
      const { config, problems } = readConfig(plugin, stored);
      this.problems.push(...problems.map((problem) => this.clean(problem)));
      const context = { plugin: plugin.id, name: setupName, signal: this.stopper.signal };
      work.run(context, () =>
        services.watch.during(plugin.id, () => plugin.setup(this.wall(config) as Wall<never>)),
      );
    } catch (cause) {
      this.failure ??= this.clean(messageOf(cause));
    }
    this.phase = 'listed';
  }

  get needs(): string | null {
    return this.missing;
  }

  get error(): string | null {
    return this.failure;
  }

  get active(): boolean {
    return this.phase === 'running' && this.missing === null && this.failure === null;
  }

  get jobStates(): JobState[] {
    return [...this.runners.values()].map((runner) => runner.state);
  }

  start({ schedule = true }: { schedule?: boolean } = {}): void {
    if (this.phase !== 'listed' || this.failure !== null) return;
    this.phase = 'running';
    const { signals, isOff, changed, watch } = this.services;
    for (const [id, spec] of this.signals) signals.add(this.plugin.id, id, spec);
    if (this.missing !== null) return;
    for (const [id, job] of this.jobs) {
      const runner = new JobRunner({
        plugin: this.plugin.id,
        id,
        options: job.options,
        run: (signal) => watch.during(this.plugin.id, () => job.run(signal)),
        stopping: this.stopper.signal,
        isOff,
        describe: (cause) => this.clean(messageOf(cause)),
        report: (message) => this.write('warn', `${id}: ${message}`),
        changed,
      });
      this.runners.set(id, runner);
      if (schedule) runner.start();
    }
  }

  async runJob(id: string): Promise<void> {
    const runner = this.runners.get(id);
    if (!runner) throw new Error(`${this.plugin.name} has no running job "${id}".`);
    await runner.attempt();
  }

  get jobNames(): string[] {
    return [...this.jobs.keys()];
  }

  async stop(): Promise<void> {
    if (this.phase === 'stopped') return;
    const wasRunning = this.phase === 'running';
    this.phase = 'stopped';
    this.stopper.abort(new Error(`${this.plugin.name} was stopped`));
    for (const runner of this.runners.values()) runner.stop();
    if (!wasRunning) return;
    this.services.signals.removeAll(this.plugin.id);
    for (const stop of this.stops) {
      try {
        await this.services.watch.during(this.plugin.id, stop);
      } catch (cause) {
        this.services.log(this.plugin.id, 'warn', `Stopping: ${this.clean(messageOf(cause))}`);
      }
    }
  }

  wake(): void {
    for (const runner of this.runners.values()) runner.wake();
  }

  refresh(job?: string): void {
    for (const [id, runner] of this.runners) if (job === undefined || job === id) runner.refresh();
  }

  items(screen: string): readonly ScreenItem<unknown>[] {
    const spec = this.screens.get(screen);
    if (!spec || !this.active) return [];
    return this.services.watch.during(this.plugin.id, () => spec.items());
  }

  async act(id: string, input: unknown, source: ActionSource): Promise<unknown> {
    const spec = this.actions.get(id);
    if (!spec) throw new InputError(`${this.plugin.name} has no action "${id}".`);
    if (!this.active) throw new InputError(this.missing ?? this.failure ?? `${this.plugin.name} is off.`);
    const parsed = spec.input.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const place = issue?.path.join('.');
      throw new InputError(`${place ? `${place}: ` : ''}${issue?.message ?? 'The input is not right.'}`);
    }
    const signal = AbortSignal.any([this.stopper.signal, AbortSignal.timeout(20_000)]);
    return work.run({ plugin: this.plugin.id, name: id, signal }, async () =>
      this.services.watch.during(this.plugin.id, () => spec.run(parsed.data, { source, signal })),
    );
  }

  async search(id: string, query: string): Promise<readonly Choice[]> {
    const search = this.searches.get(id);
    if (!search) throw new InputError(`${this.plugin.name} has no list "${id}".`);
    const signal = AbortSignal.any([this.stopper.signal, AbortSignal.timeout(20_000)]);
    return work.run({ plugin: this.plugin.id, name: id, signal }, async () =>
      this.services.watch.during(this.plugin.id, () => search(query)),
    );
  }

  private clean(message: string): string {
    const text = this.secrets.hide(message);
    return text.length > longestMessage ? `${text.slice(0, longestMessage)}...` : text;
  }

  private write(level: 'info' | 'warn' | 'error', message: string): void {
    if (this.phase !== 'stopped') this.services.log(this.plugin.id, level, this.clean(message));
  }

  private once<Value>(kind: string, map: Map<string, Value>, id: string, value: Value): void {
    if (this.phase !== 'setup') throw new Error(`Register the ${kind} "${id}" inside setup().`);
    if (!thingId.safeParse(id).success)
      throw new Error(`"${id}" cannot name a ${kind}. Use small letters, digits and dashes.`);
    if (map.has(id)) throw new Error(`There are two ${kind}s named "${id}".`);
    map.set(id, value);
  }

  private wall(config: unknown): Wall<unknown> {
    const { plugin, services } = this;
    const { store, lanes, media, signals, panel, place, format, request } = services;
    const working = (what: string) => {
      const during = this.phase === 'setup';
      if (!during && work.getStore()?.name !== setupName) return;
      const message = `setup() only registers things. Move ${what} into a job.`;
      if (during) this.failure = message;
      throw new Error(message);
    };
    const log: Log = {
      info: (message) => this.write('info', message),
      warn: (message) => this.write('warn', message),
      error: (message, cause) =>
        this.write('error', cause === undefined ? message : `${message}: ${messageOf(cause)}`),
    };
    const fetcher = createFetcher({
      plugin: plugin.id,
      hosts: plugin.network,
      pace: plugin.pace,
      secrets: this.secrets,
      store,
      lanes,
      stopping: this.stopper.signal,
      request,
      publicOnly: services.publicOnly,
    });
    const pictures = createPictures({ fetch: fetcher, media, log });
    const serve = async <Result>(what: string, run: () => Promise<Result>): Promise<Result> => {
      working(what);
      try {
        return await run();
      } finally {
        services.watch.resumed(plugin.id);
      }
    };

    return {
      config,
      place,
      format,
      panel,
      log,
      stopping: this.stopper.signal,
      now: () => services.now(),
      storage: {
        get: (key: string, schema?: z.ZodType) => {
          const value = store.read(plugin.id, key);
          if (!schema) return value;
          const result = schema.safeParse(value);
          return result.success ? result.data : undefined;
        },
        set: (key: string, value: Json) => {
          working('saving');
          if (this.phase === 'running') store.write(plugin.id, key, value);
        },
        delete: (key: string) => {
          working('saving');
          if (this.phase === 'running') store.remove(plugin.id, key);
        },
      },
      fetch: {
        json: (url, schema, options) => serve('fetching', () => fetcher.json(url, schema, options)),
        text: (url, options) => serve('fetching', () => fetcher.text(url, options)),
        bytes: (url, options) => serve('fetching', () => fetcher.bytes(url, options)),
      },
      pictures: {
        load: (source, options) => serve('loading pictures', () => pictures.load(source, options)),
        animation: (source, options) => serve('loading pictures', () => pictures.animation(source, options)),
      },
      needs: (message) => {
        if (this.phase !== 'setup')
          throw new Error('Call needs() inside setup(). In a job, throw an error instead.');
        this.missing ??= this.clean(message);
      },
      screen: <Data>(id: string, spec: ScreenSpec<Data>): Screen<Data> => {
        if (spec.samples.length === 0) throw new Error(`The screen "${id}" needs at least one sample.`);
        if (!isStillMark(spec.still))
          throw new Error(
            `The screen "${id}": "still" needs a time from 0 up, as { after: seconds }, or true.`,
          );
        this.once('screen', this.screens, id, spec as unknown as ScreenSpec<unknown>);
        const key = `${plugin.id}/${id}`;
        return {
          id: key,
          alert: (data, options) => {
            working('alerts');
            if (this.active) services.alert({ screen: key, data, options });
          },
        };
      },
      job: (id, options, run) => {
        this.once('job', this.jobs, id, { options, run });
        return { refresh: () => this.runners.get(id)?.refresh() };
      },
      signal: <Type extends SignalType>(id: string, spec: SignalSpec<Type>) => {
        this.once('signal', this.signals, id, spec);
        const key = `${plugin.id}/${id}`;
        return {
          id: key,
          get value() {
            return signals.get(key) as SignalTypes[Type] | undefined;
          },
          set: (value: SignalTypes[Type] | undefined) => {
            working('setting a signal');
            if (this.phase === 'running') signals.set(key, value);
          },
        };
      },
      action: (id, spec) => this.once('action', this.actions, id, spec as unknown as ActionSpec<z.ZodType>),
      options: (id, search) => this.once('list', this.searches, id, search),
      theme: (id, spec) => this.once('theme', this.themes, id, spec),
      transition: (id, spec) => this.once('transition', this.transitions, id, spec),
      onStop: (run) => {
        if (this.phase === 'setup') this.stops.push(run);
        else throw new Error('Call onStop() inside setup().');
      },
    };
  }
}

export class InputError extends Error {
  override readonly name = 'InputError';
}
