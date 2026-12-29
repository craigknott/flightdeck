import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, sep } from 'node:path';
import { fromRgb565, ledPicture } from '@flightdeck/canvas';
import {
  type ConfigIssue,
  type DisplaySettings,
  type EngineState,
  type HostConfiguration,
  InputError,
  PluginHost,
  type PluginInfo,
  RestartError,
  type Settings,
} from '@flightdeck/engine';
import type { ActionSource, Choice } from '@flightdeck/sdk';
import sharp from 'sharp';
import { Access, type WallChange } from './access.ts';
import { type DataFolder, openDataFolder, realDisk } from './disk.ts';
import { FirmwareStore } from './firmware.ts';
import { isPrivateIp, normalizeAddress } from './hosts.ts';
import { type Pairing, WallHub, type WallInfo } from './hub.ts';
import { claimFolder } from './lock.ts';
import { Relay } from './relay.ts';
import type { FormNode } from './secrets.ts';
import { Vault, VaultError } from './vault.ts';
import { type ClockStyle, columns, rows } from './wire.ts';

export const maxMediaBytes = 10 * 1024 * 1024;
const maxLogs = 500;
const maxInputPixels = 40_000_000;
const mediaNamePattern = /^[\w-]{1,80}\.[a-z0-9]{1,8}$/;

const formatToMedia: Readonly<Record<string, { readonly ext: string; readonly contentType: string }>> = {
  png: { ext: 'png', contentType: 'image/png' },
  jpeg: { ext: 'jpg', contentType: 'image/jpeg' },
  webp: { ext: 'webp', contentType: 'image/webp' },
  gif: { ext: 'gif', contentType: 'image/gif' },
};

const extToContentType: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface LogEntry {
  readonly at: number;
  readonly plugin: string;
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
}

export interface MediaInfo {
  readonly id: string;
  readonly size: number;
  readonly modified: number;
  readonly contentType: string;
}

export interface DisplayChange {
  readonly epoch: string;
  readonly previous: string;
  readonly revision: string;
  readonly version: number;
  readonly display: DisplaySettings;
  readonly changed: boolean;
}

export interface SettingsSnapshotResult {
  readonly epoch: string;
  readonly revision: string;
  readonly version: number;
  readonly settings: Settings;
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
}

export interface PluginSaveResult {
  readonly epoch: string;
  readonly revision: string;
  readonly version: number;
  readonly settings: Settings;
  readonly plugin: PluginInfo | null;
  readonly config: Settings['plugins'][string] | null;
  readonly lostSecrets: readonly string[];
}

export interface DeckEvents {
  frame: [picture: Uint8Array];
  state: [state: EngineState];
  walls: [walls: WallInfo[]];
  log: [entry: LogEntry];
  display: [change: DisplayChange];
}

export interface DeckOptions {
  readonly dataDir: string;
  readonly pluginsDir: string;
  readonly streamOnly?: boolean;
  readonly now?: () => number;
  readonly passwordCost?: number;
  readonly pairByNumber?: boolean;
  readonly hosted?: boolean;
}

export interface PreviewOptions {
  readonly screen: string;
  readonly sample?: number;
  readonly theme?: string;
  readonly t?: number;
  readonly frames?: number;
  readonly rate?: number;
}

export interface PngOptions {
  readonly width?: number;
  readonly height?: number;
  readonly scale?: number;
  readonly led?: boolean;
}

export type SettingsPatch = Partial<
  Pick<Settings, 'place' | 'locationSource' | 'display' | 'panel' | 'playlist' | 'automations'>
>;

export class ConfigValidationError extends Error {
  override readonly name = 'ConfigValidationError';
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(issues[0]?.message ?? 'The settings are not valid.');
    this.issues = issues;
  }
}

function isValidLocale(locale: string): boolean {
  try {
    if (Intl.getCanonicalLocales(locale).length !== 1) return false;
    new Intl.DateTimeFormat(locale);
    return true;
  } catch {
    return false;
  }
}

function assertSupportedPanel(panel: { readonly width: number; readonly height: number }): void {
  if (panel.width !== columns || panel.height !== rows) {
    throw new InputError(`Flightdeck currently supports only ${columns}x${rows} panels.`);
  }
}

