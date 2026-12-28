import type { Bitmap, Canvas, IconName, Rgb } from '@flightdeck/canvas';
import type { z } from 'zod';
import type { Card } from './card.ts';
import type { Format, Place } from './format.ts';
import type { Span } from './time.ts';

export const sdkVersion = 1;

export const categories = {
  sky: 'Sky',
  sports: 'Sports',
  home: 'Home',
  time: 'Time',
  weather: 'Weather',
  media: 'Music and TV',
  news: 'News and markets',
  looks: 'Looks and themes',
  tools: 'Tools',
} as const;

export type Category = keyof typeof categories;

export interface PanelSize {
  readonly width: number;
  readonly height: number;
}

export interface Palette {
  readonly accent: Rgb;
  readonly second: Rgb;
  readonly text: Rgb;
  readonly soft: Rgb;
  readonly dim: Rgb;
}

export interface ActiveTheme extends Palette {
  readonly id: string;
  readonly name: string;
}

export interface SceneTime {
  readonly t: number;
  readonly now: Date;
  readonly place: Place;
  readonly format: Format;
  readonly theme: ActiveTheme;
}

export interface Scene<Data> extends SceneTime {
  readonly data: Data;
  readonly seconds: number;
  readonly clock: string | null;
}

export interface ScreenItem<Data> {
  readonly id: string;
  readonly data: Data;
  readonly seconds?: number;
}

export interface Sample<Data> {
  readonly name: string;
  readonly data: Data;
  readonly now?: string;
}

export interface ScreenSpec<Data> {
  readonly name: string;
  readonly summary?: string;
  readonly seconds?: number;
  readonly background?: 'theme' | 'none';
  readonly still?: boolean | { readonly after: number };
  readonly samples: readonly Sample<Data>[];
  items(): readonly ScreenItem<Data>[];
  render(canvas: Canvas, scene: Scene<Data>): void;
  card?(scene: Scene<Data>): Card | undefined;
}

export interface AlertOptions {
  readonly id: string;
  readonly seconds?: number;
  readonly priority?: 'normal' | 'urgent';
  readonly cooldown?: Span;
  readonly expires?: Span;
}

export interface Screen<Data> {
  readonly id: string;
  readonly alert: (data: Data, options: AlertOptions) => void;
}

export interface JobOptions {
  readonly every: Span | (() => Span);
  readonly whileOff?: boolean;
  readonly timeout?: Span;
}

export interface Job {
  readonly refresh: () => void;
}

export interface SignalTypes {
  boolean: boolean;
  number: number;
  text: string;
}

export type SignalType = keyof SignalTypes;
export type SignalValue = SignalTypes[SignalType];

export interface SignalSpec<Type extends SignalType> {
  readonly name: string;
  readonly type: Type;
  readonly unit?: string;
  readonly choices?: readonly string[];
}

export interface Signal<Type extends SignalType> {
  readonly id: string;
  readonly value: SignalTypes[Type] | undefined;
  readonly set: (value: SignalTypes[Type] | undefined) => void;
}

export type ActionSource = 'dashboard' | 'automation' | 'hook' | 'agent';

export interface ActionCall {
  readonly source: ActionSource;
  readonly signal: AbortSignal;
}

export interface ActionSpec<Input extends z.ZodType> {
  readonly name: string;
  readonly summary?: string;
  readonly input: Input;
  readonly hidden?: boolean;
  readonly hook?: { readonly guide: string; readonly example?: z.input<Input> };
  run(input: z.output<Input>, call: ActionCall): unknown;
}

export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

export interface DateRange {
  readonly from: string;
  readonly to: string;
}

export interface Mask {
  readonly width: number;
  readonly height: number;
  has(x: number, y: number): boolean;
}

export interface ThemeSpec {
  readonly name: string;
  readonly summary?: string;
  readonly palette?: Partial<Palette>;
  readonly transition?: string;
  dates?(year: number): readonly DateRange[];
  background?(canvas: Canvas, scene: SceneTime): void;
  decorate?(canvas: Canvas, scene: SceneTime & { readonly content: Mask }): void;
}

