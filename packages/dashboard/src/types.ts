export type NavTab = 'live' | 'playlist' | 'plugins' | 'automations' | 'walls' | 'settings';

export type SettingsSubTab = 'general' | 'tokens' | 'media' | 'security';

export interface SecretRef {
  readonly $secret: string;
}

export function isSecretRef(value: unknown): value is SecretRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)['$secret'] === 'string'
  );
}

export interface AuthStatus {
  readonly setupRequired: boolean;
  readonly authenticated: boolean;
  readonly role: string | null;
  readonly sessionId: string | null;
}

export interface SessionInfo {
  readonly id: string;
  readonly label: string;
  readonly created: number;
  readonly seen: number;
  readonly current: boolean;
}

export interface TokenInfo {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly inUrl: boolean;
  readonly created: number;
  readonly used: number | null;
  readonly expires: number | null;
}

export interface MediaInfo {
  readonly id: string;
  readonly size: number;
  readonly modified: number;
  readonly contentType: string;
}

export interface FirmwareOffer {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export interface FirmwareStatus {
  readonly available: FirmwareOffer | null;
  readonly error: string | null;
}

export interface Coordinates {
  readonly latitude: number;
  readonly longitude: number;
}

export interface WaitingWalls {
  readonly total: number;
  readonly numbered: number;
}

export interface WallsOrder {
  readonly boot: string;
  readonly n: number;
}

export interface WallsUpdate {
  readonly walls: readonly WallInfo[];
  readonly wallsOrder: WallsOrder;
  readonly waiting?: WaitingWalls | undefined;
  readonly pairByNumber?: boolean | undefined;
}

export interface WallInfo {
  readonly id: string;
  readonly name: string | null;
  readonly location: Coordinates | null;
  readonly approved: boolean;
  readonly moved: boolean;
  readonly number: string | null;
  readonly connected: boolean;
  readonly seen: number;
  readonly address: string | null;
  readonly version: string | null;
  readonly signal: number | null;
  readonly heap: number | null;
  readonly lowestHeap: number | null;
  readonly largestBlock: number | null;
  readonly channel: number | null;
  readonly rejoins: number | null;
  readonly dropReason: number | null;
  readonly uptime: number | null;
  readonly slowest: number | null;
  readonly theme: 'stored' | 'streamed' | null;
  readonly starts: string | null;
  readonly update: string | null;
  readonly pictures: number;
  readonly cards: number | null;
  readonly bytes: number;
  readonly caps: readonly string[];
  readonly secured: boolean;
  readonly lostKey: boolean;
  readonly bound: boolean;
  readonly pairing: 'waiting' | 'stalled' | null;
}

export type PairWallResponse =
  | {
      readonly ok: true;
      readonly state: 'sent';
      readonly id: string;
      readonly walls: readonly WallInfo[];
      readonly waiting: WaitingWalls;
      readonly wallsOrder: WallsOrder;
    }
  | { readonly ok: false; readonly state: 'confirm'; readonly id: string; readonly name: string };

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

export interface JobState {
  readonly id: string;
  readonly running: boolean;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly nextAt: number | null;
  readonly failures: number;
  readonly error: string | null;
}

export type PluginStatus = 'off' | 'needs-setup' | 'running' | 'broken' | 'held';

export interface JsonSchemaNode {
  readonly $schema?: string;
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly widget?: 'textarea' | 'color' | 'date' | 'time' | 'picture' | 'coordinates' | 'days';
  readonly secret?: boolean;
  readonly options?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly unit?: string;
  readonly advanced?: boolean;
  readonly showWhen?: Readonly<Record<string, string | boolean>>;
  readonly itemName?: string;
  readonly default?: unknown;
  readonly enum?: readonly (string | number | boolean)[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly multipleOf?: number;
  readonly maxLength?: number;
  readonly maxItems?: number;
  readonly pattern?: string;
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchemaNode;
  readonly anyOf?: readonly JsonSchemaNode[];
}

export interface PluginScreenInfo {
  readonly key: string;
  readonly name: string;
  readonly summary: string | null;
  readonly samples: readonly string[];
}

export interface PluginThemeInfo {
  readonly key: string;
  readonly name: string;
  readonly summary: string | null;
  readonly dates: readonly { readonly from: string; readonly to: string }[];
}

export interface PluginActionInfo {
  readonly key: string;
  readonly name: string;
  readonly summary: string | null;
  readonly hidden: boolean;
  readonly input: JsonSchemaNode | null;
  readonly hook: { readonly guide: string; readonly example: unknown } | null;
}

export interface PluginSignalDef {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly unit: string | null;
  readonly choices: readonly string[] | null;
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
  readonly form: JsonSchemaNode | null;
  readonly screens: readonly PluginScreenInfo[];
  readonly themes: readonly PluginThemeInfo[];
  readonly transitions: readonly { readonly key: string; readonly name: string }[];
  readonly actions: readonly PluginActionInfo[];
  readonly signals: readonly PluginSignalDef[];
}

export interface PluginConfigEntry {
  readonly on: boolean;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface ShowingState {
  readonly kind: 'turn' | 'alert' | 'asked' | 'idle';
  readonly screen: string | null;
  readonly item: string | null;
  readonly title: string;
  readonly plugin: string | null;
  readonly began: number;
  readonly until: number | null;
}

export interface DisplayState {
  readonly on: boolean;
  readonly brightness: number;
  readonly theme: string;
  readonly by: Readonly<Partial<Record<'on' | 'brightness' | 'theme', string>>>;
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

export interface PanelSize {
  readonly width: number;
  readonly height: number;
}

export interface StateResponse extends EngineState {
  readonly revision: string;
  readonly panel: PanelSize;
  readonly firmware: FirmwareStatus;
  readonly walls: readonly WallInfo[];
  readonly pairByNumber: boolean;
  readonly waiting: WaitingWalls;
  readonly wallsOrder: WallsOrder;
}

export type Condition =
  | {
      readonly type: 'signal';
      readonly signal: string;
      readonly test: 'is' | 'is-not' | 'above' | 'below';
      readonly value: boolean | number | string;
    }
  | { readonly type: 'time'; readonly from: string; readonly to: string }
  | { readonly type: 'days'; readonly days: readonly number[] }
  | { readonly type: 'dates'; readonly from: string; readonly to: string }
  | { readonly type: 'sun'; readonly is: 'up' | 'down' };

export type Effect =
  | { readonly type: 'power'; readonly on: boolean }
  | { readonly type: 'brightness'; readonly percent: number }
  | { readonly type: 'theme'; readonly theme: string }
  | { readonly type: 'show'; readonly screen: string; readonly seconds: number }
  | { readonly type: 'action'; readonly action: string; readonly input: Readonly<Record<string, unknown>> };

export interface PlaylistEntry {
  readonly id: string;
  readonly screen: string;
  readonly on: boolean;
  readonly seconds: number | null;
  readonly most: number | null;
  readonly when: readonly Condition[];
}

export interface Automation {
  readonly id: string;
  readonly name: string;
  readonly on: boolean;
  readonly match: 'all' | 'any';
  readonly when: readonly Condition[];
  readonly then: readonly Effect[];
}

export interface PlaceSettings {
  readonly name: string;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly timezone: string;
  readonly units: 'imperial' | 'metric';
  readonly hour12: boolean;
  readonly locale: string;
}

export interface DisplaySettings {
  readonly on: boolean;
  readonly brightness: number;
  readonly theme: string;
  readonly themeStrength: number;
  readonly transition: string;
  readonly clock: boolean;
  readonly seconds: number;
  readonly frameRate: number;
}

export interface Settings {
  readonly version: 1;
  readonly place: PlaceSettings;
  readonly locationSource: string;
  readonly display: DisplaySettings;
  readonly panel: PanelSize;
  readonly plugins: Readonly<Record<string, PluginConfigEntry>>;
  readonly playlist: readonly PlaylistEntry[];
  readonly automations: readonly Automation[];
}

export interface SettingsResponse {
  readonly epoch: string;
  readonly revision: string;
  readonly version: number;
  readonly settings: Settings;
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
}

export interface PluginsResponse {
  readonly revision?: string;
  readonly plugins: readonly PluginInfo[];
  readonly configs?: Readonly<Record<string, PluginConfigEntry>>;
  readonly lostSecrets?: Readonly<Record<string, readonly string[]>>;
}

export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

export interface ConfigIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type LiveConnection = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface LiveHandlers {
  readonly onState?: (
    state: EngineState,
    extra: {
      readonly walls?: readonly WallInfo[];
      readonly pairByNumber?: boolean;
      readonly waiting?: WaitingWalls;
      readonly wallsOrder?: WallsOrder;
      readonly panel?: PanelSize;
      readonly revision?: string;
      readonly epoch?: string;
      readonly version?: number;
    },
  ) => void;
  readonly onWalls?: (
    walls: readonly WallInfo[],
    extra: {
      readonly wallsOrder: WallsOrder;
      readonly pairByNumber?: boolean;
      readonly waiting?: WaitingWalls;
    },
  ) => void;
  readonly onDisplay?: (update: {
    readonly epoch: string;
    readonly previous: string;
    readonly revision: string;
    readonly version: number;
    readonly display: DisplaySettings;
    readonly changed?: boolean;
  }) => void;
  readonly onLog?: (entry: LogEntry) => void;
  readonly onConnection?: (status: LiveConnection) => void;
  readonly onRevoked?: () => void;
}
