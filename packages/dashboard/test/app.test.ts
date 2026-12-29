import { createElement } from 'react';
import type { flushSync as FlushSync } from 'react-dom';
import type { createRoot, Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '../src/App.tsx';
import {
  readWallsUpdate,
  type ApiError,
  type approveWall as RealApproveWall,
  type dismissWall as RealDismissWall,
  type isConsistentPairWallAnswer,
  type pairWall as RealPairWall,
  type readFirmwareStatus,
  type readPairWallResponse,
  type removeWall as RealRemoveWall,
  type unreadableAnswerMessage,
  type updateWall as RealUpdateWall,
  type WallMutationResponse,
  type WallsResponse,
} from '../src/api.ts';
import {
  canAcceptPairConfirm,
  isCurrentPairFeedbackStart,
  isFreshWallChangeList,
  pairFeedbackStart,
  takeWallsList,
} from '../src/revision.ts';
import type {
  AuthStatus,
  Coordinates,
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
  WallsOrder,
  WallsUpdate,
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
  realApi: null as {
    readonly pairWall: typeof RealPairWall;
    readonly approveWall: typeof RealApproveWall;
    readonly updateWall: typeof RealUpdateWall;
    readonly dismissWall: typeof RealDismissWall;
    readonly removeWall: typeof RealRemoveWall;
  } | null,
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
  getWalls: vi.fn<() => Promise<WallsResponse>>(),
  pairWall: vi.fn<(number: string, name: string, again?: boolean) => Promise<PairWallResponse>>(),
  approveWall: vi.fn<(id: string, name: string, address?: string | null) => Promise<WallMutationResponse>>(),
  updateWall: vi.fn<
    (
      id: string,
      change: {
        readonly name?: string;
        readonly update?: string | null;
        readonly location?: Coordinates | null;
      },
    ) => Promise<WallMutationResponse>
  >(),
  dismissWall: vi.fn<(id: string) => Promise<WallMutationResponse>>(),
  removeWall: vi.fn<(id: string) => Promise<WallMutationResponse>>(),
  signOut: vi.fn<() => Promise<{ readonly ok: true }>>(),
  listMedia: vi.fn<() => Promise<{ readonly media: readonly MediaInfo[] }>>(),
}));

vi.mock('../src/api.ts', async () => {
  const actual = await vi.importActual<{
    readonly ApiError: typeof ApiError;
    readonly isConsistentPairWallAnswer: typeof isConsistentPairWallAnswer;
    readonly readFirmwareStatus: typeof readFirmwareStatus;
    readonly readPairWallResponse: typeof readPairWallResponse;
    readonly readWallsUpdate: typeof readWallsUpdate;
    readonly unreadableAnswerMessage: typeof unreadableAnswerMessage;
    readonly pairWall: typeof RealPairWall;
    readonly approveWall: typeof RealApproveWall;
    readonly updateWall: typeof RealUpdateWall;
    readonly dismissWall: typeof RealDismissWall;
    readonly removeWall: typeof RealRemoveWall;
  }>('../src/api.ts');
  state.realApi = {
    pairWall: actual.pairWall,
    approveWall: actual.approveWall,
    updateWall: actual.updateWall,
    dismissWall: actual.dismissWall,
    removeWall: actual.removeWall,
  };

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
    ApiError: actual.ApiError,
    LiveSocket: MockLiveSocket,
    isConsistentPairWallAnswer: actual.isConsistentPairWallAnswer,
    readFirmwareStatus: actual.readFirmwareStatus,
    readPairWallResponse: actual.readPairWallResponse,
    readWallsUpdate: actual.readWallsUpdate,
    unreadableAnswerMessage: actual.unreadableAnswerMessage,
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
    dismissWall: (id: string) => state.dismissWall(id),
    removeWall: (id: string) => state.removeWall(id),
    updateWall: (
      id: string,
      change: {
        readonly name?: string;
        readonly update?: string | null;
        readonly location?: Coordinates | null;
      },
    ) => state.updateWall(id, change),
    listMedia: () => state.listMedia(),
    patchSettings: vi.fn(),
    setupAccount: vi.fn(),
    signIn: vi.fn(),
    signOut: () => state.signOut(),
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
  selected = false;
  defaultSelected = false;

  constructor(tag: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.type = this.tagName === 'INPUT' ? 'text' : '';
  }

  get disabled(): boolean {
    return this.attributes.has('disabled');
  }

  set disabled(next: boolean) {
    if (next) this.attributes.set('disabled', '');
    else this.attributes.delete('disabled');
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

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  get options(): FakeElement[] {
    return this.tagName === 'SELECT' ? findElements(this, (el) => el.tagName === 'OPTION') : [];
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
let mockOrderSeq = 0;

function nextOrder(start = 100): WallsOrder {
  mockOrderSeq += 1;
  return { start, n: mockOrderSeq };
}

function createRng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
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
let flushSyncFn: typeof FlushSync;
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

describe('takeWallsList', () => {
  const cases: readonly {
    readonly name: string;
    readonly current: WallsOrder | null;
    readonly incoming: WallsOrder;
    readonly expected: boolean;
  }[] = [
    {
      name: 'none yet',
      current: null,
      incoming: { start: 100, n: 1 },
      expected: true,
    },
    {
      name: 'same start larger n',
      current: { start: 100, n: 3 },
      incoming: { start: 100, n: 5 },
      expected: true,
    },
    {
      name: 'same start equal n',
      current: { start: 100, n: 5 },
      incoming: { start: 100, n: 5 },
      expected: false,
    },
    {
      name: 'same start smaller n',
      current: { start: 100, n: 5 },
      incoming: { start: 100, n: 4 },
      expected: false,
    },
    {
      name: 'larger start with a smaller n',
      current: { start: 100, n: 50 },
      incoming: { start: 200, n: 1 },
      expected: true,
    },
    {
      name: 'smaller start with a larger n',
      current: { start: 200, n: 2 },
      incoming: { start: 150, n: 99 },
      expected: false,
    },
    {
      name: 'then the first start again',
      current: { start: 200, n: 2 },
      incoming: { start: 100, n: 999 },
      expected: false,
    },
  ];

  it.each(cases)('decides $name correctly', ({ current, incoming, expected }) => {
    expect(takeWallsList(current, incoming)).toBe(expected);
  });

  it('refuses returning to the first start after advancing to a newer start', () => {
    let current: WallsOrder | null = null;
    const first: WallsOrder = { start: 100, n: 10 };
    const second: WallsOrder = { start: 200, n: 1 };
    const backToFirst: WallsOrder = { start: 100, n: 99 };

    expect(takeWallsList(current, first)).toBe(true);
    current = first;
    expect(takeWallsList(current, second)).toBe(true);
    current = second;
    expect(takeWallsList(current, backToFirst)).toBe(false);
  });

  it('checks wall change answer orders against the order held when the request was issued', () => {
    expect(isFreshWallChangeList({ mark: 0, order: null }, { start: 100, n: 1 })).toBe(true);
    expect(isFreshWallChangeList({ mark: 0, order: { start: 100, n: 3 } }, { start: 100, n: 4 })).toBe(true);
    expect(isFreshWallChangeList({ mark: 0, order: { start: 100, n: 3 } }, { start: 200, n: 1 })).toBe(true);
    expect(isFreshWallChangeList({ mark: 0, order: { start: 100, n: 3 } }, { start: 100, n: 3 })).toBe(false);
    expect(isFreshWallChangeList({ mark: 0, order: { start: 100, n: 3 } }, { start: 100, n: 2 })).toBe(false);
    expect(isFreshWallChangeList({ mark: 0, order: { start: 200, n: 2 } }, { start: 100, n: 99 })).toBe(
      false,
    );
  });

  it('scopes pairing feedback to the validated answer start with the issue-time start as fallback', () => {
    expect(pairFeedbackStart({ start: 200, n: 1 }, { start: 100, n: 3 }, 100)).toBe(200);
    expect(pairFeedbackStart(undefined, { start: 100, n: 3 }, 99)).toBe(100);
    expect(pairFeedbackStart(null, null, 99)).toBe(99);
    expect(pairFeedbackStart(undefined, null, null)).toBeNull();
    expect(isCurrentPairFeedbackStart(200, { start: 200, n: 1 })).toBe(true);
    expect(isCurrentPairFeedbackStart(100, { start: 200, n: 1 })).toBe(false);
    expect(isCurrentPairFeedbackStart(200, null)).toBe(true);
    expect(isCurrentPairFeedbackStart(null, { start: 200, n: 1 })).toBe(true);
  });

  it('takes a confirmation that the server gave after the list without a numbered wall, though that list came late', () => {
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 100, n: 12 },
        currentOrder: { start: 100, n: 12 },
        currentWaitingNumbered: 1,
        currentHasWall: true,
        lastZeroNumberedOrder: { start: 100, n: 10 },
        lastWallLeftOrder: { start: 100, n: 10 },
      }),
    ).toBe(true);
  });

  it('refuses confirmations whose request is older than the latest zero-numbered order or whose wall left the newest list', () => {
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 100, n: 3 },
        currentOrder: { start: 100, n: 5 },
        currentWaitingNumbered: 1,
        currentHasWall: true,
        lastZeroNumberedOrder: { start: 100, n: 4 },
      }),
    ).toBe(false);
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 100, n: 3 },
        currentOrder: { start: 100, n: 3 },
        currentWaitingNumbered: 1,
        currentHasWall: true,
        lastZeroNumberedOrder: { start: 100, n: 2 },
      }),
    ).toBe(true);
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 200, n: 1 },
        currentOrder: { start: 200, n: 1 },
        currentWaitingNumbered: 1,
        currentHasWall: true,
        lastZeroNumberedOrder: { start: 100, n: 3 },
      }),
    ).toBe(true);
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 100, n: 3 },
        currentOrder: { start: 100, n: 4 },
        currentWaitingNumbered: 1,
        currentHasWall: false,
        lastZeroNumberedOrder: null,
      }),
    ).toBe(false);
    expect(
      canAcceptPairConfirm({
        wallId: 'ab12cd',
        answerOrder: { start: 100, n: 3 },
        currentOrder: { start: 100, n: 5 },
        currentWaitingNumbered: 1,
        currentHasWall: true,
        lastZeroNumberedOrder: null,
        lastWallLeftOrder: { start: 100, n: 4 },
      }),
    ).toBe(false);
  });
});

