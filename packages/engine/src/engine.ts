import { EventEmitter } from 'node:events';
import { type Bitmap, toRgb565 } from '@flightdeck/canvas';
import {
  type ActionSource,
  categories,
  type Choice,
  createFormat,
  type Format,
  type Json,
  type Place,
  type ScreenItem,
  z,
} from '@flightdeck/sdk';
import { Lanes } from './fetcher.ts';
import { type Film, makeFilm } from './film.ts';
import type { JobState } from './jobs.ts';
import type { BrokenPlugin, Library, LoadedPlugin } from './loader.ts';
import { createRequester, type Requester } from './network.ts';
import type { Media } from './pictures.ts';
import {
  checkConfig,
  type ConfigIssue,
  InputError,
  PluginInstance,
  type PluginStatus,
  type Services,
} from './plugins.ts';
import { applyRules, type DisplayState } from './rules.ts';
import type { Settings } from './settings.ts';
import {
  type Audience,
  type Backdrop,
  type PlainPage,
  Show,
  type ShowContext,
  type ShowingState,
  type Shown,
  type Turn,
  type WallCard,
} from './show.ts';
import { SignalBoard } from './signals.ts';
import type { Store } from './store.ts';
import { quietWatch, type Watch } from './watch.ts';
import { messageOf, Secrets } from './work.ts';

export interface Configuration {
  readonly settings: Settings;
  readonly secrets: Readonly<Record<string, readonly string[]>>;
  readonly held: Readonly<Record<string, string>>;
}

export interface LogEntry {
  readonly at: number;
  readonly plugin: string;
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
}

export interface SignalInfo {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly unit: string | null;
  readonly choices: readonly string[] | null;
  readonly value: boolean | number | string | null;
}

export interface PluginInfo {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly icon: string;
  readonly category: string;
  readonly network: readonly string[];
  readonly credits: readonly { readonly name: string; readonly url: string }[];
  readonly builtIn: boolean;
  readonly status: PluginStatus;
  readonly message: string | null;
  readonly problems: readonly string[];
  readonly form: Json;
  readonly screens: readonly {
    readonly key: string;
    readonly name: string;
    readonly summary: string | null;
    readonly samples: readonly string[];
  }[];
  readonly themes: readonly {
    readonly key: string;
    readonly name: string;
    readonly summary: string | null;
    readonly dates: readonly { readonly from: string; readonly to: string }[];
  }[];
  readonly transitions: readonly { readonly key: string; readonly name: string }[];
  readonly actions: readonly {
    readonly key: string;
    readonly name: string;
    readonly summary: string | null;
    readonly hidden: boolean;
    readonly input: Json;
    readonly hook: { readonly guide: string; readonly example: Json } | null;
  }[];
  readonly signals: readonly {
    readonly key: string;
    readonly name: string;
    readonly type: string;
    readonly unit: string | null;
    readonly choices: readonly string[] | null;
  }[];
}

export interface EngineState {
  readonly at: number;
  readonly showing: ShowingState;
  readonly display: DisplayState;
  readonly automations: readonly string[];
  readonly signals: readonly SignalInfo[];
  readonly jobs: Readonly<Record<string, readonly JobState[]>>;
  readonly statuses: Readonly<
    Record<string, { readonly status: PluginStatus; readonly message: string | null }>
  >;
}

export interface EngineEvents {
  audience: [audience: Audience];
  card: [card: WallCard | null];
  film: [film: Film | null];
  frame: [picture: Uint8Array, turn?: Turn];
  page: [page: PlainPage];
  state: [state: EngineState];
  log: [entry: LogEntry];
}

export interface EngineOptions {
  readonly library: Library;
  readonly store: Store;
  readonly media: Media;
  readonly request?: Requester;
  readonly publicOnly?: boolean;
  readonly now?: () => number;
  readonly watch?: Watch;
  readonly life?: number;
}

export interface PreviewRequest {
  readonly screen: string;
  readonly sample?: number;
  readonly theme?: string;
  readonly t?: number;
  readonly frames?: number;
  readonly rate?: number;
}

interface Filming {
  readonly look: string;
  readonly hour: number;
  readonly owner: PluginInstance | undefined;
  maker: ReturnType<typeof makeFilm> | undefined;
}

const noCard = 'none';
const stateGap = 250;
const complaintGap = 60_000;
const roughDigits = 100;
const filmShare = 15;

