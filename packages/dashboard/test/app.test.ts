import { createElement } from 'react';
import type { createRoot, Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../src/App.tsx';
import type { ApiError } from '../src/api.ts';
import type {
  AuthStatus,
  EngineState,
  FirmwareStatus,
  LiveHandlers,
  LogEntry,
  MediaInfo,
  PairWallResponse,
  PluginInfo,
  Settings,
  StateResponse,
  WaitingWalls,
  WallInfo,
} from '../src/types.ts';
import type { LiveViewProps } from '../src/views/LiveView.tsx';
import type { PlaylistViewProps } from '../src/views/PlaylistView.tsx';
import type { WallsView, WallsViewProps } from '../src/views/WallsView.tsx';

interface MockSocketInstance {
  connected: boolean;
  closed: boolean;
  readonly handlers: LiveHandlers;
}

const state = vi.hoisted(() => ({
  unauthorizedHandler: null as (() => void) | null,
  sockets: [] as MockSocketInstance[],
  liveProps: null as LiveViewProps | null,
  playlistProps: null as PlaylistViewProps | null,
  wallsProps: null as WallsViewProps | null,
  realWallsView: false,
  getAuthStatus: vi.fn<() => Promise<AuthStatus>>(),
  getState: vi.fn<() => Promise<StateResponse>>(),
  getLogs: vi.fn<(limit?: number) => Promise<{ readonly logs: readonly LogEntry[] }>>(),
  getSettings: vi.fn<
    () => Promise<{
      readonly epoch: string;
      readonly revision: string;
      readonly version: number;
      readonly settings: Settings;
      readonly lostSecrets: Readonly<Record<string, readonly string[]>>;
    }>
  >(),
  getPlugins: vi.fn<() => Promise<{ readonly revision?: string; readonly plugins: readonly PluginInfo[] }>>(),
  getWalls: vi.fn<
    () => Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>
  >(),
  pairWall: vi.fn<(number: string, name: string, again?: boolean) => Promise<PairWallResponse>>(),
  approveWall:
    vi.fn<
      (
        id: string,
        name: string,
        address?: string | null,
      ) => Promise<{ readonly ok: true; readonly walls: readonly WallInfo[] }>
    >(),
  listMedia: vi.fn<() => Promise<{ readonly media: readonly MediaInfo[] }>>(),
}));

vi.mock('../src/api.ts', () => {
  class MockApiError extends Error {
    override readonly name = 'ApiError';
    readonly status: number;
    readonly issues: readonly never[];
    readonly retryAfter: number | undefined;

    constructor(status: number, message: string, issues: readonly never[] = [], retryAfter?: number) {
      super(message);
      this.status = status;
      this.issues = issues;
      this.retryAfter = retryAfter;
    }
  }

  class MockLiveSocket {
    connected = false;
    closed = false;
    readonly handlers: LiveHandlers;

    constructor(handlers: LiveHandlers) {
      this.handlers = handlers;
      state.sockets.push(this);
    }

    connect(): void {
      this.connected = true;
      this.handlers.onConnection?.('live');
    }

    close(): void {
      this.closed = true;
    }
  }

  return {
    ApiError: MockApiError,
    LiveSocket: MockLiveSocket,
    setUnauthorizedHandler: (handler: (() => void) | null) => {
      state.unauthorizedHandler = handler;
    },
    getAuthStatus: () => state.getAuthStatus(),
    getState: () => state.getState(),
    getLogs: (limit?: number) => state.getLogs(limit),
    getSettings: () => state.getSettings(),
    getPlugins: () => state.getPlugins(),
    getWalls: () => state.getWalls(),
    pairWall: (number: string, name: string, again?: boolean) => state.pairWall(number, name, again),
    approveWall: (id: string, name: string, address?: string | null) => state.approveWall(id, name, address),
    dismissWall: vi.fn(),
    removeWall: vi.fn(),
    updateWall: vi.fn(),
    listMedia: () => state.listMedia(),
    patchSettings: vi.fn(),
    setupAccount: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(async () => ({ ok: true as const })),
    uploadMedia: vi.fn(),
  };
});

vi.mock('../src/views/LiveView.tsx', () => ({
  LiveView: (props: LiveViewProps) => {
    state.liveProps = props;
    return createElement('div', { 'data-view': 'live' }, 'LiveView');
  },
}));

vi.mock('../src/views/PlaylistView.tsx', () => ({
  PlaylistView: (props: PlaylistViewProps) => {
    state.playlistProps = props;
    return createElement('div', { 'data-view': 'playlist' }, `${props.revision}:${props.snapshotVersion}`);
  },
}));

vi.mock('../src/views/WallsView.tsx', async () => {
  const actual = await vi.importActual<{ readonly WallsView: typeof WallsView }>(
    '../src/views/WallsView.tsx',
  );
  return {
    WallsView: (props: WallsViewProps) => {
      state.wallsProps = props;
      if (state.realWallsView) {
        return createElement(actual.WallsView, props);
      }
      return createElement(
        'div',
        { 'data-view': 'walls' },
        props.walls.map((wall) => wall.name ?? wall.id).join(','),
      );
    },
  };
});

class FakeNode {
  readonly nodeType: number;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  firstChild: FakeNode | null = null;
  lastChild: FakeNode | null = null;
  nextSibling: FakeNode | null = null;
  previousSibling: FakeNode | null = null;

  constructor(nodeType: number, ownerDocument: FakeDocument | null) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  private syncLinks(): void {
    for (let i = 0; i < this.childNodes.length; i += 1) {
      const node = this.childNodes[i];
      if (!node) continue;
      node.previousSibling = i > 0 ? (this.childNodes[i - 1] ?? null) : null;
      node.nextSibling = i + 1 < this.childNodes.length ? (this.childNodes[i + 1] ?? null) : null;
    }
    this.firstChild = this.childNodes[0] ?? null;
    this.lastChild = this.childNodes[this.childNodes.length - 1] ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    this.syncLinks();
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child);
    this.syncLinks();
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    child.previousSibling = null;
    child.nextSibling = null;
    this.syncLinks();
    return child;
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value !== '' && this.ownerDocument) {
      this.appendChild(new FakeText(value, this.ownerDocument));
    }
  }
}