function writeBinaryAtomic(path: string, bytes: Uint8Array): void {
  const temp = `${path}.new`;
  rmSync(temp, { force: true });
  writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
  const fileHandle = openSync(temp, 'r');
  try {
    fsyncSync(fileHandle);
  } finally {
    closeSync(fileHandle);
  }
  renameSync(temp, path);
  const dirHandle = openSync(dirname(path), 'r');
  try {
    fsyncSync(dirHandle);
  } finally {
    closeSync(dirHandle);
  }
}

function safeMediaFile(folder: string, id: string): string | undefined {
  if (!mediaNamePattern.test(id)) return undefined;
  const rootReal = realpathSync(folder);
  const candidate = join(rootReal, id);
  if (!existsSync(candidate)) return undefined;
  const info = lstatSync(candidate);
  if (info.isSymbolicLink() || !info.isFile()) return undefined;
  const resolved = realpathSync(candidate);
  if (!resolved.startsWith(rootReal + sep)) return undefined;
  return resolved;
}

function formsOf(plugins: readonly PluginInfo[]): ReadonlyMap<string, FormNode> {
  const map = new Map<string, FormNode>();
  for (const plugin of plugins) {
    if (plugin.form && typeof plugin.form === 'object' && !Array.isArray(plugin.form)) {
      map.set(plugin.id, plugin.form as FormNode);
    }
  }
  return map;
}

function starterSettings(current: Settings, plugins: readonly PluginInfo[]): Settings {
  const nextPlugins: Record<string, { on: boolean; config: Record<string, unknown> }> = {
    ...current.plugins,
  };
  let playlist = current.playlist;
  const clock = plugins.find((plugin) => plugin.id === 'clock');
  if (clock) {
    nextPlugins['clock'] = { on: true, config: current.plugins['clock']?.config ?? {} };
    if (clock.screens.some((screen) => screen.key === 'clock/digital')) {
      playlist = [
        {
          id: 'starter-clock',
          screen: 'clock/digital',
          on: true,
          seconds: null,
          most: null,
          when: [],
        },
      ];
    }
  }
  const holidays = plugins.find((plugin) => plugin.id === 'holidays');
  if (holidays) {
    nextPlugins['holidays'] = { on: true, config: current.plugins['holidays']?.config ?? {} };
  }
  return { ...current, plugins: nextPlugins, playlist };
}

export async function rgb565ToPng(
  rgb565: Uint8Array,
  { width = 128, height = 64, scale = 4, led = true }: PngOptions = {},
): Promise<Buffer> {
  const factor = Math.min(12, Math.max(1, Math.round(scale)));
  const image = fromRgb565(rgb565, width, height);
  if (led && factor >= 2) {
    const dots = ledPicture(image, factor);
    return sharp(dots.pixels, {
      raw: { width: dots.width, height: dots.height, channels: 4 },
    })
      .png()
      .toBuffer();
  }
  const base = sharp(image.pixels, { raw: { width: image.width, height: image.height, channels: 4 } });
  if (factor > 1) {
    return base
      .resize({ width: width * factor, height: height * factor, kernel: 'nearest' })
      .png()
      .toBuffer();
  }
  return base.png().toBuffer();
}

const pressGap = 300;

export type ButtonStep = 'on' | 'off' | 'skip' | 'held';

export function buttonStep(saved: boolean, shown: boolean, presses: 1 | 2): ButtonStep {
  if (!shown) return saved ? 'held' : 'on';
  if (presses === 1) return 'skip';
  return saved ? 'off' : 'held';
}

export function clockStyleOf({ hour12, locale }: Pick<Settings['place'], 'hour12' | 'locale'>): ClockStyle {
  const parts = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).formatToParts(0);
  const order = parts.flatMap(({ type }) => (type === 'day' || type === 'month' ? [type] : []));
  return { hour24: !hour12, dayFirst: order[0] === 'day' };
}

export class Deck extends EventEmitter<DeckEvents> {
  readonly folder: DataFolder;
  readonly startNumber: number;
  readonly vault: Vault;
  readonly access: Access;
  readonly firmware: FirmwareStore;
  readonly hub: WallHub;
  readonly host: PluginHost;
  private readonly relay: Relay;
  private readonly now: () => number;
  private readonly unlockFolder: () => void;
  private readonly isFresh: boolean;
  private readonly logEntries: LogEntry[] = [];
  private cachedPlugins: readonly PluginInfo[] = [];
  private lastState: EngineState | undefined;
  private configuredPlace: Settings['place'] | undefined;
  private unlocked = false;
  private stopping = false;
  private hostStopping: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private pressedAt = Number.NEGATIVE_INFINITY;

