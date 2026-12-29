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

  get stepsTaken(): number {
    return this.steps;
  }

  read(path: string): string | undefined {
    if (this.dark) throw new Crash('The power is out.');
    return this.names.get(path)?.text;
  }

  create(path: string, text: string): void {
    this.step(`create ${basename(path)}`);
    this.names.set(path, { text, synced: undefined });
  }

  sync(path: string): void {
    this.step(`sync ${basename(path)}`);
    const file = this.names.get(path);
    if (!file) throw new Error(`There is no ${path}.`);
    file.synced = file.text;
  }

  rename(from: string, to: string): void {
    this.step(`rename ${basename(from)}`);
    const file = this.names.get(from);
    if (!file) throw new Error(`There is no ${from}.`);
    this.names.set(to, file);
    this.names.delete(from);
  }

  syncFolder(path: string): void {
    this.step('sync folder');
    this.durable = new Map([...this.names].filter(([name]) => dirname(name) === path));
  }

  remove(path: string): void {
    this.step(`remove ${basename(path)}`);
    this.names.delete(path);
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
    this.steps += 1;
    this.log.push(name);
  }
}
