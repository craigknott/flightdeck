import { createElement } from 'react';
import type { createRoot, Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../src/App.tsx';
import type {
  AuthStatus,
  EngineState,
  FirmwareStatus,
  LiveHandlers,
  LogEntry,
  MediaInfo,
  PluginInfo,
  SessionInfo,
  Settings,
  StateResponse,
  TokenInfo,
  WallInfo,
} from '../src/types.ts';

const state = vi.hoisted(() => ({
  unauthorizedHandler: null as (() => void) | null,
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
  getWalls:
    vi.fn<() => Promise<{ readonly walls: readonly WallInfo[]; readonly firmware: FirmwareStatus }>>(),
  listMedia: vi.fn<() => Promise<{ readonly media: readonly MediaInfo[] }>>(),
  listSessions: vi.fn<() => Promise<{ readonly sessions: readonly SessionInfo[] }>>(),
  listTokens: vi.fn<() => Promise<{ readonly tokens: readonly TokenInfo[] }>>(),
}));

vi.mock('../src/api.ts', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../src/api.ts');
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
    readonly handlers: LiveHandlers;

    constructor(handlers: LiveHandlers) {
      this.handlers = handlers;
    }

    connect(): void {
      this.handlers.onConnection?.('live');
    }

    close(): void {}

    subscribeFrame(): () => void {
      return () => {};
    }
  }

  return {
    ...actual,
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
    listMedia: () => state.listMedia(),
    listSessions: () => state.listSessions(),
    listTokens: () => state.listTokens(),
    changePassword: vi.fn(),
    createToken: vi.fn(),
    deleteMedia: vi.fn(),
    patchSettings: vi.fn(),
    revokeOtherSessions: vi.fn(),
    revokeSession: vi.fn(),
    revokeToken: vi.fn(),
    setupAccount: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(async () => ({ ok: true as const })),
    updateDisplay: vi.fn(),
    uploadMedia: vi.fn(),
  };
});

vi.mock('../src/views/LiveView.tsx', () => ({
  LiveView: () => createElement('div', { 'data-view': 'live' }, 'LiveView'),
}));

vi.mock('../src/components/LocationPicker.tsx', () => ({
  hasPartialLocation: () => false,
  LocationPicker: () => createElement('div', { 'data-view': 'location-picker' }),
}));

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
  value = '';
  type = '';
  disabled = false;
  selected = false;
  defaultSelected = false;

  get options(): FakeElement[] {
    return findElements(this, (el) => el.tagName === 'OPTION');
  }

  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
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

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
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
  const matches = findElements(root, (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label);
  const button = matches[0];
  if (!button) throw new Error(`Button "${label}" not found in "${root.textContent}"`);
  return button;
}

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
      themeStrength: 1,
      transition: 'none',
      clock: false,
      seconds: 15,
      frameRate: 12,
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
    display: { on: true, brightness: 80, theme: 'none', by: {} },
    automations: [],
    signals: [],
    jobs: {},
    statuses: {},
  };
}

const patchedGlobalKeys = [
  'document',
  'window',
  'location',
  'HTMLElement',
  'HTMLIFrameElement',
  'Element',
  'Node',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
] as const;

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
let fakeDocument: FakeDocument;
let createRootFn: typeof createRoot;
let appComponent: typeof App;
const assignMock = vi.fn<(url: string) => void>();

