import type { Engine, EngineEvents } from './engine.ts';
import type { PluginFolder } from './loader.ts';
import type { Turn } from './show.ts';

export type Method =
  | 'act'
  | 'catalogue'
  | 'check'
  | 'configure'
  | 'forget'
  | 'picture'
  | 'preview'
  | 'previewTheme'
  | 'refresh'
  | 'search'
  | 'setAudience'
  | 'showNow'
  | 'skip'
  | 'state';

export type Arguments<Name extends Method> = Parameters<Engine[Name]>;
export type Answer<Name extends Method> = Awaited<ReturnType<Engine[Name]>>;

export interface WorkerSetup {
  readonly folders: readonly PluginFolder[];
  readonly held: Readonly<Record<string, string>>;
  readonly store: string;
  readonly media: string;
  readonly publicOnly?: boolean;
  readonly memory: SharedArrayBuffer;
  readonly life: number;
}

export type ToWorker =
  | { readonly type: 'call'; readonly id: number; readonly method: Method; readonly args: readonly unknown[] }
  | { readonly type: 'stop' };

export interface Failure {
  readonly name: string;
  readonly message: string;
}

type EventMessage = {
  [Name in keyof EngineEvents]: {
    readonly type: 'event';
    readonly name: Name;
    readonly value: EngineEvents[Name][0];
    readonly turn?: Turn | undefined;
  };
}[keyof EngineEvents];

export type FromWorker =
  | { readonly type: 'ready'; readonly external: readonly string[] }
  | { readonly type: 'answer'; readonly id: number; readonly value: unknown }
  | { readonly type: 'failure'; readonly id: number; readonly failure: Failure }
  | EventMessage;
