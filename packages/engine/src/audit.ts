import { type Bitmap, brightness, Canvas, font, measure, type TextOptions } from '@flightdeck/canvas';
import {
  cardShape,
  isFullDate,
  type Place,
  type Plugin,
  type ThemeSpec,
  type TransitionSpec,
  z,
} from '@flightdeck/sdk';
import { compose, maskOf } from './compositor.ts';
import { activeTheme } from './looks.ts';
import { checkPlugin } from './plugins.ts';
import { restsAfter } from './show.ts';
import { hostPlugin, type TestHost, testPlace } from './testing.ts';
import { messageOf } from './work.ts';

export interface AuditOptions {
  readonly slowMs?: number;
}

const [width, height] = [128, 64];
const london: Partial<Place> = {
  name: 'London',
  latitude: 51.5072,
  longitude: -0.1276,
  timezone: 'Europe/London',
  units: 'metric',
  hour12: false,
  locale: 'en-GB',
};
const moments = [0, 0.4, 1, 2.5, 5, 9.9];
const settled = [2.5, 5];
const fewestLit = 40;
const strobeLimit = 3;
const strength = 0.55;

interface Words {
  readonly text: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly moving: boolean;
  readonly color: TextOptions['color'];
}

type Method = (this: Canvas, ...args: never[]) => unknown;

function readWords(draw: () => void): Words[] {
  const words: Words[] = [];
  const kind = Canvas.prototype as unknown as { text: Method; marquee: Method };
  const { text, marquee } = kind;
  let lanes = 0;
  const note = (
    canvas: Canvas,
    value: string | number,
    x: number,
    y: number,
    room: number | undefined,
    options: TextOptions,
  ) => {
    const { font: name = 'md', align = 'left', scale = 1, max, alpha = 1, color } = options;
    if (alpha < 0.5 || String(value).trim() === '') return;
    const whole = measure(String(value), name, options);
    const wide = Math.min(whole, room ?? max ?? whole);
    const start = align === 'left' ? x : align === 'right' ? x - wide : x - wide / 2;
    const [originX, originY] = canvas.origin;
    const left = Math.round(originX + (room === undefined ? start : x));
    const top = Math.round(originY + y);
    words.push({
      text: String(value),
      left,
      top,
      right: left + Math.round(wide),
      bottom: top + font(name).capHeight * scale,
      moving: room !== undefined && whole > room,
      color,
    });
  };
  kind.text = function (this: Canvas, ...args: never[]) {
    const [value, x, y, options = {}] = args as unknown as [string, number, number, TextOptions?];
    if (lanes === 0) note(this, value, x, y, undefined, options);
    return text.apply(this, args);
  };
  kind.marquee = function (this: Canvas, ...args: never[]) {
    const [value, x, y, room, , options = {}] = args as unknown as [
      string,
      number,
      number,
      number,
      number,
      TextOptions?,
    ];
    note(this, value, x, y, room, { ...options, align: 'left' });
    lanes += 1;
    try {
      return marquee.apply(this, args);
    } finally {
      lanes -= 1;
    }
  };
  try {
    draw();
  } finally {
    kind.text = text;
    kind.marquee = marquee;
  }
  return words;
}

function layoutProblems(words: readonly Words[]): string[] {
  const problems: string[] = [];
  for (const [index, one] of words.entries()) {
    if (one.left < 0 || one.top < 0 || one.right > width || one.bottom > height) {
      problems.push(
        `the text "${one.text}" runs off the wall (${one.left}, ${one.top} to ${one.right}, ${one.bottom})`,
      );
    }
    if (one.color !== undefined && brightness(one.color) < 0.16) {
      problems.push(`the text "${one.text}" is too dark to read on LEDs`);
    }
    for (const other of words.slice(index + 1)) {
      if (other.text === one.text) continue;
      const across = Math.min(one.right, other.right) - Math.max(one.left, other.left);
      const down = Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top);
      if (across > 0 && down > 0) problems.push(`the texts "${one.text}" and "${other.text}" overlap`);
    }
  }
  return problems;
}

const litPixels = ({ pixels }: Bitmap) => {
  let count = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = (pixels[index + 3] ?? 0) / 255;
    const peak = Math.max(pixels[index] ?? 0, pixels[index + 1] ?? 0, pixels[index + 2] ?? 0);
    if (peak * alpha > 40) count += 1;
  }
  return count;
};

