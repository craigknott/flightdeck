import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { Configuration, EngineEvents } from './engine.ts';
import type { PluginFolder } from './loader.ts';
import { InputError } from './plugins.ts';
import type { Answer, Arguments, FromWorker, Method, ToWorker, WorkerSetup } from './protocol.ts';
import type { Audience } from './show.ts';
import { SharedWatch, watchSize } from './watch.ts';
import { messageOf } from './work.ts';

export interface HostOptions {
  readonly folders: readonly PluginFolder[];
  readonly store: string;
  readonly media: string;
  readonly publicOnly?: boolean;
  readonly memoryMb?: number;
  readonly checkMs?: number;
  readonly patience?: number;
}

export interface HostEvents extends EngineEvents {
  restart: [cause: { readonly plugin: string | null; readonly reason: string }];
}

export type HostConfiguration = Omit<Configuration, 'held'>;

interface Hold {
  readonly reason: string;
  readonly early: boolean;
}

function newDeferred(): PromiseWithResolvers<void> {
  const deferred = Promise.withResolvers<void>();
  deferred.promise.catch(() => undefined);
  return deferred;
}

const unexplainedWindow = 10 * 60_000;
const unexplainedLimit = 3;
const longestPause = 30_000;
const stopPatience = 3000;

export class RestartError extends Error {
  override readonly name = 'RestartError';
}

export class PluginHost extends EventEmitter<HostEvents> {
  private readonly options: HostOptions;
  private readonly held = new Map<string, Hold>();
  private readonly calls = new Map<number, PromiseWithResolvers<unknown>>();
  private worker: Worker | undefined;
  private ready = newDeferred();
  private isReady = false;
  private external: readonly string[] = [];
  private checker: NodeJS.Timeout | undefined;
  private configuration: HostConfiguration | undefined;
  private watching: Audience = { pictures: true, cards: false };
  private nextCall = 0;
  private failures: number[] = [];
  private trouble = '';
  private stopped = false;
  private generation = 0;
  private lives = 0;
  private sleepStopper = new AbortController();
  private readonly terminating = new Set<Promise<unknown>>();

  constructor(options: HostOptions) {
    super();
    this.options = options;
  }

  async start(configuration: HostConfiguration): Promise<void> {
    this.configuration = configuration;
    this.launch();
    await this.ready.promise;
  }

  async configure(configuration: HostConfiguration): Promise<void> {
    this.configuration = configuration;
    await this.call('configure', this.whole(configuration));
  }

  get audience(): Audience {
    return this.watching;
  }

  setAudience(audience: Audience): void {
    this.watching = audience;
    this.tellAudience();
  }

  async call<Name extends Method>(method: Name, ...args: Arguments<Name>): Promise<Answer<Name>> {
    await this.ready.promise;
    return this.send(method, args);
  }

  get holding(): Readonly<Record<string, string>> {
    return Object.fromEntries([...this.held].map(([id, { reason }]) => [id, reason]));
  }

  async release(plugin: string): Promise<void> {
    const hold = this.held.get(plugin);
    if (!hold) return;
    this.held.delete(plugin);
    if (hold.early) await this.reload();
    else if (this.configuration) await this.configure(this.configuration);
  }

  async reload(): Promise<void> {
    if (this.stopped) throw new RestartError('Flightdeck is stopping.');
    const gen = this.bumpGeneration();
    for (const [id, { early }] of this.held) if (early) this.held.delete(id);
    this.failures = [];
    await this.end({ gently: true });
    if (this.stopped || gen !== this.generation) {
      throw new RestartError('The plugins restarted. Try again.');
    }
    this.launch();
    await this.ready.promise;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.bumpGeneration();
    this.ready.reject(new RestartError('Flightdeck is stopping.'));
    await this.end({ gently: true });
    this.ready.reject(new RestartError('Flightdeck is stopping.'));
  }

  private bumpGeneration(): number {
    this.generation += 1;
    this.sleepStopper.abort();
    this.sleepStopper = new AbortController();
    return this.generation;
  }

  private whole(configuration: HostConfiguration): Configuration {
    return { ...configuration, held: this.holding };
  }

  private send<Name extends Method>(method: Name, args: Arguments<Name>): Promise<Answer<Name>> {
    const { worker } = this;
    if (!worker) throw new RestartError('The plugins are restarting. Try again in a moment.');
    this.nextCall += 1;
    const id = this.nextCall;
    const answer = Promise.withResolvers<unknown>();
    this.calls.set(id, answer);
    worker.postMessage({ type: 'call', id, method, args } satisfies ToWorker);
    return answer.promise as Promise<Answer<Name>>;
  }

  private tellAudience(): void {
    if (this.worker) this.send('setAudience', [this.watching]).catch(() => undefined);
  }

