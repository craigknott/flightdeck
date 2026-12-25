import { definePlugin, field, type ScreenItem, z } from '@flightdeck/sdk';
import { type Crib, draw } from './draw.ts';

const config = z.object({
  token: field.secret('Cradlewise API token', {
    description:
      'It starts with cw_. Nurture Plus members get one by writing to support@cradlewise.com and asking for API access.',
  }),
});

const statusAnswer = z.object({
  status: z.string(),
  since: z.string().nullish(),
  is_in_crib: z.boolean().nullish(),
});

const sessionsAnswer = z.object({
  sessions: z
    .array(
      z.object({
        end_time: z.string().nullish(),
        total_time_asleep_in_seconds: z.number().nullish(),
      }),
    )
    .nullish(),
});

interface Seen {
  readonly state: Crib['state'];
  readonly since: number;
  readonly inCrib: boolean;
  readonly wokeAt: number | undefined;
  readonly at: number;
}

const base = 'https://integrations.cradlewise.com/api/v1';
const minute = 60_000;
const hour = 60 * minute;
const trustFor = 12 * minute;
const believeFor = 16 * hour;
const sessionsEvery = hour;
const shortestSleep = 10 * 60;
const states: Record<string, Crib['state']> = {
  sleeping: 'asleep',
  awake: 'awake',
  crying: 'awake',
  away: 'up',
};
const refusals: Record<number, string> = {
  401: 'Cradlewise did not accept the token. Check it in the settings, or ask Cradlewise for a new one.',
  403: 'Cradlewise says that Nurture Plus is not active for this crib.',
  404: 'Cradlewise has no sleep data for this crib yet.',
  429: 'Cradlewise asked the wall to wait. It tries again in a few minutes.',
};

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

const evening = Date.parse('2026-12-26T02:10:00Z');
const afternoon = Date.parse('2026-12-25T21:30:00Z');
const samples = [
  {
    name: 'Asleep',
    now: '2026-12-26T02:10:00Z',
    data: { state: 'asleep', since: evening - 80 * minute, slept: null },
  },
  {
    name: 'Asleep all night',
    now: '2026-12-26T12:55:00Z',
    data: { state: 'asleep', since: Date.parse('2026-12-26T01:10:00Z'), slept: null },
  },
  {
    name: 'Awake in the crib',
    now: '2026-12-25T21:30:00Z',
    data: { state: 'awake', since: afternoon - 12 * minute, slept: 95 * 60 },
  },
  {
    name: 'Up after a long night',
    now: '2026-12-25T21:30:00Z',
    data: { state: 'up', since: afternoon - 7 * hour - 45 * minute, slept: 11 * 3600 + 45 * 60 },
  },
  {
    name: 'Awake, no sleep known',
    now: '2026-12-25T21:30:00Z',
    data: { state: 'awake', since: afternoon - 20_000, slept: null },
  },
] satisfies readonly { name: string; now: string; data: Crib }[];

export default definePlugin({
  sdk: 1,
  id: 'crib',
  name: 'Crib',
  summary:
    'Whether the baby in a Cradlewise crib is asleep, and for how long. It is minutes behind and never raises an alert, so it is not a baby monitor.',
  icon: 'baby',
  category: 'home',
  network: ['integrations.cradlewise.com'],
  pace: { 'integrations.cradlewise.com': '30s' },
  credits: [{ name: 'Cradlewise API', url: 'https://github.com/Cradlewise-Org/cradlewise-api' }],
  config,
  setup: (wall) => {
    const { token } = wall.config;
    if (token === '')
      wall.needs(
        'Add your Cradlewise API token. Nurture Plus members get one by writing to support@cradlewise.com.',
      );
    const headers = { authorization: `Bearer ${token}` };
    let seen: Seen | undefined;
    let slept: number | null = null;
    let sessionsAt = 0;

    const current = (): Seen | undefined => {
      const now = wall.now().getTime();
      if (seen === undefined || now - seen.at > trustFor || now - seen.since > believeFor) return undefined;
      return seen;
    };

    wall.screen<Crib>('sleep', {
      name: 'Baby sleep',
      summary: 'Asleep or awake, for how long, and the length of the last sleep.',
      seconds: 10,
      samples,
      items: (): readonly ScreenItem<Crib>[] => {
        const known = current();
        if (known === undefined) return [];
        const { state, since } = known;
        return [{ id: 'sleep', data: { state, since, slept: state === 'asleep' ? null : slept } }];
      },
      render: draw,
    });

    const asleep = wall.signal('asleep', { name: 'The baby is asleep', type: 'boolean' });
    const inCrib = wall.signal('in-crib', { name: 'The baby is in the crib', type: 'boolean' });
    const awake = wall.signal('awake-minutes', {
      name: 'Minutes since the baby woke up',
      type: 'number',
      unit: 'min',
    });

    function report(): void {
      const known = current();
      const now = wall.now().getTime();
      asleep.set(known ? known.state === 'asleep' : undefined);
      inCrib.set(known?.inCrib);
      if (known === undefined) awake.set(undefined);
      else
        awake.set(
          known.state === 'asleep'
            ? 0
            : Math.max(0, Math.floor((now - (known.wokeAt ?? known.since)) / minute)),
        );
    }

    async function ask<Schema extends z.ZodType>(path: string, schema: Schema, timeout: `${number}s`) {
      try {
        return await wall.fetch.json(`${base}${path}`, schema, { headers, private: true, timeout });
      } catch (cause) {
        const status = cause instanceof Error && 'status' in cause ? Number(cause.status) : 0;
        throw new Error(
          refusals[status] ?? (cause instanceof Error ? cause.message : 'Cradlewise did not answer.'),
          { cause },
        );
      }
    }

    async function look(): Promise<void> {
      const answer = await ask('/baby/status', statusAnswer, '15s');
      const state = states[answer.status];
      const since = Date.parse(answer.since ?? '');
      const at = wall.now().getTime();
      if (state === undefined || !Number.isFinite(since)) {
        seen = undefined;
        return;
      }
      const before = seen;
      const justWoke = before?.state === 'asleep' && state !== 'asleep';
      const wokeAt = state === 'asleep' ? undefined : justWoke ? since : before?.wokeAt;
      if (state === 'asleep' || justWoke) sessionsAt = 0;
      if (state === 'asleep') slept = null;
      seen = { state, since, inCrib: answer.is_in_crib ?? state !== 'up', wokeAt, at };
    }

    async function lastSleep(): Promise<void> {
      const now = wall.now().getTime();
      if (seen === undefined || seen.state === 'asleep' || now - sessionsAt < sessionsEvery) return;
      const window = `?start_time=${encodeURIComponent(stamp(now - 24 * hour))}&end_time=${encodeURIComponent(stamp(now + hour))}`;
      const { sessions } = await ask(`/sleep/c-chart${window}`, sessionsAnswer, '50s');
      sessionsAt = now;
      const real = (sessions ?? [])
        .filter(({ total_time_asleep_in_seconds: seconds }) => (seconds ?? 0) >= shortestSleep)
        .sort((a, b) => (a.end_time ?? '').localeCompare(b.end_time ?? ''));
      slept = Math.round(real.at(-1)?.total_time_asleep_in_seconds ?? 0) || null;
    }

    wall.job('status', { every: '4m', whileOff: true, timeout: '90s' }, async () => {
      try {
        await look();
        await lastSleep();
      } finally {
        report();
      }
    });
  },
});