  constructor({
    dataDir,
    pluginsDir,
    streamOnly,
    now = Date.now,
    passwordCost,
    pairByNumber,
    hosted = false,
  }: DeckOptions) {
    super();
    this.now = now;
    this.folder = openDataFolder(dataDir, { createPluginsDir: !hosted });
    const claim = claimFolder(this.folder.path, this.folder.lock, now);
    this.startNumber = claim.start;
    this.unlockFolder = claim.release;
    try {
      this.isFresh = realDisk.read(this.folder.settings) === undefined;
      this.vault = new Vault(this.folder, realDisk);
      if (this.vault.settings.panel.width !== columns || this.vault.settings.panel.height !== rows) {
        throw new VaultError(`Only ${columns}x${rows} panels are supported by the wall firmware.`);
      }
      if (!isValidLocale(this.vault.settings.place.locale)) {
        throw new VaultError(`The configured locale "${this.vault.settings.place.locale}" is not valid.`);
      }
      this.access = new Access({
        file: this.folder.access,
        codeFile: this.folder.setupCode,
        disk: realDisk,
        now,
        cost: passwordCost,
        hosted,
      });
      this.firmware = new FirmwareStore(this.folder.firmware);
      this.hub = new WallHub({
        access: this.access,
        timezone: () => this.vault.settings.place.timezone,
        firmware: () => this.firmware.current(),
        streamOnly,
        now,
        note: (message) => this.pushLog({ at: this.now(), plugin: 'flightdeck', level: 'info', message }),
        keys: {
          get: (id) => this.vault.wallKey(id),
          set: (id, key) => this.vault.setWallKey(id, key),
          waiting: (id) => this.vault.waitingWallKey(id),
          hold: (id, key) => this.vault.setWallKey(id, key, true),
        },
        pairByNumber,
        style: () => clockStyleOf(this.vault.settings.place),
      });
      this.host = new PluginHost({
        folders: hosted
          ? [{ path: pluginsDir, builtIn: true }]
          : [
              { path: pluginsDir, builtIn: true },
              { path: this.folder.plugins, builtIn: false },
            ],
        store: this.folder.store,
        media: this.folder.media,
        publicOnly: hosted,
      });
      this.relay = new Relay(this.host, this.hub);
    } catch (cause) {
      this.unlock();
      throw cause;
    }
  }

  async start(): Promise<void> {
    this.host.on('audience', (audience) => this.relay.takeAudience(audience));
    this.host.on('card', (card) => this.relay.takeCard(card));
    this.host.on('film', (film) => this.relay.takeFilm(film));
    this.host.on('page', (page) => this.relay.takePage(page));
    this.host.on('frame', (frame, turn) => {
      this.relay.takeFrame(frame, turn);
      this.emit('frame', frame);
    });
    this.host.on('state', (state) => {
      this.lastState = state;
      this.syncLight(state);
      this.emit('state', state);
    });
    this.host.on('log', (entry) => this.pushLog(entry));
    this.host.on('restart', ({ plugin, reason }) => {
      this.pushLog({
        at: this.now(),
        plugin: plugin ?? 'flightdeck',
        level: 'error',
        message: `Plugins restarted: ${reason}`,
      });
      void this.refreshSnapshots().catch(() => undefined);
    });
    this.hub.on('changed', () => this.emit('walls', this.hub.list()));
    this.hub.on('button', (_id, presses) => void this.pressed(presses));

    const place = this.showPlace();
    await this.host.start(this.hostConfiguration(place));
    this.configuredPlace = place;
    this.cachedPlugins = await this.host.call('catalogue');

    const beforeRevision = this.vault.revision;
    this.vault.adopt(formsOf(this.cachedPlugins));
    if (this.vault.revision !== beforeRevision) {
      await this.configureHost();
    }

    if (this.isFresh) {
      this.vault.save((settings) => starterSettings(settings, this.cachedPlugins));
      await this.configureHost();
      this.cachedPlugins = await this.host.call('catalogue');
    }

    this.lastState = await this.host.call('state');
    this.syncLight(this.lastState);
    this.hub.start();
  }

  beginStop(): Promise<void> {
    this.stopping = true;
    this.hub.stop();
    this.hostStopping ??= this.host.stop();
    return this.hostStopping;
  }