const placeOf = ({ place }: Settings): Place => ({
  name: place.name,
  latitude: place.latitude ?? 0,
  longitude: place.longitude ?? 0,
  rough: {
    latitude: Math.round((place.latitude ?? 0) * roughDigits) / roughDigits,
    longitude: Math.round((place.longitude ?? 0) * roughDigits) / roughDigits,
  },
  located: place.latitude !== null && place.longitude !== null,
  timezone: place.timezone,
  units: place.units,
  hour12: place.hour12,
  locale: place.locale,
});

const pluginOf = (key: string) => key.split('/')[0] ?? '';

const asJson = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as Json;

const streamed = (name: string, reason: string) => `The theme "${name}" ${reason} Walls get it as pictures.`;

const formOf = (schema: z.ZodType) => asJson(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));

export class Engine extends EventEmitter<EngineEvents> {
  private readonly library: Library;
  private readonly store: Store;
  private readonly media: Media;
  private readonly request: Requester;
  private readonly publicOnly: boolean;
  private readonly clock: () => number;
  private readonly watch: Watch;
  private readonly lanes = new Lanes();
  private readonly signals = new SignalBoard(() => this.changed());
  private readonly instances = new Map<string, PluginInstance>();
  private readonly keys = new Map<string, string>();
  private secrets = new Secrets([]);
  private configuration: Configuration | undefined;
  private format: Format | undefined;
  private show: Show | undefined;
  private display: DisplayState = { on: true, brightness: 0, theme: 'auto', by: {} };
  private active: ReadonlySet<string> | undefined;
  private rulesAt = 0;
  private audience: Audience = { pictures: true, cards: false };
  private drawn: Bitmap | undefined;
  private last: Uint8Array | undefined;
  private lastCard: string | undefined;
  private lastPage: PlainPage | undefined;
  private film: Film | null | undefined;
  private filming: Filming | undefined;
  private filmedAt: number | undefined;
  private loop: NodeJS.Timeout | undefined;
  private stateTimer: NodeJS.Timeout | undefined;
  private pruner: NodeJS.Timeout | undefined;
  private running = false;
  private complaint = { message: '', at: 0 };
  private readonly life: number;

  constructor({
    library,
    store,
    media,
    request,
    publicOnly = false,
    now = Date.now,
    watch = quietWatch,
    life = 0,
  }: EngineOptions) {
    super();
    this.library = library;
    this.store = store;
    this.media = media;
    this.publicOnly = publicOnly;
    this.request = request ?? createRequester(undefined, publicOnly);
    this.clock = now;
    this.watch = watch;
    this.life = life;
  }

