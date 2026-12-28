import { type Bitmap, bitmap, Canvas, rgb, toRgb565 } from '@flightdeck/canvas';
import {
  type ActiveTheme,
  type Card,
  cardShape,
  type Format,
  type Palette,
  type PanelSize,
  type Place,
  type Scene,
  type ScreenItem,
  type ScreenSpec,
  type ThemeSpec,
  toMs,
  type TransitionSpec,
} from '@flightdeck/sdk';
import type { z } from 'zod';
import { blank, compose, maskOf } from './compositor.ts';
import type { Wears } from './film.ts';
import { Line } from './line.ts';
import { activeTheme, fade, idlePicture, plainTheme, themeOfTheDay } from './looks.ts';
import type { AlertRequest, PluginInstance } from './plugins.ts';
import { allHold, type DisplayState, type RuleContext } from './rules.ts';
import type { DisplaySettings, PlaylistEntry } from './settings.ts';
import type { Watch } from './watch.ts';
import { messageOf } from './work.ts';
import { addedBy, firstSecond, plainPage, type Scenery } from './worn.ts';

export type ShowingKind = 'turn' | 'alert' | 'asked' | 'idle';

interface Showing {
  readonly kind: ShowingKind;
  readonly screen: string;
  readonly entry: string | null;
  readonly urgent: boolean;
  readonly live: boolean;
  readonly began: number;
  readonly seconds: number;
  item: ScreenItem<unknown>;
  until: number;
}

interface Waiting {
  readonly request: AlertRequest;
  readonly expires: number;
  readonly urgent: boolean;
}

export interface ShowingState {
  readonly kind: ShowingKind;
  readonly screen: string | null;
  readonly item: string | null;
  readonly title: string;
  readonly plugin: string | null;
  readonly began: number;
  readonly until: number | null;
}

export interface Audience {
  readonly pictures: boolean;
  readonly cards: boolean;
  readonly films?: { readonly worn: boolean } | undefined;
  readonly fades?: boolean | undefined;
}

export interface Turn {
  readonly turn: number;
  readonly fade?: number | undefined;
}

export interface WallCard {
  readonly card: Card;
  readonly palette: Omit<Palette, 'dim'>;
  readonly wears?: Wears;
}

export interface PlainPage {
  readonly picture: Uint8Array;
  readonly wears: Wears;
  readonly turn?: Turn | undefined;
}

export interface Shown {
  readonly picture?: Bitmap | undefined;
  readonly page?: PlainPage | undefined;
  readonly card?: WallCard | undefined;
  readonly turn?: Turn | undefined;
}

export interface Backdrop {
  readonly look: string;
  readonly hour: number;
  readonly owner: PluginInstance | undefined;
  readonly name: string;
  readonly scenery: Scenery;
}

export interface ShowContext {
  readonly panel: PanelSize;
  readonly place: Place;
  readonly format: Format;
  readonly display: DisplaySettings;
  readonly playlist: readonly PlaylistEntry[];
  readonly instances: ReadonlyMap<string, PluginInstance>;
  readonly rules: Omit<RuleContext, 'now'>;
  readonly watch: Watch;
  readonly log: (plugin: string, level: 'warn' | 'error', message: string) => void;
}

const mostAttempts = 5;
const turnsInLife = 2 ** 32;
const dimmestBackground = 15;
const shortestRest = 1500;
const alertSeconds = 12;
const alertExpires = 60_000;
const restMs = 10 * 60_000;
const failuresBeforeRest = 3;
const mostWaiting = 20;
const defaultMost = 2;
const idleItem: ScreenItem<unknown> = { id: 'idle', data: null };

const pluginOf = (key: string) => key.split('/')[0] ?? '';

export const restsAfter = ({ still }: Pick<ScreenSpec<unknown>, 'still'>): number | undefined =>
  still === true ? 0 : still ? still.after : undefined;

export function isStillMark(still: unknown): boolean {
  if (still === undefined || typeof still === 'boolean') return true;
  if (typeof still !== 'object' || still === null || !('after' in still)) return false;
  const { after } = still;
  return typeof after === 'number' && Number.isFinite(after) && after >= 0;
}

export const secondOf = (ms: number) => Math.floor(Math.trunc(ms) / 1000);
const copyOf = (picture: Bitmap): Bitmap => ({ ...picture, pixels: picture.pixels.slice() });

