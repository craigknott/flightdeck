export interface Watch {
  during<Result>(plugin: string, run: () => Result): Result;
  resumed(plugin: string): void;
  idle(): void;
}

export const quietWatch: Watch = {
  during: (_plugin, run) => run(),
  resumed: () => undefined,
  idle: () => undefined,
};

const nameRoom = 96;
const headRoom = 8;
export const watchSize = headRoom + nameRoom;

export class SharedWatch implements Watch {
  private readonly head: Int32Array;
  private readonly name: Uint8Array;
  private readonly known = new Map<string, Uint8Array>();
  private holder = '';

  constructor(memory: SharedArrayBuffer) {
    this.head = new Int32Array(memory, 0, 2);
    this.name = new Uint8Array(memory, headRoom, nameRoom);
  }

  beat(): void {
    Atomics.add(this.head, 0, 1);
  }

  get beats(): number {
    return Atomics.load(this.head, 0);
  }

  get suspect(): string | undefined {
    const length = Atomics.load(this.head, 1);
    return length === 0 ? undefined : Buffer.from(this.name.slice(0, length)).toString();
  }

  during<Result>(plugin: string, run: () => Result): Result {
    const before = this.holder;
    this.mark(plugin);
    try {
      return run();
    } finally {
      this.mark(before);
    }
  }

  resumed(plugin: string): void {
    this.mark(plugin);
  }

  idle(): void {
    this.mark('');
  }

  private mark(plugin: string): void {
    if (this.holder === plugin) return;
    this.holder = plugin;
    let bytes = this.known.get(plugin);
    if (!bytes) {
      bytes = Buffer.from(plugin).subarray(0, nameRoom);
      this.known.set(plugin, bytes);
    }
    this.name.set(bytes);
    Atomics.store(this.head, 1, bytes.length);
  }
}