  async stop(): Promise<void> {
    try {
      await this.beginStop();
      await this.queue;
    } finally {
      this.unlock();
    }
  }

  catalogue(): readonly PluginInfo[] {
    return this.cachedPlugins;
  }

  state(): EngineState {
    if (this.lastState) return this.lastState;
    return {
      at: this.now(),
      showing: {
        kind: 'idle',
        screen: null,
        item: null,
        title: 'Starting',
        plugin: null,
        began: this.now(),
        until: null,
      },
      display: {
        on: this.vault.settings.display.on,
        brightness: this.vault.settings.display.brightness,
        theme: this.vault.settings.display.theme,
        by: {},
      },
      automations: [],
      signals: [],
      jobs: {},
      statuses: {},
    };
  }

  logs(limit = 200): readonly LogEntry[] {
    const count = Math.max(0, Math.min(maxLogs, Math.floor(limit)));
    return count === 0 ? [] : this.logEntries.slice(-count);
  }

  lostSecrets(): Record<string, string[]> {
    const lost: Record<string, string[]> = {};
    for (const id of Object.keys(this.vault.settings.plugins)) {
      const refs = this.vault.lost(id);
      if (refs.length > 0) lost[id] = refs;
    }
    return lost;
  }

  liveFrame(): Uint8Array | undefined {
    return this.relay.liveFrame;
  }

  async picture(): Promise<Uint8Array> {
    return (
      this.liveFrame() ??
      (await this.host.call('picture').catch(() => {
        const { width, height } = this.vault.settings.panel;
        return new Uint8Array(width * height * 2);
      }))
    );
  }

  setViewers(count: number): void {
    this.relay.setViewers(count);
  }

  settingsSnapshot(): SettingsSnapshotResult {
    return {
      epoch: this.vault.epoch,
      revision: this.vault.revision,
      version: this.vault.version,
      settings: this.vault.settings,
      lostSecrets: this.lostSecrets(),
    };
  }

  async saveSettings(patch: SettingsPatch, revision?: string): Promise<SettingsSnapshotResult> {
    return this.serialize(async () => {
      if (patch.panel !== undefined) assertSupportedPanel(patch.panel);
      if (patch.place !== undefined && !isValidLocale(patch.place.locale)) {
        throw new InputError('Use a valid locale such as en-US.');
      }
      this.vault.save((settings) => ({ ...settings, ...patch }), { revision });
      await this.configureHost();
      await this.refreshSnapshots();
      return this.settingsSnapshot();
    });
  }

  async updateDisplay(patch: Partial<DisplaySettings>, revision?: string): Promise<DisplayChange> {
    const change = await this.serialize(async () => {
      const previous = this.vault.revision;
      const beforeVersion = this.vault.version;
      this.vault.save((settings) => ({ ...settings, display: { ...settings.display, ...patch } }), {
        revision,
      });
      const saved = {
        epoch: this.vault.epoch,
        previous,
        revision: this.vault.revision,
        version: this.vault.version,
        display: this.vault.settings.display,
        changed: this.vault.version !== beforeVersion,
      };
      await this.configureHost();
      await this.refreshSnapshots();
      return saved;
    });
    if (change.changed) this.emit('display', change);
    return change;
  }

  async savePluginConfig(
    pluginId: string,
    change: { readonly on: boolean; readonly config: Record<string, unknown> },
    revision?: string,
  ): Promise<PluginSaveResult> {
    return this.serialize(async () => {
      const info = this.cachedPlugins.find((plugin) => plugin.id === pluginId);
      if (!info) throw new InputError(`There is no plugin "${pluginId}".`);
      const form =
        info.form && typeof info.form === 'object' && !Array.isArray(info.form)
          ? (info.form as FormNode)
          : null;
      const prepared = this.vault.prepare(pluginId, form, change.config);
      const issues = await this.host.call('check', pluginId, prepared.plain);
      if (issues.length > 0) throw new ConfigValidationError(issues);
      const added = Object.keys(prepared.added).length > 0 ? { [pluginId]: prepared.added } : undefined;
      this.vault.save(
        (settings) => ({
          ...settings,
          plugins: {
            ...settings.plugins,
            [pluginId]: { on: change.on, config: prepared.stored },
          },
        }),
        { revision, added },
      );
      await this.configureHost();
      await this.refreshSnapshots();
      return {
        epoch: this.vault.epoch,
        revision: this.vault.revision,
        version: this.vault.version,
        settings: this.vault.settings,
        plugin: this.cachedPlugins.find((plugin) => plugin.id === pluginId) ?? null,
        config: this.vault.settings.plugins[pluginId] ?? null,
        lostSecrets: this.lostSecrets()[pluginId] ?? [],
      };
    });
  }