const themeKey = (id: string) => `${id} (theme)`;

export class Show {
  private context: ShowContext;
  private readonly line = new Line();
  private current: Showing | undefined;
  private paused: { showing: Showing; left: number } | undefined;
  private waiting: Waiting[] = [];
  private readonly cooling = new Map<string, number>();
  private readonly trouble = new Map<string, { count: number; until: number }>();
  private readonly cardless = new Map<string, number>();
  private readonly explained = new Set<string>();
  private content: Bitmap | undefined;
  private handedOver = false;
  private leaving:
    { from: Bitmap; at: number; by: { spec: TransitionSpec; plugin: string } | undefined } | undefined;
  private turns: number;
  private refreshedAt = 0;
  private staleAt = Number.POSITIVE_INFINITY;
  private clock = 0;
  private choice = 'auto';
  private on = true;
  private themeCache: { date: string; choice: string; id: string | undefined } | undefined;
  private readonly started: number;
  private fault: string | undefined;
  private plain:
    | {
        shot: Uint8ClampedArray;
        kept: Bitmap | undefined;
        spec: ThemeSpec;
        hour: number;
        strength: number;
        picture: Uint8Array;
      }
    | undefined;
  private bare: { content: Bitmap; picture: Bitmap } | undefined;
  private rested:
    | {
        showing: Showing;
        item: ScreenItem<unknown>;
        clock: number;
        age: number;
        look: string;
        content: Bitmap;
      }
    | undefined;

  constructor(context: ShowContext, now: number, life = 0) {
    this.context = context;
    this.started = now;
    this.turns = life * turnsInLife;
  }

  update(context: ShowContext): void {
    this.context = context;
    this.themeCache = undefined;
    this.plain = undefined;
    this.rested = undefined;
    if (this.current?.kind === 'idle') this.current.until = 0;
  }

  get showing(): ShowingState {
    const { current } = this;
    if (!current || current.kind === 'idle') {
      return {
        kind: 'idle',
        screen: null,
        item: null,
        title: 'Nothing to show',
        plugin: null,
        began: current?.began ?? 0,
        until: null,
      };
    }
    const spec = this.spec(current.screen);
    return {
      kind: current.kind,
      screen: current.screen,
      item: current.item.id,
      title: spec?.name ?? current.screen,
      plugin: pluginOf(current.screen),
      began: current.began,
      until: current.until,
    };
  }

  alert(request: AlertRequest, now: number): boolean {
    const { id, cooldown, expires, priority } = request.options;
    const key = `${request.screen}\n${id}`;
    if ((this.cooling.get(key) ?? 0) > now) return false;
    if (this.waiting.some((waiting) => `${waiting.request.screen}\n${waiting.request.options.id}` === key))
      return false;
    if (this.waiting.length >= mostWaiting) return false;
    for (const [known, until] of this.cooling) if (until <= now) this.cooling.delete(known);
    this.cooling.set(key, now + (cooldown === undefined ? 10 * 60_000 : toMs(cooldown)));
    this.waiting.push({
      request,
      expires: now + (expires === undefined ? alertExpires : toMs(expires)),
      urgent: priority === 'urgent',
    });
    return true;
  }

  ask(screen: string, item: ScreenItem<unknown>, live: boolean, seconds: number, now: number): void {
    this.begin({ kind: 'asked', screen, entry: null, urgent: false, live, item, seconds }, now);
  }

  skip(now: number): void {
    this.clock = now;
    if (this.current) this.finish(this.current, now);
    this.advance(now);
  }

