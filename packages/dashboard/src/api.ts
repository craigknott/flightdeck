import type {
  AuthStatus,
  Choice,
  ConfigIssue,
  DisplaySettings,
  EngineState,
  FirmwareOffer,
  FirmwareStatus,
  LiveConnection,
  LiveHandlers,
  LogEntry,
  MediaInfo,
  PairWallResponse,
  PanelSize,
  PluginConfigEntry,
  PluginInfo,
  PluginsResponse,
  SessionInfo,
  Settings,
  SettingsResponse,
  StateResponse,
  TokenInfo,
  WaitingWalls,
  WallInfo,
  WallsOrder,
  WallsUpdate,
} from './types.ts';

export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly issues: readonly ConfigIssue[];
  readonly retryAfter: number | undefined;
  readonly walls: WallsUpdate | undefined;

  constructor(
    status: number,
    message: string,
    issues: readonly ConfigIssue[] = [],
    retryAfter?: number,
    walls?: WallsUpdate,
  ) {
    super(message);
    this.status = status;
    this.issues = issues;
    this.retryAfter = retryAfter;
    this.walls = walls;
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

const skipUnauthorizedPaths = new Set([
  '/api/auth/login',
  '/api/auth/setup',
  '/api/auth/status',
  '/api/auth/password',
]);

export const unreadableAnswerMessage = "The server's answer could not be read.";

async function request<T>(
  path: string,
  init: {
    readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    readonly body?: unknown;
    readonly formData?: FormData;
    readonly parse?: (value: unknown) => T | undefined;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.formData) {
    body = init.formData;
  } else if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body,
  });
  if (response.status === 401 && !skipUnauthorizedPaths.has(path)) {
    unauthorizedHandler?.();
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const obj =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const message =
      typeof obj['error'] === 'string' && obj['error'].length > 0
        ? obj['error']
        : `Request failed (${response.status}).`;
    const issues = Array.isArray(obj['issues']) ? (obj['issues'] as ConfigIssue[]) : [];
    const retryRaw = response.headers.get('retry-after');
    const retryAfter = retryRaw && /^\d+$/.test(retryRaw) ? Number(retryRaw) : undefined;
    throw new ApiError(
      response.status,
      message,
      issues,
      retryAfter,
      readErrorWallsUpdate(parsed, { path, status: response.status }),
    );
  }
  if (init.parse) {
    const checked = init.parse(parsed);
    if (checked === undefined) {
      throw new ApiError(response.status, unreadableAnswerMessage);
    }
    return checked;
  }
  return parsed as T;
}

export const getAuthStatus = (): Promise<AuthStatus> => request<AuthStatus>('/api/auth/status');

export const setupAccount = (
  code: string,
  password: string,
  label?: string,
): Promise<{ readonly ok: true }> =>
  request('/api/auth/setup', { method: 'POST', body: { code, password, label } });

export const signIn = (password: string, label?: string): Promise<{ readonly ok: true }> =>
  request('/api/auth/login', { method: 'POST', body: { password, label } });

export const signOut = (): Promise<{ readonly ok: true }> => request('/api/auth/logout', { method: 'POST' });

export const changePassword = (before: string, after: string): Promise<{ readonly ok: true }> =>
  request('/api/auth/password', { method: 'POST', body: { before, after } });

export const listSessions = (): Promise<{ readonly sessions: readonly SessionInfo[] }> =>
  request('/api/auth/sessions');