class FakeText extends FakeNode {
  nodeValue: string;

  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, ownerDocument);
    this.nodeValue = data;
  }

  override get textContent(): string {
    return this.nodeValue;
  }

  override set textContent(value: string) {
    this.nodeValue = String(value);
  }
}

type FakeListener = (event: Event) => void;

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly nodeName: string;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, Set<FakeListener>>();
  private rawValue = '';
  type: string;
  disabled = false;

  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.type = this.tagName === 'INPUT' ? 'text' : '';
  }

  get value(): string {
    return this.rawValue;
  }

  set value(next: string) {
    this.rawValue = String(next);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: FakeListener): void {
    const existing = this.listeners.get(type) ?? new Set<FakeListener>();
    existing.add(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: FakeListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    Object.defineProperty(event, 'target', { value: this, configurable: true });
    const bubble = (node: FakeNode | null): void => {
      if (!node) return;
      if (node instanceof FakeElement) {
        for (const listener of [...(node.listeners.get(event.type) ?? [])]) {
          listener(event);
        }
      }
      bubble(node.parentNode);
    };
    bubble(this);
    return !event.defaultPrevented;
  }

  click(): void {
    this.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  }

  focus(): void {}

  blur(): void {}

  setSelectionRange(): void {}
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  defaultView: unknown;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  onchange: null = null;

  constructor(view: unknown) {
    super(9, null);
    this.ownerDocument = this;
    this.defaultView = view;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(String(text), this);
  }

  addEventListener(): void {}

  removeEventListener(): void {}
}