  tick(now: number, state: DisplayState, audience: Audience, filmed = now): Shown {
    this.clock = now;
    this.choice = state.theme;
    this.on = state.on;
    this.waiting = this.waiting.filter((waiting) => waiting.expires > now && (state.on || waiting.urgent));
    if (!state.on && !this.current?.urgent) this.clear();
    if (this.handedOver && !audience.pictures) this.content = this.leaving = undefined;
    for (let attempt = 0; attempt < mostAttempts; attempt += 1) {
      this.advance(now);
      const { current } = this;
      if (!current) break;
      const theme = this.theme(state.theme, now);
      this.refresh(current, now);
      if (now >= current.until) continue;
      const worn = audience.films?.worn === true;
      const spec = this.spec(current.screen)?.background === 'none' ? undefined : theme.spec;
      const dim = state.brightness < dimmestBackground;
      const wears: Wears = !spec ? 'none' : dim ? 'decoration' : 'theme';
      const card = audience.cards || worn ? this.card(current, theme.active, wears, now) : undefined;
      if (now >= this.staleAt) continue;
      this.handedOver = card !== undefined;
      if (card && !audience.pictures) {
        this.recover(current.screen);
        this.content = this.leaving = undefined;
        return { card };
      }
      const content = this.draw(current, theme.active, now);
      if (content) {
        const fade = this.handedFade(audience, now);
        const mixed = this.mix(content, now);
        const turn: Turn = { turn: this.turns, fade };
        this.content = content;
        const strength = dim ? 0 : this.context.display.themeStrength;
        const isFinished = audience.pictures || (!card && (audience.cards || !worn));
        return this.painting(spec && theme.active, () => {
          const picture = isFinished ? this.dress(mixed, spec, theme.active, now, strength) : undefined;
          const plain = () =>
            spec
              ? this.undress(mixed, spec, theme.active, strength, filmed)
              : toRgb565(this.dress(mixed, spec, theme.active, now));
          return { picture, page: worn && !card ? { picture: plain(), wears, turn } : undefined, card, turn };
        });
      }
      this.current = undefined;
    }
    this.clear();
    const picture = blank(this.context.panel.width, this.context.panel.height);
    const page: PlainPage | undefined = audience.films?.worn
      ? { picture: toRgb565(picture), wears: 'none' }
      : undefined;
    return { picture, page };
  }

  preview(
    screen: string,
    data: unknown,
    options: { t: number; seconds: number; now: number; theme: string },
  ): Bitmap {
    const { active, spec } = this.theme(options.theme, options.now);
    const found = this.spec(screen);
    if (!found) throw new Error(`There is no screen "${screen}".`);
    const canvas = new Canvas(this.context.panel.width, this.context.panel.height);
    const scene = this.scene(data, options.t, options.seconds, active, options.now);
    this.context.watch.during(pluginOf(screen), () => found.render(canvas, scene));
    const worn = found.background === 'none' ? undefined : spec;
    return this.painting(worn && active, () =>
      this.dress(canvas.bitmap, worn, active, this.started + options.t * 1000),
    );
  }

  previewTheme(id: string, t: number, now: number): Bitmap {
    const { active, spec } = this.theme(id, now);
    const canvas = new Canvas(this.context.panel.width, this.context.panel.height);
    const title = active.name;
    canvas.text(this.context.format.clock(now), canvas.width / 2, 14, {
      font: '3xl',
      color: active.text,
      align: 'center',
    });
    canvas.text(title, canvas.width / 2, 42, {
      font: 'md',
      color: active.accent,
      align: 'center',
      max: canvas.width - 6,
    });
    return this.painting(spec && active, () =>
      this.dress(canvas.bitmap, spec, active, this.started + t * 1000),
    );
  }

  private clear(): void {
    this.current = undefined;
    this.paused = undefined;
    this.content = undefined;
    this.leaving = undefined;
  }

  private handedFade(audience: Audience, now: number): number | undefined {
    const { leaving } = this;
    if (!leaving || leaving.by) return undefined;
    leaving.by = this.transition(now);
    leaving.at = Math.min(leaving.at, now);
    if (audience.fades !== true || leaving.by.spec !== fade) return undefined;
    if (now - leaving.at >= fade.seconds * 1000) return undefined;
    this.leaving = undefined;
    return fade.seconds;
  }

  private advance(now: number): void {
    const before = this.current;
    if (before && this.isOver(before, now)) this.finish(before, now);
    const next = this.waiting.find(({ urgent }) => urgent) ?? this.waiting[0];
    const busy = this.current?.kind === 'alert' && (this.current.urgent || !next?.urgent);
    if (next && !busy) {
      this.waiting = this.waiting.filter((waiting) => waiting !== next);
      const { current } = this;
      if (current?.kind === 'turn' || current?.kind === 'asked') {
        this.paused = { showing: current, left: current.until - now };
      }
      const { screen, data, options } = next.request;
      const item = { id: options.id, data };
      if (this.usable(screen, now)) {
        this.line.shown(screen, options.id, now);
        this.begin(
          {
            kind: 'alert',
            screen,
            entry: null,
            urgent: next.urgent,
            live: false,
            item,
            seconds: options.seconds ?? alertSeconds,
          },
          now,
        );
      }
    }
    if (!this.current && this.on) this.turn(now);
  }

