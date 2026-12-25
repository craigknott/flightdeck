import type { ScreenItem } from '@flightdeck/sdk';

export interface LineEntry {
  readonly id: string;
  readonly screen: string;
  readonly most: number;
}

export interface Turn {
  readonly entry: string;
  readonly screen: string;
  readonly item: ScreenItem<unknown>;
}

const rememberMs = 6 * 3_600_000;

export class Line {
  private at: string | undefined;
  private had = new Set<string>();
  private readonly last = new Map<string, number>();

  shown(screen: string, item: string, now: number): void {
    for (const [key, when] of this.last) if (now - when > rememberMs) this.last.delete(key);
    this.last.set(`${screen}\n${item}`, now);
  }

  next(
    entries: readonly LineEntry[],
    itemsOf: (entry: LineEntry) => readonly ScreenItem<unknown>[],
    now: number,
  ): Turn | undefined {
    for (let step = 0; step <= entries.length; step += 1) {
      const entry = entries.find(({ id }) => id === this.at);
      if (entry && this.had.size < entry.most) {
        const waited = ({ id }: ScreenItem<unknown>) => this.last.get(`${entry.screen}\n${id}`) ?? 0;
        const left = itemsOf(entry).filter(({ id }) => !this.had.has(id));
        const item = left.reduce<ScreenItem<unknown> | undefined>(
          (best, candidate) => (best && waited(best) <= waited(candidate) ? best : candidate),
          undefined,
        );
        if (item) {
          this.had.add(item.id);
          this.shown(entry.screen, item.id, now);
          return { entry: entry.id, screen: entry.screen, item };
        }
      }
      const place = entries.findIndex(({ id }) => id === this.at);
      this.at = entries[(place + 1) % Math.max(1, entries.length)]?.id;
      this.had = new Set();
    }
    return undefined;
  }
}
