import { z } from 'zod';

export type Widget = 'textarea' | 'color' | 'date' | 'time' | 'picture' | 'coordinates' | 'days';

export interface FieldMeta {
  title: string;
  description?: string;
  placeholder?: string;
  widget?: Widget;
  secret?: true;
  options?: string;
  labels?: Record<string, string>;
  unit?: string;
  advanced?: true;
  showWhen?: Record<string, string | boolean>;
  itemName?: string;
}

type Extra = Omit<FieldMeta, 'title' | 'secret' | 'labels'>;

const describe = <Schema extends z.ZodType>(
  schema: Schema,
  title: string,
  extra: Partial<FieldMeta>,
): Schema => schema.meta({ title, ...extra });

const timePattern = /^(?:(?:[01]\d|2[0-3]):[0-5]\d)?$/;
const datePattern = /^(?:(?:\d{4}-)?(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))?$/;
const colorPattern = /^(?:#[0-9a-fA-F]{6})?$/;

export const field = {
  text: (
    title: string,
    { fallback = '', max = 2000, ...extra }: Extra & { fallback?: string; max?: number } = {},
  ) => describe(z.string().trim().max(max).default(fallback), title, extra),

  secret: (title: string, extra: Extra = {}) =>
    describe(z.string().trim().max(8000).default(''), title, { ...extra, secret: true }),

  toggle: (title: string, { fallback = false, ...extra }: Extra & { fallback?: boolean } = {}) =>
    describe(z.boolean().default(fallback), title, extra),

  number: (
    title: string,
    {
      fallback,
      min,
      max,
      step = 1,
      ...extra
    }: Extra & { fallback: number; min: number; max: number; step?: number },
  ) =>
    describe(
      (step === 1 && Number.isInteger(min) ? z.int() : z.number().multipleOf(step))
        .min(min)
        .max(max)
        .default(fallback),
      title,
      extra,
    ),

  choice: <const Labels extends Record<string, string>>(
    title: string,
    labels: Labels,
    { fallback, ...extra }: Extra & { fallback: Extract<keyof Labels, string> },
  ) => {
    const keys = Object.keys(labels) as [Extract<keyof Labels, string>, ...Extract<keyof Labels, string>[]];
    return describe(z.enum(keys).default(fallback as never), title, { ...extra, labels });
  },

  choices: <const Labels extends Record<string, string>>(
    title: string,
    labels: Labels,
    { fallback = [], ...extra }: Extra & { fallback?: Extract<keyof Labels, string>[] } = {},
  ) => {
    const keys = Object.keys(labels) as [Extract<keyof Labels, string>, ...Extract<keyof Labels, string>[]];
    return describe(z.array(z.enum(keys)).default(fallback as never), title, { ...extra, labels });
  },

  pick: (title: string, options: string, extra: Extra & { fallback?: string } = {}) => {
    const { fallback = '', ...rest } = extra;
    return describe(z.string().max(200).default(fallback), title, { ...rest, options });
  },

  picks: (title: string, options: string, extra: Extra & { fallback?: string[]; max?: number } = {}) => {
    const { fallback = [], max = 50, ...rest } = extra;
    return describe(z.array(z.string().max(200)).max(max).default(fallback), title, { ...rest, options });
  },

  color: (title: string, { fallback = '', ...extra }: Extra & { fallback?: string } = {}) =>
    describe(z.string().regex(colorPattern, 'Use a colour such as #ffaa14.').default(fallback), title, {
      ...extra,
      widget: 'color',
    }),

  time: (title: string, { fallback = '', ...extra }: Extra & { fallback?: string } = {}) =>
    describe(z.string().regex(timePattern, 'Use a time such as 07:30.').default(fallback), title, {
      ...extra,
      widget: 'time',
    }),

  date: (title: string, { fallback = '', ...extra }: Extra & { fallback?: string } = {}) =>
    describe(
      z
        .string()
        .regex(datePattern, 'Use a date such as 2026-12-25, or 12-25 for every year.')
        .default(fallback),
      title,
      {
        ...extra,
        widget: 'date',
      },
    ),

  picture: (title: string, extra: Extra = {}) =>
    describe(z.string().max(200).default(''), title, { ...extra, widget: 'picture' }),

  days: (title: string, { fallback = [], ...extra }: Extra & { fallback?: number[] } = {}) =>
    describe(z.array(z.int().min(1).max(7)).max(7).default(fallback), title, { ...extra, widget: 'days' }),

  coordinates: (title: string, extra: Extra = {}) =>
    describe(
      z
        .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
        .nullable()
        .default(null),
      title,
      { ...extra, widget: 'coordinates' },
    ),

  list: <Item extends z.ZodType>(
    title: string,
    item: Item,
    { fallback = [], max = 50, ...extra }: Extra & { fallback?: z.input<Item>[]; max?: number } = {},
  ) =>
    describe(
      z
        .array(item)
        .max(max)
        .default(fallback as never),
      title,
      extra,
    ),

  group: <Shape extends z.ZodRawShape>(title: string, shape: Shape, extra: Extra = {}) =>
    describe(z.object(shape).prefault({} as never), title, extra),
};