const cpuMs = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

const linear = (value: number) => {
  const part = value / 255;
  return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
};

const luminance = (pixels: Uint8ClampedArray, index: number) =>
  0.2126 * linear(pixels[index] ?? 0) +
  0.7152 * linear(pixels[index + 1] ?? 0) +
  0.0722 * linear(pixels[index + 2] ?? 0);

const meanLight = ({ pixels }: Bitmap) => {
  let sum = 0;
  for (let index = 0; index < pixels.length; index += 4) sum += luminance(pixels, index);
  return sum / (pixels.length / 4);
};

function flashesPerSecond(draw: (t: number) => Bitmap): number {
  const levels = Array.from({ length: 36 }, (_, index) => meanLight(draw(index / 12)));
  let most = 0;
  for (let first = 0; first + 12 <= levels.length; first += 1) {
    let [anchor, way, turns] = [levels[first] ?? 0, 0, 0];
    for (const level of levels.slice(first, first + 12)) {
      const step = level - anchor;
      if (Math.abs(step) < 0.1) continue;
      if (Math.sign(step) !== way) turns += 1;
      way = Math.sign(step);
      anchor = level;
    }
    most = Math.max(most, turns / 2);
  }
  return most;
}

const same = (one: Bitmap, two: Bitmap) => one.pixels.every((value, index) => value === two.pixels[index]);

function difference(one: Bitmap, two: Bitmap): number {
  let count = 0;
  for (let index = 0; index < one.pixels.length; index += 4) {
    const far = [0, 1, 2].some(
      (channel) => Math.abs((one.pixels[index + channel] ?? 0) - (two.pixels[index + channel] ?? 0)) > 24,
    );
    if (far) count += 1;
  }
  return count / (one.pixels.length / 4);
}

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value) || Object.isFrozen(value))
    return;
  Object.freeze(value);
  for (const inner of Object.values(value)) freeze(inner);
}

function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}

interface FormNode {
  readonly title?: string;
  readonly properties?: Record<string, FormNode>;
  readonly items?: FormNode;
}

function untitled(node: FormNode, path: string): string[] {
  const below = Object.entries(node.properties ?? {}).flatMap(([name, inner]) => [
    ...(inner.title ? [] : [`the setting "${path}${name}" has no title`]),
    ...untitled(inner, `${path}${name}.`),
  ]);
  return node.items ? [...below, ...untitled(node.items, path)] : below;
}

function restless(
  place: string,
  from: number,
  seconds: number,
  draw: (t: number, second: number) => Bitmap,
): string[] {
  if (!(from >= 0 && from < seconds)) return [`${place}: "still" needs a time from 0 to under ${seconds} s`];
  const first = draw(from, 0);
  const frames = Math.floor((seconds - from) * 12);
  const moves = Array.from({ length: frames }, (_, index) => from + (index + 1) / 12).some(
    (t) => !same(first, draw(t, 0)),
  );
  let [changes, before] = [0, first];
  for (let second = 1; second <= 60; second += 1) {
    const next = draw(from, second);
    if (!same(before, next)) changes += 1;
    before = next;
  }
  return [
    ...(moves ? [`${place}: says that it stands still after ${from} s, but its picture moves later`] : []),
    ...(changes > 2 ? [`${place}: says that it stands still, but changes ${changes} times in a minute`] : []),
  ];
}