  async act(key: string, input: unknown, source: ActionSource): Promise<unknown> {
    return this.host.call('act', key, input, source);
  }

  async search(plugin: string, list: string, query: string): Promise<readonly Choice[]> {
    return this.host.call('search', plugin, list, query);
  }

  async showNow(
    screen: string,
    options: { readonly sample?: number; readonly item?: string; readonly seconds: number },
  ): Promise<void> {
    await this.host.call('showNow', screen, options);
  }

  async skip(): Promise<void> {
    await this.host.call('skip');
  }

  async refresh(plugin: string, job?: string): Promise<void> {
    await this.host.call('refresh', plugin, job);
  }

  async forgetPlugin(plugin: string): Promise<void> {
    await this.serialize(async () => {
      await this.host.call('forget', plugin);
      await this.refreshSnapshots();
    });
  }

  async releasePlugin(plugin: string): Promise<void> {
    await this.serialize(async () => {
      await this.host.release(plugin);
      await this.refreshSnapshots();
    });
  }

  async reloadPlugins(): Promise<void> {
    await this.serialize(async () => {
      await this.host.reload();
      await this.refreshSnapshots();
    });
  }

  async previewScreen(request: PreviewOptions): Promise<Uint8Array> {
    return this.host.call('preview', request);
  }

  async previewTheme(
    theme: string,
    options: { readonly t?: number; readonly frames?: number; readonly rate?: number },
  ): Promise<Uint8Array> {
    return this.host.call('previewTheme', theme, options);
  }

  pairWall(number: string, name: string, again: boolean): Pairing {
    return this.hub.pair(number.replaceAll(/\s/g, ''), name, again);
  }

  approveWall(id: string, name: string, explicitAddress?: string | null): void {
    if (this.hub.pairsByNumber) throw new InputError('This server pairs a wall by its number.');
    const seen = this.hub.list().find((wall) => wall.id === id);
    let address: string | null;
    if (explicitAddress !== undefined) {
      if (explicitAddress === null) {
        address = null;
      } else {
        const normalized = normalizeAddress(explicitAddress);
        if (!isPrivateIp(normalized)) {
          throw new InputError('Use a private network address for a wall.');
        }
        address = normalized;
      }
    } else {
      address = seen?.address ?? this.access.wall(id)?.address ?? null;
    }
    const record = this.access.wall(id);
    const lostKey = this.hub.lostKey(id);
    const moved = record !== undefined && !record.secured && record.address !== address;
    if (lostKey || moved || record === undefined) this.hub.resetKey(id);
    this.access.approveWall(
      id,
      name,
      address,
      !lostKey && record?.secured === true,
      lostKey ? (record?.update ?? null) : null,
    );
  }

  async updateWall(id: string, change: WallChange): Promise<void> {
    if (change.update !== undefined && change.update !== null) {
      const offer = this.firmware.current();
      if (!offer || offer.version !== change.update) {
        throw new InputError('That firmware version is not available.');
      }
    }
    this.access.changeWall(id, change);
    if (change.location !== undefined) await this.serialize(() => this.refreshWallPlace());
  }

  async removeWall(id: string): Promise<void> {
    const pin = this.access.wall(id)?.location;
    this.access.removeWall(id);
    if (pin) await this.serialize(() => this.refreshWallPlace());
  }

  dismissWall(id: string): void {
    this.hub.dismiss(id);
  }

  listMedia(): MediaInfo[] {
    if (!existsSync(this.folder.media)) return [];
    const items: MediaInfo[] = [];
    for (const entry of readdirSync(this.folder.media)) {
      const path = safeMediaFile(this.folder.media, entry);
      if (!path) continue;
      const stats = statSync(path);
      const contentType = extToContentType[extname(entry).toLowerCase()] ?? 'application/octet-stream';
      items.push({ id: entry, size: stats.size, modified: stats.mtimeMs, contentType });
    }
    return items.toSorted((left, right) => right.modified - left.modified);
  }

