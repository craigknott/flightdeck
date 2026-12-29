import { Socket as DgramSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Engine } from './engine.ts';
import { loadPlugins } from './loader.ts';
import { isHomeName } from './network.ts';
import type { FromWorker, ToWorker, WorkerSetup } from './protocol.ts';
import { openStore } from './store.ts';
import { SharedWatch } from './watch.ts';
import { messageOf, work } from './work.ts';

const port = parentPort;
if (!port) throw new Error('worker.ts runs only as a worker thread.');

const beatMs = 200;
const mediaName = /^[\w-]{1,80}\.[a-z0-9]{1,8}$/;
const {
  folders,
  held,
  store: storePath,
  media,
  publicOnly = false,
  memory,
  life,
} = workerData as WorkerSetup;

if (publicOnly) {
  const homeDatagramError = (target: string): NodeJS.ErrnoException => {
    const refusal: NodeJS.ErrnoException = new Error(`${target} leads to an address inside the home network`);
    refusal.code = 'EHOMEADDRESS';
    return refusal;
  };
  const connectedPublic = new WeakSet<DgramSocket>();
  const rawSend = Object.getOwnPropertyDescriptor(DgramSocket.prototype, 'send')?.value as
    ((this: DgramSocket, ...args: readonly unknown[]) => void) | undefined;
  const rawConnect = Object.getOwnPropertyDescriptor(DgramSocket.prototype, 'connect')?.value as
    ((this: DgramSocket, ...args: readonly unknown[]) => void) | undefined;

  DgramSocket.prototype.connect = function (
    this: DgramSocket,
    port: number,
    address?: string | (() => void),
    callback?: () => void,
  ) {
    const host = typeof address === 'string' ? address : '127.0.0.1';
    const done = typeof address === 'function' ? address : callback;
    if (isHomeName(host)) {
      const refusal = homeDatagramError(host);
      queueMicrotask(() => {
        this.emit('error', refusal);
      });
      return;
    }
    connectedPublic.add(this);
    rawConnect?.call(this, port, host, done);
  };

  DgramSocket.prototype.send = function (this: DgramSocket, ...args: readonly unknown[]) {
    const sliced = typeof args[1] === 'number' && typeof args[2] === 'number';
    const addrArg = sliced ? args[4] : args[2];
    const cbArg = sliced
      ? typeof args[4] === 'function'
        ? args[4]
        : args[5]
      : typeof args[1] === 'function'
        ? args[1]
        : typeof args[2] === 'function'
          ? args[2]
          : args[3];
    const host = typeof addrArg === 'string' && addrArg.length > 0 ? addrArg : undefined;
    const blocked = host === undefined ? !connectedPublic.has(this) : isHomeName(host);
    if (blocked) {
      const refusal = homeDatagramError(host ?? '127.0.0.1');
      if (typeof cbArg === 'function') {
        const done = cbArg as (error: Error | null, bytes: number) => void;
        queueMicrotask(() => done(refusal, 0));
      } else {
        queueMicrotask(() => this.emit('error', refusal));
      }
      return;
    }
    rawSend?.call(this, ...args);
  };

  DgramSocket.prototype.addMembership = function (multicastAddress: string) {
    throw homeDatagramError(multicastAddress);
  };
}
const watch = new SharedWatch(memory);
const post = (message: FromWorker) => port.postMessage(message);
const current: { engine?: Engine } = {};
const note = (level: 'warn' | 'error', message: string) => {
  const plugin = work.getStore()?.plugin ?? 'flightdeck';
  if (current.engine) current.engine.note(plugin, level, message);
  else post({ type: 'event', name: 'log', value: { at: Date.now(), plugin, level, message } });
};

setInterval(() => watch.beat(), beatMs);

process.on('unhandledRejection', (cause) => {
  if (cause === work.getStore()?.signal.reason) return;
  note('warn', `A task failed without being handled: ${messageOf(cause)}`);
});
process.on('uncaughtException', (cause) => {
  const known = work.getStore()?.plugin !== undefined;
  note('error', `${known ? 'A timer or callback' : 'Flightdeck'} failed: ${messageOf(cause)}`);
  if (!known) process.exit(1);
});

const library = await loadPlugins(folders, { held, watch });
const store = openStore(storePath);
const engine = new Engine({
  library,
  store,
  watch,
  life,
  publicOnly,
  media: {
    read: async (id) => {
      if (!mediaName.test(id)) return undefined;
      return readFile(join(media, id)).catch(() => undefined);
    },
  },
});

current.engine = engine;
engine.on('audience', (value) => post({ type: 'event', name: 'audience', value }));
engine.on('card', (value) => post({ type: 'event', name: 'card', value }));
engine.on('film', (value) => post({ type: 'event', name: 'film', value }));
engine.on('frame', (value, turn) => post({ type: 'event', name: 'frame', value, turn }));
engine.on('page', (value) => post({ type: 'event', name: 'page', value }));
engine.on('state', (value) => post({ type: 'event', name: 'state', value }));
engine.on('log', (value) => post({ type: 'event', name: 'log', value }));

async function answer({ id, method, args }: Extract<ToWorker, { type: 'call' }>): Promise<void> {
  try {
    const run = engine[method].bind(engine) as (...values: readonly unknown[]) => unknown;
    const value = await run(...args);
    if (method === 'configure') engine.start();
    post({ type: 'answer', id, value });
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : 'Error';
    post({ type: 'failure', id, failure: { name, message: messageOf(cause) } });
  }
}

port.on('message', (message: ToWorker) => {
  if (message.type === 'call') void answer(message);
  else {
    void engine.stop().finally(() => {
      store.close();
      process.exit(0);
    });
  }
});

post({
  type: 'ready',
  external: [
    ...library.plugins.filter(({ builtIn }) => !builtIn).map(({ plugin }) => plugin.id),
    ...library.broken.map(({ id }) => id),
  ],
});
