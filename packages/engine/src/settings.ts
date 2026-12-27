import { isCalendarDate } from '@flightdeck/sdk';
import { z } from 'zod';

export const pluginId = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'Use small letters, digits and dashes.');
export const thingKey = z
  .string()
  .regex(/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/, 'Use the form plugin/name.');

const timeOfDay = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Use a time such as 07:30.');
const calendarDate = z
  .string()
  .max(10)
  .refine(isCalendarDate, 'Use a date such as 2026-12-25, or 12-25 for every year.');

export const condition = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('signal'),
    signal: thingKey,
    test: z.enum(['is', 'is-not', 'above', 'below']),
    value: z.union([z.boolean(), z.number(), z.string().max(200)]),
  }),
  z.object({ type: z.literal('time'), from: timeOfDay, to: timeOfDay }),
  z.object({ type: z.literal('days'), days: z.array(z.int().min(1).max(7)).min(1).max(7) }),
  z.object({ type: z.literal('dates'), from: calendarDate, to: calendarDate }),
  z.object({ type: z.literal('sun'), is: z.enum(['up', 'down']) }),
]);

export const themeChoice = z.union([z.enum(['auto', 'none']), thingKey]);

export const effect = z.discriminatedUnion('type', [
  z.object({ type: z.literal('power'), on: z.boolean() }),
  z.object({ type: z.literal('brightness'), percent: z.int().min(0).max(100) }),
  z.object({ type: z.literal('theme'), theme: themeChoice }),
  z.object({ type: z.literal('show'), screen: thingKey, seconds: z.int().min(3).max(3600).default(20) }),
  z.object({
    type: z.literal('action'),
    action: thingKey,
    input: z.record(z.string(), z.json()).default({}),
  }),
]);

export const playlistEntry = z.object({
  id: z.string().min(1).max(60),
  screen: thingKey,
  on: z.boolean().default(true),
  seconds: z.int().min(3).max(3600).nullable().default(null),
  most: z.int().min(1).max(50).nullable().default(null),
  when: z.array(condition).max(10).default([]),
});

export const automation = z.object({
  id: z.string().min(1).max(60),
  name: z.string().trim().min(1).max(80),
  on: z.boolean().default(true),
  match: z.enum(['all', 'any']).default('all'),
  when: z.array(condition).max(10).default([]),
  then: z.array(effect).min(1).max(10),
});

function knownTimezone(value: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: value }));
  } catch {
    return false;
  }
}

const systemTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const placeSettings = z.object({
  name: z.string().trim().max(60).default('Home'),
  latitude: z.number().min(-90).max(90).nullable().default(null),
  longitude: z.number().min(-180).max(180).nullable().default(null),
  timezone: z
    .string()
    .refine(knownTimezone, 'Use a time zone such as America/Chicago.')
    .default(systemTimezone),
  units: z.enum(['imperial', 'metric']).default('imperial'),
  hour12: z.boolean().default(true),
  locale: z
    .string()
    .regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
    .default('en-US'),
});

export const locationSource = z
  .string()
  .regex(/^(?:auto|manual|[0-9a-f]{6})$/, 'Choose automatic, manual, or a wall.');

export const displaySettings = z.object({
  on: z.boolean().default(true),
  brightness: z.int().min(0).max(100).default(70),
  theme: themeChoice.default('auto'),
  themeStrength: z.number().min(0).max(1).default(0.55),
  transition: z.union([z.enum(['auto', 'none']), thingKey]).default('auto'),
  clock: z.boolean().default(true),
  seconds: z.int().min(3).max(300).default(10),
  frameRate: z.int().min(4).max(20).default(12),
});

export const settings = z.object({
  version: z.literal(1).default(1),
  place: placeSettings.prefault({}),
  locationSource: locationSource.default('auto'),
  display: displaySettings.prefault({}),
  panel: z
    .object({ width: z.int().min(16).max(256).default(128), height: z.int().min(8).max(64).default(64) })
    .prefault({}),
  plugins: z
    .record(
      pluginId,
      z.object({ on: z.boolean().default(false), config: z.record(z.string(), z.unknown()).default({}) }),
    )
    .default({}),
  playlist: z.array(playlistEntry).max(200).default([]),
  automations: z.array(automation).max(100).default([]),
});

export type Settings = z.output<typeof settings>;
export type Condition = z.output<typeof condition>;
export type Effect = z.output<typeof effect>;
export type PlaylistEntry = z.output<typeof playlistEntry>;
export type Automation = z.output<typeof automation>;
export type DisplaySettings = z.output<typeof displaySettings>;
export type PlaceSettings = z.output<typeof placeSettings>;