  configure(configuration: Configuration): void {
    const { settings, secrets, held } = configuration;
    this.configuration = configuration;
    this.secrets = new Secrets(Object.values(secrets).flat());
    const place = placeOf(settings);
    const format = createFormat(place);
    this.format = format;
    const surroundings = JSON.stringify([place, settings.panel]);
    for (const { plugin } of this.library.plugins) {
      const { on = false, config = {} } = settings.plugins[plugin.id] ?? {};
      const run = on && held[plugin.id] === undefined;
      const key = JSON.stringify([run, config, secrets[plugin.id] ?? [], surroundings]);
      if (this.keys.get(plugin.id) === key) continue;
      this.keys.set(plugin.id, key);
      const before = this.instances.get(plugin.id);
      void before?.stop();
      const instance = new PluginInstance(
        plugin,
        config,
        this.services(place, format, settings),
        secrets[plugin.id] ?? [],
      );
      this.instances.set(plugin.id, instance);
      if (instance.error !== null) this.note(plugin.id, 'error', instance.error);
      if (run) instance.start();
      else if (before) this.store.clearCache(plugin.id);
    }
    const context: ShowContext = {
      panel: settings.panel,
      place,
      format,
      display: settings.display,
      playlist: settings.playlist,
      instances: this.instances,
      rules: { format, signal: (name) => this.signals.get(name) },
      watch: this.watch,
      log: (plugin, level, message) => this.note(plugin, level, message),
    };
    if (this.show) this.show.update(context);
    else this.show = new Show(context, this.clock(), this.life);
    this.rulesAt = 0;
    this.changed();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.pruner = setInterval(() => this.store.prune(Date.now()), 3_600_000);
    this.pruner.unref();
    this.store.prune(Date.now());
    const step = () => {
      if (!this.running) return;
      const began = performance.now();
      try {
        this.tick();
        this.shoot(began + filmShare);
      } catch (cause) {
        this.complain(cause);
      }
      const gap = 1000 / (this.configuration?.settings.display.frameRate ?? 12);
      this.loop = setTimeout(step, Math.max(5, gap - (performance.now() - began)));
    };
    step();
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.loop);
    clearTimeout(this.stateTimer);
    clearInterval(this.pruner);
    this.stateTimer = undefined;
    await Promise.all([...this.instances.values()].map((instance) => instance.stop()));
  }

  setAudience(audience: Audience): void {
    this.last = undefined;
    this.lastPage = undefined;
    this.audience = audience;
    this.emit('audience', audience);
  }

  shoot(until: number, now = this.clock()): void {
    const backdrop = this.show && this.backdrop(this.show, now);
    if (!backdrop || !this.audience.films) return;
    const { look, hour, owner, name, scenery } = backdrop;
    if (this.filming?.hour !== hour) this.filming = { look, hour, owner, maker: makeFilm(scenery) };
    const { maker } = this.filming;
    if (!maker) return;
    const end = (film: Film | null, level: 'info' | 'warn', reason?: string) => {
      this.filming = { look, hour, owner, maker: undefined };
      this.filmedAt = now;
      this.keepFilm(film);
      if (reason !== undefined) this.note(pluginOf(look), level, streamed(name, reason));
    };
    try {
      do {
        const { done, value } = maker.next();
        if (!done) continue;
        if (typeof value === 'string') end(null, 'info', value);
        else end(value, 'info');
        return;
      } while (performance.now() < until);
    } catch (cause) {
      end(null, 'warn', `failed: ${messageOf(cause)}`);
    }
  }

  private backdrop(show: Show, now: number): Backdrop | undefined {
    const backdrop = show.backdrop(this.display, now);
    const isSame = this.filming?.look === backdrop?.look && this.filming?.owner === backdrop?.owner;
    if (!isSame || this.film === undefined) {
      this.filming = undefined;
      this.keepFilm(null);
    }
    return backdrop;
  }

  private keepFilm(film: Film | null): void {
    if (this.film !== undefined && this.film?.id === film?.id) return;
    this.film = film;
    if (!film) {
      this.last = this.lastPage = undefined;
      if (this.lastCard !== noCard) this.lastCard = undefined;
    }
    this.emit('film', film);
  }

  private reached(audience: Audience): Audience {
    if (this.film || !audience.films?.worn) return audience;
    return { cards: true, pictures: audience.pictures, films: { worn: false }, fades: audience.fades };
  }

  picture(): Uint8Array {
    const frame = this.tick(this.clock(), { ...this.audience, pictures: true });
    if (!frame) throw new Error('The engine drew no picture.');
    return frame;
  }

  tick(now = this.clock(), audience = this.audience): Uint8Array | undefined {
    const { show, configuration, format } = this;
    if (!show || !configuration || !format) throw new Error('Configure the engine before it runs.');
    if (now - this.rulesAt >= 1000 || now < this.rulesAt) this.applyRules(now);
    this.backdrop(show, now);
    const before = show.showing;
    this.watch.idle();
    const shown = show.tick(now, this.display, this.reached(audience), this.filmedAt);
    const after = show.showing;
    if (before.screen !== after.screen || before.item !== after.item || before.began !== after.began)
      this.changed();
    return this.send(shown);
  }

  check(plugin: string, config: Readonly<Record<string, unknown>>): ConfigIssue[] {
    const found = this.library.plugins.find((loaded) => loaded.plugin.id === plugin);
    if (!found) throw new InputError(`There is no plugin "${plugin}".`);
    return checkConfig(found.plugin, config);
  }

  async act(key: string, input: unknown, source: ActionSource): Promise<unknown> {
    const [plugin = '', id = ''] = key.split('/');
    const instance = this.instances.get(plugin);
    if (!instance) throw new InputError(`There is no action "${key}".`);
    return asJson(await this.discreetly(() => instance.act(id, input, source)));
  }

  async search(plugin: string, list: string, query: string): Promise<readonly Choice[]> {
    const instance = this.instances.get(plugin);
    if (!instance) throw new InputError(`There is no plugin "${plugin}".`);
    return this.discreetly(() => instance.search(list, query));
  }

  showNow(screen: string, options: { sample?: number; item?: string; seconds: number }): void {
    const { show } = this;
    const [plugin = '', id = ''] = screen.split('/');
    const instance = this.instances.get(plugin);
    const spec = instance?.screens.get(id);
    if (!show || !instance || !spec) throw new InputError(`There is no screen "${screen}".`);
    const now = this.clock();
    const live = options.sample === undefined ? instance.items(id) : [];
    const found = options.item === undefined ? live[0] : live.find((item) => item.id === options.item);
    const sample = spec.samples[options.sample ?? 0];
    const item: ScreenItem<unknown> | undefined =
      found ?? (sample && { id: `sample-${options.sample ?? 0}`, data: sample.data });
    if (!item) throw new InputError(`"${spec.name}" has nothing to show.`);
    show.ask(screen, item, found !== undefined, options.seconds, now);
    this.changed();
  }

  skip(): void {
    this.show?.skip(this.clock());
    this.changed();
  }

  refresh(plugin: string, job?: string): void {
    this.instances.get(plugin)?.refresh(job);
  }

  forget(plugin: string): void {
    this.store.forget(plugin);
    this.keys.delete(plugin);
    if (this.configuration) this.configure(this.configuration);
  }

  preview({ screen, sample = 0, theme = 'none', t = 3, frames = 1, rate = 12 }: PreviewRequest): Uint8Array {
    const { show, configuration } = this;
    const [plugin = '', id = ''] = screen.split('/');
    const spec = this.instances.get(plugin)?.screens.get(id);
    const chosen = spec?.samples[sample];
    if (!show || !configuration || !spec || !chosen)
      throw new InputError(`There is no sample ${sample} for "${screen}".`);
    const seconds = spec.seconds ?? configuration.settings.display.seconds;
    const now = chosen.now === undefined ? this.clock() : Date.parse(chosen.now);
    return this.strip(frames, (index) =>
      show.preview(screen, chosen.data, {
        t: t + index / rate,
        seconds,
        now: now + (index / rate) * 1000,
        theme,
      }),
    );
  }

  previewTheme(
    theme: string,
    { t = 3, frames = 1, rate = 12 }: { t?: number; frames?: number; rate?: number },
  ): Uint8Array {
    const { show } = this;
    if (!show) throw new Error('Configure the engine before it runs.');
    const now = this.clock();
    return this.strip(frames, (index) =>
      show.previewTheme(theme, t + index / rate, now + (index / rate) * 1000),
    );
  }

  catalogue(): PluginInfo[] {
    const infos = this.library.plugins.map((loaded) => this.describe(loaded));
    const loaded = new Set(infos.map(({ id }) => id));
    return [...infos, ...this.library.broken.filter(({ id }) => !loaded.has(id)).map(brokenInfo)];
  }

  state(): EngineState {
    const now = this.clock();
    return {
      at: now,
      showing: this.show?.showing ?? {
        kind: 'idle',
        screen: null,
        item: null,
        title: 'Starting',
        plugin: null,
        began: now,
        until: null,
      },
      display: this.display,
      automations: [...(this.active ?? [])],
      signals: this.signals.list().map(({ key, spec, value }) => ({
        key,
        name: spec.name,
        type: spec.type,
        unit: spec.unit ?? null,
        choices: spec.choices ?? null,
        value: value ?? null,
      })),
      jobs: Object.fromEntries([...this.instances].map(([id, instance]) => [id, instance.jobStates])),
      statuses: Object.fromEntries([...this.instances.keys()].map((id) => [id, this.statusOf(id)])),
    };
  }

  private complain(cause: unknown): void {
    const message = messageOf(cause);
    if (this.complaint.message === message && Date.now() - this.complaint.at < complaintGap) return;
    this.complaint = { message, at: Date.now() };
    this.note('flightdeck', 'error', `The picture could not be drawn: ${message}`);
  }

  private send({ picture, page, card, turn }: Shown): Uint8Array | undefined {
    const key = card ? JSON.stringify(card) : noCard;
    if (key !== this.lastCard) {
      this.lastCard = key;
      this.last = undefined;
      this.lastPage = undefined;
      this.emit('card', card ?? null);
    }
    const { lastPage } = this;
    if (page && (lastPage?.wears !== page.wears || Buffer.compare(lastPage.picture, page.picture) !== 0)) {
      this.lastPage = page;
      this.emit('page', { ...page, picture: Uint8Array.from(page.picture) });
    }
    if (!picture) return undefined;
    if (this.last && picture === this.drawn) return Uint8Array.from(this.last);
    this.drawn = picture;
    const frame = toRgb565(picture);
    if (this.last && Buffer.compare(this.last, frame) === 0) return frame;
    this.last = frame;
    this.emit('frame', Uint8Array.from(frame), turn);
    return Uint8Array.from(frame);
  }

  private strip(count: number, draw: (index: number) => Bitmap): Uint8Array {
    const pictures = Array.from({ length: count }, (_, index) => toRgb565(draw(index)));
    return Buffer.concat(pictures);
  }

  private applyRules(now: number): void {
    const { configuration, format } = this;
    if (!configuration || !format) return;
    this.rulesAt = now;
    const { automations, display } = configuration.settings;
    const context = { now: new Date(now), format, signal: (key: string) => this.signals.get(key) };
    const outcome = applyRules(automations, display, context, this.active);
    const before = this.display;
    this.display = outcome.display;
    this.active = outcome.active;
    if (outcome.display.on && !before.on) for (const instance of this.instances.values()) instance.wake();
    if (JSON.stringify(before) !== JSON.stringify(outcome.display)) this.changed();
    for (const { automation, effect } of outcome.fired) {
      const run = async () => {
        if (effect.type === 'show') this.showNow(effect.screen, { seconds: effect.seconds });
        else await this.act(effect.action, effect.input, 'automation');
      };
      run().catch((cause: unknown) =>
        this.note('flightdeck', 'warn', `"${automation.name}": ${messageOf(cause)}`),
      );
    }
  }

  private services(place: Place, format: Format, { panel }: Settings): Services {
    return {
      store: this.store,
      lanes: this.lanes,
      media: this.media,
      signals: this.signals,
      panel,
      place,
      format,
      request: this.request,
      publicOnly: this.publicOnly,
      now: () => new Date(this.clock()),
      isOff: () => !this.display.on,
      alert: (request) => {
        if (this.show?.alert(request, this.clock())) this.changed();
      },
      log: (plugin, level, message) => this.note(plugin, level, message),
      changed: () => this.changed(),
      watch: this.watch,
    };
  }

  note(plugin: string, level: LogEntry['level'], message: string): void {
    this.emit('log', { at: Date.now(), plugin, level, message: this.secrets.hide(message) });
  }

  private async discreetly<Result>(run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (cause) {
      const message = this.secrets.hide(messageOf(cause));
      throw cause instanceof InputError ? new InputError(message) : new Error(message);
    }
  }

  private changed(): void {
    if (!this.running || this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined;
      this.emit('state', this.state());
    }, stateGap);
  }

  private statusOf(id: string): { status: PluginStatus; message: string | null } {
    const instance = this.instances.get(id);
    const held = this.configuration?.held[id];
    if (held !== undefined) return { status: 'held', message: held };
    if (instance?.error) return { status: 'broken', message: instance.error };
    if (!this.configuration?.settings.plugins[id]?.on) return { status: 'off', message: null };
    return instance?.needs
      ? { status: 'needs-setup', message: instance.needs }
      : { status: 'running', message: null };
  }

  private describe({ plugin, builtIn }: LoadedPlugin): PluginInfo {
    const instance = this.instances.get(plugin.id);
    const key = (id: string) => `${plugin.id}/${id}`;
    const { date } = this.format?.local(this.clock()) ?? { date: '1970-01-01' };
    const list = <Value, Result>(
      map: ReadonlyMap<string, Value> | undefined,
      build: (id: string, value: Value) => Result,
    ) => [...(map ?? [])].map(([id, value]) => build(id, value));
    return {
      id: plugin.id,
      name: plugin.name,
      summary: plugin.summary,
      icon: plugin.icon,
      category: categories[plugin.category] ? plugin.category : 'tools',
      network: plugin.network,
      credits: plugin.credits,
      builtIn,
      ...this.statusOf(plugin.id),
      problems: instance?.problems ?? [],
      form: formOf(plugin.config),
      screens: list(instance?.screens, (id, { name, summary, samples }) => ({
        key: key(id),
        name,
        summary: summary ?? null,
        samples: samples.map((sample) => sample.name),
      })),
      themes: list(instance?.themes, (id, spec) => ({
        key: key(id),
        name: spec.name,
        summary: spec.summary ?? null,
        dates: [...(spec.dates?.(Number(date.slice(0, 4))) ?? [])],
      })),
      transitions: list(instance?.transitions, (id, { name }) => ({ key: key(id), name })),
      actions: list(instance?.actions, (id, { name, summary, hidden, input, hook }) => ({
        key: key(id),
        name,
        summary: summary ?? null,
        hidden: hidden ?? false,
        input: formOf(input),
        hook: hook ? { guide: hook.guide, example: asJson(hook.example) } : null,
      })),
      signals: list(instance?.signals, (id, { name, type, unit, choices }) => ({
        key: key(id),
        name,
        type,
        unit: unit ?? null,
        choices: choices ?? null,
      })),
    };
  }
}

const brokenInfo = ({ id, error, held }: BrokenPlugin): PluginInfo => ({
  id,
  name: id,
  summary: 'This plugin could not be loaded.',
  icon: 'alert',
  category: 'tools',
  network: [],
  credits: [],
  builtIn: false,
  status: held ? 'held' : 'broken',
  message: error,
  problems: [],
  form: null,
  screens: [],
  themes: [],
  transitions: [],
  actions: [],
  signals: [],
});
