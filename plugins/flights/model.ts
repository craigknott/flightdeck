import type { Bitmap } from '@flightdeck/sdk';
import type { Offset, Spot } from './geo.ts';

export interface Stop extends Spot {
  readonly code: string;
  readonly city: string;
}

export interface Leg {
  readonly from: Stop;
  readonly to: Stop;
}

export type Note = 'emergency' | 'highlight' | 'military' | 'large' | 'low';

export type Shape = 'jet' | 'light' | 'helicopter';

export interface Sighting extends Spot {
  readonly hex: string;
  readonly callsign: string | null;
  readonly registration: string | null;
  readonly type: string | null;
  readonly described: string | null;
  readonly category: string | null;
  readonly at: number;
  readonly altitude: number | null;
  readonly knots: number;
  readonly track: number | null;
  readonly climb: number;
  readonly squawk: string | null;
  readonly military: boolean;
}

export interface Motion {
  readonly offset: Offset;
  readonly at: number;
  readonly track: number | null;
  readonly kmh: number;
}

export interface Journey {
  readonly from: string;
  readonly to: string;
  readonly cities: string;
  readonly progress: number;
}

export interface Flight extends Motion {
  readonly id: string;
  readonly title: string;
  readonly caption: string;
  readonly kind: string;
  readonly shape: Shape;
  readonly color: string | null;
  readonly logo: Bitmap | null;
  readonly journey: Journey | null;
  readonly altitude: number | null;
  readonly climb: number;
  readonly note: Note | null;
  readonly news: boolean;
}

export interface Blip extends Motion {
  readonly marked: boolean;
}

export interface Mark {
  readonly code: string;
  readonly offset: Offset;
}

export interface Scope {
  readonly reachKm: number;
  readonly reach: string;
  readonly blips: readonly Blip[];
  readonly airports: readonly Mark[];
  readonly nearest: { readonly title: string; readonly kind: string } | null;
}

export interface Best {
  readonly value: number;
  readonly who: string;
}

export interface Day {
  readonly count: number;
  readonly hours: readonly number[];
  readonly hour: number;
  readonly highest: Best | null;
  readonly fastest: Best | null;
  readonly farthest: Best | null;
  readonly rare: string | null;
}
