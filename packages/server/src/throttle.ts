export interface ThrottleOptions {
  readonly free: number;
  readonly first: number;
  readonly longest: number;
}

interface Failures {
  count: number;
  until: number;
}

const mostKeys = 1000;

export class Throttle {
  private readonly options: ThrottleOptions;
  private readonly now: () => number;
  private readonly known = new Map<string, Failures>();

  constructor(options: ThrottleOptions, now: () => number) {
    this.options = options;
    this.now = now;
  }

  wait(key: string): number {
    return Math.max(0, (this.known.get(key)?.until ?? 0) - this.now());
  }

  fail(key: string): void {
    const { free, first, longest } = this.options;
    const count = (this.known.get(key)?.count ?? 0) + 1;
    const pause = count < free ? 0 : Math.min(longest, first * 2 ** Math.min(30, count - free));
    this.known.delete(key);
    if (this.known.size >= mostKeys) this.known.delete(this.known.keys().next().value ?? '');
    this.known.set(key, { count, until: this.now() + pause });
  }

  pass(key: string): void {
    this.known.delete(key);
  }
}
