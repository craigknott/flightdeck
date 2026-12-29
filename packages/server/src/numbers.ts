import { randomInt } from 'node:crypto';

export interface NumberBookOptions {
  readonly now: () => number;
  readonly draw?: () => number;
  readonly most?: number;
}

const numbers = 1_000_000;
const heldBack = 10 * 60_000;
const rationWindow = 10 * 60_000;
const randomTries = 32;

export const spoken = (number: string): string => `${number.slice(0, 3)} ${number.slice(3)}`;

export class NumberBook {
  private readonly now: () => number;
  private readonly draw: () => number;
  private readonly most: number;
  private readonly shown = new Set<string>();
  private readonly freeAt = new Map<string, number>();
  private issued: number[] = [];

  constructor({ now, draw = () => randomInt(numbers), most = 600 }: NumberBookOptions) {
    this.now = now;
    this.draw = draw;
    this.most = most;
  }

  get hasRation(): boolean {
    const since = this.now() - rationWindow;
    this.issued = this.issued.filter((at) => at > since);
    return this.issued.length < this.most;
  }

  issue(): string | undefined {
    if (!this.hasRation) return undefined;
    const now = this.now();
    for (const [number, at] of this.freeAt) if (at <= now) this.freeAt.delete(number);
    let value = 0;
    let number = '';
    for (let tries = 0; tries < randomTries + numbers; tries += 1) {
      value = tries < randomTries ? this.draw() : (value + 1) % numbers;
      number = String(value).padStart(6, '0');
      if (!this.shown.has(number) && !this.freeAt.has(number)) break;
    }
    this.shown.add(number);
    this.issued.push(now);
    return number;
  }

  retire(number: string): void {
    if (this.shown.delete(number)) this.freeAt.set(number, this.now() + heldBack);
  }
}