  private finish(showing: Showing, now: number): void {
    this.current = undefined;
    const { paused } = this;
    if (showing.kind !== 'alert' || !paused || !this.on) return;
    this.paused = undefined;
    const { showing: before, left } = paused;
    if (left < shortestRest) return;
    const item = this.stillWanted(before, now);
    if (item) this.begin({ ...before, item, seconds: left / 1000 }, now);
  }

  private stillWanted(showing: Showing, now: number): ScreenItem<unknown> | undefined {
    const { kind, screen, entry, item } = showing;
    if (kind === 'turn' && !(this.eligible(entry, now) && this.usable(screen, now))) return undefined;
    return this.follows(showing) ? this.newest(showing) : item;
  }

  private follows({ kind, live, screen }: Showing): boolean {
    return kind === 'turn' || (live && this.spec(screen)?.card !== undefined);
  }

  private newest({ screen, item }: Showing): ScreenItem<unknown> | undefined {
    return this.itemsOf(screen).find(({ id }) => id === item.id);
  }

  private turn(now: number): void {
    this.paused = undefined;
    const { playlist, display } = this.context;
    const entries = playlist
      .filter((entry) => this.eligible(entry.id, now) && this.usable(entry.screen, now))
      .map(({ id, screen, most }) => ({ id, screen, most: most ?? defaultMost }));
    const turn = this.line.next(entries, ({ screen }) => this.itemsOf(screen), now);
    if (!turn) {
      this.begin(
        { kind: 'idle', screen: '', entry: null, urgent: false, live: false, item: idleItem, seconds: 2 },
        now,
      );
      return;
    }
    const entry = playlist.find(({ id }) => id === turn.entry);
    const seconds = entry?.seconds ?? turn.item.seconds ?? this.spec(turn.screen)?.seconds ?? display.seconds;
    this.begin(
      {
        kind: 'turn',
        screen: turn.screen,
        entry: turn.entry,
        urgent: false,
        live: true,
        item: turn.item,
        seconds,
      },
      now,
    );
  }

  private begin(
    next: Pick<Showing, 'kind' | 'screen' | 'entry' | 'urgent' | 'live' | 'item' | 'seconds'>,
    now: number,
  ): void {
    const { current, content } = this;
    const same = current?.kind === 'idle' && next.kind === 'idle';
    if (!same) this.turns += 1;
    if (content && !same) this.leaving = { from: copyOf(content), at: now, by: undefined };
    const { kind, screen, entry, urgent, live, item, seconds } = next;
    const began = same ? current.began : now;
    this.current = { kind, screen, entry, urgent, live, item, seconds, began, until: now + seconds * 1000 };
    this.refreshedAt = now;
    this.staleAt = Number.POSITIVE_INFINITY;
  }

  private isOver(showing: Showing, now: number): boolean {
    if (now >= showing.until) return true;
    if (showing.kind === 'idle') return false;
    if (showing.kind === 'asked') return this.spec(showing.screen) === undefined;
    if (!this.usable(showing.screen, now)) return true;
    return showing.kind === 'turn' && !this.eligible(showing.entry, now);
  }

  private eligible(entryId: string | null, now: number): boolean {
    const entry = this.context.playlist.find(({ id }) => id === entryId);
    return (
      entry !== undefined && entry.on && allHold(entry.when, { ...this.context.rules, now: new Date(now) })
    );
  }

  private usable(screen: string, now: number): boolean {
    const instance = this.context.instances.get(pluginOf(screen));
    return (
      (instance?.active ?? false) &&
      this.spec(screen) !== undefined &&
      (this.trouble.get(screen)?.until ?? 0) <= now
    );
  }

  private spec(screen: string): ScreenSpec<unknown> | undefined {
    const [plugin = '', id = ''] = screen.split('/');
    return this.context.instances.get(plugin)?.screens.get(id);
  }

  private itemsOf(screen: string): readonly ScreenItem<unknown>[] {
    const [plugin = '', id = ''] = screen.split('/');
    try {
      return this.context.instances.get(plugin)?.items(id) ?? [];
    } catch (cause) {
      this.stumble(screen, `items: ${messageOf(cause)}`);
      return [];
    }
  }

