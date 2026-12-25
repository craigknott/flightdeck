import type { SignalSpec, SignalType, SignalValue } from '@flightdeck/sdk';

export interface SignalState {
  readonly key: string;
  readonly plugin: string;
  readonly spec: SignalSpec<SignalType>;
  readonly value: SignalValue | undefined;
  readonly changedAt: number | null;
}

const kinds = { boolean: 'boolean', number: 'number', text: 'string' } as const;

export class SignalBoard {
  private readonly states = new Map<string, SignalState>();
  private readonly changed: (state: SignalState) => void;

  constructor(changed: (state: SignalState) => void = () => undefined) {
    this.changed = changed;
  }

  add(plugin: string, id: string, spec: SignalSpec<SignalType>): string {
    const key = `${plugin}/${id}`;
    this.states.set(key, { key, plugin, spec, value: undefined, changedAt: null });
    return key;
  }

  set(key: string, value: SignalValue | undefined): void {
    const state = this.states.get(key);
    if (!state) return;
    if (value !== undefined) {
      const expected = kinds[state.spec.type];
      if (typeof value !== expected || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error(`The signal "${key}" takes a ${state.spec.type}, not ${String(value)}.`);
      }
    }
    if (state.value === value) return;
    const next = { ...state, value, changedAt: Date.now() };
    this.states.set(key, next);
    this.changed(next);
  }

  get(key: string): SignalValue | undefined {
    return this.states.get(key)?.value;
  }

  removeAll(plugin: string): void {
    for (const [key, state] of this.states) if (state.plugin === plugin) this.states.delete(key);
  }

  list(): SignalState[] {
    return [...this.states.values()];
  }
}
