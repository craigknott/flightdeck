import ICAL from 'ical.js';

export interface Scope {
  readonly from: string;
  readonly to: string;
  readonly zone: string;
}

export interface Occurrence {
  readonly id: string;
  readonly title: string;
  readonly place: string;
  readonly personal: boolean;
  readonly allDay: boolean;
  readonly start: number;
  readonly end: number;
  readonly day: string;
  readonly lastDay: string;
}

export interface Reading {
  readonly events: readonly Occurrence[];
  readonly found: number;
  readonly read: number;
  readonly skipped: number;
}

export interface ReadOptions {
  readonly skip?: readonly string[];
  readonly onRule?: (uid: string) => void;
}

type Component = InstanceType<typeof ICAL.Component>;
type Event = InstanceType<typeof ICAL.Event>;
type Time = InstanceType<typeof ICAL.Time>;

interface Bounds {
  readonly scope: Scope;
  readonly startMs: number;
  readonly endMs: number;
  readonly early: string;
  readonly late: string;
}

const margin = 2;
const mostSteps = 25_000;
const dayMs = 86_400_000;
const parameters = '(?:;(?:[^":\\n]|"[^"\\n]*")*)?';
const dateOf = (name: string) => new RegExp(`^${name}(${parameters}):(\\d{8})`, 'm');
const patterns = {
  start: dateOf('DTSTART'),
  end: dateOf('DTEND'),
  moved: dateOf('RECURRENCE-ID'),
  length: /^DURATION[^:\n]*:[+-]?P(?:(\d+)W)?(?:(\d+)D)?/m,
  repeats: /^(?:RRULE|RDATE)[;:]/m,
  extra: /^RDATE[;:]/m,
  rule: /^RRULE[;:].*$/gm,
  until: /UNTIL=(\d{8})/,
};

