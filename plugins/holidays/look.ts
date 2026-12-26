import type { Canvas, Palette } from '@flightdeck/sdk';
import type { Front, Stage } from './effects.ts';

export interface Moment {
  readonly index: number;
  readonly year: number;
  readonly evening: boolean;
}

export const showcase = -1;

export interface Look {
  readonly palette: Pick<Palette, 'accent' | 'second'>;
  hero(canvas: Canvas, x: number, y: number, scale: number, stage: Stage, moment: Moment): void;
  background?(canvas: Canvas, stage: Stage, moment: Moment): void;
  decorate?(canvas: Canvas, stage: Front, moment: Moment): void;
}