  private stumble(screen: string, message: string): void {
    const count = (this.trouble.get(screen)?.count ?? 0) + 1;
    const resting = count >= failuresBeforeRest;
    this.trouble.set(screen, { count: resting ? 0 : count, until: resting ? this.clock + restMs : 0 });
    const [plugin = '', id = ''] = screen.split('/');
    this.context.log(plugin, 'error', `${id}: ${message}${resting ? ' It rests for 10 minutes.' : ''}`);
  }

  private recover(key: string): void {
    if ((this.trouble.get(key)?.count ?? 0) > 0) this.trouble.delete(key);
  }

  private scene(data: unknown, t: number, seconds: number, theme: ActiveTheme, now: number): Scene<unknown> {
    const { place, format, display } = this.context;
    const when = new Date(now);
    return {
      data,
      t,
      seconds,
      now: when,
      clock: display.clock ? format.clock(when) : null,
      place,
      format,
      theme,
    };
  }

  private sceneOf(showing: Showing, theme: ActiveTheme, now: number): Scene<unknown> {
    return this.scene(showing.item.data, (now - showing.began) / 1000, showing.seconds, theme, now);
  }

  private refresh(showing: Showing, now: number): void {
    if (!this.follows(showing) || (now - this.refreshedAt < 1000 && now < this.staleAt)) return;
    this.refreshedAt = now;
    this.staleAt = Number.POSITIVE_INFINITY;
    const item = this.newest(showing);
    if (item) showing.item = item;
    else if (this.spec(showing.screen)?.card) showing.until = now;
  }

  private card(showing: Showing, theme: ActiveTheme, wears: Wears, now: number): WallCard | undefined {
    const { screen } = showing;
    const spec = this.spec(screen);
    if (!spec?.card || (this.cardless.get(screen) ?? 0) > now) return undefined;
    const scene = this.sceneOf(showing, theme, now);
    const id = screen.slice(screen.indexOf('/') + 1);
    let card: Card | undefined;
    try {
      const { data, error } = this.context.watch.during(pluginOf(screen), () =>
        cardShape.optional().safeParse(spec.card?.(scene)),
      );
      card = data;
      if (error) this.explain(screen, id, error);
    } catch (cause) {
      this.cardless.set(screen, now + restMs);
      const message = `${id}: ${messageOf(cause)} The page is streamed for 10 minutes.`;
      this.context.log(pluginOf(screen), 'error', message);
      return undefined;
    }
    if (!card) return undefined;
    if (this.follows(showing) && this.refreshedAt < card.until) this.staleAt = card.until;
    if (card.until <= now) return undefined;
    this.explained.delete(screen);
    const { text, accent, second, soft } = theme;
    return {
      card,
      palette: { text: rgb(text), accent: rgb(accent), second: rgb(second), soft: rgb(soft) },
      wears,
    };
  }

  private explain(screen: string, id: string, { issues: [issue] }: z.ZodError): void {
    if (this.explained.has(screen)) return;
    this.explained.add(screen);
    const reason = issue ? `${issue.path.join('.')}: ${issue.message}` : 'it is not a card';
    const message = `${id}: The wall cannot draw this page itself (${reason}). It gets pictures.`;
    this.context.log(pluginOf(screen), 'warn', message);
  }

  private draw(showing: Showing, theme: ActiveTheme, now: number): Bitmap | undefined {
    const { width, height } = this.context.panel;
    if (showing.kind === 'idle') {
      const canvas = new Canvas(width, height);
      idlePicture(canvas, new Date(now), this.context.format, theme, 'Turn on a plugin to begin');
      return canvas.bitmap;
    }
    const spec = this.spec(showing.screen);
    if (!spec) return undefined;
    try {
      const rests = (now - showing.began) / 1000 >= (restsAfter(spec) ?? Number.POSITIVE_INFINITY);
      const kept = rests ? this.keptPage(showing, theme, now) : undefined;
      if (kept) return kept;
      this.rested = undefined;
      const canvas = new Canvas(width, height);
      const scene = this.sceneOf(showing, theme, now);
      const { item, began } = showing;
      const look = JSON.stringify(theme);
      this.context.watch.during(pluginOf(showing.screen), () => spec.render(canvas, scene));
      this.recover(showing.screen);
      const content = rests ? copyOf(canvas.bitmap) : canvas.bitmap;
      if (rests)
        this.rested = { showing, item, clock: secondOf(now), age: secondOf(now - began), look, content };
      return content;
    } catch (cause) {
      this.stumble(showing.screen, messageOf(cause));
      return undefined;
    }
  }

