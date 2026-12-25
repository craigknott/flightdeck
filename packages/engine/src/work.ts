import { AsyncLocalStorage } from 'node:async_hooks';

export interface Work {
  readonly plugin: string;
  readonly name: string;
  readonly signal: AbortSignal;
}

export const work = new AsyncLocalStorage<Work>();

export const signalOf = (...signals: (AbortSignal | undefined)[]): AbortSignal =>
  AbortSignal.any([work.getStore()?.signal, ...signals].filter((signal) => signal !== undefined));

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

const spellings = (secret: string) => [
  secret,
  encodeURIComponent(secret),
  new URLSearchParams({ '': secret }).toString().slice(1),
  JSON.stringify(secret).slice(1, -1),
];

export class Secrets {
  private readonly forms: readonly string[];

  constructor(secrets: readonly string[]) {
    const known = secrets.filter((secret) => secret.length >= 4).flatMap(spellings);
    this.forms = [...new Set(known)].sort((a, b) => b.length - a.length);
  }

  inside(text: string): boolean {
    return this.forms.some((form) => text.includes(form));
  }

  hide(text: string): string {
    return this.forms.reduce((result, form) => result.replaceAll(form, '***'), text);
  }
}

export function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message || cause.name;
  return typeof cause === 'string' ? cause : 'Something went wrong.';
}
