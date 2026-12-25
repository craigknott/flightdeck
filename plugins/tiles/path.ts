export type Step =
  { readonly key: string } | { readonly index: number } | { readonly where: string; readonly equals: string };

const longestPath = 200;
const mostSteps = 24;
const mostItems = 50_000;
const part = /\.?([^.[\]]+)|\[([^\]]*)\]/y;

const inBrackets = (inner: string): Step => {
  const text = inner.trim().replace(/^(["'])(.*)\1$/, '$2');
  if (/^-?\d+$/.test(text)) return { index: Number(text) };
  const cut = text.indexOf('=');
  if (cut < 0) return { key: text };
  const equals = text
    .slice(cut + 1)
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2');
  return { where: text.slice(0, cut).trim(), equals };
};

export function parsePath(path: string): Step[] {
  const text = path.trim().replace(/^\$\.?/, '');
  if (text.length > longestPath) throw new Error(`The path is longer than ${longestPath} characters.`);
  const steps: Step[] = [];
  let place = 0;
  while (place < text.length) {
    part.lastIndex = place;
    const found = part.exec(text);
    if (!found || steps.length >= mostSteps)
      throw new Error(`The path "${path}" cannot be read at "${text.slice(place, place + 12)}".`);
    const [, name, inner] = found;
    steps.push(name === undefined ? inBrackets(inner ?? '') : { key: name.trim() });
    place = part.lastIndex;
  }
  return steps;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const own = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

const isPlain = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

function take(value: unknown, step: Step): unknown {
  if ('key' in step) return own(value, step.key);
  if (!Array.isArray(value)) return undefined;
  const items: readonly unknown[] = value;
  if ('index' in step) return items.at(step.index);
  return items.slice(0, mostItems).find((item) => {
    const field = own(item, step.where);
    return isPlain(field) && String(field) === step.equals;
  });
}

export const readPath = (value: unknown, steps: readonly Step[]): unknown =>
  steps.reduce((current, step) => take(current, step), value);

export function asNumber(found: unknown): number | undefined {
  if (typeof found === 'boolean') return found ? 1 : 0;
  if (typeof found === 'number') return Number.isFinite(found) ? found : undefined;
  if (typeof found !== 'string') return undefined;
  const [first] = /-?\d[\d,]*(?:\.\d+)?(?:e[+-]?\d+)?/i.exec(found.slice(0, 400)) ?? [];
  const value = first === undefined ? Number.NaN : Number(first.replaceAll(',', ''));
  return Number.isFinite(value) ? value : undefined;
}

export const asText = (found: unknown): string | undefined =>
  isPlain(found) ? String(found).replace(/\s+/g, ' ').trim().slice(0, 300) : undefined;