  private launch(): void {
    if (this.stopped) return;
    const gen = this.generation;
    const { folders, store, media, publicOnly, memoryMb = 768, checkMs = 1000, patience = 8 } = this.options;
    const memory = new SharedArrayBuffer(watchSize);
    const early = [...this.held]
      .filter(([, hold]) => hold.early)
      .map(([id, { reason }]) => [id, reason] as const);
    this.lives += 1;
    const setup: WorkerSetup = {
      folders,
      store,
      media,
      publicOnly,
      memory,
      held: Object.fromEntries(early),
      life: this.lives,
    };
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {
      workerData: setup,
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    this.worker = worker;
    this.isReady = false;
    this.trouble = '';
    this.tellAudience();
    const watch = new SharedWatch(memory);
    worker.on('message', (message: FromWorker) => {
      if (worker === this.worker && !this.stopped && gen === this.generation) this.receive(message);
    });
    worker.on('error', (cause: Error & { code?: string }) => {
      if (worker !== this.worker || this.stopped || gen !== this.generation) return;
      this.trouble =
        cause.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'used too much memory' : `failed: ${messageOf(cause)}`;
    });
    worker.on('exit', () => {
      if (worker === this.worker && !this.stopped && gen === this.generation) {
        void this.recover(watch.suspect, this.trouble || 'stopped the plugins');
      }
    });
    let beats = watch.beats;
    let missed = 0;
    this.checker = setInterval(() => {
      if (worker !== this.worker || this.stopped || gen !== this.generation) return;
      missed = watch.beats === beats ? missed + 1 : 0;
      beats = watch.beats;
      if (missed < patience) return;
      const seconds = Math.round((patience * checkMs) / 1000);
      void this.recover(watch.suspect, `did not answer for ${seconds} seconds`);
    }, checkMs);
    this.checker.unref();
  }

  private receive(message: FromWorker): void {
    if (message.type === 'ready') {
      this.external = message.external;
      void this.welcome();
      return;
    }
    if (message.type === 'event') {
      if (message.name === 'audience') this.emit('audience', message.value);
      else if (message.name === 'card') this.emit('card', message.value);
      else if (message.name === 'film') this.emit('film', message.value);
      else if (message.name === 'frame') this.emit('frame', message.value, message.turn);
      else if (message.name === 'page') this.emit('page', message.value);
      else if (message.name === 'state') this.emit('state', message.value);
      else this.emit('log', message.value);
      return;
    }
    const call = this.calls.get(message.id);
    this.calls.delete(message.id);
    if (message.type === 'answer') call?.resolve(message.value);
    else {
      const { name, message: text } = message.failure;
      call?.reject(name === 'InputError' ? new InputError(text) : new Error(text));
    }
  }

  private async welcome(): Promise<void> {
    const { ready, configuration } = this;
    try {
      if (configuration) await this.send('configure', [this.whole(configuration)]);
      this.isReady = true;
      ready.resolve();
    } catch (cause) {
      if (cause instanceof RestartError) return;
      this.trouble = `could not be set up: ${messageOf(cause)}`;
      void this.recover(undefined, this.trouble);
    }
  }

  private async recover(suspect: string | undefined, reason: string): Promise<void> {
    const gen = this.generation;
    if (this.stopped || gen !== this.generation) return;
    const early = !this.isReady;
    await this.end({ gently: false });
    if (this.stopped || gen !== this.generation) return;
    const plugin = suspect === undefined || suspect === 'flightdeck' ? null : suspect;
    const now = Date.now();
    this.failures = this.failures.filter((at) => now - at < unexplainedWindow);
    if (plugin === null) this.failures.push(now);
    if (plugin !== null) this.held.set(plugin, { reason: `It ${reason}, so it was turned off.`, early });
    else if (this.failures.length >= unexplainedLimit) {
      for (const id of this.external) {
        if (!this.held.has(id)) {
          this.held.set(id, {
            reason: 'Turned off while Flightdeck looks for the cause of repeated restarts.',
            early: true,
          });
        }
      }
    }
    this.emit('restart', { plugin, reason });
    if (this.stopped || gen !== this.generation) return;
    if (plugin === null) {
      await sleep(Math.min(longestPause, 250 * 2 ** (this.failures.length - 1)), undefined, {
        ref: false,
        signal: this.sleepStopper.signal,
      }).catch(() => undefined);
    }
    if (!this.stopped && gen === this.generation) this.launch();
  }

  private async end({ gently }: { gently: boolean }): Promise<void> {
    const { worker, isReady } = this;
    clearInterval(this.checker);
    this.worker = undefined;
    if (isReady) this.ready = newDeferred();
    this.isReady = false;
    for (const call of this.calls.values())
      call.reject(new RestartError('The plugins restarted. Try again.'));
    this.calls.clear();
    if (worker) {
      const done = (async () => {
        if (gently && isReady) {
          const gone = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
          worker.postMessage({ type: 'stop' } satisfies ToWorker);
          await Promise.race([gone, sleep(stopPatience, undefined, { ref: false })]);
        }
        await worker.terminate();
      })().finally(() => {
        this.terminating.delete(done);
      });
      this.terminating.add(done);
    }
    await Promise.allSettled([...this.terminating]);
  }
}
