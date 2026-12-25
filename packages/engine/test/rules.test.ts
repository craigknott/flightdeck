import { createFormat, type SignalValue } from '@flightdeck/sdk';
import { describe, expect, it } from 'vitest';
import { applyRules, holds } from '../src/rules.ts';
import { type Automation, automation, type Condition, displaySettings } from '../src/settings.ts';
import { testPlace } from '../src/testing.ts';

const format = createFormat(testPlace);
const base = displaySettings.parse({});

const at = (now: string, signals: Record<string, SignalValue> = {}) => ({
  now: new Date(now),
  format,
  signal: (key: string) => signals[key],
});

const rule = (input: Record<string, unknown>): Automation =>
  automation.parse({ id: 'rule', name: 'Rule', ...input });

const noon = '2026-12-25T18:00:00Z';
const night = '2026-12-26T05:30:00Z';

describe('conditions', () => {
  const cases: [string, Condition, string, Record<string, SignalValue>, boolean][] = [
    ['time inside', { type: 'time', from: '11:00', to: '13:00' }, noon, {}, true],
    ['time ends before its end', { type: 'time', from: '11:00', to: '12:00' }, noon, {}, false],
    ['time over midnight', { type: 'time', from: '22:00', to: '06:00' }, night, {}, true],
    ['time over midnight, at noon', { type: 'time', from: '22:00', to: '06:00' }, noon, {}, false],
    ['same start and end is all day', { type: 'time', from: '08:00', to: '08:00' }, noon, {}, true],
    ['a Friday', { type: 'days', days: [5] }, noon, {}, true],
    ['not a Monday', { type: 'days', days: [1] }, noon, {}, false],
    ['dates over new year', { type: 'dates', from: '12-20', to: '01-05' }, noon, {}, true],
    ['one full date', { type: 'dates', from: '2027-12-25', to: '2027-12-25' }, noon, {}, false],
    ['sun up', { type: 'sun', is: 'up' }, noon, {}, true],
    ['sun down', { type: 'sun', is: 'down' }, night, {}, true],
    [
      'signal is',
      { type: 'signal', signal: 'tv/on', test: 'is', value: true },
      noon,
      { 'tv/on': true },
      true,
    ],
    ['signal above', { type: 'signal', signal: 'a/b', test: 'above', value: 3 }, noon, { 'a/b': 4 }, true],
    [
      'signal not above',
      { type: 'signal', signal: 'a/b', test: 'above', value: 3 },
      noon,
      { 'a/b': 3 },
      false,
    ],
    ['unknown is-not', { type: 'signal', signal: 'a/b', test: 'is-not', value: true }, noon, {}, false],
  ];
  it.each(cases)('%s', (_name, condition, now, signals, expected) => {
    expect(holds(condition, at(now, signals))).toBe(expected);
  });

  it('needs a location before it knows about the sun', () => {
    const nowhere = createFormat({ ...testPlace, located: false });
    const context = { ...at(noon), format: nowhere };
    expect(holds({ type: 'sun', is: 'up' }, context)).toBe(false);
    expect(holds({ type: 'sun', is: 'down' }, context)).toBe(false);
  });
});

describe('automations', () => {
  const dimAtNight = rule({
    id: 'dim',
    name: 'Dim at night',
    when: [{ type: 'time', from: '22:00', to: '06:00' }],
    then: [{ type: 'brightness', percent: 10 }],
  });

  it('changes the display only while its conditions hold, and says why', () => {
    expect(applyRules([dimAtNight], base, at(noon), new Set()).display.brightness).toBe(70);
    const { display } = applyRules([dimAtNight], base, at(night), new Set());
    expect(display.brightness).toBe(10);
    expect(display.by).toEqual({ brightness: 'Dim at night' });
  });

  it('never turns on a wall that the owner turned off', () => {
    const wake = rule({ when: [{ type: 'days', days: [5] }], then: [{ type: 'power', on: true }] });
    expect(applyRules([wake], { ...base, on: false }, at(noon), new Set()).display.on).toBe(false);
  });

  it('lets a later automation win', () => {
    const sleep = rule({
      id: 'a',
      when: [{ type: 'days', days: [5] }],
      then: [{ type: 'power', on: false }],
    });
    const party = rule({ id: 'b', when: [{ type: 'days', days: [5] }], then: [{ type: 'power', on: true }] });
    expect(applyRules([sleep, party], base, at(noon), new Set()).display.on).toBe(true);
    expect(applyRules([party, sleep], base, at(noon), new Set()).display.on).toBe(false);
  });

  it('runs a one-time effect once, when the conditions start to hold', () => {
    const cheer = rule({
      when: [{ type: 'signal', signal: 'nba/won', test: 'is', value: true }],
      then: [{ type: 'show', screen: 'nba/score', seconds: 20 }],
    });
    const before = applyRules([cheer], base, at(noon), new Set());
    expect(before.fired).toHaveLength(0);
    const start = applyRules([cheer], base, at(noon, { 'nba/won': true }), before.active);
    expect(start.fired).toHaveLength(1);
    const after = applyRules([cheer], base, at(noon, { 'nba/won': true }), start.active);
    expect(after.fired).toHaveLength(0);
  });

  it('does not run one-time effects that already held when Flightdeck started', () => {
    const cheer = rule({
      when: [{ type: 'days', days: [5] }],
      then: [{ type: 'show', screen: 'nba/score', seconds: 20 }],
    });
    expect(applyRules([cheer], base, at(noon), undefined).fired).toHaveLength(0);
  });

  it('ignores an automation that is off or has no conditions', () => {
    const off = { ...dimAtNight, on: false };
    const empty = rule({ when: [], then: [{ type: 'brightness', percent: 1 }] });
    expect(applyRules([off, empty], base, at(night), new Set()).display.brightness).toBe(70);
  });
});