  private keptPage(showing: Showing, theme: ActiveTheme, now: number): Bitmap | undefined {
    const { rested } = this;
    if (rested?.showing !== showing || rested.item !== showing.item) return undefined;
    if (rested.clock !== secondOf(now) || rested.age !== secondOf(now - showing.began)) return undefined;
    return rested.look === JSON.stringify(theme) ? rested.content : undefined;
  }

  private mix(content: Bitmap, now: number): Bitmap {
    const { leaving } = this;
    if (!leaving?.by) return content;
    const { from, at } = leaving;
    const { spec, plugin } = leaving.by;
    const t = (now - at) / 1000;
    if (t >= spec.seconds || t < 0) {
      this.leaving = undefined;
      return content;
    }
    const canvas = new Canvas(content.width, content.height);
    const to = content === this.rested?.content ? copyOf(content) : content;
    try {
      this.context.watch.during(plugin, () => {
        spec.render(canvas, { from, to, part: t / spec.seconds, t });
      });
      return canvas.bitmap;
    } catch (cause) {
      this.leaving = undefined;
      this.context.log(plugin, 'error', `The transition "${spec.name}" failed: ${messageOf(cause)}`);
      return content;
    }
  }

  private painting<T>(theme: ActiveTheme | undefined, paint: () => T): T {
    this.fault = undefined;
    const painted = paint();
    if (theme && this.fault !== undefined) this.stumble(themeKey(theme.id), this.fault);
    else if (theme) this.recover(themeKey(theme.id));
    return painted;
  }

  private dress(
    content: Bitmap,
    spec: ThemeSpec | undefined,
    active: ActiveTheme,
    now: number,
    strength = this.context.display.themeStrength,
  ): Bitmap {
    const { panel, place, format } = this.context;
    if (!spec) {
      if (this.bare?.content !== content) this.bare = { content, picture: compose({ content, strength: 0 }) };
      return this.bare.picture;
    }
    const scene = { t: (now - this.started) / 1000, now: new Date(now), place, format, theme: active };
    const layer = (paint: ((canvas: Canvas) => void) | undefined) => {
      if (!paint) return undefined;
      const canvas = new Canvas(panel.width, panel.height);
      try {
        this.context.watch.during(pluginOf(active.id), () => paint(canvas));
        return canvas.bitmap;
      } catch (cause) {
        this.fault ??= messageOf(cause);
        return undefined;
      }
    };
    const layers = {
      content,
      strength,
      background: layer(
        strength > 0 && spec.background ? (canvas) => spec.background?.(canvas, scene) : undefined,
      ),
      decoration: layer(
        spec.decorate && ((canvas) => spec.decorate?.(canvas, { ...scene, content: maskOf(content) })),
      ),
    };
    return compose(layers);
  }

  backdrop(state: DisplayState, now: number): Backdrop | undefined {
    const { active, spec } = this.theme(state.theme, now);
    if (!spec) return undefined;
    const strength = this.context.display.themeStrength;
    return {
      look: `${active.id} ${strength}`,
      hour: this.hourOf(now),
      owner: this.context.instances.get(pluginOf(active.id)),
      name: active.name,
      scenery: this.scenery(spec, active, now, strength),
    };
  }

  private hourOf(now: number): number {
    return Math.floor(now / 60_000) - this.context.format.local(now).minute;
  }