describe('readWallsUpdate', () => {
  const sampleWall = makeWall('ab12cd', 'Office Wall');
  const validBase = {
    walls: [sampleWall],
    wallsOrder: { start: 1000, n: 3 },
    waiting: { total: 2, numbered: 1 },
    pairByNumber: true,
  };

  const badCases: readonly { readonly name: string; readonly input: unknown }[] = [
    { name: 'null top-level value', input: null },
    { name: 'undefined top-level value', input: undefined },
    { name: 'array top-level value', input: [] },
    {
      name: 'missing order',
      input: { walls: [sampleWall], waiting: { total: 0, numbered: 0 }, pairByNumber: true },
    },
    {
      name: 'null order',
      input: { ...validBase, wallsOrder: null },
    },
    {
      name: 'start as a string',
      input: { ...validBase, wallsOrder: { start: '1000', n: 3 } },
    },
    {
      name: 'n as a string',
      input: { ...validBase, wallsOrder: { start: 1000, n: '3' } },
    },
    {
      name: 'start as a float',
      input: { ...validBase, wallsOrder: { start: 10.5, n: 3 } },
    },
    {
      name: 'n as a float',
      input: { ...validBase, wallsOrder: { start: 1000, n: 3.25 } },
    },
    {
      name: 'start is 0',
      input: { ...validBase, wallsOrder: { start: 0, n: 3 } },
    },
    {
      name: 'n is 0',
      input: { ...validBase, wallsOrder: { start: 1000, n: 0 } },
    },
    {
      name: 'start is negative',
      input: { ...validBase, wallsOrder: { start: -1, n: 3 } },
    },
    {
      name: 'n is negative',
      input: { ...validBase, wallsOrder: { start: 1000, n: -5 } },
    },
    {
      name: 'start is Number.MAX_SAFE_INTEGER + 1',
      input: { ...validBase, wallsOrder: { start: Number.MAX_SAFE_INTEGER + 1, n: 3 } },
    },
    {
      name: 'n is Number.MAX_SAFE_INTEGER + 1',
      input: { ...validBase, wallsOrder: { start: 1000, n: Number.MAX_SAFE_INTEGER + 1 } },
    },
    {
      name: 'missing waiting',
      input: { walls: [sampleWall], wallsOrder: { start: 1000, n: 3 }, pairByNumber: true },
    },
    {
      name: 'negative waiting count',
      input: { ...validBase, waiting: { total: -1, numbered: 0 } },
    },
    {
      name: 'missing pairByNumber',
      input: { walls: [sampleWall], wallsOrder: { start: 1000, n: 3 }, waiting: { total: 0, numbered: 0 } },
    },
    {
      name: 'walls is not an array',
      input: { ...validBase, walls: { id: 'ab12cd' } },
    },
  ];

  it.each(badCases)('returns undefined without throwing for $name', ({ input }) => {
    expect(() => readWallsUpdate(input)).not.toThrow();
    expect(readWallsUpdate(input)).toBeUndefined();
  });

  it('returns a clean WallsUpdate for a good value', () => {
    expect(readWallsUpdate({ ...validBase, ok: true, extra: 'ignored' })).toEqual(validBase);
  });
});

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
    const reactDom = await import('react-dom');
    const reactDomClient = await import('react-dom/client');
    const appModule = await import('../src/App.tsx');
    apiErrorCtor = apiModule.ApiError;
    flushSyncFn = reactDom.flushSync;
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
    mockOrderSeq = 0;
    state.getWalls.mockReset();
    state.pairWall.mockReset();
    state.approveWall.mockReset();
    state.updateWall.mockReset();
    state.dismissWall.mockReset();
    state.removeWall.mockReset();
    state.signOut.mockReset();
    state.signOut.mockImplementation(async () => ({ ok: true as const }));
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
      wallsOrder: nextOrder(),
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
      wallsOrder: nextOrder(),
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
      wallsOrder: nextOrder(),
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
    const e2WallsMark = state.wallsProps?.wallsMark();
    if (!e2OnWallsChanged || !e2WallsMark) throw new Error('Expected E2 WallsView onWallsChanged callback');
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

    e2OnWallsChanged(
      {
        walls: [makeWall('w2', 'Stale E2 Wall')],
        wallsOrder: nextOrder(),
        waiting: noWaiting,
        pairByNumber: false,
      },
      e2WallsMark,
    );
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
    const firstWallsPromise = new Promise<WallsResponse>((_resolve, reject) => {
      rejectFirstWalls = reject;
    });

    state.getWalls.mockImplementationOnce(() => firstWallsPromise);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Reloaded Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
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

    let resolveOrderAFirst!: (res: WallsResponse) => void;
    const orderAFirst = new Promise<WallsResponse>((resolve) => {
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
      wallsOrder: nextOrder(),
    });
    await flushAll();

    expect(findAlerts(container)).toHaveLength(1);
    expect(findAlerts(container)[0]?.textContent).toContain('Reload 2 failed');

    await triggerConflict('Conflict B');

    let rejectOrderBFirst!: (reason: unknown) => void;
    const orderBFirst = new Promise<WallsResponse>((_resolve, reject) => {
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

    let resolveHeldReload!: (res: WallsResponse) => void;
    const heldReload = new Promise<WallsResponse>((resolve) => {
      resolveHeldReload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => heldReload);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Refreshed Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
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
      wallsOrder: nextOrder(),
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

    let resolveAttempt0Walls!: (res: WallsResponse) => void;
    const attempt0Walls = new Promise<WallsResponse>((resolve) => {
      resolveAttempt0Walls = resolve;
    });

    state.getWalls.mockImplementationOnce(() => attempt0Walls);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Attempt 1 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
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
      wallsOrder: nextOrder(),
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
        wallsOrder: nextOrder(),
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

    let resolveCancelledReload!: (res: WallsResponse) => void;
    const cancelledReloadWalls = new Promise<WallsResponse>((resolve) => {
      resolveCancelledReload = resolve;
    });

    state.getWalls.mockImplementationOnce(() => cancelledReloadWalls);
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [makeWall('w1', 'Reload 2 Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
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
      wallsOrder: nextOrder(),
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

    let resolveE1Reload!: (res: WallsResponse) => void;
    const e1ReloadWalls = new Promise<WallsResponse>((resolve) => {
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
      wallsOrder: nextOrder(),
    });
    await flushAll();

    expect(state.getSettings.mock.calls.length).toBe(settingsCallsAfterE2);
    expect(state.playlistProps?.snapshotVersion).toBe(e2SnapshotVersion);
    expect(findAlerts(container)).toHaveLength(0);

    state.playlistProps?.onError('Conflict before unmount.', 409);
    await flushAll();
    expect(findAlerts(container)).toHaveLength(1);

    let resolveUnmountReload!: (res: WallsResponse) => void;
    const unmountReloadWalls = new Promise<WallsResponse>((resolve) => {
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
      wallsOrder: nextOrder(),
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
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 2 },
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
    const getWallsCallsBeforePair = state.getWalls.mock.calls.length;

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
      wallsOrder: { start: 100, n: 5 },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
      1,
    );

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
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 4 },
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
      1,
    );
    expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'waiting')).toHaveLength(
      0,
    );
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsCallsBeforePair);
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
      wallsOrder: nextOrder(),
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [waitingWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: nextOrder(),
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-confirm',
    });
    state.pairWall.mockImplementationOnce(async () => ({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [waitingWall],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: nextOrder(),
    }));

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
      wallsOrder: nextOrder(),
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: nextOrder(),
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
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
    });
    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...makeWall('ab12cd', 'Office Wall'), connected: false, secured: false, pairing: 'waiting' }],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: nextOrder(),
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

  it('shows the list with the largest (start, n) across 50 seeded full random shuffles of 200 lists from three starts with duplicates', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 1, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 1, n: 1 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-seed-0',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();

    const newerThan = (candidate: WallsUpdate, current: WallsUpdate | null): boolean => {
      if (current === null) return true;
      if (candidate.wallsOrder.start !== current.wallsOrder.start) {
        return candidate.wallsOrder.start > current.wallsOrder.start;
      }
      return candidate.wallsOrder.n > current.wallsOrder.n;
    };

    for (let seed = 1; seed <= 50; seed += 1) {
      const rng = createRng(seed * 7919);
      const startOne = 100 + (rng() % 50);
      const startTwo = startOne + 1 + (rng() % 50);
      const startThree = startTwo + 1 + (rng() % 50);
      const starts = [startOne, startTwo, startThree] as const;

      const history: WallsUpdate[] = [];
      const perStartN: [number, number, number] = [0, 0, 0];
      for (let i = 0; i < 200; i += 1) {
        const bucket = i < 67 ? 0 : i < 134 ? 1 : 2;
        const nextN = perStartN[bucket] + 1 + (rng() % 4);
        perStartN[bucket] = nextN;
        const total = rng() % 6;
        const numbered = total === 0 ? 0 : rng() % (total + 1);
        history.push({
          walls: [makeWall(`w-${i}`, `Wall-${seed}-${i}`)],
          wallsOrder: { start: starts[bucket], n: nextN },
          waiting: { total, numbered },
          pairByNumber: rng() % 2 === 0,
        });
      }

      const deliveries = [...history];
      for (let d = 0; d < 40; d += 1) {
        deliveries.push(history[rng() % history.length]!);
      }
      for (let i = deliveries.length - 1; i > 0; i -= 1) {
        const j = rng() % (i + 1);
        const tmp = deliveries[i]!;
        deliveries[i] = deliveries[j]!;
        deliveries[j] = tmp;
      }

      const firstLoadState = deliveries[0]!;
      const firstLoadWalls = deliveries[1]!;
      state.getState.mockImplementationOnce(async () => ({
        ...makeEngineState(),
        revision: 'r0',
        panel: { width: 128, height: 64 },
        firmware,
        ...firstLoadState,
      }));
      state.getWalls.mockImplementationOnce(async () => ({
        ...firstLoadWalls,
        firmware,
      }));
      state.getAuthStatus.mockResolvedValueOnce({
        setupRequired: false,
        authenticated: true,
        role: 'owner',
        sessionId: `sess-seed-${seed}`,
      });
      state.sockets.at(-1)?.handlers.onRevoked?.();
      await flushAll();

      let best: WallsUpdate | null = null;
      for (const initial of [firstLoadState, firstLoadWalls]) {
        if (newerThan(initial, best)) best = initial;
      }
      if (!best) throw new Error('Expected initial load lists');
      expect(state.wallsProps?.walls).toEqual(best.walls);
      expect(state.wallsProps?.waiting).toEqual(best.waiting);
      expect(state.wallsProps?.pairByNumber).toBe(best.pairByNumber);

      const handOver = state.wallsProps?.onWallsChanged;
      const socket = state.sockets.at(-1);
      if (!handOver || !socket) throw new Error('Expected WallsView callback and active socket');

      for (let step = 2; step < deliveries.length; step += 1) {
        const item = deliveries[step]!;
        if (newerThan(item, best)) best = item;

        flushSyncFn(() => {
          if (step % 3 === 1) {
            socket.handlers.onWalls?.(item.walls, {
              wallsOrder: item.wallsOrder,
              waiting: item.waiting,
              pairByNumber: item.pairByNumber,
            });
          } else if (step % 3 === 2) {
            socket.handlers.onState?.(makeEngineState(), {
              walls: item.walls,
              wallsOrder: item.wallsOrder,
              waiting: item.waiting,
              pairByNumber: item.pairByNumber,
            });
          } else {
            handOver(item, { mark: 0, order: null });
          }
        });

        expect(state.wallsProps?.walls).toEqual(best.walls);
        expect(state.wallsProps?.waiting).toEqual(best.waiting);
        expect(state.wallsProps?.pairByNumber).toBe(best.pairByNumber);
        expect(container.textContent).toContain(best.walls[0]!.name!);
      }
      await flushAll();
    }
  });

  it('keeps start 2 across a full load split between start 1 and start 2 in both arrival orders and both call orders, then accepts rising start 2 updates and refuses late start 1 answers', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };

    const scenarios: readonly {
      readonly label: string;
      readonly stateStart: 1 | 2;
      readonly firstArrival: 'state' | 'walls';
    }[] = [
      { label: 'walls=start1, state=start2, walls arrives first', stateStart: 2, firstArrival: 'walls' },
      { label: 'walls=start1, state=start2, state arrives first', stateStart: 2, firstArrival: 'state' },
      { label: 'state=start1, walls=start2, state arrives first', stateStart: 1, firstArrival: 'state' },
      { label: 'state=start1, walls=start2, walls arrives first', stateStart: 1, firstArrival: 'walls' },
    ];

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    root.render(createElement(appComponent));
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    for (let idx = 0; idx < scenarios.length; idx += 1) {
      const scenario = scenarios[idx]!;
      const start1Payload: WallsUpdate = {
        walls: [
          { ...makeWall('ab12cd', 'Start 1 Paired Wall'), connected: true, secured: true, pairing: null },
        ],
        wallsOrder: { start: 1000, n: 50 },
        waiting: { total: 4, numbered: 4 },
        pairByNumber: true,
      };
      const start2LoadPayload: WallsUpdate = {
        walls: [
          { ...makeWall('ab12cd', 'Start 2 Initial Wall'), connected: false, secured: true, pairing: null },
        ],
        wallsOrder: { start: 2000, n: 1 },
        waiting: { total: 1, numbered: 1 },
        pairByNumber: true,
      };

      const statePayload = scenario.stateStart === 2 ? start2LoadPayload : start1Payload;
      const wallsPayload = scenario.stateStart === 2 ? start1Payload : start2LoadPayload;

      let resolveState!: (res: StateResponse) => void;
      let resolveWalls!: (res: WallsResponse) => void;
      state.getState.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveState = resolve;
          }),
      );
      state.getWalls.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWalls = resolve;
          }),
      );

      state.getAuthStatus.mockResolvedValueOnce({
        setupRequired: false,
        authenticated: true,
        role: 'owner',
        sessionId: `sess-split-${idx}`,
      });
      state.unauthorizedHandler?.();
      await flushAll();

      const fullStateRes: StateResponse = {
        ...makeEngineState(),
        revision: 'r0',
        panel: { width: 128, height: 64 },
        firmware,
        ...statePayload,
      };
      const fullWallsRes: WallsResponse = {
        ...wallsPayload,
        firmware,
      };

      if (scenario.firstArrival === 'state') {
        resolveState(fullStateRes);
        await flushMicrotasks();
        resolveWalls(fullWallsRes);
      } else {
        resolveWalls(fullWallsRes);
        await flushMicrotasks();
        resolveState(fullStateRes);
      }
      await flushAll();

      if (idx === 0) {
        state.getWalls.mockResolvedValueOnce({
          ...start2LoadPayload,
          wallsOrder: { start: 2000, n: 2 },
          firmware,
        });
        findButtonByText(container, 'Walls').click();
        await flushAll();
      }

      expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Start 2 Initial Wall']);
      expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
      expect(container.textContent).toContain('1 wall waiting to pair.');

      state.pairWall.mockResolvedValueOnce({
        ok: true,
        state: 'sent',
        id: 'ab12cd',
        walls: [
          {
            ...makeWall('ab12cd', 'Start 2 Re-paired Wall'),
            connected: false,
            secured: true,
            pairing: 'waiting',
          },
        ],
        pairByNumber: true,
        waiting: noWaiting,
        wallsOrder: { start: 2000, n: 3 },
      });
      const pairInputs = findElements(container, (el) => el.tagName === 'INPUT');
      setInput(pairInputs[0]!, '483 291');
      setInput(pairInputs[1]!, 'Start 2 Re-paired Wall');
      await flushAll();
      findElements(container, (el) => el.tagName === 'FORM')[0]!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await flushAll();

      expect(
        findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'waiting'),
      ).toHaveLength(1);
      expect(container.textContent).toContain('Start 2 Re-paired Wall');
      expect(container.textContent).toContain('No walls waiting to pair.');

      state.getWalls.mockResolvedValueOnce({
        walls: [
          {
            ...makeWall('ab12cd', 'Start 2 Refreshed Wall'),
            connected: false,
            secured: true,
            pairing: 'waiting',
          },
        ],
        firmware,
        pairByNumber: true,
        waiting: { total: 2, numbered: 1 },
        wallsOrder: { start: 2000, n: 4 },
      });
      findButtonByText(container, 'Refresh').click();
      await flushAll();
      expect(container.textContent).toContain('Start 2 Refreshed Wall');
      expect(container.textContent).toContain('2 walls waiting to pair.');

      const socket = state.sockets.at(-1);
      if (!socket) throw new Error(`Expected active socket for ${scenario.label}`);
      socket.handlers.onWalls?.(
        [{ ...makeWall('ab12cd', 'Start 2 Live Wall'), connected: true, secured: true, pairing: null }],
        {
          wallsOrder: { start: 2000, n: 5 },
          pairByNumber: true,
          waiting: noWaiting,
        },
      );
      await flushAll();
      expect(container.textContent).toContain('Start 2 Live Wall');
      expect(findElements(container, (el) => el.getAttribute('data-wall-pairing') === 'paired')).toHaveLength(
        1,
      );

      state.wallsProps?.onWallsChanged(
        {
          walls: [
            { ...makeWall('ab12cd', 'Late Start 1 HTTP'), connected: false, secured: false, pairing: null },
          ],
          wallsOrder: { start: 1000, n: 999 },
          waiting: { total: 5, numbered: 5 },
          pairByNumber: false,
        },
        { mark: 0, order: { start: 1000, n: 2 } },
      );
      socket.handlers.onWalls?.(
        [{ ...makeWall('ab12cd', 'Late Start 1 Live'), connected: false, secured: false, pairing: null }],
        {
          wallsOrder: { start: 1000, n: 1000 },
          pairByNumber: false,
          waiting: { total: 6, numbered: 6 },
        },
      );
      await flushAll();

      expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Start 2 Live Wall']);
      expect(state.wallsProps?.waiting).toEqual(noWaiting);
      expect(state.wallsProps?.pairByNumber).toBe(true);
      expect(container.textContent).toContain('Pair a wall');
    }
  });

  it('turns off the pairing form when a mutation answer has a larger n and pairByNumber false, and ignores an older held refresh with pairByNumber true', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const existingWall = makeWall('ab12cd', 'Office Wall');

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [existingWall],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 300, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [existingWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 300, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-mode-switch',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();

    expect(container.textContent).toContain('Pair a wall');
    expect(state.wallsProps?.pairByNumber).toBe(true);

    let resolveHeldRefresh!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldRefresh = resolve;
        }),
    );
    findButtonByText(container, 'Refresh').click();
    await flushMicrotasks();

    const renamedWall: WallInfo = { ...existingWall, name: 'Renamed After Mode Switch' };
    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [renamedWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 300, n: 5 },
    });

    const row = findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const renameInput = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(
      renameInput,
      'Renamed After Mode Switch',
    );
    renameInput.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(row, 'Rename').click();
    await flushAll();

    expect(state.wallsProps?.pairByNumber).toBe(false);
    expect(container.textContent).not.toContain('Pair a wall');
    expect(container.textContent).toContain('Approved walls');
    expect(container.textContent).toContain('Renamed After Mode Switch');

    resolveHeldRefresh({
      walls: [existingWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 3, numbered: 2 },
      wallsOrder: { start: 300, n: 4 },
    });
    await flushAll();

    expect(state.wallsProps?.pairByNumber).toBe(false);
    expect(state.wallsProps?.waiting).toEqual(noWaiting);
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Renamed After Mode Switch']);
    expect(container.textContent).not.toContain('Pair a wall');
  });

  it('refuses HTTP and live wall lists without a valid order safely, showing the unreadable-list banner only for HTTP answers', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const goodWall = makeWall('ab12cd', 'Good Wall');

    let malformedWallsN = 1;
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [goodWall],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 500, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [goodWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 500, n: ++malformedWallsN },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-malformed',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Good Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
    expect(state.wallsProps?.pairByNumber).toBe(true);
    expect(findAlerts(container)).toHaveLength(0);

    const socket = state.sockets[0];
    if (!socket) throw new Error('Expected active socket');
    expect(() => {
      socket.handlers.onWalls?.([makeWall('bad-ws', 'Bad Live Wall')], {
        waiting: { total: 9, numbered: 9 },
        pairByNumber: false,
      } as unknown as {
        readonly wallsOrder: WallsOrder;
        readonly pairByNumber: boolean;
        readonly waiting: WaitingWalls;
      });
      socket.handlers.onState?.(makeEngineState(), {
        walls: [makeWall('bad-state', 'Bad Live State Wall')],
        waiting: { total: 8, numbered: 8 },
        pairByNumber: false,
      });
    }).not.toThrow();
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Good Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
    expect(state.wallsProps?.pairByNumber).toBe(true);
    expect(findAlerts(container)).toHaveLength(0);

    state.getWalls.mockResolvedValueOnce({
      walls: [makeWall('bad-http', 'Bad HTTP Wall')],
      firmware,
      pairByNumber: false,
      waiting: { total: 7, numbered: 7 },
    } as unknown as WallsResponse);
    findButtonByText(container, 'Refresh').click();
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Good Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
    expect(state.wallsProps?.pairByNumber).toBe(true);
    const httpAlerts = findAlerts(container);
    expect(httpAlerts).toHaveLength(1);
    expect(httpAlerts[0]?.textContent).toContain(
      'The server sent a list of walls that this page cannot read. Reload the page.',
    );

    findButtonByText(container, 'Dismiss').click();
    await flushAll();
    expect(findAlerts(container)).toHaveLength(0);

    state.wallsProps?.onWallsChanged(
      {
        walls: [makeWall('bad-callback', 'Bad Callback Wall')],
        waiting: noWaiting,
        wallsOrder: null,
        pairByNumber: false,
      } as unknown as WallsUpdate,
      state.wallsProps.wallsMark(),
    );
    await flushAll();
    const callbackAlerts = findAlerts(container);
    expect(callbackAlerts).toHaveLength(1);
    expect(callbackAlerts[0]?.textContent).toContain(
      'The server sent a list of walls that this page cannot read. Reload the page.',
    );

    findButtonByText(container, 'Dismiss').click();
    await flushAll();
    expect(findAlerts(container)).toHaveLength(0);

    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [makeWall('bad-mut', 'Bad Mutation Wall')],
      waiting: noWaiting,
      wallsOrder: null,
      pairByNumber: false,
    } as unknown as WallMutationResponse);
    const row = findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const renameInput = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(renameInput, 'Attempt Rename');
    renameInput.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(row, 'Rename').click();
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Good Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
    expect(state.wallsProps?.pairByNumber).toBe(true);
    const mutationAlerts = findAlerts(container);
    expect(mutationAlerts).toHaveLength(1);
    expect(mutationAlerts[0]?.textContent).toContain("The server's answer could not be read.");
  });

  it('keeps a wall mutation list with a larger number when a refresh with a smaller number arrives afterwards', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const waitingEntry: WallInfo = {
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
      walls: [],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-refresh-after',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();
    expect(state.getWalls).toHaveBeenCalledTimes(2);

    let resolveRefresh!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    findButtonByText(container, 'Refresh').click();
    await flushMicrotasks();
    expect(state.getWalls).toHaveBeenCalledTimes(3);

    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [waitingEntry],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 4 },
    });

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

    expect(findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')).toHaveLength(1);
    expect(container.textContent).toContain('No walls waiting to pair.');

    resolveRefresh({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 3 },
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')).toHaveLength(1);
    expect(container.textContent).toContain('Office Wall');
    expect(container.textContent).toContain('No walls waiting to pair.');
    expect(state.getWalls).toHaveBeenCalledTimes(3);
  });

  it('shows a wall mutation list with a larger number when a refresh with a smaller number arrived first', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const waitingEntry: WallInfo = {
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
      walls: [],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-refresh-first',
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

    state.getWalls.mockResolvedValueOnce({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 3 },
    });

    findButtonByText(container, 'Refresh').click();
    await flushAll();
    expect(state.getWalls).toHaveBeenCalledTimes(3);

    resolvePair({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [waitingEntry],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 4 },
    });
    await flushAll();

    expect(findElements(container, (el) => el.getAttribute('data-wall-id') === 'ab12cd')).toHaveLength(1);
    expect(container.textContent).toContain('Office Wall');
    expect(container.textContent).toContain('No walls waiting to pair.');
    expect(state.getWalls).toHaveBeenCalledTimes(3);
  });

  it('shows the wall list with the larger number when two approvals arrive out of order', async () => {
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

    let overlapN = 1;
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingFirst, pendingSecond],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pendingFirst, pendingSecond],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: ++overlapN },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-overlap',
    });

    let resolveFirstApprove!: (res: WallMutationResponse) => void;
    let resolveSecondApprove!: (res: WallMutationResponse) => void;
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
    await flushAll();
    expect(findButtonByText(firstRow, 'Approve').disabled).toBe(true);
    expect(findButtonByText(firstRow, 'Dismiss').disabled).toBe(true);
    expect(firstInput.disabled).toBe(true);
    expect(findButtonByText(secondRow, 'Approve').disabled).toBe(false);

    findButtonByText(secondRow, 'Approve').click();
    await flushAll();
    expect(state.approveWall).toHaveBeenCalledTimes(2);
    expect(findButtonByText(firstRow, 'Approve').disabled).toBe(true);
    expect(findButtonByText(firstRow, 'Dismiss').disabled).toBe(true);
    expect(firstInput.disabled).toBe(true);
    expect(findButtonByText(secondRow, 'Approve').disabled).toBe(true);
    expect(findButtonByText(secondRow, 'Dismiss').disabled).toBe(true);

    resolveSecondApprove({
      ok: true,
      walls: [approvedFirst, approvedSecond],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 5 },
    });
    await flushAll();

    const approvedFirstRow = findElements(
      container,
      (el) => el.getAttribute('data-wall-id') === 'aa11bb',
    )[0]!;
    const approvedSecondRow = findElements(
      container,
      (el) => el.getAttribute('data-wall-id') === 'cc22dd',
    )[0]!;
    expect(findButtonByText(approvedFirstRow, 'Rename').disabled).toBe(true);
    expect(findButtonByText(approvedFirstRow, 'Remove').disabled).toBe(true);
    expect(findButtonByText(approvedFirstRow, 'Set location').disabled).toBe(true);
    expect(findButtonByText(approvedSecondRow, 'Rename').disabled).toBe(false);
    expect(findButtonByText(approvedSecondRow, 'Remove').disabled).toBe(false);
    expect(findButtonByText(approvedSecondRow, 'Set location').disabled).toBe(false);

    resolveFirstApprove({
      ok: true,
      walls: [approvedFirst, pendingSecond],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 4 },
    });
    await flushAll();

    expect(findButtonByText(approvedFirstRow, 'Rename').disabled).toBe(false);
    expect(findButtonByText(approvedFirstRow, 'Remove').disabled).toBe(false);
    expect(findButtonByText(approvedFirstRow, 'Set location').disabled).toBe(false);

    expect(container.textContent).not.toContain('Waiting for approval');
    expect(
      findElements(container, (el) => el.tagName === 'BUTTON' && el.textContent === 'Approve'),
    ).toHaveLength(0);
    expect(
      findElements(container, (el) => el.tagName === 'BUTTON' && el.textContent === 'Dismiss'),
    ).toHaveLength(0);
    expect(container.textContent).toContain('First Wall');
    expect(container.textContent).toContain('Second Wall');
    expect(state.getWalls).toHaveBeenCalledTimes(2);
  });

  it('updates the waiting wall count on the page directly from a pairing answer', async () => {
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
      waiting: { total: 3, numbered: 2 },
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 3, numbered: 2 },
      wallsOrder: { start: 100, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-waiting-answer',
    });
    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...makeWall('ab12cd', 'Office Wall'), connected: false, secured: false, pairing: 'waiting' }],
      pairByNumber: true,
      waiting: { total: 2, numbered: 1 },
      wallsOrder: { start: 100, n: 3 },
    });

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();
    expect(container.textContent).toContain('3 walls waiting to pair.');
    const getWallsBeforePair = state.getWalls.mock.calls.length;

    const inputs = findElements(container, (el) => el.tagName === 'INPUT');
    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    setInput(inputs[0]!, '483 291');
    setInput(inputs[1]!, 'Office Wall');
    await flushAll();

    const form = findElements(container, (el) => el.tagName === 'FORM')[0]!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(container.textContent).toContain('2 walls waiting to pair.');
    expect(container.textContent).toContain('1 wall is waiting for a number and will get one soon.');
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsBeforePair);
  });

  it('makes no GET /api/walls request after any of the seven wall mutations', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    state.realWallsView = true;
    const firmware: FirmwareStatus = {
      available: { version: '0.6.1', sha256: 'abc123', size: 200_000 },
      error: null,
    };

    const pendingApprove: WallInfo = {
      ...makeWall('aa11bb', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '111 222',
    };
    const pendingDismiss: WallInfo = {
      ...makeWall('cc22dd', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '333 444',
    };
    const approvedWall: WallInfo = {
      ...makeWall('aa11bb', 'Hall Wall'),
      version: '0.6.0',
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 100, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-seven',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();
    const callsAtStart = state.getWalls.mock.calls.length;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    state.pairWall.mockResolvedValueOnce({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...makeWall('ab12cd', 'Paired Wall'), connected: false, secured: false, pairing: 'waiting' }],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 3 },
    });
    const pairInputs = findElements(container, (el) => el.tagName === 'INPUT');
    setInput(pairInputs[0]!, '483 291');
    setInput(pairInputs[1]!, 'Paired Wall');
    await flushAll();
    findElements(container, (el) => el.tagName === 'FORM')[0]!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAll();
    expect(state.pairWall).toHaveBeenCalledTimes(1);
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    state.sockets[0]?.handlers.onWalls?.([pendingApprove, pendingDismiss], {
      wallsOrder: { start: 100, n: 4 },
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();

    state.approveWall.mockResolvedValueOnce({
      ok: true,
      walls: [approvedWall, pendingDismiss],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 5 },
    });
    const approveRow = findElements(container, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    findButtonByText(approveRow, 'Approve').click();
    await flushAll();
    expect(state.approveWall).toHaveBeenCalledTimes(1);
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    state.dismissWall.mockResolvedValueOnce({
      ok: true,
      walls: [approvedWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 6 },
    });
    const dismissRow = findElements(container, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0]!;
    findButtonByText(dismissRow, 'Dismiss').click();
    await flushAll();
    expect(state.dismissWall).toHaveBeenCalledTimes(1);
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    const renamedWall: WallInfo = { ...approvedWall, name: 'Renamed Hall' };
    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [renamedWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 7 },
    });
    const approvedRow = findElements(container, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    const renameInput = findElements(approvedRow, (el) => el.tagName === 'INPUT')[0]!;
    setInput(renameInput, 'Renamed Hall');
    await flushAll();
    findButtonByText(approvedRow, 'Rename').click();
    await flushAll();
    expect(state.updateWall).toHaveBeenNthCalledWith(1, 'aa11bb', { name: 'Renamed Hall' });
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    const placedWall: WallInfo = {
      ...renamedWall,
      location: { latitude: 30.27, longitude: -97.74 },
    };
    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [placedWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 8 },
    });
    findButtonByText(container, 'Set location').click();
    await flushAll();
    const locPicker = findElements(container, (el) => el.getAttribute('class') === 'location-picker')[0]!;
    const locInputs = findElements(locPicker, (el) => el.tagName === 'INPUT');
    setInput(locInputs[0]!, '30.27');
    await flushAll();
    const locInputsAfterLat = findElements(locPicker, (el) => el.tagName === 'INPUT');
    setInput(locInputsAfterLat[1]!, '-97.74');
    await flushAll();
    const locForm = findElements(
      container,
      (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
    )[0]!;
    locForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(state.updateWall).toHaveBeenNthCalledWith(2, 'aa11bb', {
      location: { latitude: 30.27, longitude: -97.74 },
    });
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    const offeredWall: WallInfo = { ...placedWall, update: '0.6.1' };
    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [offeredWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 9 },
    });
    findButtonByText(container, 'Update to 0.6.1').click();
    await flushAll();
    expect(state.updateWall).toHaveBeenNthCalledWith(3, 'aa11bb', { update: '0.6.1' });
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);

    state.removeWall.mockResolvedValueOnce({
      ok: true,
      walls: [],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 10 },
    });
    findButtonByText(container, 'Remove').click();
    await flushAll();
    expect(state.removeWall).toHaveBeenCalledWith('aa11bb');
    expect(container.textContent).toContain('No approved walls yet.');
    expect(state.getWalls).toHaveBeenCalledTimes(callsAtStart);
  });

  it('keeps Approval refused. on the page when a second approval fails after a first approval succeeds', async () => {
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
    const approvedFirst: WallInfo = { ...pendingFirst, name: 'First Wall', approved: true, number: null };

    let overlapN = 1;
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingFirst, pendingSecond],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pendingFirst, pendingSecond],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: ++overlapN },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-kept-error',
    });
    state.approveWall.mockImplementationOnce(() =>
      Promise.resolve({
        ok: true,
        walls: [approvedFirst, pendingSecond],
        pairByNumber: false,
        waiting: noWaiting,
        wallsOrder: { start: 100, n: ++overlapN },
      }),
    );
    state.approveWall.mockImplementationOnce(() =>
      Promise.reject(new apiErrorCtor(403, 'Approval refused.')),
    );

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();
    const getWallsBeforeApprovals = state.getWalls.mock.calls.length;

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

    await approve('aa11bb', 'First Wall');
    expect(container.textContent).toContain('First Wall');

    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Refresh failed.')));
    await approve('cc22dd', 'Second Wall');
    expect(state.approveWall).toHaveBeenCalledTimes(2);
    expect(bannerText()).toContain('Approval refused.');
    expect(bannerText()).not.toContain('Refresh failed.');
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsBeforeApprovals + 1);
    expect(state.wallsProps?.unsure).toBe(true);
  });

  it('forgets a huge wall order on sign-out so the next session shows its first list', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [makeWall('w-old', 'Huge Session Wall')],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 9_000_000, n: 999_998 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [makeWall('w-old', 'Huge Session Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 9_000_000, n: 1_000_000 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-huge-1',
    });

    root.render(createElement(appComponent));
    await flushAll();

    findButtonByText(container, 'Walls').click();
    await flushAll();
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Huge Session Wall']);

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: false,
      role: null,
      sessionId: null,
    });
    findButtonByText(container, 'Sign out').click();
    await flushAll();
    expect(container.textContent).toContain('Sign in to Flightdeck');

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [makeWall('w-new', 'Fresh Session Wall')],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [makeWall('w-new', 'Fresh Session Wall')],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 100, n: 1 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-fresh-2',
    });
    state.unauthorizedHandler?.();
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Fresh Session Wall']);
  });

  it('ignores WebSocket walls and initial state messages whose order is not newer than the page', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const firmware: FirmwareStatus = { available: null, error: null };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [makeWall('w1', 'Current Wall')],
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 200, n: 10 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [makeWall('w1', 'Current Wall')],
      firmware,
      pairByNumber: true,
      waiting: { total: 1, numbered: 1 },
      wallsOrder: { start: 200, n: 10 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-ws-order',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(container, 'Walls').click();
    await flushAll();

    const socket = state.sockets[0];
    if (!socket) throw new Error('Expected active socket');
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Current Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });

    socket.handlers.onWalls?.([makeWall('w1', 'Older WS Wall')], {
      wallsOrder: { start: 200, n: 9 },
      pairByNumber: true,
      waiting: { total: 4, numbered: 4 },
    });
    socket.handlers.onWalls?.([makeWall('w1', 'Older Start WS Wall')], {
      wallsOrder: { start: 100, n: 999 },
      pairByNumber: false,
      waiting: { total: 6, numbered: 6 },
    });
    socket.handlers.onState?.(makeEngineState(), {
      walls: [makeWall('w1', 'Older WS State Wall')],
      wallsOrder: { start: 200, n: 8 },
      pairByNumber: false,
      waiting: { total: 5, numbered: 5 },
    });
    await flushAll();

    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Current Wall']);
    expect(state.wallsProps?.waiting).toEqual({ total: 1, numbered: 1 });
    expect(state.wallsProps?.pairByNumber).toBe(true);
  });

  it('shows the list of a failed second pairing without a live message, keeps its message, and refuses an older list in a later failure', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const paired = makeWall('ab12cd', 'Office Wall');
    const cut: WallInfo = { ...paired, connected: false, pairing: 'stalled' };
    const oneWaiting: WaitingWalls = { total: 1, numbered: 1 };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 500, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 500, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-failed-second-pairing',
    });
    state.pairWall.mockImplementationOnce(async () => ({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 500, n: 3 },
    }));
    const notSaved = 'The pairing could not be saved. The number on the wall is still good—try again.';
    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(503, notSaved, [], undefined, {
          walls: [cut],
          pairByNumber: true,
          waiting: oneWaiting,
          wallsOrder: { start: 500, n: 4 },
        }),
      ),
    );

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();
    const getWallsBefore = state.getWalls.mock.calls.length;

    const row = () => {
      const found = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0];
      if (!found) throw new Error('Expected the row of the wall');
      return found;
    };
    const badges = () =>
      findElements(row(), (el) => el.getAttribute('data-wall-pairing') !== null).map((el) => [
        el.getAttribute('data-wall-pairing'),
        el.textContent,
      ]);
    const alerts = () =>
      findAlerts(page)
        .map((alert) => alert.textContent)
        .join('|');
    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const fillAndSubmit = async () => {
      const form = findElements(page, (el) => el.tagName === 'FORM')[0];
      const inputs = form ? findElements(form, (el) => el.tagName === 'INPUT') : [];
      const numberInput = inputs[0];
      const nameInput = inputs[1];
      if (!form || !numberInput || !nameInput) throw new Error('Expected the pairing form');
      setInput(numberInput, '592 814');
      setInput(nameInput, 'Office Wall');
      await flushAll();
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushAll();
    };

    expect(badges()).toEqual([['paired', 'Paired']]);
    expect(row().textContent).toContain('Connected');

    await fillAndSubmit();
    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
    expect(badges()).toEqual([['paired', 'Paired']]);

    findButtonByText(page, 'Pair again').click();
    await flushAll();

    expect(state.pairWall).toHaveBeenCalledTimes(2);
    expect(state.pairWall.mock.calls[1]?.[2]).toBe(true);
    expect(badges()).toEqual([['stalled', 'Did not finish']]);
    expect(row().textContent).not.toContain('Paired');
    expect(row().textContent).not.toContain('Connected');
    expect(alerts()).toContain(notSaved);
    expect(state.wallsProps?.waiting).toEqual(oneWaiting);
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsBefore);

    let rejectOvertakenPair!: (reason: unknown) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOvertakenPair = reject;
        }),
    );
    const formForOvertaken = findElements(page, (el) => el.tagName === 'FORM')[0];
    const inputsForOvertaken = formForOvertaken
      ? findElements(formForOvertaken, (el) => el.tagName === 'INPUT')
      : [];
    if (!formForOvertaken || !inputsForOvertaken[0] || !inputsForOvertaken[1]) {
      throw new Error('Expected the pairing form');
    }
    setInput(inputsForOvertaken[0], '592 814');
    setInput(inputsForOvertaken[1], 'Office Wall');
    await flushAll();
    formForOvertaken.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    state.sockets.at(-1)?.handlers.onWalls?.([cut], {
      wallsOrder: { start: 500, n: 6 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    rejectOvertakenPair(
      new apiErrorCtor(
        404,
        'No waiting wall shows that number. Check the panel and try again.',
        [],
        undefined,
        {
          walls: [paired],
          pairByNumber: true,
          waiting: noWaiting,
          wallsOrder: { start: 500, n: 5 },
        },
      ),
    );
    await flushAll();
    expect(state.pairWall).toHaveBeenCalledTimes(3);
    expect(alerts()).toContain('No waiting wall shows that number.');
    expect(badges()).toEqual([['stalled', 'Did not finish']]);
    expect(state.wallsProps?.waiting).toEqual(oneWaiting);
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsBefore);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [cut],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 500, n: 7 },
    }));
    state.pairWall.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'The server is busy.')));
    await fillAndSubmit();
    expect(state.pairWall).toHaveBeenCalledTimes(4);
    expect(alerts()).toContain('The server is busy.');
    expect(alerts()).not.toContain('could not be read');
    expect(state.getWalls).toHaveBeenCalledTimes(getWallsBefore + 1);
    expect(state.wallsProps?.unsure).toBe(false);
    expect(badges()).toEqual([['stalled', 'Did not finish']]);
  });

  it('shows no state of a wall after a second pairing without an answer, until a list that was asked for afterwards arrives', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const paired = makeWall('ab12cd', 'Office Wall');
    const waitingWall: WallInfo = { ...paired, connected: false, pairing: 'waiting' };
    const oneWaiting: WaitingWalls = { total: 1, numbered: 1 };
    const listOf = (wall: WallInfo, n: number, waiting: WaitingWalls = noWaiting): WallsResponse => ({
      walls: [wall],
      firmware,
      pairByNumber: true,
      waiting,
      wallsOrder: { start: 900, n },
    });

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      ...listOf(paired, 1, oneWaiting),
    }));
    state.getWalls.mockImplementation(async () => listOf(paired, 2, oneWaiting));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-no-answer',
    });
    state.pairWall.mockImplementationOnce(async () => ({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 900, n: 3 },
    }));
    state.pairWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();
    const socket = state.sockets.at(-1);
    if (!socket) throw new Error('Expected the live socket');

    const rows = () => findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd');
    const row = () => {
      const found = rows()[0];
      if (!found) throw new Error('Expected the row of the wall');
      return found;
    };
    const badges = () =>
      findElements(row(), (el) => el.getAttribute('data-wall-pairing') !== null).map((el) => [
        el.getAttribute('data-wall-pairing'),
        el.textContent,
      ]);
    const notices = () => findElements(page, (el) => el.getAttribute('data-walls-unsure') !== null).length;
    const assertNoticeOnly = () => {
      expect(notices()).toBe(1);
      expect(rows()).toHaveLength(0);
      expect(findElements(page, (el) => el.getAttribute('data-wall-pairing') !== null)).toHaveLength(0);
      expect(findElements(page, (el) => (el.getAttribute('class') ?? '').includes('nav-badge'))).toHaveLength(
        0,
      );
      expect(findElements(page, (el) => el.tagName === 'FORM')).toHaveLength(0);
      expect(page.textContent).not.toContain('Paired');
      expect(page.textContent).not.toContain('1 wall waiting to pair.');
      expect(page.textContent).not.toContain('Not known');
    };
    const alerts = () =>
      findAlerts(page)
        .map((alert) => alert.textContent)
        .join('|');
    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const rename = async (name: string) => {
      const input = findElements(row(), (el) => el.tagName === 'INPUT')[0];
      if (!input) throw new Error('Expected the rename input');
      setInput(input, name);
      await flushAll();
      findButtonByText(row(), 'Rename').click();
      await flushAll();
    };
    const refreshFails = () =>
      state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Refresh failed.')));

    const form = findElements(page, (el) => el.tagName === 'FORM')[0];
    const inputs = form ? findElements(form, (el) => el.tagName === 'INPUT') : [];
    const numberInput = inputs[0];
    const nameInput = inputs[1];
    if (!form || !numberInput || !nameInput) throw new Error('Expected the pairing form');
    setInput(numberInput, '592 814');
    setInput(nameInput, 'Office Wall');
    await flushAll();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
    expect(badges()).toEqual([['paired', 'Paired']]);

    let releaseHeld!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseHeld = resolve;
        }),
    );
    findButtonByText(page, 'Refresh').click();
    await flushMicrotasks();
    const readsBefore = state.getWalls.mock.calls.length;

    refreshFails();
    findButtonByText(page, 'Pair again').click();
    await flushAll();

    expect(state.pairWall).toHaveBeenCalledTimes(2);
    expect(state.getWalls).toHaveBeenCalledTimes(readsBefore + 1);
    assertNoticeOnly();
    expect(alerts()).toContain('Could not pair wall.');
    expect(alerts()).not.toContain('Refresh failed.');

    releaseHeld(listOf({ ...paired, name: 'Held Before' }, 9, oneWaiting));
    await flushAll();
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Held Before']);
    assertNoticeOnly();

    socket.handlers.onWalls?.([{ ...paired, name: 'Old Socket' }], {
      wallsOrder: { start: 900, n: 10 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Old Socket']);
    assertNoticeOnly();
    expect(alerts()).toContain('Could not pair wall.');

    state.getWalls.mockImplementationOnce(async () => listOf(waitingWall, 11));
    findButtonByText(page, 'Refresh').click();
    await flushAll();
    expect(badges()).toEqual([['waiting', 'Waiting for the wall']]);
    expect(notices()).toBe(0);
    expect(page.textContent).toContain('No walls waiting to pair.');

    state.updateWall.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(502, 'Bad gateway.')));
    refreshFails();
    await rename('First Try');
    assertNoticeOnly();
    expect(alerts()).toContain('Bad gateway.');
    expect(alerts()).not.toContain('Refresh failed.');

    state.getWalls.mockImplementationOnce(async () => listOf({ ...waitingWall, name: 'Second Try' }, 12));
    findButtonByText(page, 'Refresh').click();
    await flushAll();
    expect(state.wallsProps?.walls.map((wall) => wall.name)).toEqual(['Second Try']);
    expect(badges()).toEqual([['waiting', 'Waiting for the wall']]);
    expect(notices()).toBe(0);

    state.updateWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    refreshFails();
    await rename('Third Try');
    assertNoticeOnly();

    socket.handlers.onWalls?.([waitingWall], {
      wallsOrder: { start: 900, n: 13 },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();
    assertNoticeOnly();

    socket.handlers.onConnection?.('reconnecting');
    socket.handlers.onConnection?.('live');
    socket.handlers.onState?.(makeEngineState(), {
      walls: [paired],
      wallsOrder: { start: 900, n: 14 },
      pairByNumber: true,
      waiting: noWaiting,
      epoch: 'e0',
      version: 1,
    });
    await flushAll();
    expect(badges()).toEqual([['paired', 'Paired']]);
    expect(row().textContent).toContain('Connected');
    expect(notices()).toBe(0);
  });

  it('shows the list that a failed removal and a failed rename carry, together with the message of each', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const first = makeWall('ab12cd', 'Office Wall');
    const second = makeWall('ef34ab', 'Hall Wall');
    let n = 2;
    const failure = (message: string, walls: readonly WallInfo[]) => {
      n += 1;
      return Promise.reject(
        new apiErrorCtor(500, message, [], undefined, {
          walls,
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: { start: 700, n },
        }),
      );
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [first, second],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 700, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [first, second],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 700, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-failed-changes',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();
    const props = () => {
      if (!state.wallsProps) throw new Error('Expected the walls view');
      return state.wallsProps;
    };
    const names = () => props().walls.map((wall) => wall.name);
    const alerts = () =>
      findAlerts(page)
        .map((alert) => alert.textContent)
        .join('|');
    const rowOf = (id: string) => {
      const found = findElements(page, (el) => el.getAttribute('data-wall-id') === id)[0];
      if (!found) throw new Error(`Expected the row of ${id}`);
      return found;
    };

    state.removeWall.mockImplementationOnce(() => failure('Removal one failed.', [second]));
    const originalConfirm = (globalThis as { confirm?: unknown }).confirm;
    (globalThis as { confirm?: unknown }).confirm = () => true;
    try {
      findButtonByText(rowOf('ab12cd'), 'Remove').click();
      await flushAll();
    } finally {
      (globalThis as { confirm?: unknown }).confirm = originalConfirm;
    }
    expect(state.removeWall).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['Hall Wall']);
    expect(alerts()).toContain('Removal one failed.');

    const renamed: WallInfo = { ...second, name: 'Renamed Elsewhere' };
    state.updateWall.mockImplementationOnce(() => failure('Rename failed.', [renamed]));
    const renameInput = findElements(rowOf('ef34ab'), (el) => el.tagName === 'INPUT')[0];
    if (!renameInput) throw new Error('Expected the rename input');
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(renameInput, 'My Name');
    renameInput.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(rowOf('ef34ab'), 'Rename').click();
    await flushAll();
    expect(state.updateWall).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['Renamed Elsewhere']);
    expect(alerts()).toContain('Rename failed.');
  });

  it('sets the mark, shows the error, triggers one quiet read, and hides all wall badges, counts, and controls when any wall change returns an unreadable status 200', async () => {
    if (!root || !container || !state.realApi) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    state.pairWall.mockImplementation(state.realApi.pairWall);
    state.approveWall.mockImplementation(state.realApi.approveWall);
    state.updateWall.mockImplementation(state.realApi.updateWall);
    state.dismissWall.mockImplementation(state.realApi.dismissWall);
    state.removeWall.mockImplementation(state.realApi.removeWall);

    const firmware: FirmwareStatus = {
      available: { version: '0.6.1', sha256: 'abc123', size: 200_000 },
      error: null,
    };
    const approvedWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      version: '0.6.0',
      location: { latitude: 30.27, longitude: -97.74 },
    };
    const pendingWall: WallInfo = {
      ...makeWall('ef34ab', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '483 291',
    };
    let n = 0;
    const nextWallsPayload = (pairByNumber: boolean): WallsResponse => {
      n += 1;
      return {
        walls: pairByNumber ? [approvedWall] : [pendingWall, approvedWall],
        firmware,
        pairByNumber,
        waiting: pairByNumber ? { total: 1, numbered: 1 } : noWaiting,
        wallsOrder: { start: 1200, n },
      };
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      ...nextWallsPayload(true),
    }));
    state.getWalls.mockImplementation(async () => nextWallsPayload(true));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-unreadable-200',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    const actions: readonly {
      readonly name: string;
      readonly pairByNumber: boolean;
      readonly prepare?: () => Promise<void>;
      readonly trigger: () => Promise<void>;
    }[] = [
      {
        name: 'pair',
        pairByNumber: true,
        trigger: async () => {
          const form = findElements(page, (el) => el.tagName === 'FORM')[0]!;
          const inputs = findElements(form, (el) => el.tagName === 'INPUT');
          setInput(inputs[0]!, '592 814');
          setInput(inputs[1]!, 'New Wall');
          await flushAll();
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        },
      },
      {
        name: 'pair again',
        pairByNumber: true,
        prepare: async () => {
          const confirmPayload = nextWallsPayload(true);
          vi.stubGlobal(
            'fetch',
            vi.fn(() =>
              Promise.resolve(
                new Response(
                  JSON.stringify({
                    ok: false,
                    state: 'confirm',
                    id: 'ab12cd',
                    name: 'Office Wall',
                    walls: confirmPayload.walls,
                    pairByNumber: confirmPayload.pairByNumber,
                    waiting: confirmPayload.waiting,
                    wallsOrder: confirmPayload.wallsOrder,
                  }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } },
                ),
              ),
            ),
          );
          const form = findElements(page, (el) => el.tagName === 'FORM')[0]!;
          const inputs = findElements(form, (el) => el.tagName === 'INPUT');
          setInput(inputs[0]!, '592 814');
          setInput(inputs[1]!, 'Office Wall');
          await flushAll();
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await flushAll();
          expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
        },
        trigger: async () => {
          findButtonByText(page, 'Pair again').click();
        },
      },
      {
        name: 'approve',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ef34ab')[0]!;
          findButtonByText(row, 'Approve').click();
        },
      },
      {
        name: 'rename',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          const input = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
          setInput(input, 'Hall Wall');
          await flushAll();
          findButtonByText(row, 'Rename').click();
        },
      },
      {
        name: 'save location',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Edit location').click();
          await flushAll();
          const locForm = findElements(
            page,
            (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
          )[0]!;
          locForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        },
      },
      {
        name: 'offer firmware update',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Update to 0.6.1').click();
        },
      },
      {
        name: 'dismiss',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ef34ab')[0]!;
          findButtonByText(row, 'Dismiss').click();
        },
      },
      {
        name: 'remove',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Remove').click();
        },
      },
    ];

    const bodies: readonly { readonly kind: string; readonly makeResponse: () => Response }[] = [
      {
        kind: 'empty',
        makeResponse: () => new Response('', { status: 200 }),
      },
      {
        kind: 'not JSON',
        makeResponse: () =>
          new Response('not json', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      },
      {
        kind: 'walls with null entry',
        makeResponse: () =>
          new Response(
            JSON.stringify({
              ok: true,
              state: 'sent',
              id: 'ab12cd',
              walls: [null],
              pairByNumber: true,
              waiting: noWaiting,
              wallsOrder: { start: 9999, n: 1 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      },
    ];

    try {
      for (const action of actions) {
        for (const body of bodies) {
          state.getWalls.mockImplementationOnce(async () => nextWallsPayload(action.pairByNumber));
          findButtonByText(page, 'Refresh').click();
          await flushAll();
          expect(state.wallsProps?.unsure).toBe(false);

          if (action.prepare) {
            await action.prepare();
          }

          const fetchMock = vi.fn(() => Promise.resolve(body.makeResponse()));
          vi.stubGlobal('fetch', fetchMock);
          const readsBefore = state.getWalls.mock.calls.length;
          state.getWalls.mockImplementationOnce(() =>
            Promise.reject(new apiErrorCtor(503, 'Quiet recovery failed.')),
          );

          await action.trigger();
          await flushAll();

          expect(fetchMock, `${action.name} (${body.kind}) fetch`).toHaveBeenCalledTimes(1);
          expect(state.getWalls, `${action.name} (${body.kind}) quiet read`).toHaveBeenCalledTimes(
            readsBefore + 1,
          );
          expect(state.wallsProps?.unsure, `${action.name} (${body.kind}) mark`).toBe(true);

          const alerts = findAlerts(page).map((el) => el.textContent);
          expect(alerts, `${action.name} (${body.kind}) alert`).toHaveLength(1);
          expect(alerts[0]).toContain("The server's answer could not be read.");

          const view = findElements(page, (el) => el.getAttribute('class') === 'view-wrap')[0]!;
          expect(
            findElements(view, (el) => el.getAttribute('data-walls-unsure') === 'true'),
            `${action.name} (${body.kind}) notice`,
          ).toHaveLength(1);
          expect(findElements(view, (el) => el.getAttribute('data-wall-id') !== null)).toHaveLength(0);
          expect(findElements(view, (el) => (el.getAttribute('class') ?? '').includes('badge'))).toHaveLength(
            0,
          );
          expect(findElements(view, (el) => el.tagName === 'SECTION')).toHaveLength(0);
          expect(findElements(view, (el) => el.tagName === 'FORM')).toHaveLength(0);
          expect(findElements(view, (el) => el.tagName === 'INPUT')).toHaveLength(0);
          expect(findElements(view, (el) => el.tagName === 'BUTTON').map((b) => b.textContent)).toEqual([
            'Refresh',
          ]);
          expect(
            findElements(page, (el) => (el.getAttribute('class') ?? '').includes('nav-badge')),
          ).toHaveLength(0);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hides the navigation count on both layouts and wall-derived Settings values while the mark is set, and restores them with a newer requested list', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const pinnedWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      location: { latitude: 30.27, longitude: -97.74 },
    };
    const pendingWall: WallInfo = {
      ...makeWall('ef34ab', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '483 291',
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pinnedWall],
      pairByNumber: true,
      waiting: { total: 2, numbered: 2 },
      wallsOrder: { start: 1400, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pinnedWall],
      firmware,
      pairByNumber: true,
      waiting: { total: 2, numbered: 2 },
      wallsOrder: { start: 1400, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-nav-counts',
    });

    root.render(createElement(appComponent));
    await flushAll();

    const desktopBadges = () => {
      const rail = findElements(page, (el) => el.getAttribute('aria-label') === 'Main navigation')[0]!;
      return findElements(rail, (el) => el.getAttribute('class') === 'nav-badge').map((el) => el.textContent);
    };
    const mobileBadges = () => {
      const bottom = findElements(page, (el) => el.getAttribute('aria-label') === 'Mobile navigation')[0]!;
      return findElements(bottom, (el) => el.getAttribute('class') === 'nav-badge').map(
        (el) => el.textContent,
      );
    };

    expect(desktopBadges()).toEqual(['2']);
    expect(mobileBadges()).toEqual(['2']);

    findButtonByText(page, 'Settings').click();
    await flushAll();
    expect(page.textContent).toContain('Office Wall (ab12cd)');
    expect(page.textContent).toContain('Office Wall supplies the show’s coordinates.');

    findButtonByText(page, 'Walls').click();
    await flushAll();
    expect(desktopBadges()).toEqual(['2']);
    expect(mobileBadges()).toEqual(['2']);

    let releaseHeldRead!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseHeldRead = resolve;
        }),
    );
    findButtonByText(page, 'Refresh').click();
    await flushMicrotasks();

    state.removeWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Quiet read failed.')));
    const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    findButtonByText(row, 'Remove').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(desktopBadges()).toEqual([]);
    expect(mobileBadges()).toEqual([]);

    releaseHeldRead({
      walls: [pinnedWall, pendingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1400, n: 3 },
    });
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(true);
    expect(desktopBadges()).toEqual([]);
    expect(mobileBadges()).toEqual([]);

    state.sockets.at(-1)?.handlers.onWalls?.([pinnedWall, pendingWall], {
      wallsOrder: { start: 1400, n: 4 },
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(true);
    expect(desktopBadges()).toEqual([]);
    expect(mobileBadges()).toEqual([]);

    findButtonByText(page, 'Settings').click();
    await flushAll();
    expect(page.textContent).not.toContain('Office Wall (ab12cd)');
    expect(page.textContent).not.toContain('Selected wall has no saved location');
    expect(page.textContent).not.toContain('supplies the show’s coordinates.');
    expect(findElements(page, (el) => el.getAttribute('id') === 'show-location-source')).toHaveLength(0);
    expect(desktopBadges()).toEqual([]);
    expect(mobileBadges()).toEqual([]);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [pinnedWall, pendingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1400, n: 5 },
    }));
    findButtonByText(page, 'Walls').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(false);
    expect(desktopBadges()).toEqual(['1']);
    expect(mobileBadges()).toEqual(['1']);

    findButtonByText(page, 'Settings').click();
    await flushAll();
    expect(page.textContent).toContain('Office Wall (ab12cd)');
    expect(page.textContent).toContain('Office Wall supplies the show’s coordinates.');
  });

  it('keeps the change error and firmware read guard when a quiet recovery read returns an unreadable 200, then reports a concurrent manual refresh failure', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const existingWall = makeWall('ab12cd', 'Office Wall');

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [existingWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1500, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [existingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1500, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-quiet-malformed',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let rejectManualRefresh!: (reason: unknown) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectManualRefresh = reject;
        }),
    );
    findButtonByText(page, 'Refresh').click();
    await flushMicrotasks();

    let resolveQuietRead!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuietRead = resolve;
        }),
    );
    state.updateWall.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(502, 'Change failed.')));

    const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const input = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(input, 'New Name');
    input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(row, 'Rename').click();
    await flushAll();

    const alertTexts = () => findAlerts(page).map((el) => el.textContent);
    expect(state.wallsProps?.unsure).toBe(true);
    expect(alertTexts()).toHaveLength(1);
    expect(alertTexts()[0]).toContain('Change failed.');

    resolveQuietRead({
      walls: [null],
      firmware: {
        available: { version: '9.9.9', sha256: 'bad', size: 123_456 },
        error: null,
      },
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1500, n: 99 },
    } as unknown as WallsResponse);
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(state.wallsProps?.firmware).toEqual(firmware);
    expect(alertTexts()).toHaveLength(1);
    expect(alertTexts()[0]).toContain('Change failed.');
    expect(alertTexts()[0]).not.toContain('cannot read');

    rejectManualRefresh(new apiErrorCtor(503, 'Manual refresh failed.'));
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(alertTexts()).toHaveLength(1);
    expect(alertTexts()[0]).toContain('Manual refresh failed.');
    expect(alertTexts()[0]).not.toContain('cannot read');
  });

  it('clears the mark and shows the newer wall list when a full load gets valid wall lists and a rejected logs request', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    const firmware: FirmwareStatus = { available: null, error: null };
    const initialWall = makeWall('ab12cd', 'Before Wall');
    const stateWall = makeWall('ab12cd', 'State Wall');
    const newerWall = makeWall('ab12cd', 'Newer Walls Endpoint Wall');

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [initialWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1600, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [initialWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1600, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-full-load-logs-fail',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    state.removeWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Quiet read failed.')));
    const initialRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    findButtonByText(initialRow, 'Remove').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')).toHaveLength(0);

    state.wallsProps?.onError('Conflict elsewhere.', 409);
    await flushAll();

    let resolveReloadWalls!: (res: WallsResponse) => void;
    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r1',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [stateWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1600, n: 3 },
    }));
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReloadWalls = resolve;
        }),
    );
    state.getLogs.mockImplementationOnce(() =>
      Promise.reject(new apiErrorCtor(500, 'Logs service unavailable.')),
    );

    findButtonByText(page, 'Reload latest').click();
    await flushMicrotasks();

    resolveReloadWalls({
      walls: [newerWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 1600, n: 4 },
    });
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(false);
    expect(findElements(page, (el) => el.getAttribute('data-walls-unsure') !== null)).toHaveLength(0);
    const updatedRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0];
    expect(updatedRow?.textContent).toContain('Newer Walls Endpoint Wall');
    expect(updatedRow?.textContent).toContain('Connected');

    const alerts = findAlerts(page).map((el) => el.textContent);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('Logs service unavailable.');
  });

  it('treats any wall change answer whose order is not newer than the order at issue, or whose pairing fields contradict the request, as an unknown outcome', async () => {
    if (!root || !container || !state.realApi) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;
    state.pairWall.mockImplementation(state.realApi.pairWall);
    state.approveWall.mockImplementation(state.realApi.approveWall);
    state.updateWall.mockImplementation(state.realApi.updateWall);
    state.dismissWall.mockImplementation(state.realApi.dismissWall);
    state.removeWall.mockImplementation(state.realApi.removeWall);

    const firmware: FirmwareStatus = {
      available: { version: '0.6.1', sha256: 'abc123', size: 200_000 },
      error: null,
    };
    const pairedWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      version: '0.6.0',
      location: { latitude: 30.27, longitude: -97.74 },
    };
    const waitingWall: WallInfo = {
      ...pairedWall,
      connected: false,
      pairing: 'waiting',
    };
    const pendingWall: WallInfo = {
      ...makeWall('ef34ab', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '483 291',
    };

    let n = 10;
    const nextPayload = (pairByNumber: boolean): WallsResponse => {
      n += 1;
      return {
        walls: pairByNumber ? [pairedWall] : [pendingWall, pairedWall],
        firmware,
        pairByNumber,
        waiting: pairByNumber ? { total: 1, numbered: 1 } : noWaiting,
        wallsOrder: { start: 1800, n },
      };
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      ...nextPayload(true),
    }));
    state.getWalls.mockImplementation(async () => nextPayload(true));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-order-and-pair-checks',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    const actions: readonly {
      readonly name: string;
      readonly pairByNumber: boolean;
      readonly prepare?: () => Promise<void>;
      readonly trigger: () => Promise<void>;
    }[] = [
      {
        name: 'pair',
        pairByNumber: true,
        trigger: async () => {
          const form = findElements(page, (el) => el.tagName === 'FORM')[0]!;
          const inputs = findElements(form, (el) => el.tagName === 'INPUT');
          setInput(inputs[0]!, '592 814');
          setInput(inputs[1]!, 'Office Wall');
          await flushAll();
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        },
      },
      {
        name: 'pair again',
        pairByNumber: true,
        prepare: async () => {
          const confirmPayload = nextPayload(true);
          vi.stubGlobal(
            'fetch',
            vi.fn(() =>
              Promise.resolve(
                new Response(
                  JSON.stringify({
                    ok: false,
                    state: 'confirm',
                    id: 'ab12cd',
                    name: 'Office Wall',
                    walls: confirmPayload.walls,
                    pairByNumber: confirmPayload.pairByNumber,
                    waiting: confirmPayload.waiting,
                    wallsOrder: confirmPayload.wallsOrder,
                  }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } },
                ),
              ),
            ),
          );
          const form = findElements(page, (el) => el.tagName === 'FORM')[0]!;
          const inputs = findElements(form, (el) => el.tagName === 'INPUT');
          setInput(inputs[0]!, '592 814');
          setInput(inputs[1]!, 'Office Wall');
          await flushAll();
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await flushAll();
          expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
        },
        trigger: async () => {
          findButtonByText(page, 'Pair again').click();
        },
      },
      {
        name: 'approve',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ef34ab')[0]!;
          findButtonByText(row, 'Approve').click();
        },
      },
      {
        name: 'rename',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          const input = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
          setInput(input, 'Hall Wall');
          await flushAll();
          findButtonByText(row, 'Rename').click();
        },
      },
      {
        name: 'save location',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Edit location').click();
          await flushAll();
          const locForm = findElements(
            page,
            (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
          )[0]!;
          locForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        },
      },
      {
        name: 'offer firmware update',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Update to 0.6.1').click();
        },
      },
      {
        name: 'dismiss',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ef34ab')[0]!;
          findButtonByText(row, 'Dismiss').click();
        },
      },
      {
        name: 'remove',
        pairByNumber: false,
        trigger: async () => {
          const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
          findButtonByText(row, 'Remove').click();
        },
      },
    ];

    try {
      for (const action of actions) {
        for (const mode of ['stale-200-equal', 'stale-200-older', 'stale-503'] as const) {
          const current = nextPayload(action.pairByNumber);
          state.getWalls.mockImplementationOnce(async () => current);
          findButtonByText(page, 'Refresh').click();
          await flushAll();
          expect(state.wallsProps?.unsure).toBe(false);

          if (action.prepare) {
            await action.prepare();
          }

          const issuedOrder = state.wallsProps?.wallsMark().order;
          if (!issuedOrder) throw new Error('Expected issued order');
          const staleOrder: WallsOrder =
            mode === 'stale-200-equal'
              ? issuedOrder
              : { start: issuedOrder.start, n: Math.max(1, issuedOrder.n - 1) };

          vi.stubGlobal(
            'fetch',
            vi.fn(() =>
              Promise.resolve(
                mode === 'stale-503'
                  ? new Response(
                      JSON.stringify({
                        error: 'Change rejected with old list.',
                        walls: [pairedWall],
                        pairByNumber: action.pairByNumber,
                        waiting: noWaiting,
                        wallsOrder: staleOrder,
                      }),
                      { status: 503, headers: { 'Content-Type': 'application/json' } },
                    )
                  : new Response(
                      JSON.stringify({
                        ok: true,
                        state: 'sent',
                        id: 'ab12cd',
                        walls: [waitingWall],
                        pairByNumber: action.pairByNumber,
                        waiting: noWaiting,
                        wallsOrder: staleOrder,
                      }),
                      { status: 200, headers: { 'Content-Type': 'application/json' } },
                    ),
              ),
            ),
          );
          const readsBefore = state.getWalls.mock.calls.length;
          state.getWalls.mockImplementationOnce(() =>
            Promise.reject(new apiErrorCtor(503, 'Quiet recovery failed.')),
          );

          await action.trigger();
          await flushAll();

          expect(state.wallsProps?.unsure, `${action.name} (${mode})`).toBe(true);
          expect(state.getWalls, `${action.name} (${mode}) quiet read`).toHaveBeenCalledTimes(
            readsBefore + 1,
          );
          expect(page.textContent).not.toContain('Paired');
          expect(findElements(page, (el) => el.getAttribute('data-walls-unsure') === 'true')).toHaveLength(1);
          const alertText = findAlerts(page)
            .map((el) => el.textContent)
            .join('|');
          expect(alertText).toContain(
            mode === 'stale-503'
              ? 'Change rejected with old list.'
              : "The server's answer could not be read.",
          );
        }
      }

      for (const badBody of [
        () => ({
          ok: true,
          state: 'sent',
          id: 'ab12cd',
          walls: [{ ...pairedWall, connected: false, pairing: null }],
          pairByNumber: true,
          waiting: noWaiting,
          wallsOrder: { start: 1800, n: ++n },
        }),
        () => ({
          ok: false,
          state: 'confirm',
          id: 'ab12cd',
          name: 'Office Wall',
          walls: [pairedWall],
          pairByNumber: true,
          waiting: { total: 1, numbered: 1 },
          wallsOrder: { start: 1800, n: ++n },
        }),
      ]) {
        state.getWalls.mockImplementationOnce(async () => nextPayload(true));
        findButtonByText(page, 'Refresh').click();
        await flushAll();
        await actions[1]!.prepare!();

        const readsBefore = state.getWalls.mock.calls.length;
        state.getWalls.mockImplementationOnce(() =>
          Promise.reject(new apiErrorCtor(503, 'Quiet recovery failed.')),
        );
        vi.stubGlobal(
          'fetch',
          vi.fn(() =>
            Promise.resolve(
              new Response(JSON.stringify(badBody()), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            ),
          ),
        );

        await actions[1]!.trigger();
        await flushAll();

        expect(state.wallsProps?.unsure).toBe(true);
        expect(state.getWalls).toHaveBeenCalledTimes(readsBefore + 1);
        expect(page.textContent).not.toContain('Paired');
        expect(page.textContent).not.toContain('Pair again');
        expect(findAlerts(page)[0]?.textContent).toContain("The server's answer could not be read.");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the last good firmware, applies the good wall list, does not finish the firmware guard, and stays silent on quiet reads while reporting once on manual refresh and full load when firmware cannot be read', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const goodFirmware: FirmwareStatus = {
      available: { version: '0.6.1', sha256: 'abc123def456', size: 204_800 },
      error: null,
    };
    const baseWall: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      version: '0.6.0',
    };
    let n = 10;
    const nextOrder500 = (): WallsOrder => {
      n += 1;
      return { start: 2100, n };
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware: goodFirmware,
      walls: [baseWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder500(),
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [baseWall],
      firmware: goodFirmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder500(),
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-bad-firmware',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    expect(page.textContent).toContain('Staged firmware 0.6.1');
    expect(page.textContent).toContain('Update to 0.6.1');

    const badFirmwares: readonly { readonly name: string; readonly value: unknown }[] = [
      { name: 'empty object', value: {} },
      { name: 'array', value: [] },
      { name: 'null', value: null },
      { name: 'offer is array', value: { available: [], error: null } },
      {
        name: 'offer missing version',
        value: { available: { sha256: 'abc123', size: 204_800 }, error: null },
      },
      {
        name: 'offer missing sha256',
        value: { available: { version: '0.6.2', size: 204_800 }, error: null },
      },
      {
        name: 'offer missing size',
        value: { available: { version: '0.6.2', sha256: 'abc123' }, error: null },
      },
    ];

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const alerts = () => findAlerts(page).map((el) => el.textContent);

    for (const bad of badFirmwares) {
      let rejectHeldRefresh!: (reason: unknown) => void;
      state.getWalls.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectHeldRefresh = reject;
          }),
      );
      findButtonByText(page, 'Refresh').click();
      await flushMicrotasks();

      const quietWall: WallInfo = { ...baseWall, name: `Quiet ${bad.name}` };
      state.updateWall.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(502, 'Rename 502.')));
      state.getWalls.mockImplementationOnce(async () => ({
        walls: [quietWall],
        firmware: bad.value as FirmwareStatus,
        pairByNumber: false,
        waiting: noWaiting,
        wallsOrder: nextOrder500(),
      }));

      const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
      const input = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
      setInput(input, 'Try Rename');
      await flushAll();
      findButtonByText(row, 'Rename').click();
      await flushAll();

      expect(state.wallsProps?.unsure, `quiet ${bad.name} cleared mark`).toBe(false);
      expect(findElements(page, (el) => el.tagName === 'H1')[0]?.textContent).toBe('Walls');
      expect(page.textContent).toContain(`Quiet ${bad.name}`);
      expect(page.textContent).toContain('Staged firmware 0.6.1');
      expect(page.textContent).toContain('Update to 0.6.1');
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toContain('Rename 502.');
      expect(alerts()[0]).not.toContain('could not be read');

      rejectHeldRefresh(new apiErrorCtor(503, 'Concurrent manual refresh failed.'));
      await flushAll();
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toContain('Concurrent manual refresh failed.');

      findButtonByText(page, 'Dismiss').click();
      await flushAll();
      expect(alerts()).toHaveLength(0);

      const manualWall: WallInfo = { ...baseWall, name: `Manual ${bad.name}` };
      state.getWalls.mockImplementationOnce(async () => ({
        walls: [manualWall],
        firmware: bad.value as FirmwareStatus,
        pairByNumber: false,
        waiting: noWaiting,
        wallsOrder: nextOrder500(),
      }));
      findButtonByText(page, 'Refresh').click();
      await flushAll();

      expect(findElements(page, (el) => el.tagName === 'H1')[0]?.textContent).toBe('Walls');
      expect(page.textContent).toContain(`Manual ${bad.name}`);
      expect(page.textContent).toContain('Staged firmware 0.6.1');
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toContain('could not be read');

      for (const combo of [
        { label: 'state-bad', stateFw: bad.value as FirmwareStatus, wallsFw: goodFirmware },
        { label: 'walls-bad', stateFw: goodFirmware, wallsFw: bad.value as FirmwareStatus },
        { label: 'both-bad', stateFw: bad.value as FirmwareStatus, wallsFw: bad.value as FirmwareStatus },
      ]) {
        state.wallsProps?.onError('Conflict before reload.', 409);
        await flushAll();
        const loadWall: WallInfo = { ...baseWall, name: `FullLoad ${combo.label} ${bad.name}` };
        state.getState.mockImplementationOnce(async () => ({
          ...makeEngineState(),
          revision: `r-${n}`,
          panel: { width: 128, height: 64 },
          firmware: combo.stateFw,
          walls: [loadWall],
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: nextOrder500(),
        }));
        state.getWalls.mockImplementationOnce(async () => ({
          walls: [loadWall],
          firmware: combo.wallsFw,
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: nextOrder500(),
        }));
        findButtonByText(page, 'Reload latest').click();
        await flushAll();

        expect(findElements(page, (el) => el.tagName === 'H1')[0]?.textContent).toBe('Walls');
        expect(page.textContent).toContain(`FullLoad ${combo.label} ${bad.name}`);
        expect(page.textContent).toContain('Staged firmware 0.6.1');
        expect(alerts(), `${combo.label} ${bad.name}`).toHaveLength(1);
        expect(alerts()[0], `${combo.label} ${bad.name}`).toContain('could not be read');

        findButtonByText(page, 'Dismiss').click();
        await flushAll();
      }
    }

    state.wallsProps?.onError('Conflict before superseded firmware reload.', 409);
    await flushAll();
    let resolveHeldStateLogs!: (res: { readonly logs: readonly LogEntry[] }) => void;
    state.getLogs.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldStateLogs = resolve;
        }),
    );
    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r-superseded',
      panel: { width: 128, height: 64 },
      firmware: {} as FirmwareStatus,
      walls: [baseWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder500(),
    }));
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [baseWall],
      firmware: goodFirmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder500(),
    }));
    findButtonByText(page, 'Reload latest').click();
    await flushAll();

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [baseWall],
      firmware: goodFirmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextOrder500(),
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    resolveHeldStateLogs({ logs: [] });
    await flushAll();
    expect(alerts()).toHaveLength(0);

    const newerGoodFirmware: FirmwareStatus = {
      available: { version: '0.6.2', sha256: 'def456abc123', size: 205_000 },
      error: null,
    };
    const firstManualOrder = nextOrder500();
    const secondManualOrder = nextOrder500();
    let resolveFirstManualRefresh!: (res: WallsResponse) => void;
    state.getWalls.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstManualRefresh = resolve;
        }),
    );
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [baseWall],
      firmware: newerGoodFirmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: secondManualOrder,
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();
    expect(page.textContent).toContain('Staged firmware 0.6.2');
    expect(alerts()).toHaveLength(0);

    resolveFirstManualRefresh({
      walls: [baseWall],
      firmware: {} as FirmwareStatus,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: firstManualOrder,
    });
    await flushAll();
    expect(alerts()).toHaveLength(0);
    expect(page.textContent).toContain('Staged firmware 0.6.2');
  });

  it('drops a late pairing confirmation and stale per-wall view state after the wall is removed or the outcome becomes unknown', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const paired: WallInfo = {
      ...makeWall('ab12cd', 'Office Wall'),
      location: { latitude: 30.27, longitude: -97.74 },
    };
    const oneWaiting: WaitingWalls = { total: 1, numbered: 1 };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-late-confirm',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const renameInput = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    setInput(renameInput, 'Unsaved Draft');
    findButtonByText(row, 'Edit location').click();
    await flushAll();
    expect(
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
      ),
    ).toHaveLength(1);

    let deliverHeldConfirm!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deliverHeldConfirm = resolve;
        }),
    );

    const pairForm = findElements(
      page,
      (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
    )[0]!;
    const pairInputs = findElements(pairForm, (el) => el.tagName === 'INPUT');
    setInput(pairInputs[0]!, '592 814');
    setInput(pairInputs[1]!, 'Office Wall');
    await flushAll();
    pairForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushMicrotasks();

    state.removeWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Recovery failed.')));
    findButtonByText(row, 'Remove').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);

    deliverHeldConfirm({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 3 },
    });
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(true);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 4 },
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('No walls yet.');
    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent.includes('Pair again')).map(
        (el) => el.textContent,
      ),
    ).toEqual([]);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 5 },
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    const restoredRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const restoredInput = findElements(restoredRow, (el) => el.tagName === 'INPUT')[0]!;
    expect(restoredInput.value).toBe('Office Wall');
    expect(
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
      ),
    ).toHaveLength(0);

    state.pairWall.mockImplementationOnce(async () => ({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 2200, n: 6 },
    }));
    const pairFormAgain = findElements(
      page,
      (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
    )[0]!;
    const pairInputsAgain = findElements(pairFormAgain, (el) => el.tagName === 'INPUT');
    setInput(pairInputsAgain[0]!, '592 814');
    setInput(pairInputsAgain[1]!, 'Office Wall');
    await flushAll();
    pairFormAgain.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');

    state.sockets.at(-1)?.handlers.onWalls?.([], {
      wallsOrder: { start: 2200, n: 7 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();
    expect(page.textContent).toContain('No walls yet.');
    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent.includes('Pair again')).map(
        (el) => el.textContent,
      ),
    ).toEqual([]);
  });

  it('keeps a later change error banner when an earlier full load finishes afterwards', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const existingWall = makeWall('ab12cd', 'Office Wall');
    let n = 0;
    const nextWallsOrder = (): WallsOrder => {
      n += 1;
      return { start: 2400, n };
    };

    let currentVersion = 1;
    state.getSettings.mockImplementation(async () => ({
      settings: makeSettings(),
      revision: `r${currentVersion}`,
      epoch: 'E1',
      version: currentVersion,
      lostSecrets: {},
    }));
    state.getPlugins.mockImplementation(async () => ({
      plugins: [],
      revision: `r${currentVersion}`,
    }));
    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: `r${currentVersion}`,
      panel: { width: 128, height: 64 },
      firmware,
      walls: [existingWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextWallsOrder(),
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [existingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: nextWallsOrder(),
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-held-load-banner',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    state.wallsProps?.onError('Settings changed elsewhere.', 409);
    await flushAll();
    expect(findAlerts(page)[0]?.textContent).toContain('Settings changed elsewhere.');

    let resolveHeldLogs!: (res: { readonly logs: readonly LogEntry[] }) => void;
    state.getLogs.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldLogs = resolve;
        }),
    );

    findButtonByText(page, 'Reload latest').click();
    await flushAll();

    state.updateWall.mockImplementationOnce(() =>
      Promise.reject(new apiErrorCtor(502, 'New change failed.')),
    );
    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Recovery failed.')));

    const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const input = findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(input, 'Updated Name');
    input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(row, 'Rename').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(findElements(page, (el) => el.getAttribute('data-walls-unsure') === 'true')).toHaveLength(1);
    expect(findAlerts(page).map((el) => el.textContent)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('New change failed.');

    resolveHeldLogs({ logs: [] });
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);
    expect(findElements(page, (el) => el.getAttribute('data-walls-unsure') === 'true')).toHaveLength(1);
    expect(findAlerts(page).map((el) => el.textContent)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('New change failed.');

    state.wallsProps?.onError('Second conflict.', 409);
    await flushAll();
    expect(findAlerts(page)[0]?.textContent).toContain('Second conflict.');
    findButtonByText(page, 'Reload latest').click();
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(findAlerts(page).map((el) => el.textContent)).toEqual([]);

    state.wallsProps?.onError('Conflict before retried reload.', 409);
    await flushAll();
    expect(findAlerts(page)[0]?.textContent).toContain('Conflict before retried reload.');

    const settingsCallsBeforeRetry = state.getSettings.mock.calls.length;
    let resolveRetryHeldLogs!: (res: { readonly logs: readonly LogEntry[] }) => void;
    state.getLogs.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetryHeldLogs = resolve;
        }),
    );

    findButtonByText(page, 'Reload latest').click();
    await flushAll();

    state.updateWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(400, 'name: String must contain at most 60 character(s)', [], undefined, {
          walls: [existingWall],
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: nextWallsOrder(),
        }),
      ),
    );
    const retryRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    const retryInput = findElements(retryRow, (el) => el.tagName === 'INPUT')[0]!;
    Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(retryInput, 'W'.repeat(61));
    retryInput.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    await flushAll();
    findButtonByText(retryRow, 'Rename').click();
    await flushAll();

    expect(findAlerts(page).map((el) => el.textContent)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('name: String must contain at most 60 character(s)');

    const socket = state.sockets.at(-1)!;
    currentVersion = 2;
    socket.handlers.onDisplay?.({
      epoch: 'E1',
      previous: 'r1',
      revision: 'r2',
      version: 2,
      display: { ...makeSettings().display, seconds: 25 },
      changed: true,
    });
    await flushAll();

    resolveRetryHeldLogs({ logs: [] });
    await flushAll();

    expect(state.getSettings.mock.calls.length).toBe(settingsCallsBeforeRetry + 2);
    expect(findAlerts(page).map((el) => el.textContent)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('name: String must contain at most 60 character(s)');
  });

  it('keeps wall A controls disabled while wall A approval or location save is still in flight after wall B loses its answer and Refresh succeeds', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = {
      available: { version: '0.6.1', sha256: 'abc123def456', size: 204_800 },
      error: null,
    };
    const pendingA: WallInfo = {
      ...makeWall('aa11bb', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      moved: true,
      number: '111 222',
      version: '0.6.0',
    };
    const pendingB: WallInfo = {
      ...makeWall('cc22dd', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '333 444',
      version: '0.6.0',
    };
    const approvedA: WallInfo = {
      ...pendingA,
      name: 'Wall A',
      approved: true,
      moved: false,
      number: null,
    };
    const approvedB: WallInfo = {
      ...pendingB,
      name: 'Wall B',
      approved: true,
      number: null,
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingA, pendingB],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 2500, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pendingA, pendingB],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 2500, n: 2 },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-concurrent-busy',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    let resolveApproveA!: (res: WallMutationResponse) => void;
    state.approveWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveApproveA = resolve;
        }),
    );
    state.approveWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    state.getWalls.mockImplementationOnce(() => Promise.reject(new apiErrorCtor(503, 'Recovery failed.')));

    const rowABefore = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    const rowBBefore = findElements(page, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0]!;
    setInput(findElements(rowABefore, (el) => el.tagName === 'INPUT')[0]!, 'Wall A');
    setInput(findElements(rowBBefore, (el) => el.tagName === 'INPUT')[0]!, 'Wall B');
    await flushAll();

    findButtonByText(rowABefore, 'Approve').click();
    await flushAll();
    findButtonByText(rowBBefore, 'Approve').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(true);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [pendingA, approvedB],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 2500, n: 3 },
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    expect(state.wallsProps?.unsure).toBe(false);
    const rowAAfterRefresh = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    const rowBAfterRefresh = findElements(page, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0]!;
    expect(findElements(rowAAfterRefresh, (el) => el.tagName === 'INPUT')[0]?.disabled).toBe(true);
    expect(findButtonByText(rowAAfterRefresh, 'Approve').disabled).toBe(true);
    expect(findButtonByText(rowAAfterRefresh, 'Dismiss').disabled).toBe(true);
    expect(findButtonByText(rowAAfterRefresh, 'Remove wall').disabled).toBe(true);

    expect(findElements(rowBAfterRefresh, (el) => el.tagName === 'INPUT')[0]?.disabled).toBe(false);
    expect(findButtonByText(rowBAfterRefresh, 'Rename').disabled).toBe(false);
    expect(findButtonByText(rowBAfterRefresh, 'Update to 0.6.1').disabled).toBe(false);
    expect(findButtonByText(rowBAfterRefresh, 'Remove').disabled).toBe(false);
    expect(findButtonByText(rowBAfterRefresh, 'Set location').disabled).toBe(false);

    resolveApproveA({
      ok: true,
      walls: [approvedA, approvedB],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 2500, n: 4 },
    });
    await flushAll();

    const rowADone = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    expect(findElements(rowADone, (el) => el.tagName === 'INPUT')[0]?.disabled).toBe(false);
    expect(findButtonByText(rowADone, 'Rename').disabled).toBe(false);
    expect(findButtonByText(rowADone, 'Update to 0.6.1').disabled).toBe(false);
    expect(findButtonByText(rowADone, 'Remove').disabled).toBe(false);
    expect(findButtonByText(rowADone, 'Set location').disabled).toBe(false);

    findButtonByText(rowADone, 'Set location').click();
    await flushAll();
    const locPicker = findElements(rowADone, (el) => el.getAttribute('class') === 'location-picker')[0]!;
    const locInputs = findElements(locPicker, (el) => el.tagName === 'INPUT');
    setInput(locInputs[0]!, '30.27');
    await flushAll();
    setInput(findElements(locPicker, (el) => el.tagName === 'INPUT')[1]!, '-97.74');
    await flushAll();

    let resolveLocA!: (res: WallMutationResponse) => void;
    state.updateWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLocA = resolve;
        }),
    );
    const locFormA = findElements(
      rowADone,
      (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
    )[0]!;
    locFormA.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    const rowBAgain = findElements(page, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0]!;
    expect(findButtonByText(rowADone, 'Rename').disabled).toBe(true);
    expect(findButtonByText(rowBAgain, 'Set location').disabled).toBe(false);
    findButtonByText(rowBAgain, 'Set location').click();
    await flushAll();
    expect(
      findElements(
        rowBAgain,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
      ),
    ).toHaveLength(1);

    resolveLocA({
      ok: true,
      walls: [{ ...approvedA, location: { latitude: 30.27, longitude: -97.74 } }, approvedB],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 2500, n: 5 },
    });
    await flushAll();

    const rowBAfterLocA = findElements(page, (el) => el.getAttribute('data-wall-id') === 'cc22dd')[0]!;
    expect(
      findElements(
        rowBAfterLocA,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('wall-location-form'),
      ),
    ).toHaveLength(1);
  });

  it('refuses wall lists whose order is older than or equal to the order at issue across quiet reads, manual refreshes, full loads, wall changes, and live connections, keeping the mark set until a newer list arrives', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const paired = makeWall('ab12cd', 'Office Wall');
    const waitingWall: WallInfo = { ...paired, connected: false, pairing: 'waiting' };
    let seq = 10;
    const listAt = (wall: WallInfo, n: number): WallsResponse => ({
      walls: [wall],
      firmware,
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 3100, n },
    });

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      ...listAt(paired, ++seq),
    }));
    state.getWalls.mockImplementation(async () => listAt(paired, ++seq));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-rule-a',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    const currentOrder = () => {
      const ord = state.wallsProps?.wallsMark().order;
      if (!ord) throw new Error('Expected current order');
      return ord;
    };
    const alerts = () => findAlerts(page).map((el) => el.textContent);

    const loseRemoveWithQuietOrder = async (quietOrderN: number) => {
      state.removeWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
      state.getWalls.mockImplementationOnce(async () => listAt(paired, quietOrderN));
      const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
      findButtonByText(row, 'Remove').click();
      await flushAll();
    };

    const issuedBeforeQuiet = currentOrder().n;
    await loseRemoveWithQuietOrder(issuedBeforeQuiet - 1);
    expect(state.wallsProps?.unsure).toBe(true);
    expect(page.textContent).not.toContain('Paired');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain('Could not remove wall.');
    expect(alerts()[0]).not.toContain('cannot read');

    state.removeWall.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
    state.getWalls.mockImplementationOnce(async () => listAt(waitingWall, ++seq));
    state.wallsProps?.onOutcomeUnknown();
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('Waiting for the wall');
    findButtonByText(page, 'Dismiss').click();
    await flushAll();

    const issuedEqualQuiet = currentOrder().n;
    await loseRemoveWithQuietOrder(issuedEqualQuiet);
    expect(state.wallsProps?.unsure).toBe(true);
    expect(page.textContent).not.toContain('Paired');
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).not.toContain('cannot read');

    for (const manualN of [issuedEqualQuiet - 1, issuedEqualQuiet]) {
      findButtonByText(page, 'Dismiss').click();
      await flushAll();
      state.getWalls.mockImplementationOnce(async () => listAt(paired, manualN));
      findButtonByText(page, 'Refresh').click();
      await flushAll();
      expect(state.wallsProps?.unsure).toBe(true);
      expect(page.textContent).not.toContain('Paired');
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toContain('cannot read');
    }
    state.getWalls.mockImplementationOnce(async () => listAt(waitingWall, ++seq));
    findButtonByText(page, 'Refresh').click();
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('Waiting for the wall');

    const issuedChange = currentOrder().n;
    await loseRemoveWithQuietOrder(issuedChange);
    expect(state.wallsProps?.unsure).toBe(true);
    findButtonByText(page, 'Dismiss').click();
    await flushAll();
    const changeAsked = state.wallsProps!.wallsMark();
    for (const changeN of [issuedChange - 1, issuedChange]) {
      state.wallsProps?.onWallsChanged(listAt(paired, changeN), changeAsked);
      await flushAll();
      expect(state.wallsProps?.unsure).toBe(true);
      expect(page.textContent).not.toContain('Paired');
    }
    state.wallsProps?.onWallsChanged(listAt(waitingWall, ++seq), changeAsked);
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('Waiting for the wall');

    const issuedLive = currentOrder().n;
    await loseRemoveWithQuietOrder(issuedLive);
    expect(state.wallsProps?.unsure).toBe(true);
    const socket = state.sockets.at(-1)!;
    socket.handlers.onConnection?.('reconnecting');
    socket.handlers.onConnection?.('live');
    findButtonByText(page, 'Dismiss').click();
    await flushAll();
    for (const liveN of [issuedLive - 1, issuedLive]) {
      socket.handlers.onWalls?.([paired], {
        wallsOrder: { start: 3100, n: liveN },
        pairByNumber: true,
        waiting: noWaiting,
      });
      socket.handlers.onState?.(makeEngineState(), {
        walls: [paired],
        wallsOrder: { start: 3100, n: liveN },
        pairByNumber: true,
        waiting: noWaiting,
        epoch: 'E1',
        version: 0,
      });
      await flushAll();
      expect(state.wallsProps?.unsure).toBe(true);
      expect(page.textContent).not.toContain('Paired');
      expect(alerts()).toHaveLength(0);
    }
    socket.handlers.onWalls?.([waitingWall], {
      wallsOrder: { start: 3100, n: ++seq },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('Waiting for the wall');

    const issuedLoad = currentOrder().n;
    await loseRemoveWithQuietOrder(issuedLoad);
    expect(state.wallsProps?.unsure).toBe(true);
    for (const loadN of [issuedLoad - 1, issuedLoad]) {
      state.wallsProps?.onError('Conflict before full load.', 409);
      await flushAll();
      state.getState.mockImplementationOnce(async () => ({
        ...makeEngineState(),
        revision: 'r0',
        panel: { width: 128, height: 64 },
        ...listAt(paired, loadN),
      }));
      state.getWalls.mockImplementationOnce(async () => listAt(paired, loadN));
      findButtonByText(page, 'Reload latest').click();
      await flushAll();
      expect(state.wallsProps?.unsure).toBe(true);
      expect(page.textContent).not.toContain('Paired');
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]).toContain('cannot read');
    }
    state.wallsProps?.onError('Conflict before full load.', 409);
    await flushAll();
    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      ...listAt(waitingWall, ++seq),
    }));
    state.getWalls.mockImplementationOnce(async () => listAt(waitingWall, ++seq));
    findButtonByText(page, 'Reload latest').click();
    await flushAll();
    expect(state.wallsProps?.unsure).toBe(false);
    expect(page.textContent).toContain('Waiting for the wall');
  });

  it('keeps running wall and pairing requests disabled across view switches and isolates busy counts across sessions', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const pendingWall: WallInfo = {
      ...makeWall('aa11bb', 'FlightWall'),
      name: null,
      approved: false,
      secured: false,
      bound: false,
      number: '111 222',
    };
    const waitingWall: WallInfo = {
      ...makeWall('ab12cd', 'Hall Wall'),
      connected: false,
      pairing: 'waiting',
    };
    let seq = 1;
    const oneWaiting = { total: 1, numbered: 1 };

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingWall],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 4100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pendingWall],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 4100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-busy-1',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let resolvePair1!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePair1 = resolve;
        }),
    );

    const pairNumberInput = () =>
      findElements(page, (el) => el.getAttribute('placeholder') === '483 291')[0]!;
    const pairNameInput = () =>
      findElements(page, (el) => el.getAttribute('placeholder') === 'Office Wall')[0]!;
    const submitPairForm = () => {
      const form = findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    };
    setInput(pairNumberInput(), '592814');
    setInput(pairNameInput(), 'Hall Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    findButtonByText(page, 'Live').click();
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);
    expect(pairNumberInput().disabled).toBe(true);
    expect(pairNameInput().disabled).toBe(true);

    findButtonByText(page, 'Live').click();
    await flushAll();
    resolvePair1({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [waitingWall],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 4100, n: ++seq },
    });
    await flushAll();

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [pendingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 4100, n: ++seq },
    }));
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let rejectOldApprove!: (err: unknown) => void;
    state.approveWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOldApprove = reject;
        }),
    );
    const oldRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    findButtonByText(oldRow, 'Approve').click();
    await flushAll();
    expect(findButtonByText(oldRow, 'Approve').disabled).toBe(true);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [pendingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 4100, n: ++seq },
    }));
    findButtonByText(page, 'Live').click();
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();
    const oldRowAfterReturn = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    expect(findButtonByText(oldRowAfterReturn, 'Approve').disabled).toBe(true);

    const socket1 = state.sockets.at(-1)!;
    socket1.handlers.onWalls?.([pendingWall], {
      wallsOrder: { start: 4100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    let rejectOldPair!: (err: unknown) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOldPair = reject;
        }),
    );
    setInput(pairNumberInput(), '654321');
    setInput(pairNameInput(), 'Old Session Wall');
    await flushAll();
    submitPairForm();
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-busy-2',
    });
    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [pendingWall],
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 4200, n: 1 },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [pendingWall],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 4200, n: ++seq },
    }));
    socket1.handlers.onRevoked?.();
    await flushAll();

    const newRow = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    expect(findButtonByText(newRow, 'Approve').disabled).toBe(false);

    let resolveNewApprove!: (res: WallMutationResponse) => void;
    state.approveWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNewApprove = resolve;
        }),
    );
    findButtonByText(newRow, 'Approve').click();
    await flushAll();
    expect(findButtonByText(newRow, 'Approve').disabled).toBe(true);

    const socket2 = state.sockets.at(-1)!;
    socket2.handlers.onWalls?.([pendingWall], {
      wallsOrder: { start: 4200, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    let resolveNewPair!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNewPair = resolve;
        }),
    );
    setInput(pairNumberInput(), '123456');
    setInput(pairNameInput(), 'New Session Wall');
    await flushAll();
    submitPairForm();
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    rejectOldApprove(new TypeError('Old session approve failed'));
    rejectOldPair(new TypeError('Old session pair failed'));
    await flushAll();

    expect(findAlerts(page)).toHaveLength(0);
    expect(state.wallsProps?.unsure).toBe(false);
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    socket2.handlers.onWalls?.([pendingWall], {
      wallsOrder: { start: 4200, n: ++seq },
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();
    const newRowStillBusy = findElements(page, (el) => el.getAttribute('data-wall-id') === 'aa11bb')[0]!;
    expect(findButtonByText(newRowStillBusy, 'Approve').disabled).toBe(true);

    resolveNewApprove({
      ok: true,
      walls: [{ ...pendingWall, approved: true, name: 'FlightWall', number: null }],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 4200, n: ++seq },
    });
    resolveNewPair({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      walls: [{ ...pendingWall, approved: true, name: 'FlightWall', number: null }, waitingWall],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 4200, n: ++seq },
    });
    await flushAll();

    expect(findButtonByText(page, 'Pair wall').disabled).toBe(false);
  });

  it('updates the pairing question name live, drops the question when numbered waiting walls reach zero, and routes or drops pairing errors across start and mode changes', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const paired = makeWall('ab12cd', 'Office Wall');
    const oneWaiting = { total: 1, numbered: 1 };
    let seq = 1;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const submitPairForm = () => {
      const form = findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    };
    const pairInputs = () => {
      const form = findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
      return findElements(form, (el) => el.tagName === 'INPUT');
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 5100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 5100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-pair-scope',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    state.pairWall.mockResolvedValueOnce({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 5100, n: ++seq },
    });

    const [num1, name1] = pairInputs();
    setInput(num1!, '592814');
    setInput(name1!, 'Office Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');

    const socket = state.sockets.at(-1)!;
    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    expect(page.textContent).toContain('Study Wall already has an entry. Pair it again?');
    expect(page.textContent).not.toContain('Office Wall already has an entry. Pair it again?');

    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5100, n: ++seq },
      pairByNumber: true,
      waiting: { total: 1, numbered: 0 },
    });
    await flushAll();

    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent === 'Pair again'),
    ).toHaveLength(0);

    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    let rejectHeld404!: (err: unknown) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectHeld404 = reject;
        }),
    );
    const [num2, name2] = pairInputs();
    setInput(num2!, '000000');
    setInput(name2!, 'Study Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [{ ...paired, name: 'Study Wall' }],
      firmware,
      pairByNumber: false,
      waiting: noWaiting,
      wallsOrder: { start: 5200, n: 1 },
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();
    expect(page.textContent).not.toContain('Pair a wall');

    rejectHeld404(
      new apiErrorCtor(
        404,
        'No waiting wall shows that number. Check the panel and try again.',
        [],
        undefined,
        {
          walls: [{ ...paired, name: 'Study Wall' }],
          pairByNumber: true,
          waiting: oneWaiting,
          wallsOrder: { start: 5100, n: ++seq },
        },
      ),
    );
    await flushAll();

    expect(findAlerts(page).map((el) => el.textContent)).toEqual([]);

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [{ ...paired, name: 'Study Wall' }],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 5300, n: 1 },
    }));
    findButtonByText(page, 'Refresh').click();
    await flushAll();

    expect(page.textContent).toContain('Pair a wall');
    expect(findAlerts(page)).toHaveLength(0);
    expect(page.textContent).not.toContain('No waiting wall shows that number.');
    expect(pairInputs()[0]?.value).toBe('');
    expect(pairInputs()[1]?.value).toBe('');

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(
          404,
          'No waiting wall shows that number. Check the panel and try again.',
          [],
          undefined,
          {
            walls: [{ ...paired, name: 'Study Wall' }],
            pairByNumber: true,
            waiting: oneWaiting,
            wallsOrder: { start: 5300, n: 2 },
          },
        ),
      ),
    );
    const [num3, name3] = pairInputs();
    setInput(num3!, '111111');
    setInput(name3!, 'Study Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    expect(page.textContent).toContain('No waiting wall shows that number. Check the panel and try again.');

    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5400, n: 1 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    expect(findAlerts(page)).toHaveLength(0);
    expect(page.textContent).not.toContain('No waiting wall shows that number.');
    expect(pairInputs()[0]?.value).toBe('');
    expect(pairInputs()[1]?.value).toBe('');

    setInput(pairInputs()[0]!, '999999');
    setInput(pairInputs()[1]!, 'Draft Before Unsure');
    await flushAll();
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [{ ...paired, name: 'Study Wall' }],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 5400, n: 2 },
    }));
    state.wallsProps?.onOutcomeUnknown();
    await flushAll();
    expect(pairInputs()[0]?.value).toBe('');
    expect(pairInputs()[1]?.value).toBe('');

    let rejectSameModeNewStart404!: (err: unknown) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSameModeNewStart404 = reject;
        }),
    );
    const [num4, name4] = pairInputs();
    setInput(num4!, '222222');
    setInput(name4!, 'Study Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5500, n: 1 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    rejectSameModeNewStart404(
      new apiErrorCtor(
        404,
        'No waiting wall shows that number. Check the panel and try again.',
        [],
        undefined,
        {
          walls: [{ ...paired, name: 'Study Wall' }],
          pairByNumber: true,
          waiting: oneWaiting,
          wallsOrder: { start: 5400, n: 3 },
        },
      ),
    );
    await flushAll();

    const pairSection = findElements(
      page,
      (el) => el.tagName === 'SECTION' && (el.textContent ?? '').includes('Pair a wall'),
    )[0]!;
    expect(pairSection.textContent).not.toContain('No waiting wall shows that number.');
    expect(findAlerts(page).map((el) => el.textContent)).toEqual([]);

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(409, 'This server does not pair walls by number.', [], undefined, {
          walls: [{ ...paired, name: 'Study Wall' }],
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: { start: 5500, n: 2 },
        }),
      ),
    );
    const [num5, name5] = pairInputs();
    setInput(num5!, '333333');
    setInput(name5!, 'Study Wall');
    await flushAll();
    submitPairForm();
    await flushAll();

    expect(findAlerts(page)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('This server does not pair walls by number.');

    socket.handlers.onWalls?.([{ ...paired, name: 'Study Wall' }], {
      wallsOrder: { start: 5600, n: 1 },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    expect(findAlerts(page).map((el) => el.textContent)).toEqual([]);
  });

  it('drops a trimmed rename draft after the rename succeeds while keeping a draft edited while the rename was in flight', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const initial = makeWall('ab12cd', 'Office Wall');
    let seq = 1;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const rowInput = () => {
      const row = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
      return findElements(row, (el) => el.tagName === 'INPUT')[0]!;
    };

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [initial],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 6100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [initial],
      firmware,
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 6100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-trimmed-draft',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    state.updateWall.mockResolvedValueOnce({
      ok: true,
      walls: [{ ...initial, name: 'Hall' }],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 6100, n: ++seq },
    });

    setInput(rowInput(), ' Hall ');
    await flushAll();
    const row1 = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    findButtonByText(row1, 'Rename').click();
    await flushAll();

    expect(rowInput().value).toBe('Hall');

    const socket = state.sockets.at(-1)!;
    socket.handlers.onWalls?.([{ ...initial, name: 'Study' }], {
      wallsOrder: { start: 6100, n: ++seq },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    const rowAfterExternal = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    expect(rowAfterExternal.textContent).toContain('Study');
    expect(rowInput().value).toBe('Study');

    let resolveHeldRename!: (res: WallMutationResponse) => void;
    state.updateWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldRename = resolve;
        }),
    );

    setInput(rowInput(), ' Porch ');
    await flushAll();
    findButtonByText(rowAfterExternal, 'Rename').click();
    await flushAll();

    expect(rowInput().disabled).toBe(false);
    expect(findButtonByText(rowAfterExternal, 'Rename').disabled).toBe(true);
    setInput(rowInput(), 'Garden');
    await flushAll();

    resolveHeldRename({
      ok: true,
      walls: [{ ...initial, name: 'Porch' }],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 6100, n: ++seq },
    });
    await flushAll();

    const rowAfterInFlightEdit = findElements(page, (el) => el.getAttribute('data-wall-id') === 'ab12cd')[0]!;
    expect(rowAfterInFlightEdit.textContent).toContain('Porch');
    expect(rowInput().value).toBe('Garden');
  });

  it('shows a late pairing failure after leaving Walls to Live and coming back while the request runs', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const oneWaiting = { total: 1, numbered: 1 };
    let seq = 1;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const pairForm = () =>
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
    const pairInputs = () => findElements(pairForm(), (el) => el.tagName === 'INPUT');

    state.getState.mockImplementation(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 7100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 7100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-late-pair-error',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let rejectPair404!: (err: unknown) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPair404 = reject;
        }),
    );

    const [numInput, nameInput] = pairInputs();
    setInput(numInput!, '000000');
    setInput(nameInput!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    findButtonByText(page, 'Live').click();
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    rejectPair404(
      new apiErrorCtor(
        404,
        'No waiting wall shows that number. Check the panel and try again.',
        [],
        undefined,
        {
          walls: [],
          pairByNumber: true,
          waiting: oneWaiting,
          wallsOrder: { start: 7100, n: ++seq },
        },
      ),
    );
    await flushAll();

    expect(findButtonByText(page, 'Pair wall').disabled).toBe(false);
    const alerts = findAlerts(page);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain(
      'No waiting wall shows that number. Check the panel and try again.',
    );

    const paired = makeWall('ab12cd', 'Office Wall');
    const socket = state.sockets.at(-1)!;
    socket.handlers.onWalls?.([paired], {
      wallsOrder: { start: 7100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    let resolvePairConfirm!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePairConfirm = resolve;
        }),
    );
    const [confirmNum, confirmName] = pairInputs();
    setInput(confirmNum!, '592814');
    setInput(confirmName!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    findButtonByText(page, 'Live').click();
    await flushAll();
    state.getWalls.mockImplementationOnce(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 7100, n: ++seq },
    }));
    findButtonByText(page, 'Walls').click();
    await flushAll();

    resolvePairConfirm({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 7100, n: ++seq },
    });
    await flushAll();

    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
    expect(findButtonByText(page, 'Pair again').disabled).toBe(false);

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(500, 'Pairing failed on server.', [], undefined, {
          walls: [paired],
          pairByNumber: true,
          waiting: oneWaiting,
          wallsOrder: { start: 7100, n: ++seq },
        }),
      ),
    );
    findButtonByText(page, 'Pair again').click();
    await flushAll();
    expect(findAlerts(page).map((el) => el.textContent)).toEqual(['Pairing failed on server.Dismiss']);

    socket.handlers.onWalls?.([paired], {
      wallsOrder: { start: 7100, n: ++seq },
      pairByNumber: false,
      waiting: noWaiting,
    });
    await flushAll();
    expect(findAlerts(page).map((el) => el.textContent)).toEqual([]);
  });

  it('keeps 404, confirm, 503, and 409 feedback and form drafts when POST /api/walls/pair answers with a new server start before any GET or live message', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const paired = makeWall('ab12cd', 'Office Wall');
    const oneWaiting = { total: 1, numbered: 1 };
    let seq = 0;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const pairForm = () =>
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
    const pairInputs = () => findElements(pairForm(), (el) => el.tagName === 'INPUT');

    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [paired],
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 8100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [paired],
      firmware,
      pairByNumber: true,
      waiting: noWaiting,
      wallsOrder: { start: 8100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-restart-before-post',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(
          404,
          'No waiting wall shows that number. Check the panel and try again.',
          [],
          undefined,
          {
            walls: [paired],
            pairByNumber: true,
            waiting: oneWaiting,
            wallsOrder: { start: 8200, n: 1 },
          },
        ),
      ),
    );
    setInput(pairInputs()[0]!, '000000');
    setInput(pairInputs()[1]!, 'Wrong Number Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(findAlerts(page).map((el) => el.textContent)).toEqual([
      'No waiting wall shows that number. Check the panel and try again.',
    ]);
    expect(pairInputs()[0]?.value).toBe('000000');
    expect(pairInputs()[1]?.value).toBe('Wrong Number Wall');

    state.pairWall.mockResolvedValueOnce({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [paired],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 8300, n: 1 },
    });
    setInput(pairInputs()[0]!, '483291');
    setInput(pairInputs()[1]!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(findAlerts(page)).toHaveLength(0);
    expect(page.textContent).toContain('Office Wall already has an entry. Pair it again?');
    expect(pairInputs()[0]?.value).toBe('483291');
    expect(pairInputs()[1]?.value).toBe('Office Wall');

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(
          503,
          'The pairing could not be saved. The number on the wall is still good—try again.',
          [],
          undefined,
          {
            walls: [paired],
            pairByNumber: true,
            waiting: oneWaiting,
            wallsOrder: { start: 8400, n: 1 },
          },
        ),
      ),
    );
    setInput(pairInputs()[0]!, '592814');
    setInput(pairInputs()[1]!, 'Hall Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(findAlerts(page).map((el) => el.textContent)).toEqual([
      'The pairing could not be saved. The number on the wall is still good—try again.',
    ]);
    expect(pairInputs()[0]?.value).toBe('592814');
    expect(pairInputs()[1]?.value).toBe('Hall Wall');

    state.pairWall.mockImplementationOnce(() =>
      Promise.reject(
        new apiErrorCtor(409, 'This server does not pair walls by number.', [], undefined, {
          walls: [paired],
          pairByNumber: false,
          waiting: noWaiting,
          wallsOrder: { start: 8500, n: 1 },
        }),
      ),
    );
    setInput(pairInputs()[0]!, '123456');
    setInput(pairInputs()[1]!, 'Porch Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    expect(page.textContent).not.toContain('Pair a wall');
    expect(findAlerts(page)).toHaveLength(1);
    expect(findAlerts(page)[0]?.textContent).toContain('This server does not pair walls by number.');
  });

  it('shows the pairing question when a list without a numbered wall arrives late, after the request and before its answer', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const office = makeWall('ab12cd', 'Office Wall');
    const oneWaiting = { total: 1, numbered: 1 };
    let seq = 0;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const pairForm = () =>
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
    const pairInputs = () => findElements(pairForm(), (el) => el.tagName === 'INPUT');

    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [office],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9200, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [office],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9200, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-late-zero-list',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let resolveHeldConfirm!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldConfirm = resolve;
        }),
    );
    setInput(pairInputs()[0]!, '483291');
    setInput(pairInputs()[1]!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    const socket = state.sockets.at(-1)!;
    socket.handlers.onWalls?.([office], {
      wallsOrder: { start: 9200, n: ++seq },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    resolveHeldConfirm({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [office],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9200, n: ++seq },
    });
    await flushAll();

    expect(page.textContent).toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent === 'Pair again'),
    ).toHaveLength(1);
  });

  it('refuses a held pairing confirmation after numbered waiting walls go 1 to 0 to 1 or after the named wall leaves the list', async () => {
    if (!root || !container) throw new Error('Test root not initialized');
    const page = container;
    state.realWallsView = true;

    const firmware: FirmwareStatus = { available: null, error: null };
    const office = makeWall('ab12cd', 'Office Wall');
    const oneWaiting = { total: 1, numbered: 1 };
    let seq = 0;

    const setInput = (el: FakeElement, next: string) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    };
    const pairForm = () =>
      findElements(
        page,
        (el) => el.tagName === 'FORM' && (el.getAttribute('class') ?? '').includes('pair-form'),
      )[0]!;
    const pairInputs = () => findElements(pairForm(), (el) => el.tagName === 'INPUT');

    state.getState.mockImplementationOnce(async () => ({
      ...makeEngineState(),
      revision: 'r0',
      panel: { width: 128, height: 64 },
      firmware,
      walls: [office],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9100, n: ++seq },
    }));
    state.getWalls.mockImplementation(async () => ({
      walls: [office],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9100, n: ++seq },
    }));
    state.getAuthStatus.mockResolvedValueOnce({
      setupRequired: false,
      authenticated: true,
      role: 'owner',
      sessionId: 'sess-held-confirm-zero',
    });

    root.render(createElement(appComponent));
    await flushAll();
    findButtonByText(page, 'Walls').click();
    await flushAll();

    let resolveHeldConfirm1!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldConfirm1 = resolve;
        }),
    );
    const heldOrder1 = { start: 9100, n: ++seq };
    setInput(pairInputs()[0]!, '483291');
    setInput(pairInputs()[1]!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();
    expect(findButtonByText(page, 'Pairing…').disabled).toBe(true);

    const socket = state.sockets.at(-1)!;
    socket.handlers.onWalls?.([office], {
      wallsOrder: { start: 9100, n: ++seq },
      pairByNumber: true,
      waiting: noWaiting,
    });
    await flushAll();

    socket.handlers.onWalls?.([office], {
      wallsOrder: { start: 9100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    resolveHeldConfirm1({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [office],
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: heldOrder1,
    });
    await flushAll();

    expect(findButtonByText(page, 'Pair wall').disabled).toBe(false);
    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent === 'Pair again'),
    ).toHaveLength(0);

    const twoWaiting = { total: 2, numbered: 2 };
    socket.handlers.onWalls?.([office], {
      wallsOrder: { start: 9100, n: ++seq },
      pairByNumber: true,
      waiting: twoWaiting,
    });
    await flushAll();

    let resolveHeldConfirm2!: (res: PairWallResponse) => void;
    state.pairWall.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHeldConfirm2 = resolve;
        }),
    );
    const heldOrder2 = { start: 9100, n: ++seq };
    setInput(pairInputs()[0]!, '592814');
    setInput(pairInputs()[1]!, 'Office Wall');
    await flushAll();
    pairForm().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushAll();

    findButtonByText(page, 'Live').click();
    await flushAll();

    socket.handlers.onWalls?.([], {
      wallsOrder: { start: 9100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    socket.handlers.onWalls?.([office], {
      wallsOrder: { start: 9100, n: ++seq },
      pairByNumber: true,
      waiting: oneWaiting,
    });
    await flushAll();

    resolveHeldConfirm2({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      walls: [office],
      pairByNumber: true,
      waiting: twoWaiting,
      wallsOrder: heldOrder2,
    });
    await flushAll();

    expect(state.wallsProps?.busy.confirmPair).toBeNull();

    state.getWalls.mockImplementationOnce(async () => ({
      walls: [office],
      firmware,
      pairByNumber: true,
      waiting: oneWaiting,
      wallsOrder: { start: 9100, n: ++seq },
    }));
    findButtonByText(page, 'Walls').click();
    await flushAll();

    expect(page.textContent).not.toContain('already has an entry. Pair it again?');
    expect(
      findElements(page, (el) => el.tagName === 'BUTTON' && el.textContent === 'Pair again'),
    ).toHaveLength(0);
  });
});
