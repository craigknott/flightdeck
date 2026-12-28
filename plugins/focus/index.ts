import { definePlugin, field, z } from '@flightdeck/sdk';
import { drawFinished, drawTimer, type FocusFinished, type FocusMode, type FocusView } from './draw.ts';

const modeLabels = {
  focus: 'Focus sprint',
  'short-break': 'Short break',
  'long-break': 'Long break',
  busy: 'On air / busy',
} as const;

const modeSchema = z.enum(['focus', 'short-break', 'long-break', 'busy']);

const config = z.object({
  focusMinutes: field.number('Focus length', { fallback: 25, min: 1, max: 180, unit: 'min' }),
  shortBreakMinutes: field.number('Short break', { fallback: 5, min: 1, max: 60, unit: 'min' }),
  longBreakMinutes: field.number('Long break', { fallback: 15, min: 1, max: 90, unit: 'min' }),
  roundsBeforeLong: field.number('Rounds before long break', { fallback: 4, min: 2, max: 8 }),
  autoAdvance: field.toggle('Start break automatically when focus ends', { fallback: false }),
  announceDone: field.toggle('Interrupt the wall when a timer finishes', { fallback: true }),
});

const storedSession = z.object({
  id: z.string(),
  mode: modeSchema,
  label: z.string(),
  state: z.enum(['running', 'paused', 'done']),
  totalMs: z.number().min(0),
  remainingMs: z.number().min(0),
  endsAt: z.number().nullable(),
  startedAt: z.number(),
  doneAt: z.number().nullable(),
  round: z.number().int().min(1),
  counted: z.boolean(),
});

const storedDaily = z.object({
  date: z.string(),
  completed: z.number().int().min(0),
});

type StoredSession = z.output<typeof storedSession>;
type StoredDaily = z.output<typeof storedDaily>;

const minute = 60_000;
const doneLingerMs = 5 * minute;

const sampleNow = '2026-12-25T18:10:00Z';
const ms = (iso: string) => Date.parse(iso);