  private scenery(spec: ThemeSpec, active: ActiveTheme, now: number, strength: number): Scenery {
    const { panel, place, format, watch } = this.context;
    const hour = this.hourOf(now);
    const empty = bitmap(panel.width, panel.height);
    const sceneAt = (t: number, minute?: number) => ({
      t,
      now: new Date(minute === undefined ? now : (hour + minute) * 60_000),
      place,
      format,
      theme: active,
    });
    const layer = (paint: ((canvas: Canvas) => void) | undefined) => {
      if (!paint) return undefined;
      const canvas = new Canvas(panel.width, panel.height);
      watch.during(pluginOf(active.id), () => paint(canvas));
      return canvas.bitmap;
    };
    const decorationAt = (scene: ReturnType<typeof sceneAt>, content: Bitmap) =>
      layer(spec.decorate && ((canvas) => spec.decorate?.(canvas, { ...scene, content: maskOf(content) })));
    const backgroundAt = (scene: ReturnType<typeof sceneAt>) =>
      strength > 0 ? layer(spec.background && ((canvas) => spec.background?.(canvas, scene))) : undefined;
    return {
      strength,
      background: (t) => backgroundAt(sceneAt(t)),
      decorate: (t, content = empty, minute) => decorationAt(sceneAt(t, minute), content),
      paint: (t, minute) => {
        const scene = sceneAt(t, minute);
        const background = backgroundAt(scene);
        const behind = compose({ content: empty, strength, background });
        const decoration = decorationAt(scene, empty);
        const bare = compose({ content: empty, strength: 0, decoration });
        const dressed = decoration ? compose({ content: empty, strength, background, decoration }) : behind;
        return { behind, dressed, bare };
      },
    };
  }

  private undress(
    content: Bitmap,
    spec: ThemeSpec,
    active: ActiveTheme,
    strength: number,
    filmed: number,
  ): Uint8Array {
    const { plain } = this;
    const hour = this.hourOf(filmed);
    const isSame = plain?.spec === spec && plain.hour === hour && plain.strength === strength;
    const { pixels } = content;
    const kept = content === this.rested?.content ? content : undefined;
    if (isSame && kept && plain.kept === kept) return plain.picture;
    if (isSame && plain.shot.every((value, at) => value === pixels[at])) {
      plain.kept = kept;
      return plain.picture;
    }
    const scenery = this.scenery(spec, active, filmed, strength);
    let background: Bitmap | undefined;
    let decoration: Bitmap | undefined;
    try {
      background = scenery.background(firstSecond);
      decoration = addedBy(content, scenery, firstSecond);
    } catch (cause) {
      this.fault ??= messageOf(cause);
      return plainPage({ content, background, strength });
    }
    const picture = plainPage({ content, background, decoration, strength });
    this.plain = { shot: pixels.slice(), kept, spec, hour, strength, picture };
    return picture;
  }

  private allThemes(): Map<string, ThemeSpec> {
    const themes = new Map<string, ThemeSpec>();
    for (const [plugin, instance] of this.context.instances) {
      if (instance.active) for (const [id, spec] of instance.themes) themes.set(`${plugin}/${id}`, spec);
    }
    return themes;
  }

  private theme(choice: string, now: number): { active: ActiveTheme; spec: ThemeSpec | undefined } {
    const { date } = this.context.format.local(now);
    if (this.themeCache?.date !== date || this.themeCache.choice !== choice) {
      this.themeCache = { date, choice, id: choice === 'auto' ? this.themeToday(date) : choice };
    }
    const { id } = this.themeCache;
    if (id === undefined || id === 'none' || (this.trouble.get(themeKey(id))?.until ?? 0) > now)
      return { active: plainTheme, spec: undefined };
    const [plugin = '', name = ''] = id.split('/');
    const spec = this.context.instances.get(plugin)?.themes.get(name);
    return spec ? { active: activeTheme(id, spec), spec } : { active: plainTheme, spec: undefined };
  }

  private themeToday(date: string): string | undefined {
    try {
      return themeOfTheDay(this.allThemes(), date);
    } catch (cause) {
      this.context.log(
        'flightdeck',
        'error',
        `The theme of the day could not be chosen: ${messageOf(cause)}`,
      );
      return undefined;
    }
  }

  private transition(now: number): { spec: TransitionSpec; plugin: string } {
    const { transition } = this.context.display;
    if (transition === 'none') return { spec: { ...fade, seconds: 0 }, plugin: 'flightdeck' };
    const wanted = transition === 'auto' ? this.theme(this.choice, now).spec?.transition : transition;
    const [plugin = '', id = ''] = (wanted ?? '').split('/');
    const instance = this.context.instances.get(plugin);
    const spec = instance?.active ? instance.transitions.get(id) : undefined;
    return spec ? { spec, plugin } : { spec: fade, plugin: 'flightdeck' };
  }
}