function installGlobal(key: (typeof patchedGlobalKeys)[number], value: unknown): void {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

async function flushUi(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('Dashboard hosted sign-in and security screens', () => {
  let root: Root | null = null;
  let container: FakeElement | null = null;

  beforeAll(async () => {
    for (const key of patchedGlobalKeys) {
      savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    fakeDocument = new FakeDocument(globalThis);
    installGlobal('document', fakeDocument);
    installGlobal('location', { assign: assignMock, protocol: 'https:', host: 'k7m2q9xw4d.example.com' });
    installGlobal('window', globalThis);
    installGlobal('HTMLElement', FakeElement);
    installGlobal('HTMLIFrameElement', FakeIFrameElement);
    installGlobal('Element', FakeElement);
    installGlobal('Node', FakeNode);
    installGlobal('addEventListener', () => {});
    installGlobal('removeEventListener', () => {});
    installGlobal('dispatchEvent', () => true);

    const reactDomClient = await import('react-dom/client');
    const appModule = await import('../src/App.tsx');
    createRootFn = reactDomClient.createRoot;
    appComponent = appModule.App;
  });

  afterAll(() => {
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
    const firmware: FirmwareStatus = { available: null, error: null };
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: { total: 0, numbered: 0 },
      wallsOrder: { start: 1, n: 1 },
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
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 0, numbered: 0 },
      wallsOrder: { start: 1, n: 2 },
    }));
    state.listMedia.mockImplementation(async () => ({ media: [] }));
    state.listSessions.mockImplementation(async () => ({
      sessions: [
        {
          id: 'sess-1',
          label: 'Browser',
          created: 1000,
          seen: 2000,
          current: true,
        },
      ],
    }));
    state.listTokens.mockImplementation(async () => ({ tokens: [] }));

    container = fakeDocument.createElement('div');
    fakeDocument.body.appendChild(container);
    root = createRootFn(container as unknown as Element);
  });

  afterEach(async () => {
    if (root) {
      root.unmount();
      await flushUi();
    }
    root = null;
    if (container?.parentNode) container.parentNode.removeChild(container);
    container = null;
  });

  it('shows one Sign in button that navigates to /auth/sign-in and no password or setup-code fields when hosted is true', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.getAuthStatus.mockResolvedValueOnce({
      hosted: true,
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });

    root.render(createElement(appComponent));
    await flushUi();

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    expect(inputs).toHaveLength(0);
    expect(container.textContent).not.toContain('Setup code');
    expect(container.textContent).not.toContain('Enter your password');

    const signInButton = findButtonByText(container, 'Sign in');
    signInButton.click();
    expect(assignMock).toHaveBeenCalledWith('/auth/sign-in');
  });

  it('hides the Change password form in Settings -> Security when hosted is true and keeps it when hosted is false', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.getAuthStatus.mockResolvedValueOnce({
      hosted: true,
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-1',
    });

    root.render(createElement(appComponent));
    await flushUi();

    findButtonByText(container, 'Settings').click();
    await flushUi();
    findButtonByText(container, 'Security').click();
    await flushUi();

    expect(container.textContent).toContain('Active sessions');
    expect(container.textContent).not.toContain('Change password');
    expect(container.textContent).not.toContain('Update password');
    const hostedPasswordInputs = findElements(
      container,
      (el) => el.tagName === 'INPUT' && (el.type || el.getAttribute('type')) === 'password',
    );
    expect(hostedPasswordInputs).toHaveLength(0);

    root.unmount();
    await flushUi();
    root = createRootFn(container as unknown as Element);
    state.getAuthStatus.mockResolvedValueOnce({
      hosted: false,
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-1',
    });
    root.render(createElement(appComponent));
    await flushUi();

    findButtonByText(container, 'Settings').click();
    await flushUi();
    findButtonByText(container, 'Security').click();
    await flushUi();

    expect(container.textContent).toContain('Change password');
    const localPasswordInputs = findElements(
      container,
      (el) => el.tagName === 'INPUT' && (el.type || el.getAttribute('type')) === 'password',
    );
    expect(localPasswordInputs).toHaveLength(3);
  });

  it('shows status unavailable without a password form when /api/auth/status fails, retries into hosted or local sign-in, and preserves a previously read hosted value', async () => {
    if (!root || !container) throw new Error('Test root not initialized');

    state.getAuthStatus.mockRejectedValueOnce(new Error('network down'));
    root.render(createElement(appComponent));
    await flushUi();

    expect(
      findElements(
        container,
        (el) => el.tagName === 'INPUT' && (el.type || el.getAttribute('type')) === 'password',
      ).length,
    ).toBe(0);
    expect(findElements(container, (el) => el.tagName === 'INPUT').length).toBe(0);
    expect(
      findElements(
        container,
        (el) => (el.tagName === 'BUTTON' || el.tagName === 'A') && el.textContent.trim() === 'Sign in',
      ).length,
    ).toBe(0);
    expect(container.textContent.toLowerCase()).toContain('did not answer');

    state.getAuthStatus.mockResolvedValueOnce({
      hosted: true,
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    findButtonByText(container, 'Try again').click();
    await flushUi();

    expect(findElements(container, (el) => el.tagName === 'INPUT').length).toBe(0);
    const hostedSignIn = findButtonByText(container, 'Sign in');
    hostedSignIn.click();
    expect(assignMock).toHaveBeenCalledWith('/auth/sign-in');

    state.getAuthStatus.mockRejectedValueOnce(new Error('transient drop'));
    state.unauthorizedHandler?.();
    await flushUi();

    expect(findElements(container, (el) => el.tagName === 'INPUT').length).toBe(0);
    findButtonByText(container, 'Try again');

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    findButtonByText(container, 'Try again').click();
    await flushUi();

    expect(findElements(container, (el) => el.tagName === 'INPUT').length).toBe(0);
    findButtonByText(container, 'Sign in');

    root.unmount();
    await flushUi();
    root = createRootFn(container as unknown as Element);

    state.getAuthStatus.mockRejectedValueOnce(new Error('local server starting'));
    root.render(createElement(appComponent));
    await flushUi();

    expect(findElements(container, (el) => el.tagName === 'INPUT').length).toBe(0);
    expect(
      findElements(
        container,
        (el) => (el.tagName === 'BUTTON' || el.tagName === 'A') && el.textContent.trim() === 'Sign in',
      ).length,
    ).toBe(0);

    state.getAuthStatus.mockResolvedValueOnce({
      hosted: false,
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    findButtonByText(container, 'Try again').click();
    await flushUi();

    const retryPasswordInputs = findElements(
      container,
      (el) => el.tagName === 'INPUT' && (el.type || el.getAttribute('type')) === 'password',
    );
    expect(retryPasswordInputs.length).toBe(1);
    expect(container.textContent).toContain('Enter your password');
    findButtonByText(container, 'Sign in');
  });
});
