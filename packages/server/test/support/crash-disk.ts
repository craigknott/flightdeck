import { basename, dirname } from 'node:path';
import type { Disk } from '../../src/disk.ts';

interface File {
  text: string;
  synced: string | undefined;
}

export class Crash extends Error {}

export type Loss = 'nothing' | 'names' | 'contents';

export class CrashDisk implements Disk {
  private readonly names = new Map<string, File>();
  private durable = new Map<string, File>();
  private steps = 0;
  private limit = Number.POSITIVE_INFINITY;
  private cutsPower = false;
  private dark = false;
  private fault: { readonly at: number; readonly when: 'before' | 'after' } | undefined;
  private taken = 0;
  blind: string | undefined;
  glimpses = 0;
  readonly log: string[] = [];

  crashAfter(steps: number): void {
    this.steps = 0;
    this.limit = steps;
    this.cutsPower = false;
    this.dark = false;
  }

  cutPowerAfter(steps: number): void {
    this.crashAfter(steps);
    this.cutsPower = true;
  }

  failOnce(at?: number, when: 'before' | 'after' = 'before'): void {
    this.taken = 0;
    this.fault = at === undefined ? undefined : { at, when };
  }

  get stepsTaken(): number {
    return this.steps;
  }

  read(path: string): string | undefined {
    if (this.dark) throw new Crash('The power is out.');
    if (this.blind === path) {
      if (this.glimpses === 0) throw new Error('The disk could not be read.');
      this.glimpses -= 1;
    }
    return this.names.get(path)?.text;
  }

  create(path: string, text: string): void {
    this.step(`create ${basename(path)}`);
    this.names.set(path, { text, synced: undefined });
    this.finish();
  }

  sync(path: string): void {
    this.step(`sync ${basename(path)}`);
    const file = this.names.get(path);
    if (!file) throw new Error(`There is no ${path}.`);
    file.synced = file.text;
    this.finish();
  }

  rename(from: string, to: string): void {
    this.step(`rename ${basename(from)}`);
    const file = this.names.get(from);
    if (!file) throw new Error(`There is no ${from}.`);
    this.names.set(to, file);
    this.names.delete(from);
    this.finish();
  }

  syncFolder(path: string): void {
    this.step('sync folder');
    this.durable = new Map([...this.names].filter(([name]) => dirname(name) === path));
    this.finish();
  }

  remove(path: string): void {
    this.step(`remove ${basename(path)}`);
    this.names.delete(path);
    this.finish();
  }

  restart(loss: Loss): CrashDisk {
    const after = new CrashDisk();
    const source = loss === 'names' ? this.durable : this.names;
    for (const [path, file] of source) {
      const text = loss === 'nothing' ? file.text : (file.synced ?? file.text.slice(0, file.text.length / 2));
      after.names.set(path, { text, synced: text });
    }
    after.durable = new Map(after.names);
    return after;
  }

  private step(name: string): void {
    if (this.steps >= this.limit) {
      this.dark = this.cutsPower;
      throw new Crash(`The power went out before "${name}".`);
    }
    if (this.trips('before')) {
      this.taken += 1;
      throw new Error(`The disk failed before "${name}".`);
    }
    this.steps += 1;
    this.log.push(name);
  }

  private finish(): void {
    const failed = this.trips('after');
    this.taken += 1;
    if (failed) throw new Error('The disk failed after a step.');
  }

  private trips(when: 'before' | 'after'): boolean {
    if (this.fault?.at !== this.taken || this.fault.when !== when) return false;
    this.fault = undefined;
    return true;
  }
}