function auditScreens(host: TestHost, where: string, slowMs: number): string[] {
  const problems: string[] = [];
  for (const [id, spec] of host.instance.screens) {
    const names = spec.samples.map(({ name }) => name);
    if (new Set(names).size !== names.length) problems.push(`screen ${id}: two samples share a name`);
    if (spec.name.length > 28) problems.push(`screen ${id}: its name is longer than 28 characters`);
    for (const sample of spec.samples) {
      const place = `screen ${id}, sample "${sample.name}"${where}`;
      freeze(sample.data);
      const draw = (t: number, clock?: null) => {
        const start = Date.parse(sample.now ?? '2026-12-25T18:00:00Z');
        return host.render(id, sample.data, {
          t,
          now: start + t * 1000,
          ...(clock === null ? { clock } : {}),
        });
      };
      try {
        const times: number[] = [];
        for (const t of moments) {
          const began = cpuMs();
          const picture = draw(t);
          times.push(cpuMs() - began);
          if (!same(picture, draw(t))) problems.push(`${place}: two drawings of the same moment differ`);
        }
        draw(1, null);
        const card = host.card(id, sample.data, { now: sample.now ?? '2026-12-25T18:00:00Z' });
        for (const { message, path } of (card && cardShape.safeParse(card).error)?.issues ?? []) {
          problems.push(`${place}: its card is not right at ${path.join('.')}: ${message}`);
        }
        if (median(times) > slowMs) problems.push(`${place}: takes ${median(times).toFixed(1)} ms to draw`);
        for (const t of settled) {
          let picture: Bitmap | undefined;
          const words = readWords(() => {
            picture = draw(t);
          });
          if (picture && litPixels(picture) < fewestLit)
            problems.push(`${place}: almost nothing is lit after ${t} s`);
          for (const problem of new Set(layoutProblems(words))) problems.push(`${place}: ${problem}`);
        }
        const flashes = flashesPerSecond((t) => draw(t));
        if (flashes > strobeLimit)
          problems.push(`${place}: flashes ${flashes} times in a second (at most 3)`);
        const rests = restsAfter(spec);
        if (rests !== undefined) {
          const start = Date.parse(sample.now ?? '2026-12-25T18:00:00Z');
          const at = (t: number, second: number) =>
            host.render(id, sample.data, { t, now: start + second * 1000 });
          problems.push(...restless(place, rests, spec.seconds ?? 10, at));
        }
      } catch (cause) {
        problems.push(`${place}: ${messageOf(cause)}`);
      }
    }
  }
  return problems;
}

function auditTheme(host: TestHost, id: string, spec: ThemeSpec, slowMs: number): string[] {
  const problems: string[] = [];
  const place = `theme ${id}`;
  for (const year of [2026, 2027, 2028, 2029, 2030]) {
    for (const { from, to } of spec.dates?.(year) ?? []) {
      if (!isFullDate(from) || !isFullDate(to))
        problems.push(`${place}: ${from} to ${to} are not two full dates`);
      else if (from > to) problems.push(`${place}: ${from} is after ${to}`);
      else if (Number(from.slice(0, 4)) !== year)
        problems.push(`${place}: dates(${year}) starts in another year`);
    }
  }
  const theme = activeTheme(`${host.instance.plugin.id}/${id}`, spec);
  const words = new Canvas(width, height);
  for (const [row, color] of [theme.text, theme.accent, theme.second, theme.soft].entries()) {
    words.text('Tomorrow 7:30 PM', 6, 5 + row * 14, { font: 'md', color });
  }
  const content = words.bitmap;
  const mask = maskOf(content);
  const [now, base] = [new Date('2026-12-25T18:00:00Z'), { place: host.place, format: host.format, theme }];
  const layers = (t: number) => {
    const [behind, front] = [new Canvas(width, height), new Canvas(width, height)];
    spec.background?.(behind, { ...base, t, now });
    spec.decorate?.(front, { ...base, t, now, content: mask });
    return { background: behind.bitmap, decoration: front.bitmap };
  };
  const draw = (t: number) => compose({ content, ...layers(t), strength });
  try {
    const times: number[] = [];
    for (const t of moments) {
      const began = cpuMs();
      const picture = draw(t);
      times.push(cpuMs() - began);
      if (!same(picture, draw(t))) problems.push(`${place}: two drawings of the same moment differ`);
      const { decoration } = layers(t);
      const covered = litPixels(decoration) / (width * height);
      if (covered > 0.35)
        problems.push(`${place}: its decoration covers ${Math.round(covered * 100)}% of the wall`);
      let weak = 0;
      let edges = 0;
      for (let y = 1; y < height - 1; y += 1) {
        for (let x = 1; x < width - 1; x += 1) {
          if (!mask.has(x, y)) continue;
          const main = luminance(picture.pixels, (y * width + x) * 4);
          for (const [across, down] of [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ] as const) {
            if (mask.has(x + across, y + down)) continue;
            const beside = luminance(picture.pixels, ((y + down) * width + x + across) * 4);
            edges += 1;
            if ((main + 0.05) / (beside + 0.05) < 4.5) weak += 1;
          }
        }
      }
      if (weak / Math.max(1, edges) > 0.02) problems.push(`${place}: text is hard to read over it at ${t} s`);
    }
    if (median(times) > slowMs) problems.push(`${place}: takes ${median(times).toFixed(1)} ms to draw`);
    const light = meanLight(layers(3).background);
    if (light > 0.3)
      problems.push(`${place}: its background is too bright (${light.toFixed(2)}, at most 0.30)`);
    const flashes = flashesPerSecond(draw);
    if (flashes > strobeLimit) problems.push(`${place}: flashes ${flashes} times in a second (at most 3)`);
  } catch (cause) {
    problems.push(`${place}: ${messageOf(cause)}`);
  }
  return problems;
}