const plain = (date: string) => Temporal.PlainDate.from(date);
const shift = (date: string, days: number) => plain(date).add({ days }).toString();
const compact = (date: string) => date.replaceAll('-', '');
const dashed = (digits: string) => `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
const pad = (value: number, length = 2) => String(value).padStart(length, '0');
const dateText = ({ year, month, day }: Time) => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
const midnight = (date: string, zone: string) => plain(date).toZonedDateTime(zone).epochMilliseconds;
const localDate = (ms: number, zone: string) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).toPlainDate().toString();

function* blocksOf(text: string, name: string): Generator<string> {
  const [open, close] = [`BEGIN:${name}`, `\nEND:${name}`];
  let at = text.indexOf(open);
  while (at !== -1) {
    const end = text.indexOf(close, at);
    if (end === -1) return;
    if (at === 0 || text[at - 1] === '\n')
      yield text.slice(at, end + close.length).replace(/\r?\n[ \t]/g, '');
    at = text.indexOf(open, end);
  }
}

function overlaps(block: string, early: string, late: string): boolean {
  const start = patterns.start.exec(block)?.[2];
  if (start === undefined) return true;
  const length = patterns.length.exec(block);
  const days = length ? Number(length[1] ?? 0) * 7 + Number(length[2] ?? 0) + 1 : 0;
  const end = patterns.end.exec(block)?.[2] ?? compact(shift(dashed(start), days));
  return start <= late && end >= early;
}

function hasEnded(block: string, early: string): boolean {
  if (patterns.extra.test(block)) return false;
  const rules = block.match(patterns.rule) ?? [];
  return rules.length > 0 && rules.every((rule) => (patterns.until.exec(rule)?.[1] ?? '99999999') < early);
}

function matters(block: string, early: string, late: string): boolean {
  try {
    return mayMatter(block, early, late);
  } catch {
    return true;
  }
}

function mayMatter(block: string, early: string, late: string): boolean {
  const moved = patterns.moved.exec(block);
  if (moved) {
    const [, how = '', original = ''] = moved;
    const here = original >= early && original <= late;
    return here || /RANGE=THISANDFUTURE/i.test(how) || overlaps(block, early, late);
  }
  if (!patterns.repeats.test(block)) return overlaps(block, early, late);
  const start = patterns.start.exec(block)?.[2];
  return (start === undefined || start <= late) && !hasEnded(block, early);
}

const known = new Map<string, boolean>();

function isZone(name: string): boolean {
  const cached = known.get(name);
  if (cached !== undefined) return cached;
  let valid = true;
  try {
    Temporal.ZonedDateTime.from({ year: 2026, month: 1, day: 1, timeZone: name });
  } catch {
    valid = false;
  }
  known.set(name, valid);
  return valid;
}

function instantOf(time: Time, zoneName: string | undefined, home: string): number {
  const { year, month, day, hour, minute, second } = time;
  if (time.zone === ICAL.Timezone.utcTimezone) return Date.UTC(year, month - 1, day, hour, minute, second);
  const described = time.zone !== ICAL.Timezone.localTimezone;
  if (zoneName !== undefined && !isZone(zoneName) && described) return time.toUnixTime() * 1000;
  const zone = zoneName !== undefined && isZone(zoneName) ? zoneName : home;
  return new Temporal.PlainDateTime(year, month, day, hour, minute, second).toZonedDateTime(zone)
    .epochMilliseconds;
}

const zoneOf = (item: Event, name: string): string | undefined => {
  const value: unknown = item.component.getFirstProperty(name)?.getFirstParameter('tzid');
  return typeof value === 'string' ? value : undefined;
};

const textOf = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

function placeOf(item: Event): string {
  const [line = ''] = (typeof item.location === 'string' ? item.location : '').split(/\r?\n/);
  const [first = ''] = line.split(',');
  return /^https?:/i.test(line.trim()) ? '' : textOf(first);
}

const isCancelled = (item: Event) =>
  textOf(item.component.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED';

const isPersonal = (item: Event) =>
  ['PRIVATE', 'CONFIDENTIAL'].includes(textOf(item.component.getFirstPropertyValue('class')).toUpperCase());

function lengthOf(item: Event, home: string): number {
  const [start, end] = [item.startDate, item.endDate];
  if (start.isDate)
    return Math.max(1, plain(dateText(start)).until(plain(dateText(end)), { largestUnit: 'days' }).days);
  const from = zoneOf(item, 'dtstart');
  return Math.max(0, instantOf(end, zoneOf(item, 'dtend') ?? from, home) - instantOf(start, from, home));
}

function shape(item: Event, start: Time, uid: string, { scope, startMs, endMs }: Bounds): Occurrence[] {
  if (isCancelled(item)) return [];
  const { zone } = scope;
  const length = lengthOf(item, zone);
  const common = { title: textOf(item.summary), place: placeOf(item), personal: isPersonal(item) };
  if (start.isDate) {
    const day = dateText(start);
    const lastDay = shift(day, length - 1);
    if (lastDay < scope.from || day > scope.to) return [];
    const [from, until] = [midnight(day, zone), midnight(shift(lastDay, 1), zone)];
    return [{ ...common, id: `${uid}/${day}`, allDay: true, start: from, end: until, day, lastDay }];
  }
  const from = instantOf(start, zoneOf(item, 'dtstart'), zone);
  const until = from + length;
  if (Math.max(until, from + 1) <= startMs || from >= endMs) return [];
  const lastDay = localDate(Math.max(from, until - 1), zone);
  return [
    {
      ...common,
      id: `${uid}/${from}`,
      allDay: false,
      start: from,
      end: until,
      day: localDate(from, zone),
      lastDay,
    },
  ];
}

function usable(component: Component): Event | undefined {
  try {
    const event = new ICAL.Event(component, { exceptions: [] });
    return event.startDate && event.recurrenceId ? event : undefined;
  } catch {
    return undefined;
  }
}

function repeated(event: Event, uid: string, bounds: Bounds): Occurrence[] {
  const reach = Math.ceil(lengthOf(event, bounds.scope.zone) / (event.startDate.isDate ? 1 : dayMs)) + margin;
  const first = event.rangeExceptions.length > 0 ? '' : shift(bounds.scope.from, -reach);
  const last = shift(bounds.scope.to, margin);
  const shown = (date: Time): Occurrence[] => {
    const { item, startDate } = event.getOccurrenceDetails(date);
    const replaced = item !== event && item.recurrenceId.compare(date) === 0;
    return replaced ? [] : shape(item, startDate, uid, bounds);
  };
  const found = event.component.hasProperty('rrule') ? [] : shown(event.startDate);
  const steps = event.iterator();
  for (let step = 0; ; step += 1) {
    if (step >= mostSteps) throw new Error('This event repeats too often.');
    const next = steps.next();
    if (!next || dateText(next) > last) return found;
    if (dateText(next) >= first) found.push(...shown(next));
  }
}

function occurrencesOf(components: readonly Component[], uid: string, bounds: Bounds, announce: () => void) {
  const changes = components.filter((component) => component.hasProperty('recurrence-id'));
  const main = components.find((component) => !component.hasProperty('recurrence-id'));
  const overrides = changes.flatMap((component) => usable(component) ?? []);
  const broken = changes.length - overrides.length;
  const alone = overrides.flatMap((item) => shape(item, item.startDate, uid, bounds));
  if (!main) return { events: alone, broken };
  const event = new ICAL.Event(main, { exceptions: overrides });
  if (isCancelled(event)) return { events: [], broken };
  if (!event.isRecurring())
    return { events: [...shape(event, event.startDate, uid, bounds), ...alone], broken };
  announce();
  return { events: [...repeated(event, uid, bounds), ...alone], broken };
}

function parseAll(blocks: Iterable<string>): { parsed: unknown[]; broken: number } {
  const parsed: unknown[] = [];
  let broken = 0;
  for (const block of blocks) {
    try {
      parsed.push(ICAL.parse(block));
    } catch {
      broken += 1;
    }
  }
  return { parsed, broken };
}

export function readCalendar(text: string, scope: Scope, { skip = [], onRule }: ReadOptions = {}): Reading {
  ICAL.design.strict = false;
  if (!text.includes('BEGIN:VCALENDAR'))
    throw new Error(
      text.trimStart().startsWith('<')
        ? 'the link leads to a web page'
        : 'the link does not lead to a calendar',
    );
  const [early, late] = [compact(shift(scope.from, -margin)), compact(shift(scope.to, margin))];
  const bounds: Bounds = {
    scope,
    startMs: midnight(scope.from, scope.zone),
    endMs: midnight(shift(scope.to, 1), scope.zone),
    early,
    late,
  };
  let found = 0;
  const wanted: string[] = [];
  for (const block of blocksOf(text, 'VEVENT')) {
    found += 1;
    if (matters(block, early, late)) wanted.push(block);
  }
  const zones = parseAll(blocksOf(text, 'VTIMEZONE')).parsed;
  const { parsed, broken } = parseAll(wanted);
  const root = new ICAL.Component(['vcalendar', [], [...zones, ...parsed]]);
  const groups = new Map<string, Component[]>();
  root.getAllSubcomponents('vevent').forEach((component, index) => {
    const uid = textOf(component.getFirstPropertyValue('uid')) || `event-${index}`;
    groups.set(uid, [...(groups.get(uid) ?? []), component]);
  });
  const events: Occurrence[] = [];
  let skipped = broken;
  for (const [uid, components] of groups) {
    if (skip.includes(uid)) {
      skipped += 1;
      continue;
    }
    try {
      const group = occurrencesOf(components, uid, bounds, () => onRule?.(uid));
      events.push(...group.events);
      skipped += group.broken;
    } catch {
      skipped += 1;
    }
  }
  const unique = [...new Map(events.map((occurrence) => [occurrence.id, occurrence])).values()];
  unique.sort((one, two) => one.start - two.start || Number(two.allDay) - Number(one.allDay));
  return { events: unique, found, read: wanted.length, skipped };
}
