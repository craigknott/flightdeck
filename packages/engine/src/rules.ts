import { type Format, insideDates, isSunUp, type LocalTime, type SignalValue } from '@flightdeck/sdk';
import type { Automation, Condition, DisplaySettings, Effect } from './settings.ts';

export interface RuleContext {
  readonly now: Date;
  readonly format: Format;
  readonly signal: (key: string) => SignalValue | undefined;
}

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

function insideTime(local: LocalTime, from: string, to: string): boolean {
  const minute = local.hour * 60 + local.minute;
  const [start, end] = [minutesOf(from), minutesOf(to)];
  if (start === end) return true;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function holds(condition: Condition, { now, format, signal }: RuleContext): boolean {
  switch (condition.type) {
    case 'time':
      return insideTime(format.local(now), condition.from, condition.to);
    case 'days':
      return condition.days.includes(format.local(now).weekday);
    case 'dates':
      return insideDates(format.local(now).date, condition.from, condition.to);
    case 'sun': {
      const { located, latitude, longitude } = format.place;
      return located && isSunUp(now, latitude, longitude) === (condition.is === 'up');
    }
    case 'signal': {
      const value = signal(condition.signal);
      if (value === undefined) return false;
      if (condition.test === 'is') return value === condition.value;
      if (condition.test === 'is-not') return value !== condition.value;
      if (typeof value !== 'number' || typeof condition.value !== 'number') return false;
      return condition.test === 'above' ? value > condition.value : value < condition.value;
    }
  }
}

export const allHold = (conditions: readonly Condition[], context: RuleContext): boolean =>
  conditions.every((condition) => holds(condition, context));

export interface DisplayState {
  readonly on: boolean;
  readonly brightness: number;
  readonly theme: string;
  readonly by: Readonly<Partial<Record<'on' | 'brightness' | 'theme', string>>>;
}

export type OneTimeEffect = Extract<Effect, { type: 'show' | 'action' }>;

export interface RuleOutcome {
  readonly display: DisplayState;
  readonly active: ReadonlySet<string>;
  readonly fired: readonly { readonly automation: Automation; readonly effect: OneTimeEffect }[];
}

export function applyRules(
  automations: readonly Automation[],
  base: DisplaySettings,
  context: RuleContext,
  before: ReadonlySet<string> | undefined,
): RuleOutcome {
  let { on, brightness, theme }: { on: boolean; brightness: number; theme: string } = base;
  const by: Partial<Record<'on' | 'brightness' | 'theme', string>> = {};
  const active = new Set<string>();
  const fired: { automation: Automation; effect: OneTimeEffect }[] = [];
  for (const rule of automations) {
    if (!rule.on || rule.when.length === 0) continue;
    const met =
      rule.match === 'all'
        ? allHold(rule.when, context)
        : rule.when.some((condition) => holds(condition, context));
    if (!met) continue;
    active.add(rule.id);
    for (const effect of rule.then) {
      if (effect.type === 'power') {
        on = base.on && effect.on;
        by.on = rule.name;
      } else if (effect.type === 'brightness') {
        brightness = effect.percent;
        by.brightness = rule.name;
      } else if (effect.type === 'theme') {
        theme = effect.theme;
        by.theme = rule.name;
      } else if (before && !before.has(rule.id)) {
        fired.push({ automation: rule, effect });
      }
    }
  }
  return { display: { on, brightness, theme, by }, active, fired };
}
