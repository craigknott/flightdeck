import { type Bitmap, Canvas } from '@flightdeck/canvas';
import {
  type ActionSource,
  type Card,
  type Choice,
  createFormat,
  type Format,
  type Place,
  type Plugin,
  type Scene,
  type ScreenItem,
  type SignalValue,
} from '@flightdeck/sdk';
import { Lanes } from './fetcher.ts';
import { activeTheme, plainTheme } from './looks.ts';
import type { Requester } from './network.ts';
import { type AlertRequest, checkConfig, PluginInstance } from './plugins.ts';
import { SignalBoard } from './signals.ts';
import { openStore, type Store } from './store.ts';
import { quietWatch } from './watch.ts';

export interface TestRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
}

export type TestAnswer = Response | string | object | undefined;

export interface TestOptions {
  readonly config?: Record<string, unknown>;
  readonly secrets?: readonly string[];
  readonly place?: Partial<Omit<Place, 'rough'>>;
  readonly now?: string | number;
  readonly media?: Readonly<Record<string, Uint8Array>>;
  readonly store?: Store;
  readonly answer?: (request: TestRequest) => TestAnswer | Promise<TestAnswer>;
  readonly network?: Requester;
  readonly publicOnly?: boolean;
}

export interface TestLog {
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
}

export interface RenderOptions {
  readonly t?: number;
  readonly now?: string | number;
  readonly seconds?: number;
  readonly theme?: string;
  readonly clock?: string | null;
}

export interface TestHost {
  readonly instance: PluginInstance;
  readonly place: Place;
  readonly format: Format;
  readonly requests: readonly TestRequest[];
  readonly alerts: readonly AlertRequest[];
  readonly logs: readonly TestLog[];
  readonly store: Store;
  setNow(now: string | number): void;
  run(...jobs: string[]): Promise<void>;
  act(id: string, input?: unknown, source?: ActionSource): Promise<unknown>;
  search(id: string, query?: string): Promise<readonly Choice[]>;
  items(screen: string): readonly ScreenItem<unknown>[];
  signal(id: string): SignalValue | undefined;
  render(screen: string, data?: unknown, options?: RenderOptions): Bitmap;
  card(screen: string, data?: unknown, options?: RenderOptions): Card | undefined;
  stop(): Promise<void>;
}

export const testPlace: Place = {
  name: 'Home',
  latitude: 41.8819,
  longitude: -87.6278,
  rough: { latitude: 41.88, longitude: -87.63 },
  located: true,
  timezone: 'America/Chicago',
  units: 'imperial',
  hour12: true,
  locale: 'en-US',
};

const toResponse = (answer: TestAnswer): Response => {
  if (answer instanceof Response) return answer;
  if (answer === undefined) return new Response('not found', { status: 404 });
  return typeof answer === 'string' ? new Response(answer) : Response.json(answer);
};

export function hostPlugin(plugin: Plugin, options: TestOptions = {}): TestHost {
  const { config = {}, secrets = [], media = {}, answer, store = openStore(':memory:') } = options;
  const issues = checkConfig(plugin, config);
  if (issues[0])
    throw new Error(`The test's config is not right at ${issues[0].path.join('.')}: ${issues[0].message}`);
  const merged = { ...testPlace, ...options.place };
  const round = (value: number) => Math.round(value * 100) / 100;
  const place = {
    ...merged,
    rough: { latitude: round(merged.latitude), longitude: round(merged.longitude) },
  };
  const format = createFormat(place);
  const clock = { now: new Date(options.now ?? '2026-12-25T18:00:00Z') };
  const requests: TestRequest[] = [];
  const alerts: AlertRequest[] = [];
  const logs: TestLog[] = [];
  const signals = new SignalBoard();

  const request: Requester = async (url, init, reach) => {
    const asked: TestRequest = {
      url: new URL(url),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    requests.push(asked);
    return options.network ? options.network(url, init, reach) : toResponse(await answer?.(asked));
  };

  const instance = new PluginInstance(
    plugin,
    config,
    {
      store,
      lanes: new Lanes(options.network ? 1 : 0),
      media: { read: async (id) => media[id] },
      signals,
      panel: { width: 128, height: 64 },
      place,
      format,
      request,
      publicOnly: options.publicOnly,
      watch: quietWatch,
      now: () => new Date(clock.now),
      isOff: () => false,
      alert: (alert) => alerts.push(alert),
      log: (_plugin, level, message) => logs.push({ level, message }),
      changed: () => undefined,
    },
    secrets,
  );
  if (instance.error !== null) throw new Error(`setup() of "${plugin.id}" failed: ${instance.error}`);
  instance.start({ schedule: false });

  const stage = (
    screen: string,
    data: unknown,
    { t = 3, now, seconds, theme, clock: shown }: RenderOptions = {},
  ) => {
    const spec = instance.screens.get(screen);
    if (!spec) throw new Error(`"${plugin.id}" has no screen "${screen}".`);
    const chosen = data === undefined ? instance.items(screen)[0]?.data : data;
    if (chosen === undefined) throw new Error(`"${screen}" has no items to draw.`);
    const when = now === undefined ? new Date(clock.now) : new Date(now);
    const look = theme === undefined ? undefined : instance.themes.get(theme);
    const scene: Scene<unknown> = {
      data: chosen,
      t,
      seconds: seconds ?? spec.seconds ?? 10,
      now: when,
      clock: shown === undefined ? format.clock(when) : shown,
      place,
      format,
      theme: theme !== undefined && look ? activeTheme(`${plugin.id}/${theme}`, look) : plainTheme,
    };
    return { spec, scene };
  };

  return {
    instance,
    place,
    format,
    requests,
    alerts,
    logs,
    store,
    setNow: (now) => {
      clock.now = new Date(now);
    },
    run: async (...jobs) => {
      for (const job of jobs.length > 0 ? jobs : instance.jobNames) await instance.runJob(job);
    },
    act: (id, input = {}, source = 'dashboard') => instance.act(id, input, source),
    search: (id, query = '') => instance.search(id, query),
    items: (screen) => instance.items(screen),
    signal: (id) => signals.get(`${plugin.id}/${id}`),
    render: (screen, data, options) => {
      const { spec, scene } = stage(screen, data, options);
      const canvas = new Canvas(128, 64);
      spec.render(canvas, scene);
      return canvas.bitmap;
    },
    card: (screen, data, options) => {
      const { spec, scene } = stage(screen, data, options);
      return spec.card?.(scene);
    },
    stop: () => instance.stop(),
  };
}