export const revokeSession = (id: string): Promise<{ readonly ok: true }> =>
  request(`/api/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const revokeOtherSessions = (): Promise<{ readonly ok: true }> =>
  request('/api/auth/sessions/others/revoke', { method: 'POST' });

export const listTokens = (): Promise<{ readonly tokens: readonly TokenInfo[] }> =>
  request('/api/auth/tokens');

export const createToken = (payload: {
  readonly name: string;
  readonly scope: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly inUrl: boolean;
  readonly expires: number | null;
}): Promise<{ readonly secret: string; readonly token: TokenInfo }> =>
  request('/api/auth/tokens', { method: 'POST', body: payload });

export const revokeToken = (id: string): Promise<{ readonly ok: true }> =>
  request(`/api/auth/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const getState = (): Promise<StateResponse> => request('/api/state');

export const getLogs = (limit = 200): Promise<{ readonly logs: readonly LogEntry[] }> =>
  request(`/api/logs?limit=${limit}`);

export const updateDisplay = (
  patch: Partial<DisplaySettings> & { readonly revision?: string },
): Promise<{
  readonly ok: true;
  readonly epoch: string;
  readonly previous: string;
  readonly revision: string;
  readonly version: number;
  readonly display: DisplaySettings;
  readonly changed: boolean;
}> => request('/api/display', { method: 'POST', body: patch });

export const showNow = (payload: {
  readonly screen: string;
  readonly sample?: number;
  readonly item?: string;
  readonly seconds?: number;
}): Promise<{ readonly ok: true }> => request('/api/show', { method: 'POST', body: payload });

export const skipScreen = (): Promise<{ readonly ok: true }> => request('/api/skip', { method: 'POST' });

export const getSettings = (): Promise<SettingsResponse> => request('/api/settings');

export const patchSettings = (
  patch: Partial<
    Pick<Settings, 'place' | 'locationSource' | 'display' | 'panel' | 'playlist' | 'automations'>
  > & {
    readonly revision?: string;
  },
): Promise<{
  readonly ok: true;
  readonly epoch: string;
  readonly revision: string;
  readonly version: number;
  readonly settings: Settings;
  readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
}> => request('/api/settings', { method: 'PATCH', body: patch });

export const getPlugins = (): Promise<PluginsResponse> => request('/api/plugins');

export const savePlugin = (
  id: string,
  payload: {
    readonly on: boolean;
    readonly config: Readonly<Record<string, unknown>>;
    readonly revision?: string;
  },
): Promise<{
  readonly ok: true;
  readonly epoch: string;
  readonly revision: string;
  readonly version: number;
  readonly settings: Settings;
  readonly plugin: PluginInfo | null;
  readonly config: PluginConfigEntry | null;
  readonly lostSecrets: readonly string[];
}> => request(`/api/plugins/${encodeURIComponent(id)}`, { method: 'PUT', body: payload });

export const refreshPlugin = (id: string, job?: string): Promise<{ readonly ok: true }> =>
  request(`/api/plugins/${encodeURIComponent(id)}/refresh`, {
    method: 'POST',
    body: job ? { job } : {},
  });

export const releasePlugin = (
  id: string,
): Promise<{ readonly ok: true; readonly plugins: readonly PluginInfo[] }> =>
  request(`/api/plugins/${encodeURIComponent(id)}/release`, { method: 'POST' });

export const forgetPluginData = (id: string): Promise<{ readonly ok: true }> =>
  request(`/api/plugins/${encodeURIComponent(id)}/data`, { method: 'DELETE' });

export const reloadPlugins = (): Promise<{ readonly ok: true; readonly plugins: readonly PluginInfo[] }> =>
  request('/api/plugins/reload', { method: 'POST' });

export const searchPluginOptions = (
  id: string,
  list: string,
  query: string,
): Promise<{ readonly options: readonly Choice[] }> =>
  request(
    `/api/plugins/${encodeURIComponent(id)}/options/${encodeURIComponent(list)}?q=${encodeURIComponent(query)}`,
  );

export const runPluginAction = (
  plugin: string,
  action: string,
  input: Readonly<Record<string, unknown>>,
): Promise<{ readonly ok: true; readonly result: unknown }> =>
  request(`/api/actions/${encodeURIComponent(plugin)}/${encodeURIComponent(action)}`, {
    method: 'POST',
    body: input,
  });

export interface WallsResponse extends WallsUpdate {
  readonly firmware: FirmwareStatus;
}

export interface WallMutationResponse extends WallsUpdate {
  readonly ok: true;
}

export const getWalls = (): Promise<WallsResponse> => request('/api/walls');

export const pairWall = (number: string, name: string, again = false): Promise<PairWallResponse> =>
  request('/api/walls/pair', {
    method: 'POST',
    body: again ? { number, name, again: true } : { number, name },
    parse: (value) => readPairWallResponse(value, { again }),
  });

export const approveWall = (
  id: string,
  name: string,
  address?: string | null,
): Promise<WallMutationResponse> =>
  request(`/api/walls/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: address === undefined ? { name } : { name, address },
    parse: readWallMutationResponse,
  });

export const updateWall = (
  id: string,
  change: Partial<Pick<WallInfo, 'name' | 'update' | 'location'>>,
): Promise<WallMutationResponse> =>
  request(`/api/walls/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: change,
    parse: readWallMutationResponse,
  });

