import { type JobOptions, seedOf, toMs } from '@flightdeck/sdk';
import { work } from './work.ts';

export interface JobState {
  readonly id: string;
  readonly running: boolean;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly nextAt: number | null;
  readonly failures: number;
  readonly error: string | null;
}

export interface JobContext {
  readonly plugin: string;
  readonly id: string;
  readonly options: JobOptions;
  readonly run: (signal: AbortSignal) => unknown;
  readonly stopping: AbortSignal;
  readonly isOff: () => boolean;
  readonly describe: (cause: unknown) => string;
  readonly report: (message: string) => void;
  readonly changed: () => void;
}

const defaultTimeout = 60_000;
const shortestGap = 1000;
const firstRetry = 60_000;
const longestBackoff = 30 * 60_000;

export class JobRunner {
  private readonly context: JobContext;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private again = false;
  private waiting = false;
  private startedAt: number | null = null;
  private finishedAt: number | null = null;
  private nextAt: number | null = null;
  private failures = 0;
  private error: string | null = null;

  constructor(context: JobContext) {
    this.context = context;
  }

  get state(): JobState {
    const { running, startedAt, finishedAt, nextAt, failures, error } = this;
    return { id: this.context.id, running, startedAt, finishedAt, nextAt, failures, error };
  }

  start(): void {
    const { plugin, id } = this.context;
    this.plan(seedOf(`${plugin}/${id}`) % 1500);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.nextAt = null;
  }

  refresh(): void {
    if (this.context.stopping.aborted) return;
    if (this.running) this.again = true;
    else this.plan(0);
  }

  wake(): void {
    if (this.waiting) this.plan(0);
  }

  async attempt(): Promise<void> {
    const { plugin, id, options, run, stopping } = this.context;
    const limit = options.timeout === undefined ? defaultTimeout : toMs(options.timeout);
    const timer = new AbortController();
    const signal = AbortSignal.any([stopping, timer.signal]);
    const late = setTimeout(() => timer.abort(new Error(`took longer than ${limit / 1000} s`)), limit);
    late.unref();
    const ended = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
    });
    try {
      await Promise.race([work.run({ plugin, name: id, signal }, async () => run(signal)), ended]);
    } finally {
      clearTimeout(late);
      ended.catch(() => undefined);
      timer.abort(new Error('this run is over'));
    }
  }

  private plan(delay: number): void {
    if (this.context.stopping.aborted) return;
    clearTimeout(this.timer);
    this.nextAt = Date.now() + delay;
    this.timer = setTimeout(() => void this.go(), delay);
    this.timer.unref();
  }

  private gap(): number {
    const { every } = this.context.options;
    try {
      return Math.max(shortestGap, toMs(typeof every === 'function' ? every() : every));
    } catch (cause) {
      this.context.report(this.context.describe(cause));
      return 5 * 60_000;
    }
  }

  private async go(): Promise<void> {
    const { options, stopping, isOff } = this.context;
    if (this.running || stopping.aborted) return;
    this.waiting = isOff() && options.whileOff !== true;
    if (this.waiting) {
      this.nextAt = null;
      return;
    }
    this.running = true;
    this.again = false;
    this.startedAt = Date.now();
    this.nextAt = null;
    this.context.changed();
    try {
      await this.attempt();
      this.failures = 0;
      this.error = null;
    } catch (cause) {
      if (!stopping.aborted) {
        this.failures += 1;
        this.error = this.context.describe(cause);
        this.context.report(this.error);
      }
    }
    this.running = false;
    this.finishedAt = Date.now();
    if (stopping.aborted) return;
    const gap = this.gap();
    const retry = Math.min(longestBackoff, Math.min(gap, firstRetry) * 2 ** Math.min(20, this.failures - 1));
    this.plan(this.again ? shortestGap : this.failures > 0 ? retry : gap);
    this.context.changed();
  }
}