export interface TransitionFrame {
  readonly from: Bitmap;
  readonly to: Bitmap;
  readonly part: number;
  readonly t: number;
}

export interface TransitionSpec {
  readonly name: string;
  readonly seconds: number;
  render(canvas: Canvas, frame: TransitionFrame): void;
}

export interface Log {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, cause?: unknown): void;
}

export type Json =
  null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json | undefined };

export interface Storage {
  get(key: string): unknown;
  get<Schema extends z.ZodType>(key: string, schema: Schema): z.output<Schema> | undefined;
  set(key: string, value: Json): void;
  delete(key: string): void;
}

export interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Json | string;
  readonly maxAge?: Span;
  readonly staleFor?: Span;
  readonly timeout?: Span;
  readonly private?: boolean;
}

export interface Fetcher {
  json<Schema extends z.ZodType>(
    url: string,
    schema: Schema,
    options?: RequestOptions,
  ): Promise<z.output<Schema>>;
  text(url: string, options?: RequestOptions): Promise<string>;
  bytes(url: string, options?: RequestOptions): Promise<Uint8Array>;
}

export type PictureSource = string | { readonly media: string } | { readonly bytes: Uint8Array };

export interface PictureOptions {
  readonly width: number;
  readonly height: number;
  readonly fit?: 'contain' | 'cover';
  readonly treatment?: 'logo' | 'photo' | 'none';
  readonly maxAge?: Span;
}

export interface Animation {
  readonly frames: readonly Bitmap[];
  readonly delays: readonly number[];
}

export interface Pictures {
  load(source: PictureSource, options: PictureOptions): Promise<Bitmap | null>;
  animation(source: PictureSource, options: PictureOptions): Promise<Animation | null>;
}

export interface Wall<Config = unknown> {
  readonly config: Config;
  readonly place: Place;
  readonly format: Format;
  readonly panel: PanelSize;
  readonly log: Log;
  readonly storage: Storage;
  readonly fetch: Fetcher;
  readonly pictures: Pictures;
  readonly stopping: AbortSignal;
  readonly now: () => Date;
  readonly needs: (message: string) => void;
  readonly screen: <Data>(id: string, spec: ScreenSpec<Data>) => Screen<Data>;
  readonly job: (id: string, options: JobOptions, run: (signal: AbortSignal) => unknown) => Job;
  readonly signal: <Type extends SignalType>(id: string, spec: SignalSpec<Type>) => Signal<Type>;
  readonly action: <Input extends z.ZodType>(id: string, spec: ActionSpec<Input>) => void;
  readonly options: (
    id: string,
    search: (query: string) => Promise<readonly Choice[]> | readonly Choice[],
  ) => void;
  readonly theme: (id: string, spec: ThemeSpec) => void;
  readonly transition: (id: string, spec: TransitionSpec) => void;
  readonly onStop: (run: () => unknown) => void;
}

export interface PluginDefinition<Config extends z.ZodObject> {
  readonly sdk: typeof sdkVersion;
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly icon: IconName;
  readonly category: Category;
  readonly network?: readonly string[];
  readonly pace?: Readonly<Record<string, Span>>;
  readonly config: Config;
  readonly credits?: readonly { readonly name: string; readonly url: string }[];
  upgrade?(config: Record<string, unknown>): Record<string, unknown>;
  setup(wall: Wall<z.output<Config>>): void;
}

export interface Plugin {
  readonly sdk: number;
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly icon: IconName;
  readonly category: Category;
  readonly network: readonly string[];
  readonly pace: Readonly<Record<string, Span>>;
  readonly config: z.ZodObject;
  readonly credits: readonly { readonly name: string; readonly url: string }[];
  upgrade?(config: Record<string, unknown>): Record<string, unknown>;
  setup(wall: Wall<never>): void;
}

export function definePlugin<Config extends z.ZodObject>(definition: PluginDefinition<Config>): Plugin {
  const { network = [], pace = {}, credits = [], ...rest } = definition;
  return { ...rest, network, pace, credits, setup: (wall) => definition.setup(wall) };
}