function auditTransition(id: string, spec: TransitionSpec, slowMs: number): string[] {
  const place = `transition ${id}`;
  const problems: string[] = [];
  if (spec.seconds < 0.2 || spec.seconds > 3)
    problems.push(`${place}: it must take between 0.2 and 3 seconds`);
  const from = new Canvas(width, height);
  const to = new Canvas(width, height);
  from.gradient(0, 0, width, height, ['#ff0000', '#ffaa00']).text('Before', 10, 20, { font: '2xl' });
  to.gradient(0, 0, width, height, ['#0000ff', '#00aaff']).text('After', 60, 30, { font: '2xl' });
  const draw = (part: number) => {
    const canvas = new Canvas(width, height);
    spec.render(canvas, { from: from.bitmap, to: to.bitmap, part, t: part * spec.seconds });
    return canvas.bitmap;
  };
  try {
    const times: number[] = [];
    for (const part of [0, 0.1, 0.3, 0.5, 0.7, 0.9, 1]) {
      const began = cpuMs();
      const picture = draw(part);
      times.push(cpuMs() - began);
      if (!same(picture, draw(part))) problems.push(`${place}: two drawings of the same moment differ`);
    }
    if (median(times) > slowMs) problems.push(`${place}: takes ${median(times).toFixed(1)} ms to draw`);
    if (difference(draw(0), from.bitmap) > 0.1)
      problems.push(`${place}: it does not start with the old picture`);
    if (difference(draw(1), to.bitmap) > 0.02)
      problems.push(`${place}: it does not end with the new picture`);
  } catch (cause) {
    problems.push(`${place}: ${messageOf(cause)}`);
  }
  return problems;
}

function auditActions(host: TestHost): string[] {
  const problems: string[] = [];
  for (const [id, { input, hook }] of host.instance.actions) {
    try {
      z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' });
    } catch (cause) {
      problems.push(`action ${id}: its input cannot become a form: ${messageOf(cause)}`);
    }
    if (hook?.example !== undefined && !input.safeParse(hook.example).success) {
      problems.push(`action ${id}: its hook example does not fit its own input`);
    }
  }
  return problems;
}

export function auditPlugin(plugin: Plugin, { slowMs = 40 }: AuditOptions = {}): string[] {
  const problems: string[] = [];
  try {
    checkPlugin(plugin, plugin.id);
  } catch (cause) {
    return [messageOf(cause)];
  }
  if (!/[.!?]$/.test(plugin.summary)) problems.push('its summary is not a sentence with a full stop');
  for (const host of plugin.network) {
    if (!/^(?:\*|home|(?:\*\.)?[a-z0-9.-]+)$/.test(host))
      problems.push(`network: "${host}" is not a host name`);
  }
  if (plugin.network.length > 0 && plugin.credits.length === 0) {
    problems.push('it reads a service but names no source in "credits"');
  }
  try {
    problems.push(...untitled(z.toJSONSchema(plugin.config, { io: 'input' }) as FormNode, ''));
  } catch (cause) {
    problems.push(`its settings cannot become a form: ${messageOf(cause)}`);
  }
  for (const place of [testPlace, london, { located: false }]) {
    const where = place === testPlace ? '' : place === london ? ' in London' : ' without a location';
    let host: TestHost;
    try {
      host = hostPlugin(plugin, { place });
    } catch (cause) {
      problems.push(`setup${where}: ${messageOf(cause)}`);
      continue;
    }
    problems.push(...auditScreens(host, where, slowMs));
    if (place !== testPlace) continue;
    problems.push(...auditActions(host));
    for (const [id, spec] of host.instance.themes) problems.push(...auditTheme(host, id, spec, slowMs));
    for (const [id, spec] of host.instance.transitions) problems.push(...auditTransition(id, spec, slowMs));
  }
  return [...new Set(problems)];
}