function findElements(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeNode) => {
    if (node instanceof FakeElement && predicate(node)) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findButtonByText(root: FakeNode, label: string): FakeElement {
  const matches = findElements(root, (el) => el.tagName === 'BUTTON' && el.textContent.includes(label));
  const button = matches[0];
  if (!button) throw new Error(`Button containing "${label}" not found in "${root.textContent}"`);
  return button;
}

function findAlerts(root: FakeNode): FakeElement[] {
  return findElements(root, (el) => el.getAttribute('role') === 'alert');
}

function makeWall(id: string, name: string): WallInfo {
  return {
    id,
    name,
    location: null,
    approved: true,
    moved: false,
    number: null,
    connected: true,
    seen: 1,
    address: '192.168.1.50',
    version: '0.2.0',
    signal: -50,
    heap: 100_000,
    lowestHeap: 90_000,
    largestBlock: 60_000,
    channel: 6,
    rejoins: 0,
    dropReason: 0,
    uptime: 60,
    slowest: null,
    theme: null,
    starts: null,
    update: null,
    pictures: 10,
    cards: null,
    bytes: 1000,
    caps: ['hmac'],
    secured: true,
    lostKey: false,
    bound: true,
    pairing: null,
  };
}

const noWaiting: WaitingWalls = { total: 0, numbered: 0 };

function makeSettings(): Settings {
  return {
    version: 1,
    locationSource: 'auto',
    place: {
      name: 'Home',
      latitude: null,
      longitude: null,
      timezone: 'UTC',
      units: 'metric',
      hour12: false,
      locale: 'en-US',
    },
    display: {
      on: true,
      brightness: 80,
      theme: 'none',
      themeStrength: 100,
      transition: 'none',
      clock: false,
      seconds: 15,
      frameRate: 30,
    },
    panel: { width: 128, height: 64 },
    plugins: {},
    playlist: [],
    automations: [],
  };
}

function makeEngineState(): EngineState {
  return {
    at: 1,
    showing: {
      kind: 'idle',
      screen: null,
      item: null,
      title: 'Idle',
      plugin: null,
      began: 0,
      until: null,
    },
    display: {
      on: true,
      brightness: 80,
      theme: 'none',
      by: {},
    },
    automations: [],
    signals: [],
    jobs: {},
    statuses: {},
  };
}

interface SchedulerHost {
  setImmediate: (callback: () => void) => number;
  clearImmediate: (id: number) => void;
  document?: unknown;
  window?: unknown;
  HTMLElement?: unknown;
  HTMLIFrameElement?: unknown;
  Element?: unknown;
  Node?: unknown;
  addEventListener?: unknown;
  removeEventListener?: unknown;
}

const host = globalThis as unknown as SchedulerHost;
const originalSetImmediate = host.setImmediate;
const originalClearImmediate = host.clearImmediate;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
const patchedGlobalKeys = [
  'document',
  'window',
  'HTMLElement',
  'HTMLIFrameElement',
  'Element',
  'Node',
  'addEventListener',
  'removeEventListener',
] as const;

let deferScheduler = false;
let nextImmediateId = 1;
const scheduled = new Map<number, () => void>();
let fakeDocument: FakeDocument;
let createRootFn: typeof createRoot;
let appComponent: typeof App;
let apiErrorCtor: typeof ApiError;

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function stepOneScheduledTask(): boolean {
  const first = scheduled.entries().next();
  if (first.done) return false;
  const [id, task] = first.value;
  scheduled.delete(id);
  task();
  return true;
}

async function flushAll(): Promise<void> {
  for (let step = 0; step < 60; step += 1) {
    await flushMicrotasks();
    if (!stepOneScheduledTask()) {
      await flushMicrotasks();
      if (scheduled.size === 0) return;
    }
  }
  throw new Error(`Scheduler did not settle with ${scheduled.size} pending task(s)`);
}

function installGlobal(key: (typeof patchedGlobalKeys)[number], value: unknown): void {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

describe('App session isolation and full-load failure guards', () => {
  let root: Root | null = null;
  let container: FakeElement | null = null;

  beforeAll(async () => {
    for (const key of patchedGlobalKeys) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    fakeDocument = new FakeDocument(globalThis);
    installGlobal('document', fakeDocument);
    installGlobal('window', globalThis);
    installGlobal('HTMLElement', FakeElement);
    installGlobal('HTMLIFrameElement', FakeIFrameElement);
    installGlobal('Element', FakeElement);
    installGlobal('Node', FakeNode);
    installGlobal('addEventListener', () => {});
    installGlobal('removeEventListener', () => {});

    host.setImmediate = (callback: () => void) => {
      if (!deferScheduler) {
        return originalSetImmediate(callback);
      }
      const id = nextImmediateId;
      nextImmediateId += 1;
      scheduled.set(id, callback);
      return id;
    };
    host.clearImmediate = (id: number) => {
      if (scheduled.delete(id)) return;
      originalClearImmediate(id);
    };

    const apiModule = await import('../src/api.ts');
    const reactDomClient = await import('react-dom/client');
    const appModule = await import('../src/App.tsx');
    apiErrorCtor = apiModule.ApiError;
    createRootFn = reactDomClient.createRoot;
    appComponent = appModule.App;
  });

  afterAll(() => {
    deferScheduler = false;
    scheduled.clear();
    host.setImmediate = originalSetImmediate;
    host.clearImmediate = originalClearImmediate;
    for (const key of patchedGlobalKeys) {
      const descriptor = savedGlobals.get(key);
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.getWalls.mockReset();
    state.pairWall.mockReset();
    state.approveWall.mockReset();
    state.sockets.length = 0;
    state.liveProps = null;
    state.playlistProps = null;
    state.wallsProps = null;
    state.realWallsView = false;
    state.unauthorizedHandler = null;
    scheduled.clear();
    deferScheduler = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: false,
      waiting: noWaiting,
    }));
    state.getLogs.mockImplementation(async () => ({ logs: [] }));
    state.getSettings.mockImplementation(async () => ({
      epoch: 'E1',
      revision: 'r0',
      version: 0,
      settings: makeSettings(),
      lostSecrets: {},
    }));
    state.getPlugins.mockImplementation(async () => ({ revision: 'r0', plugins: [] }));
    state.getWalls.mockImplementation(async () => ({
      walls: [makeWall('w1', 'E1 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));
    state.listMedia.mockImplementation(async () => ({ media: [] }));

    container = fakeDocument.createElement('div');
    fakeDocument.body.appendChild(container);
    root = createRootFn(container as unknown as Element);
  });

  afterEach(async () => {
    try {
      if (root) {
        root.unmount();
        await flushAll();
      }
    } finally {
      root = null;
      if (container?.parentNode) container.parentNode.removeChild(container);
      container = null;
      scheduled.clear();
      deferScheduler = false;
    }
  });

  it('does not let a deferred signed-out passive effect erase the next session id before a third session arrives', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };
    let currentEpoch = 'E1';
    let currentWalls: readonly WallInfo[] = [makeWall('w1', 'E1 Wall')];

    state.getSettings.mockImplementation(async () => ({
      epoch: currentEpoch,
      revision: 'r0',
      version: 0,
      settings: makeSettings(),
      lostSecrets: {},
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: currentWalls,
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    expect(state.sockets).toHaveLength(1);
    const e1Socket = state.sockets[0];
    if (!e1Socket) throw new Error('Expected E1 socket');
    expect(e1Socket.closed).toBe(false);
    expect(state.liveProps).not.toBeNull();

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    state.unauthorizedHandler?.();
    await flushMicrotasks();

    let sawSignedOut = false;
    for (let step = 0; step < 10; step += 1) {
      if (!stepOneScheduledTask()) break;
      await flushMicrotasks();
      if (container.textContent.includes('Sign in to Flightdeck')) {
        sawSignedOut = true;
        break;
      }
    }
    expect(sawSignedOut).toBe(true);
    expect(scheduled.size).toBeGreaterThan(0);

    currentEpoch = 'E2';
    currentWalls = [makeWall('w2', 'E2 Wall')];
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E2',
    });
    state.unauthorizedHandler?.();
    await flushMicrotasks();

    await flushAll();

    expect(e1Socket.closed).toBe(true);
    expect(state.sockets).toHaveLength(2);
    const e2Socket = state.sockets[1];
    if (!e2Socket) throw new Error('Expected E2 socket');
    expect(e2Socket.closed).toBe(false);
    const e2OnError = state.liveProps?.onError;
    if (!e2OnError) throw new Error('Expected E2 LiveView onError callback');

    findButtonByText(container, 'Walls').click();
    await flushAll();

    const e2OnWallsChanged = state.wallsProps?.onWallsChanged;
    if (!e2OnWallsChanged) throw new Error('Expected E2 WallsView onWallsChanged callback');
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['E2 Wall']);

    const settingsCallsBeforeE3 = state.getSettings.mock.calls.length;
    const wallsCallsBeforeE3 = state.getWalls.mock.calls.length;

    currentEpoch = 'E3';
    currentWalls = [makeWall('w3', 'E3 Wall')];
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E3',
    });
    e2Socket.handlers.onRevoked?.();
    await flushAll();

    expect(e2Socket.closed).toBe(true);
    expect(state.sockets).toHaveLength(3);
    const e3Socket = state.sockets[2];
    if (!e3Socket) throw new Error('Expected E3 socket');
    expect(e3Socket.closed).toBe(false);
    expect(state.getSettings.mock.calls.length).toBeGreaterThan(settingsCallsBeforeE3);
    expect(state.getWalls.mock.calls.length).toBeGreaterThan(wallsCallsBeforeE3);
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['E3 Wall']);

    e2OnWallsChanged([makeWall('w2', 'Stale E2 Wall')]);
    e2OnError('Stale E2 error');
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['E3 Wall']);
    expect(findAlerts(container)).toHaveLength(0);
  });

  it('suppresses superseded full-load failures after a newer reload succeeds while still reporting latest failures', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    const onError = state.liveProps?.onError;
    if (!onError) throw new Error('Expected LiveView onError callback');
    onError('Settings changed elsewhere.', 409);
    await flushAll();

    expect(findAlerts(container)).toHaveLength(1);
    const reloadButton = findButtonByText(container, 'Reload latest');

    let rejectFirstWalls!: (reason: unknown) => void;
    const firstWallsPromise = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((_resolve, reject) => {
      rejectFirstWalls = reject;
    });

    state.getWalls.mockImplementationOnce(() => firstWallsPromise);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Reloaded Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));

    reloadButton.click();
    reloadButton.click();
    await flushAll();

    expect(findAlerts(container)).toHaveLength(0);

    rejectFirstWalls(new Error('stale walls failure'));
    await flushAll();

    expect(findAlerts(container)).toHaveLength(0);
    expect(container.textContent).not.toContain('Could not load Flightdeck data.');

    const nextOnError = state.liveProps?.onError;
    if (!nextOnError) throw new Error('Expected LiveView onError callback after reload');
    nextOnError('Settings changed again.', 409);
    await flushAll();

    state.getWalls.mockRejectedValueOnce(new Error('fresh walls failure'));
    findButtonByText(container, 'Reload latest').click();
    await flushAll();

    const alerts = findAlerts(container);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain('Could not load Flightdeck data.');
  });

  it('preserves the latest reload error when an older reload resolves or rejects and prevents refreshWalls from cancelling reload', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    const triggerConflict = async (message: string) => {
      const errorHandler = state.wallsProps?.onError ?? state.liveProps?.onError;
      if (!errorHandler) throw new Error('Expected view onError callback');
      errorHandler(message, 409);
      await flushAll();
      expect(findAlerts(container!)).toHaveLength(1);
    };

    await triggerConflict('Conflict A');

    let resolveOrderAFirst!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const orderAFirst = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveOrderAFirst = resolve;
    });

    state.getWalls.mockImplementationOnce(() => orderAFirst);
    state.getWalls.mockRejectedValueOnce(new apiErrorCtor(503, 'Reload 2 failed'));

    const reloadButtonA = findButtonByText(container, 'Reload latest');
    reloadButtonA.click();
    reloadButtonA.click();
    await flushAll();

    expect(findAlerts(container)[0]?.textContent).toContain('Reload 2 failed');

    resolveOrderAFirst({
      walls: [makeWall('w1', 'Stale Reload 1')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findAlerts(container)).toHaveLength(1);
    expect(findAlerts(container)[0]?.textContent).toContain('Reload 2 failed');

    await triggerConflict('Conflict B');

    let rejectOrderBFirst!: (reason: unknown) => void;
    const orderBFirst = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((_resolve, reject) => {
      rejectOrderBFirst = reject;
    });

    state.getWalls.mockImplementationOnce(() => orderBFirst);
    state.getWalls.mockRejectedValueOnce(new apiErrorCtor(503, 'Latest reload error'));

    const reloadButtonB = findButtonByText(container, 'Reload latest');
    reloadButtonB.click();
    reloadButtonB.click();
    await flushAll();

    expect(findAlerts(container)[0]?.textContent).toContain('Latest reload error');

    rejectOrderBFirst(new apiErrorCtor(500, 'Older reload error'));
    await flushAll();

    expect(findAlerts(container)).toHaveLength(1);
    expect(findAlerts(container)[0]?.textContent).toContain('Latest reload error');

    findButtonByText(container, 'Walls').click();
    await flushAll();

    await triggerConflict('Conflict C');

    let resolveHeldReload!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const heldReload = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveHeldReload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => heldReload);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Refreshed Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));

    findButtonByText(container, 'Reload latest').click();
    await flushMicrotasks();

    const onRefresh = state.wallsProps?.onRefresh;
    if (!onRefresh) throw new Error('Expected WallsView onRefresh callback');
    onRefresh();
    await flushAll();

    resolveHeldReload({
      walls: [makeWall('w1', 'Reloaded Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findAlerts(container)).toHaveLength(0);
  });

  it('retries a conflict reload beaten by live updates, bounds retries, and cancels superseded retries', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };
    let currentVersion = 1;

    const settingsFor = (version: number) => ({
      epoch: 'E1',
      revision: `r${version}`,
      version,
      settings: {
        ...makeSettings(),
        display: { ...makeSettings().display, seconds: 10 + version },
      },
      lostSecrets: {},
    });

    state.getSettings.mockImplementation(async () => settingsFor(currentVersion));
    state.getPlugins.mockImplementation(async () => ({ revision: `r${currentVersion}`, plugins: [] }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    const socket = state.sockets[0];
    if (!socket) throw new Error('Expected active socket');

    findButtonByText(container, 'Playlist').click();
    await flushAll();

    const initialPlaylist = state.playlistProps;
    if (!initialPlaylist) throw new Error('Expected PlaylistView props');
    expect(initialPlaylist.revision).toBe('r1');
    const initialSnapshotVersion = initialPlaylist.snapshotVersion;

    initialPlaylist.onError('Settings changed elsewhere.', 409);
    await flushAll();
    expect(findAlerts(container)).toHaveLength(1);

    let resolveAttempt0Walls!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const attempt0Walls = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveAttempt0Walls = resolve;
    });

    state.getWalls.mockImplementationOnce(() => attempt0Walls);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Attempt 1 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));

    findButtonByText(container, 'Reload latest').click();
    await flushMicrotasks();

    currentVersion = 2;
    socket.handlers.onDisplay?.({
      epoch: 'E1',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { ...makeSettings().display, seconds: 25 },
      changed: true,
    });
    await flushMicrotasks();

    resolveAttempt0Walls({
      walls: [makeWall('w1', 'Attempt 0 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findAlerts(container)).toHaveLength(0);
    expect(state.playlistProps?.revision).toBe('r2');
    expect(state.playlistProps?.snapshotVersion).toBe(initialSnapshotVersion + 1);

    state.playlistProps?.onError('Conflict before busy loop.', 409);
    await flushAll();
    expect(findAlerts(container)).toHaveLength(1);

    const settingsCallsBeforeLoop = state.getSettings.mock.calls.length;
    const advanceDuringWalls = async () => {
      await Promise.resolve();
      const prev = currentVersion;
      currentVersion = prev + 1;
      socket.handlers.onDisplay?.({
        epoch: 'E1',
        previous: `r${prev}`,
        revision: `r${currentVersion}`,
        version: currentVersion,
        display: { ...makeSettings().display, seconds: 10 + currentVersion },
        changed: true,
      });
      return {
        walls: [makeWall('w1', 'Moving Wall')],
        firmware,
        pairByNumber: false,
        waiting: noWaiting,
      };
    };

    state.getWalls.mockImplementationOnce(advanceDuringWalls);
    state.getWalls.mockImplementationOnce(advanceDuringWalls);
    state.getWalls.mockImplementationOnce(advanceDuringWalls);

    findButtonByText(container, 'Reload latest').click();
    await flushAll();

    expect(state.getSettings.mock.calls.length - settingsCallsBeforeLoop).toBe(3);
    const boundedAlerts = findAlerts(container);
    expect(boundedAlerts).toHaveLength(1);
    expect(boundedAlerts[0]?.textContent).toContain('Reload latest');
    expect(boundedAlerts[0]?.textContent).toContain(
      'Could not reload latest settings while updates were in flight. Try again.',
    );

    let resolveCancelledReload!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const cancelledReloadWalls = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveCancelledReload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => cancelledReloadWalls);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Reload 2 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    }));

    const reloadBtnC = findButtonByText(container, 'Reload latest');
    reloadBtnC.click();
    await flushMicrotasks();

    const prevVer = currentVersion;
    currentVersion = prevVer + 1;
    socket.handlers.onDisplay?.({
      epoch: 'E1',
      previous: `r${prevVer}`,
      revision: `r${currentVersion}`,
      version: currentVersion,
      display: { ...makeSettings().display, seconds: 10 + currentVersion },
      changed: true,
    });
    await flushMicrotasks();

    reloadBtnC.click();
    await flushAll();

    expect(findAlerts(container)).toHaveLength(0);
    const settingsCallsAfterReload2 = state.getSettings.mock.calls.length;

    resolveCancelledReload({
      walls: [makeWall('w1', 'Cancelled Reload Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(state.getSettings.mock.calls.length).toBe(settingsCallsAfterReload2);
    expect(findAlerts(container)).toHaveLength(0);
  });

  it('cancels a pending conflict reload retry on session replacement and on unmount', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };
    let currentEpoch = 'E1';
    let currentVersion = 1;

    state.getSettings.mockImplementation(async () => ({
      epoch: currentEpoch,
      revision: `r${currentVersion}`,
      version: currentVersion,
      settings: {
        ...makeSettings(),
        display: { ...makeSettings().display, seconds: 10 + currentVersion },
      },
      lostSecrets: {},
    }));
    state.getPlugins.mockImplementation(async () => ({
      revision: `r${currentVersion}`,
      plugins: [],
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    const e1Socket = state.sockets[0];
    if (!e1Socket) throw new Error('Expected E1 socket');

    findButtonByText(container, 'Playlist').click();
    await flushAll();

    state.playlistProps?.onError('Conflict before session replacement.', 409);
    await flushAll();
    expect(findAlerts(container)).toHaveLength(1);

    let resolveE1Reload!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const e1ReloadWalls = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveE1Reload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => e1ReloadWalls);
    findButtonByText(container, 'Reload latest').click();
    await flushMicrotasks();

    e1Socket.handlers.onDisplay?.({
      epoch: 'E1',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { ...makeSettings().display, seconds: 25 },
      changed: true,
    });
    await flushMicrotasks();

    currentEpoch = 'E2';
    currentVersion = 1;
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-E2',
    });
    e1Socket.handlers.onRevoked?.();
    await flushAll();

    expect(e1Socket.closed).toBe(true);
    expect(state.sockets).toHaveLength(2);
    const e2Socket = state.sockets[1];
    if (!e2Socket) throw new Error('Expected E2 socket');
    expect(findAlerts(container)).toHaveLength(0);
    expect(state.playlistProps?.revision).toBe('r1');

    const settingsCallsAfterE2 = state.getSettings.mock.calls.length;
    const e2SnapshotVersion = state.playlistProps?.snapshotVersion;

    resolveE1Reload({
      walls: [makeWall('w1', 'Stale E1 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(state.getSettings.mock.calls.length).toBe(settingsCallsAfterE2);
    expect(state.playlistProps?.snapshotVersion).toBe(e2SnapshotVersion);
    expect(findAlerts(container)).toHaveLength(0);

    state.playlistProps?.onError('Conflict before unmount.', 409);
    await flushAll();
    expect(findAlerts(container)).toHaveLength(1);

    let resolveUnmountReload!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    const unmountReloadWalls = new Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }>((resolve) => {
      resolveUnmountReload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => unmountReloadWalls);
    findButtonByText(container, 'Reload latest').click();
    await flushMicrotasks();

    e2Socket.handlers.onDisplay?.({
      epoch: 'E2',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { ...makeSettings().display, seconds: 30 },
      changed: true,
    });
    await flushMicrotasks();

    const settingsCallsBeforeUnmount = state.getSettings.mock.calls.length;
    const activeRoot = root;
    root = null;
    activeRoot.unmount();
    await flushAll();

    resolveUnmountReload({
      walls: [makeWall('w2', 'Unmount Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(state.getSettings.mock.calls.length).toBe(settingsCallsBeforeUnmount);
  });

  it('keeps a live paired wall when a delayed POST /api/walls/pair response resolves afterwards', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-pair',
    });

    let resolvePair!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise<PairWallResponse>((resolve) => {
          resolvePair = resolve;
        }),
    );

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    const numberInput = inputs[0];
    const nameInput = inputs[1];
    if (!numberInput || !nameInput) throw new Error('Expected pairing inputs');

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    setInput(numberInput, '483 291');
    setInput(nameInput, 'Office Wall');
    await flushAll();

    const form = findElements(container, (el) => el.tagName === 'FORM')[0];
    if (!form) throw new Error('Expected pair form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(state.pairWall).toHaveBeenCalledWith('483 291', 'Office Wall', false);

    const socket = state.sockets[0];
    if (!socket) throw new Error('Expected active socket');
    const pairedWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      connected: true,
      secured: true,
      pairing: null,
    };
    socket.handlers.onWalls?.([pairedWall], {
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
      1,
    );

    let postPairRefresh: Promise<{
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }> | null = null;
    let resolvePostPairRefresh: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void = () => undefined;
    postPairRefresh = new Promise((resolve) => {
      resolvePostPairRefresh = resolve;
    });
    state.getWalls.mockImplementation(() => {
      const pending = postPairRefresh;
      if (pending) {
        postPairRefresh = null;
        return pending;
      }
      return Promise.resolve({
        walls: [pairedWall],
        firmware,
        pairByNumber: true,
        waiting: noWaiting,
      });
    });

    const staleWaitingWall: WallInfo = {
      ...pairedWall,
      connected: false,
      secured: false,
      pairing: 'waiting',
    };
    resolvePair({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [staleWaitingWall],
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
      1,
    );
    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'waiting')).toHaveLength(
      0,
    );

    resolvePostPairRefresh({
      walls: [pairedWall],
      firmware,
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
      1,
    );
    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'waiting')).toHaveLength(
      0,
    );
  });

  it('uses neutral confirmation wording without saying paired when an unsigned entry is paired again', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const waitingWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      connected: false,
      secured: false,
      pairing: 'waiting',
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [waitingWall],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [waitingWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-confirm',
    });
    state.pairWall.mockResolvedValueOnce({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
    });

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    const numberInput = inputs[0];
    const nameInput = inputs[1];
    if (!numberInput || !nameInput) throw new Error('Expected pairing inputs');

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    setInput(numberInput, '592 814');
    setInput(nameInput, 'Office Wall');
    await flushAll();

    const form = findElements(container, (el) => el.tagName === 'FORM')[0];
    if (!form) throw new Error('Expected pair form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    const status = findElements(container, (el) => el.getAttribute('role') === 'status')[0];
    expect(status?.textContent).toContain('Office Wall already has an entry. Pair it again?');
    expect(status?.textContent.toLowerCase()).not.toContain('paired');
    expect(container.textContent.toLowerCase()).not.toContain('paired');
  });

  it('allows pasting more than 26 spaces around a six-digit number up to 256 raw characters', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-spaces',
    });
    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...makeWall('ab12cd', 'Office Wall'), connected: false, secured: false, pairing: 'waiting' }],
    });
    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...makeWall('ab12cd', 'Office Wall'), connected: false, secured: false, pairing: 'waiting' }],
    });

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    const numberInput = inputs[0];
    const nameInput = inputs[1];
    if (!numberInput || !nameInput) throw new Error('Expected pairing inputs');
    expect(numberInput.getAttribute('maxlength') ?? numberInput.getAttribute('maxLength')).toBeNull();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const form = findElements(container, (el) => el.tagName === 'FORM')[0];
    if (!form) throw new Error('Expected pair form');

    setInput(nameInput, 'Office Wall');
    for (const tooLong of [`${' '.repeat(251)}483291`, `${' '.repeat(250)}483291\u{1D7D5}`]) {
      setInput(numberInput, tooLong);
      await flushAll();
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushAll();
      expect(state.pairWall).not.toHaveBeenCalled();
      expect(findAlerts(container)[0]?.textContent).toContain(
        'Enter the six-digit number shown on the wall.',
      );
    }

    const padded = `${' '.repeat(28)}483 291`;
    setInput(numberInput, padded);
    await flushAll();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(state.pairWall).toHaveBeenCalledWith(padded, 'Office Wall', false);

    const maxPadded = `${' '.repeat(249)}483 291`;
    expect(maxPadded).toHaveLength(256);
    setInput(nameInput, 'Office Wall');
    setInput(numberInput, maxPadded);
    await flushAll();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(state.pairWall).toHaveBeenLastCalledWith(maxPadded, 'Office Wall', false);
  });

  it('refreshes walls once after a mutation answer is dropped by an intervening refresh', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const waitingEntry: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      connected: false,
      secured: false,
      pairing: 'waiting',
    };

    let serverWalls: readonly WallInfo[] = [];
    let serverWaiting: WaitingWalls = { total: 1, numbered: 1 };
    let nextGetWalls:
      | (() => Promise<{
          readonly walls: readonly WallInfo[];
          readonly firmware: FirmwareStatus;
          readonly pairByNumber: boolean;
          readonly waiting: WaitingWalls;
        }>)
      | null = null;

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: serverWalls,
      pairByNumber: true,
      waiting: serverWaiting,
    }));
    state.getWalls.mockImplementation(() => {
      if (nextGetWalls) {
        const handler = nextGetWalls;
        nextGetWalls = null;
        return handler();
      }
      return Promise.resolve({
        walls: serverWalls,
        firmware,
        pairByNumber: true,
        waiting: serverWaiting,
      });
    });
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-refresh-between',
    });

    let resolvePair!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise<PairWallResponse>((resolve) => {
          resolvePair = resolve;
        }),
    );

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();
    expect(state.getWalls).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('1 wall waiting to pair.');

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    const numberInput = inputs[0];
    const nameInput = inputs[1];
    if (!numberInput || !nameInput) throw new Error('Expected pairing inputs');

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    setInput(numberInput, '483 291');
    setInput(nameInput, 'Office Wall');
    await flushAll();

    const form = findElements(container, (el) => el.tagName === 'FORM')[0];
    if (!form) throw new Error('Expected pair form');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(state.pairWall).toHaveBeenCalledTimes(1);

    let resolveMidRefresh!: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void;
    nextGetWalls = () =>
      new Promise((resolve) => {
        resolveMidRefresh = resolve;
      });

    findButtonByText(container, 'Refresh').click();
    await flushMicrotasks();
    expect(state.getWalls).toHaveBeenCalledTimes(3);

    resolveMidRefresh({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
    });
    await flushAll();

    serverWalls = [waitingEntry];
    serverWaiting = noWaiting;
    let resolvePostRefresh: (res: {
      readonly walls: readonly WallInfo[];
      readonly firmware: FirmwareStatus;
      readonly pairByNumber: boolean;
      readonly waiting: WaitingWalls;
    }) => void = () => undefined;
    nextGetWalls = () =>
      new Promise((resolve) => {
        resolvePostRefresh = resolve;
      });

    resolvePair({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [waitingEntry],
    });
    await flushAll();

    resolvePostRefresh({
      walls: serverWalls,
      firmware,
      pairByNumber: true,
      waiting: serverWaiting,
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')).toHaveLength(1);
    expect(container.textContent).toContain('Office Wall');
    expect(container.textContent).toContain('No walls waiting to pair.');
    expect(state.getWalls).toHaveBeenCalledTimes(4);
  });

  it('reconciles two overlapping wall mutations with one refresh per answer', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const pendingFirst: WallInfo = {
      ...makeWall('aa11bb', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '111 222',
    };
    const pendingSecond: WallInfo = {
      ...makeWall('cc22dd', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '333 444',
    };
    const approvedFirst: WallInfo = {
      ...pendingFirst,
      name: 'First Wall',
      approved: true,
      number: null,
    };
    const approvedSecond: WallInfo = {
      ...pendingSecond,
      name: 'Second Wall',
      approved: true,
      number: null,
    };

    let serverWalls: readonly WallInfo[] = [pendingFirst, pendingSecond];
    const refreshResolvers: Array<
      (res: {
        readonly walls: readonly WallInfo[];
        readonly firmware: FirmwareStatus;
        readonly pairByNumber: boolean;
        readonly waiting: WaitingWalls;
      }) => void
    > = [];
    let holdRefreshes = false;

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: serverWalls,
      pairByNumber: false,
      waiting: noWaiting,
    }));
    state.getWalls.mockImplementation(() => {
      if (holdRefreshes) {
        return new Promise((resolve) => {
          refreshResolvers.push(resolve);
        });
      }
      return Promise.resolve({
        walls: serverWalls,
        firmware,
        pairByNumber: false,
        waiting: noWaiting,
      });
    });
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-overlap',
    });

    let resolveFirstApprove!: (res: { readonly ok: true; readonly walls: readonly WallInfo[] }) => void;
    let resolveSecondApprove!: (res: { readonly ok: true; readonly walls: readonly WallInfo[] }) => void;
    state.approveWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstApprove = resolve;
        }),
    );
    state.approveWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondApprove = resolve;
        }),
    );

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();
    expect(state.getWalls).toHaveBeenCalledTimes(2);

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    const firstRow = findElements(container, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0];
    const secondRow = findElements(container, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0];
    if (!firstRow || !secondRow) throw new Error('Expected pending wall rows');

    const firstInput = findElements(firstRow, (el) => el.tagName === 'INPUT')[0];
    const secondInput = findElements(secondRow, (el) => el.tagName === 'INPUT')[0];
    if (!firstInput || !secondInput) throw new Error('Expected pending wall name inputs');

    setInput(firstInput, 'First Wall');
    setInput(secondInput, 'Second Wall');
    await flushAll();

    findButtonByText(firstRow, 'Approve').click();
    await flushMicrotasks();
    findButtonByText(secondRow, 'Approve').click();
    await flushAll();
    expect(state.approveWall).toHaveBeenCalledTimes(2);

    holdRefreshes = true;
    serverWalls = [pendingFirst, approvedSecond];
    resolveSecondApprove({
      ok: true,
      walls: serverWalls,
    });
    await flushAll();

    refreshResolvers.shift()?.({
      walls: serverWalls,
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    serverWalls = [approvedFirst, approvedSecond];
    resolveFirstApprove({
      ok: true,
      walls: serverWalls,
    });
    await flushAll();

    refreshResolvers.shift()?.({
      walls: serverWalls,
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    expect(container.textContent).not.toContain('Waiting for approval');
    expect(
      findElements(container, (el) => el.tagName === 'BUTTON' && el.textContent === 'Approve'),
    ).toHaveLength(0);
    expect(
      findElements(container, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss'),
    ).toHaveLength(0);
    expect(container.textContent).toContain('First Wall');
    expect(container.textContent).toContain('Second Wall');
    expect(state.getWalls).toHaveBeenCalledTimes(4);
  });

  it('keeps the error of a later wall mutation when the refresh after an earlier one fails', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const pending = (id: string, number: string): WallInfo => ({
      ...makeWall(id, 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number,
    });
    const pendingFirst = pending('aa11bb', '111 222');
    const pendingSecond = pending('cc22dd', '333 444');
    const pendingThird = pending('ee33ff', '555 666');
    const approvedFirst: WallInfo = { ...pendingFirst, name: 'First Wall', approved: true, number: null };
    const approvedThird: WallInfo = { ...pendingThird, name: 'Third Wall', approved: true, number: null };

    const refreshRejecters: ((cause: Error) => void)[] = [];
    let holdRefreshes = false;
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingFirst, pendingSecond, pendingThird],
      pairByNumber: false,
      waiting: noWaiting,
    }));
    state.getWalls.mockImplementation(() => {
      if (holdRefreshes) {
        return new Promise((_resolve, reject) => {
          refreshRejecters.push(reject);
        });
      }
      return Promise.resolve({
        walls: [pendingFirst, pendingSecond, pendingThird],
        firmware,
        pairByNumber: false,
        waiting: noWaiting,
      });
    });
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-kept-error',
    });
    state.approveWall.mockImplementationOnce(() =>
      Promise.resolve({ ok: true, walls: [approvedFirst, pendingSecond, pendingThird] }),
    );
    state.approveWall.mockImplementationOnce(() =>
      Promise.reject(new apiErrorCtor(403, 'Approval refused.')),
    );
    state.approveWall.mockImplementationOnce(() =>
      Promise.resolve({ ok: true, walls: [approvedFirst, pendingSecond, approvedThird] }),
    );

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const approve = async (id: string, name: string) => {
      const row = findElements(page, (el) => el.getAttribute('data-wall-id') === id)[0];
      const input = row ? findElements(row, (el) => el.tagName === 'INPUT')[0] : undefined;
      if (!row || !input) throw new Error(`Expected a pending row for ${id}`);
      setInput(input, name);
      await flushAll();
      findButtonByText(row, 'Approve').click();
      await flushAll();
    };
    const bannerText = () =>
      findAlerts(page)
        .map((alert) => alert.textContent)
        .join('|');

    holdRefreshes = true;
    await approve('aa11bb', 'First Wall');
    expect(refreshRejecters).toHaveLength(1);
    expect(container.textContent).toContain('First Wall');

    await approve('cc22dd', 'Second Wall');
    expect(state.approveWall).toHaveBeenCalledTimes(2);
    expect(refreshRejecters).toHaveLength(1);
    expect(bannerText()).toContain('Approval refused.');

    refreshRejecters.shift()?.(new Error('offline'));
    await flushAll();
    expect(bannerText()).toContain('Approval refused.');
    expect(bannerText()).not.toContain('Could not refresh walls.');

    await approve('ee33ff', 'Third Wall');
    expect(state.approveWall).toHaveBeenCalledTimes(3);
    expect(refreshRejecters).toHaveLength(1);
    refreshRejecters.shift()?.(new Error('offline'));
    await flushAll();
    expect(container.textContent).toContain('Third Wall');
    expect(bannerText()).toContain('Could not refresh walls.');
  });
});