export const dismissWall = (id: string): Promise<WallMutationResponse> =>
  request(`/api/walls/${encodeURIComponent(id)}/dismiss`, {
    method: 'POST',
    parse: readWallMutationResponse,
  });

export const removeWall = (id: string): Promise<WallMutationResponse> =>
  request(`/api/walls/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    parse: readWallMutationResponse,
  });

export const listMedia = (): Promise<{ readonly media: readonly MediaInfo[] }> => request('/api/media');

export const uploadMedia = (file: File): Promise<{ readonly media: MediaInfo }> => {
  const formData = new FormData();
  formData.append('file', file);
  return request('/api/media', { method: 'POST', formData });
};

export const deleteMedia = (id: string): Promise<{ readonly ok: true }> =>
  request(`/api/media/${encodeURIComponent(id)}`, { method: 'DELETE' });

type FrameListener = (frame: Uint8Array) => void;

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function readWaitingWalls(value: unknown): WaitingWalls | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const total = obj['total'];
  const numbered = obj['numbered'];
  if (
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof numbered !== 'number' ||
    !Number.isSafeInteger(numbered) ||
    numbered < 0 ||
    numbered > total
  ) {
    return undefined;
  }
  return { total, numbered };
}

function readWallsOrder(value: unknown): WallsOrder | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const start = obj['start'];
  const n = obj['n'];
  if (!isPositiveSafeInteger(start) || !isPositiveSafeInteger(n)) return undefined;
  return { start, n };
}

const wallTextOrNull = ['name', 'number', 'address', 'version', 'starts', 'update'] as const;
const wallFlags = ['approved', 'moved', 'connected', 'secured', 'lostKey', 'bound'] as const;
const wallNumbers = ['seen', 'pictures', 'bytes'] as const;
const wallNumbersOrNull = [
  'signal',
  'heap',
  'lowestHeap',
  'largestBlock',
  'channel',
  'rejoins',
  'dropReason',
  'uptime',
  'slowest',
  'cards',
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isWallInfo(value: unknown): value is WallInfo {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const wall = value as Record<string, unknown>;
  if (typeof wall['id'] !== 'string' || wall['id'].length === 0) return false;
  if (!wallTextOrNull.every((key) => wall[key] === null || typeof wall[key] === 'string')) return false;
  if (!wallFlags.every((key) => typeof wall[key] === 'boolean')) return false;
  if (!wallNumbers.every((key) => isFiniteNumber(wall[key]))) return false;
  if (!wallNumbersOrNull.every((key) => wall[key] === null || isFiniteNumber(wall[key]))) return false;
  const { location, theme, pairing, caps } = wall;
  if (location !== null) {
    if (typeof location !== 'object' || Array.isArray(location)) return false;
    const place = location as Record<string, unknown>;
    if (!isFiniteNumber(place['latitude']) || !isFiniteNumber(place['longitude'])) return false;
  }
  if (theme !== null && theme !== 'stored' && theme !== 'streamed') return false;
  if (pairing !== null && pairing !== 'waiting' && pairing !== 'stalled') return false;
  return Array.isArray(caps) && caps.every((cap) => typeof cap === 'string');
}

function readFirmwareOffer(value: unknown): FirmwareOffer | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const version = obj['version'];
  const sha256 = obj['sha256'];
  const size = obj['size'];
  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    typeof sha256 !== 'string' ||
    sha256.length === 0 ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    return undefined;
  }
  return { version, sha256, size };
}

export function readFirmwareStatus(value: unknown): FirmwareStatus | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (!('available' in obj) || !('error' in obj)) return undefined;
  const rawError = obj['error'];
  if (rawError !== null && typeof rawError !== 'string') return undefined;
  const rawAvailable = obj['available'];
  if (rawAvailable === null) {
    return { available: null, error: rawError };
  }
  const available = readFirmwareOffer(rawAvailable);
  if (!available) return undefined;
  return { available, error: rawError };
}

export function readWallsUpdate(value: unknown): WallsUpdate | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const walls: unknown = obj['walls'];
  if (!Array.isArray(walls) || !walls.every(isWallInfo)) return undefined;
  const seenIds = new Set<string>();
  for (const wall of walls) {
    if (seenIds.has(wall.id)) return undefined;
    seenIds.add(wall.id);
  }
  if (typeof obj['pairByNumber'] !== 'boolean') return undefined;
  const waiting = readWaitingWalls(obj['waiting']);
  if (!waiting) return undefined;
  const wallsOrder = readWallsOrder(obj['wallsOrder']);
  if (!wallsOrder) return undefined;
  return {
    walls,
    wallsOrder,
    waiting,
    pairByNumber: obj['pairByNumber'],
  };
}

export function readErrorWallsUpdate(
  value: unknown,
  options: { readonly path?: string; readonly status?: number } = {},
): WallsUpdate | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj['error'] !== 'string' || obj['error'].length === 0) return undefined;
  if ('ok' in obj) return undefined;
  const walls = readWallsUpdate(value);
  if (!walls) return undefined;
  if ('state' in obj) {
    const validPairErrorState =
      options.path === '/api/walls/pair' &&
      walls.pairByNumber &&
      ((obj['state'] === 'failed' && options.status === 503) ||
        (obj['state'] === 'unknown' && options.status === 404));
    if (!validPairErrorState) return undefined;
  }
  return walls;
}

function readWallMutationResponse(value: unknown): WallMutationResponse | undefined {
  const walls = readWallsUpdate(value);
  if (!walls) return undefined;
  const obj = value as Record<string, unknown>;
  if (obj['ok'] !== undefined && obj['ok'] !== true) return undefined;
  return { ok: true, ...walls };
}

export function isConsistentPairWallAnswer(
  request: { readonly again: boolean },
  answer: PairWallResponse,
): boolean {
  if (!answer.pairByNumber) return false;
  const entry = answer.walls.find((wall) => wall.id === answer.id);
  if (!entry) return false;
  if (answer.state === 'sent') return entry.pairing !== null;
  return !request.again;
}

export function readPairWallResponse(
  value: unknown,
  request: { readonly again: boolean } = { again: false },
): PairWallResponse | undefined {
  const walls = readWallsUpdate(value);
  if (!walls) return undefined;
  const obj = value as Record<string, unknown>;
  const id = obj['id'];
  if (typeof id !== 'string' || id.length === 0) return undefined;
  let answer: PairWallResponse | undefined;
  if (obj['state'] === 'sent') {
    if (obj['ok'] !== undefined && obj['ok'] !== true) return undefined;
    answer = { ok: true, state: 'sent', id, ...walls };
  } else if (obj['state'] === 'confirm') {
    if (obj['ok'] !== undefined && obj['ok'] !== false) return undefined;
    if (typeof obj['name'] !== 'string') return undefined;
    answer = { ok: false, state: 'confirm', id, name: obj['name'], ...walls };
  }
  if (!answer || !isConsistentPairWallAnswer(request, answer)) return undefined;
  return answer;
}

export class LiveSocket {
  private readonly handlers: LiveHandlers;
  private readonly frameListeners = new Set<FrameListener>();
  private socket: WebSocket | null = null;
  private timer: number | null = null;
  private attempt = 0;
  private disposed = false;
  lastFrame: Uint8Array | null = null;
  status: LiveConnection = 'connecting';

  constructor(handlers: LiveHandlers) {
    this.handlers = handlers;
  }

  connect(): void {
    if (this.disposed) return;
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/api/live`);
    ws.binaryType = 'arraybuffer';
    this.socket = ws;

    ws.addEventListener('open', () => {
      if (this.disposed) {
        ws.close();
        return;
      }
      this.attempt = 0;
      this.setStatus('live');
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (this.disposed) return;
      if (event.data instanceof ArrayBuffer) {
        const frame = new Uint8Array(event.data);
        this.lastFrame = frame;
        for (const listener of this.frameListeners) listener(frame);
        return;
      }
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      const msg = parsed as Record<string, unknown>;
      if (msg['type'] === 'state' && msg['state']) {
        const wallsUpdate = readWallsUpdate(msg);
        this.handlers.onState?.(msg['state'] as EngineState, {
          ...(wallsUpdate ?? {}),
          panel:
            typeof msg['panel'] === 'object' && msg['panel'] !== null
              ? (msg['panel'] as PanelSize)
              : undefined,
          revision: typeof msg['revision'] === 'string' ? msg['revision'] : undefined,
          epoch: typeof msg['epoch'] === 'string' ? msg['epoch'] : undefined,
          version: typeof msg['version'] === 'number' ? msg['version'] : undefined,
        });
      } else if (msg['type'] === 'walls') {
        const wallsUpdate = readWallsUpdate(msg);
        if (wallsUpdate) {
          this.handlers.onWalls?.(wallsUpdate.walls, {
            wallsOrder: wallsUpdate.wallsOrder,
            pairByNumber: wallsUpdate.pairByNumber,
            waiting: wallsUpdate.waiting,
          });
        }
      } else if (
        msg['type'] === 'display' &&
        typeof msg['epoch'] === 'string' &&
        typeof msg['previous'] === 'string' &&
        typeof msg['revision'] === 'string' &&
        typeof msg['version'] === 'number' &&
        typeof msg['display'] === 'object' &&
        msg['display'] !== null
      ) {
        this.handlers.onDisplay?.({
          epoch: msg['epoch'],
          previous: msg['previous'],
          revision: msg['revision'],
          version: msg['version'],
          display: msg['display'] as DisplaySettings,
          changed: msg['changed'] !== false,
        });
      } else if (msg['type'] === 'log' && msg['entry']) {
        this.handlers.onLog?.(msg['entry'] as LogEntry);
      }
    });

    ws.addEventListener('close', (event: CloseEvent) => {
      if (this.socket === ws) this.socket = null;
      if (this.disposed) return;
      if (event.code === 4001) {
        this.disposed = true;
        this.setStatus('closed');
        this.handlers.onRevoked?.();
        return;
      }
      this.setStatus('reconnecting');
      const delay = Math.min(10_000, 1000 * 2 ** Math.min(this.attempt, 4));
      this.attempt += 1;
      this.timer = window.setTimeout(() => {
        this.timer = null;
        this.connect();
      }, delay);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  subscribeFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  close(): void {
    this.disposed = true;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.setStatus('closed');
  }

  private setStatus(next: LiveConnection): void {
    this.status = next;
    this.handlers.onConnection?.(next);
  }
}
