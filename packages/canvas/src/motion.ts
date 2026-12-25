export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));

export const lerp = (from: number, to: number, amount: number) => from + (to - from) * amount;

export const remap = (value: number, fromLow: number, fromHigh: number, toLow: number, toHigh: number) =>
  lerp(toLow, toHigh, clamp((value - fromLow) / (fromHigh - fromLow || 1)));

export const ease = {
  in: (part: number) => clamp(part) ** 3,
  out: (part: number) => 1 - (1 - clamp(part)) ** 3,
  inOut: (part: number) => {
    const place = clamp(part);
    return place < 0.5 ? 4 * place ** 3 : 1 - (-2 * place + 2) ** 3 / 2;
  },
  back: (part: number) => {
    const place = clamp(part) - 1;
    return 1 + 2.7 * place ** 3 + 1.7 * place ** 2;
  },
  bounce: (part: number) => {
    const place = clamp(part);
    if (place < 1 / 2.75) return 7.5625 * place ** 2;
    if (place < 2 / 2.75) return 7.5625 * (place - 1.5 / 2.75) ** 2 + 0.75;
    if (place < 2.5 / 2.75) return 7.5625 * (place - 2.25 / 2.75) ** 2 + 0.9375;
    return 7.5625 * (place - 2.625 / 2.75) ** 2 + 0.984375;
  },
};

export const during = (t: number, start: number, length: number) => clamp((t - start) / (length || 1e-6));

export const wave = (t: number, period: number, phase = 0) =>
  0.5 + 0.5 * Math.sin((t / period + phase) * Math.PI * 2);

export const blink = (t: number, period = 1, on = 0.5) => (((t % period) + period) % period) / period < on;

export function seedOf(value: number | string): number {
  if (typeof value === 'number') return Math.trunc(value) >>> 0;
  let state = 2166136261;
  for (const character of value) {
    state ^= character.codePointAt(0) ?? 0;
    state = Math.imul(state, 16777619);
  }
  return state >>> 0;
}

export function random(seed: number | string): () => number {
  let state = seedOf(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash(...parts: number[]): number {
  let state = 0x9e3779b9;
  for (const part of parts) {
    state = Math.imul(state ^ (Math.trunc(part * 4096) | 0), 0x85ebca6b);
    state ^= state >>> 13;
    state = Math.imul(state, 0xc2b2ae35);
    state ^= state >>> 16;
  }
  return (state >>> 0) / 4294967296;
}

export function noise(x: number, y = 0, seed = 0): number {
  const left = Math.floor(x);
  const top = Math.floor(y);
  const across = x - left;
  const down = y - top;
  const smoothX = across * across * (3 - 2 * across);
  const smoothY = down * down * (3 - 2 * down);
  const upper = lerp(hash(left, top, seed), hash(left + 1, top, seed), smoothX);
  const lower = lerp(hash(left, top + 1, seed), hash(left + 1, top + 1, seed), smoothX);
  return lerp(upper, lower, smoothY);
}

export function frameAt<T>(frames: readonly T[], t: number, perSecond: number): T {
  if (frames.length === 0) throw new Error('An animation needs at least one frame.');
  const index = Math.floor(Math.max(0, t) * perSecond) % frames.length;
  return frames[index] as T;
}