  async saveMedia(bytes: Uint8Array): Promise<MediaInfo> {
    if (bytes.length === 0) throw new InputError('The uploaded file is empty.');
    if (bytes.length > maxMediaBytes) throw new InputError('Keep uploaded pictures under 10 MB.');
    let format: string | undefined;
    try {
      const metadata = await sharp(bytes, { limitInputPixels: maxInputPixels }).metadata();
      format = metadata.format;
    } catch {
      throw new InputError('The uploaded file is not a valid picture.');
    }
    const kind = format ? formatToMedia[format] : undefined;
    if (!kind) throw new InputError('Upload a PNG, JPEG, WebP, or GIF picture.');
    const id = `${randomBytes(8).toString('hex')}.${kind.ext}`;
    const target = join(this.folder.media, id);
    writeBinaryAtomic(target, bytes);
    const stats = statSync(target);
    return { id, size: stats.size, modified: stats.mtimeMs, contentType: kind.contentType };
  }

  readMedia(id: string): { readonly bytes: Buffer; readonly contentType: string } | undefined {
    const path = safeMediaFile(this.folder.media, id);
    if (!path) return undefined;
    const contentType = extToContentType[extname(id).toLowerCase()] ?? 'application/octet-stream';
    return { bytes: readFileSync(path), contentType };
  }

  deleteMedia(id: string): boolean {
    const path = safeMediaFile(this.folder.media, id);
    if (!path) return false;
    rmSync(path, { force: true });
    return true;
  }

  note(message: string): void {
    this.pushLog({ at: this.now(), plugin: 'flightdeck', level: 'info', message });
  }

  private async pressed(presses: 1 | 2): Promise<void> {
    const now = this.now();
    if (this.stopping || Math.abs(now - this.pressedAt) < pressGap) return;
    this.pressedAt = now;
    const step = buttonStep(this.vault.settings.display.on, this.state().display.on, presses);
    try {
      if (step === 'on') await this.updateDisplay({ on: true });
      else if (step === 'off') await this.updateDisplay({ on: false });
      else if (step === 'skip') await this.skip();
      else
        this.note('The wall button did nothing: an automation decides right now whether the display is on.');
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.pushLog({
        at: this.now(),
        plugin: 'flightdeck',
        level: 'warn',
        message: `The wall button did nothing: ${message}`,
      });
    }
  }

  private syncLight(state: EngineState): void {
    this.hub.setLight({
      on: state.display.on,
      brightness: state.display.brightness,
      alert: state.showing.kind === 'alert',
    });
  }

  private pushLog(entry: LogEntry): void {
    this.logEntries.push(entry);
    if (this.logEntries.length > maxLogs) {
      this.logEntries.splice(0, this.logEntries.length - maxLogs);
    }
    this.emit('log', entry);
  }

  private showPlace(): Settings['place'] {
    const { locationSource, place } = this.vault.settings;
    const walls = this.access.walls.filter(
      (wall) => wall.location !== null && (locationSource === 'auto' || locationSource === wall.id),
    );
    const pin = walls.length === 1 ? walls[0]?.location : null;
    return pin ? { ...place, ...pin } : place;
  }

  private hostConfiguration(place: Settings['place']): HostConfiguration {
    const configuration = this.vault.resolved;
    return { ...configuration, settings: { ...configuration.settings, place } };
  }

  private async configureHost(place = this.showPlace()): Promise<void> {
    this.configuredPlace = undefined;
    await this.host.configure(this.hostConfiguration(place));
    this.configuredPlace = place;
  }

  private async refreshWallPlace(): Promise<void> {
    const place = this.showPlace();
    if (
      this.configuredPlace?.latitude === place.latitude &&
      this.configuredPlace.longitude === place.longitude
    )
      return;
    await this.configureHost(place);
    await this.refreshSnapshots();
  }

  private async refreshSnapshots(): Promise<void> {
    this.cachedPlugins = await this.host.call('catalogue');
    this.lastState = await this.host.call('state');
    this.syncLight(this.lastState);
    this.emit('state', this.lastState);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    if (this.stopping) {
      return Promise.reject(new RestartError('Flightdeck is stopping.'));
    }
    const next = this.queue.then(() => {
      if (this.stopping) throw new RestartError('Flightdeck is stopping.');
      return task();
    });
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    this.unlockFolder();
  }
}