export default definePlugin({
  sdk: 1,
  id: 'focus',
  name: 'Focus Timer',
  summary:
    'Pomodoro countdown, deep work sessions, and an on-air desk sign controlled from the dashboard or hooks.',
  icon: 'clock',
  category: 'time',
  config,
  setup: (wall) => {
    const { focusMinutes, shortBreakMinutes, longBreakMinutes, roundsBeforeLong, autoAdvance, announceDone } =
      wall.config;

    const activeSignal = wall.signal('active', { name: 'Focus timer is active', type: 'boolean' });
    const phaseSignal = wall.signal('phase', {
      name: 'Current focus phase',
      type: 'text',
      choices: ['idle', 'focus', 'break', 'busy', 'paused'],
    });
    const minutesLeft = wall.signal('minutes-left', {
      name: 'Minutes left in session',
      type: 'number',
      unit: 'min',
    });
    const sessionsToday = wall.signal('sessions-today', {
      name: 'Focus sessions completed today',
      type: 'number',
    });

    const todayKey = () => wall.format.local(wall.now()).date;

    const readDaily = (): StoredDaily => {
      const today = todayKey();
      const stored = wall.storage.get('daily', storedDaily);
      return stored && stored.date === today ? stored : { date: today, completed: 0 };
    };

    const readSession = (): StoredSession | undefined => wall.storage.get('session', storedSession);

    const defaultMinutes = (mode: FocusMode): number => {
      switch (mode) {
        case 'focus':
          return focusMinutes;
        case 'short-break':
          return shortBreakMinutes;
        case 'long-break':
          return longBreakMinutes;
        case 'busy':
          return 0;
      }
    };

    const remainingOf = (session: StoredSession, now: number): number => {
      if (session.totalMs === 0) return 0;
      if (session.state === 'done') return 0;
      if (session.state === 'paused' || session.endsAt === null) return Math.max(0, session.remainingMs);
      return Math.max(0, session.endsAt - now);
    };

    const viewOf = (session: StoredSession, daily: StoredDaily, now: number): FocusView => ({
      mode: session.mode,
      label: session.label,
      state:
        session.totalMs > 0 && session.state === 'running' && remainingOf(session, now) === 0
          ? 'done'
          : session.state,
      totalMs: session.totalMs,
      remainingMs: remainingOf(session, now),
      endsAt: session.endsAt,
      startedAt: session.startedAt,
      round: session.round,
      roundsPerCycle: roundsBeforeLong,
      completedToday: daily.completed,
    });

    const isVisible = (session: StoredSession, now: number): boolean => {
      if (session.state === 'done') {
        return now - (session.doneAt ?? session.endsAt ?? now) < doneLingerMs;
      }
      if (session.totalMs > 0 && session.state === 'running' && session.endsAt !== null) {
        return now - session.endsAt < doneLingerMs;
      }
      return true;
    };

    const syncSignals = (session: StoredSession | undefined, daily: StoredDaily, now: number) => {
      sessionsToday.set(daily.completed);
      if (!session || !isVisible(session, now) || session.state === 'done') {
        activeSignal.set(false);
        phaseSignal.set('idle');
        minutesLeft.set(0);
        return;
      }
      const left = remainingOf(session, now);
      if (session.totalMs > 0 && session.state === 'running' && left === 0) {
        activeSignal.set(false);
        phaseSignal.set('idle');
        minutesLeft.set(0);
        return;
      }
      activeSignal.set(session.state === 'running');
      phaseSignal.set(
        session.state === 'paused'
          ? 'paused'
          : session.mode === 'short-break' || session.mode === 'long-break'
            ? 'break'
            : session.mode,
      );
      minutesLeft.set(session.totalMs === 0 ? undefined : Math.ceil(left / minute));
    };

    const startSession = (
      mode: FocusMode,
      minutesOverride: number | undefined,
      label: string,
      round: number,
    ) => {
      const now = wall.now().getTime();
      const minutes = minutesOverride ?? defaultMinutes(mode);
      const totalMs = minutes * minute;
      const next: StoredSession = {
        id: `focus-${now}-${mode}`,
        mode,
        label: label.trim(),
        state: 'running',
        totalMs,
        remainingMs: totalMs,
        endsAt: totalMs > 0 ? now + totalMs : null,
        startedAt: now,
        doneAt: null,
        round,
        counted: false,
      };
      wall.storage.set('session', next);
      const daily = readDaily();
      syncSignals(next, daily, now);
      return next;
    };

    wall.screen<FocusView>('timer', {
      name: 'Focus timer',
      summary: 'Active countdown ring, remaining time, and completed rounds.',
      seconds: 15,
      samples: [
        {
          name: 'Deep work sprint',
          now: sampleNow,
          data: {
            mode: 'focus',
            label: 'Ship plugins',
            state: 'running',
            totalMs: 25 * minute,
            remainingMs: 18 * minute + 42_000,
            endsAt: ms(sampleNow) + 18 * minute + 42_000,
            startedAt: ms(sampleNow) - 6 * minute,
            round: 2,
            roundsPerCycle: 4,
            completedToday: 3,
          },
        },
        {
          name: 'Short break',
          now: sampleNow,
          data: {
            mode: 'short-break',
            label: 'Stretch and coffee',
            state: 'running',
            totalMs: 5 * minute,
            remainingMs: 3 * minute + 15_000,
            endsAt: ms(sampleNow) + 3 * minute + 15_000,
            startedAt: ms(sampleNow) - 2 * minute,
            round: 2,
            roundsPerCycle: 4,
            completedToday: 4,
          },
        },
        {
          name: 'On air sign',
          now: sampleNow,
          data: {
            mode: 'busy',
            label: 'Recording demo',
            state: 'running',
            totalMs: 0,
            remainingMs: 0,
            endsAt: null,
            startedAt: ms('2026-12-25T17:42:00Z'),
            round: 1,
            roundsPerCycle: 4,
            completedToday: 2,
          },
        },
      ],
      items: () => {
        const session = readSession();
        const now = wall.now().getTime();
        if (!session || !isVisible(session, now)) return [];
        return [{ id: session.id, data: viewOf(session, readDaily(), now) }];
      },
      render: drawTimer,
    });

    const finishedScreen = wall.screen<FocusFinished>('finished', {
      name: 'Timer finished',
      still: true,
      summary: 'Alert shown when a focus sprint or break ends.',
      samples: [
        {
          name: 'Focus complete',
          now: sampleNow,
          data: {
            mode: 'focus',
            label: 'Ship plugins',
            completedToday: 4,
            nextHint: 'Time for a 15m long break',
          },
        },
        {
          name: 'Break over',
          now: sampleNow,
          data: {
            mode: 'short-break',
            label: 'Short break',
            completedToday: 2,
            nextHint: 'Ready for round 3',
          },
        },
      ],
      items: () => [],
      render: drawFinished,
    });

    const settle = (allowAutoAdvance = true) => {
      const now = wall.now().getTime();
      let daily = readDaily();
      const session = readSession();
      if (!session) {
        syncSignals(undefined, daily, now);
        return;
      }
      if (
        session.state === 'running' &&
        session.totalMs > 0 &&
        session.endsAt !== null &&
        now >= session.endsAt
      ) {
        const endDate = wall.format.local(session.endsAt).date;
        const today = todayKey();
        if (session.mode === 'focus' && !session.counted && endDate === today) {
          daily = { date: today, completed: daily.completed + 1 };
          wall.storage.set('daily', daily);
        }

        const expiredRecently = now - session.endsAt < doneLingerMs;
        if (!expiredRecently) {
          wall.storage.delete('session');
          syncSignals(undefined, daily, now);
          return;
        }

        const nextBreak: FocusMode = session.round >= roundsBeforeLong ? 'long-break' : 'short-break';
        const nextBreakMin = nextBreak === 'long-break' ? longBreakMinutes : shortBreakMinutes;
        const nextHint =
          session.mode === 'focus'
            ? `Time for a ${nextBreakMin}m ${nextBreak === 'long-break' ? 'long ' : ''}break`
            : `Ready for round ${session.round >= roundsBeforeLong ? 1 : session.round + 1}`;
        if (announceDone) {
          finishedScreen.alert(
            {
              mode: session.mode,
              label: session.label,
              completedToday: daily.completed,
              nextHint,
            },
            { id: `focus-done-${session.id}`, seconds: 15, cooldown: '10s' },
          );
        }
        if (allowAutoAdvance && autoAdvance && session.mode === 'focus') {
          startSession(nextBreak, undefined, '', session.round);
          return;
        }
        const doneSession: StoredSession = {
          ...session,
          state: 'done',
          remainingMs: 0,
          doneAt: session.endsAt,
          counted: true,
        };
        wall.storage.set('session', doneSession);
        syncSignals(doneSession, daily, now);
        return;
      }
      if (session.state === 'done' && !isVisible(session, now)) {
        wall.storage.delete('session');
        syncSignals(undefined, daily, now);
        return;
      }
      syncSignals(session, daily, now);
    };

    wall.action('start', {
      name: 'Start session',
      summary: 'Start a focus sprint, break, or on-air desk sign.',
      input: z
        .object({
          mode: field.choice('Mode', modeLabels, { fallback: 'focus' }),
          minutes: z.int().min(0).max(240).optional().meta({
            title: 'Minutes (optional)',
            description:
              'Leave empty to use your default length. Use 0 only with On air for an open-ended sign.',
          }),
          label: field.text('Label', { placeholder: 'Deep work', max: 40 }),
        })
        .superRefine((value, ctx) => {
          if (value.mode !== 'busy' && value.minutes === 0) {
            ctx.addIssue({
              code: 'custom',
              path: ['minutes'],
              message: 'Use at least 1 minute for focus and break timers. Only On air mode can be untimed.',
            });
          }
        }),
      hook: {
        guide: 'Start a focus countdown or On Air sign from Raycast, a Stream Deck, or a shortcut.',
        example: { mode: 'focus', label: 'Deep work' },
      },
      run: ({ mode, minutes, label }) => {
        if (mode !== 'busy' && minutes === 0) {
          throw new Error(
            'Use at least 1 minute for focus and break timers. Only On air mode can be untimed.',
          );
        }
        settle(false);
        const previous = readSession();
        const round =
          mode === 'focus' && previous && (previous.mode === 'short-break' || previous.mode === 'long-break')
            ? previous.round >= roundsBeforeLong
              ? 1
              : previous.round + 1
            : (previous?.round ?? 1);
        const session = startSession(mode, minutes, label, round);
        return { id: session.id, mode: session.mode, endsAt: session.endsAt, round: session.round };
      },
    });

    wall.action('pause', {
      name: 'Pause or resume',
      input: z.object({
        state: field.choice(
          'Action',
          { toggle: 'Toggle pause', pause: 'Pause', resume: 'Resume' },
          { fallback: 'toggle' },
        ),
      }),
      hook: {
        guide: 'Pause or resume the active timer.',
        example: { state: 'toggle' },
      },
      run: ({ state }) => {
        const before = readSession();
        const now = wall.now().getTime();
        const justFinished =
          before !== undefined &&
          before.state === 'running' &&
          before.totalMs > 0 &&
          before.endsAt !== null &&
          now >= before.endsAt;
        settle(true);
        if (justFinished) throw new Error('This timer has already finished.');
        const session = readSession();
        if (!session || session.state === 'done') throw new Error('There is no active timer to pause.');
        if (session.totalMs === 0)
          throw new Error('An untimed On Air sign cannot be paused. Stop it instead.');
        if (session.state === 'running' && remainingOf(session, now) === 0) {
          throw new Error('This timer has already finished.');
        }
        const wantPause = state === 'pause' || (state === 'toggle' && session.state === 'running');
        if (wantPause && session.state === 'paused') {
          return { state: session.state, remainingMs: remainingOf(session, now) };
        }
        if (!wantPause && session.state === 'running') {
          return { state: session.state, remainingMs: remainingOf(session, now) };
        }
        const next: StoredSession = wantPause
          ? { ...session, state: 'paused', remainingMs: remainingOf(session, now), endsAt: null }
          : { ...session, state: 'running', endsAt: now + Math.max(1000, session.remainingMs) };
        wall.storage.set('session', next);
        syncSignals(next, readDaily(), now);
        return { state: next.state, remainingMs: remainingOf(next, now) };
      },
    });

    wall.action('next', {
      name: 'Next phase',
      summary: 'Advance from focus to break, or from break to the next focus round.',
      input: z.object({}),
      hook: {
        guide: 'Advance to the next Pomodoro phase.',
        example: {},
      },
      run: () => {
        settle(false);
        const current = readSession();
        if (!current || current.mode === 'busy') {
          const started = startSession('focus', undefined, '', 1);
          return { mode: started.mode, round: started.round };
        }
        if (current.mode === 'focus') {
          const breakMode: FocusMode = current.round >= roundsBeforeLong ? 'long-break' : 'short-break';
          const started = startSession(breakMode, undefined, '', current.round);
          return { mode: started.mode, round: started.round };
        }
        const nextRound = current.round >= roundsBeforeLong ? 1 : current.round + 1;
        const started = startSession('focus', undefined, '', nextRound);
        return { mode: started.mode, round: started.round };
      },
    });

    wall.action('stop', {
      name: 'Stop timer',
      input: z.object({}),
      hook: {
        guide: 'Clear the active focus timer or On Air sign.',
        example: {},
      },
      run: () => {
        const had = readSession() !== undefined;
        settle(false);
        wall.storage.delete('session');
        syncSignals(undefined, readDaily(), wall.now().getTime());
        return { stopped: had };
      },
    });

    wall.job('tick', { every: '15s', whileOff: true }, () => settle(true));
  },
});
