import {
  type Canvas,
  type Color,
  dim,
  header,
  icons,
  measure,
  pickFont,
  type Scene,
  wave,
} from '@flightdeck/sdk';

export type FocusMode = 'focus' | 'short-break' | 'long-break' | 'busy';

export interface FocusView {
  readonly mode: FocusMode;
  readonly label: string;
  readonly state: 'running' | 'paused' | 'done';
  readonly totalMs: number;
  readonly remainingMs: number;
  readonly endsAt: number | null;
  readonly startedAt: number;
  readonly round: number;
  readonly roundsPerCycle: number;
  readonly completedToday: number;
}

export interface FocusFinished {
  readonly mode: FocusMode;
  readonly label: string;
  readonly completedToday: number;
  readonly nextHint: string;
}

const modeAccent: Record<FocusMode, Color> = {
  focus: '#ff5c4d',
  'short-break': '#3ce16e',
  'long-break': '#40d8c0',
  busy: '#ffaa14',
};

const modeTitle: Record<FocusMode, string> = {
  focus: 'DEEP WORK',
  'short-break': 'SHORT BREAK',
  'long-break': 'LONG BREAK',
  busy: 'ON AIR',
};

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function formatClock(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function liveRemaining(data: FocusView, now: Date): number {
  if (data.totalMs === 0) return 0;
  if (data.state === 'done') return 0;
  if (data.state === 'paused' || data.endsAt === null) return Math.max(0, data.remainingMs);
  return Math.max(0, data.endsAt - now.getTime());
}

export function drawTimer(canvas: Canvas, { data, now, t, theme }: Scene<FocusView>): void {
  const accent = data.state === 'paused' ? '#5ac3ff' : modeAccent[data.mode];
  const title = data.state === 'paused' ? 'PAUSED' : modeTitle[data.mode];
  const aside = data.mode === 'busy' ? null : `R${data.round}/${data.roundsPerCycle}`;
  header(canvas, {
    title,
    icon: data.state === 'paused' ? 'pause' : data.mode === 'busy' ? 'alert' : 'clock',
    color: accent,
    aside: aside ? fitAside(aside, title) : null,
  });

  const cx = 21;
  const cy = 37;
  const radius = 16;
  const untimed = data.totalMs === 0;
  const remaining = liveRemaining(data, now);

  if (untimed) {
    const glowAlpha = 0.35 + 0.55 * wave(t, 2.2);
    canvas.ring(cx, cy, radius, dim(accent, 0.4), { width: 2 });
    canvas.ring(cx, cy, radius - 5, accent, { width: 2, alpha: glowAlpha });
    canvas.circle(cx, cy, 3.5, accent);
    const elapsed = Math.max(0, now.getTime() - data.startedAt);
    const hero = data.label.trim() || 'ON AIR';
    const heroFont = pickFont(hero, 80, ['xl', 'lg', 'md', 'thin']);
    canvas.text(hero, 44, 18, { font: heroFont, color: theme.text, max: 82 });
    canvas.text(`LIVE ${formatClock(elapsed)}`, 44, 38, { font: 'sm', color: accent, max: 82 });
  } else {
    const part = data.totalMs > 0 ? Math.max(0, Math.min(1, remaining / data.totalMs)) : 0;
    canvas.ring(cx, cy, radius, dim(theme.dim, 0.38), { width: 3 });
    if (part > 0) canvas.arc(cx, cy, radius, 0, part, accent, { width: 3 });
    const centerText = data.state === 'done' ? '0%' : `${Math.round(part * 100)}%`;
    canvas.text(centerText, cx, cy - 2, { font: 'xs', color: theme.text, align: 'center' });

    const clockText = data.state === 'done' ? '00:00' : formatClock(remaining);
    const clockFont = pickFont(clockText, 82, ['3xl', '2xl', 'xl']);
    const clockY = clockFont === '3xl' ? 14 : clockFont === '2xl' ? 16 : 18;
    canvas.text(clockText, 44, clockY, {
      font: clockFont,
      color: data.state === 'paused' ? theme.soft : theme.text,
      max: 82,
    });

    const subtitle =
      data.state === 'done'
        ? 'Time is up'
        : data.label.trim() || (data.mode === 'focus' ? 'Stay in flow' : 'Take a breather');
    canvas.text(subtitle, 44, 39, { font: 'thin', color: accent, max: 82 });
  }

  const pips = Math.min(8, Math.max(1, data.roundsPerCycle));
  const doneInCycle =
    data.completedToday === 0 ? 0 : data.completedToday % pips === 0 ? pips : data.completedToday % pips;
  for (let index = 0; index < pips; index += 1) {
    const filled = index < doneInCycle;
    canvas.circle(47 + index * 7, 56, 2.2, filled ? modeAccent.focus : dim(theme.dim, 0.45));
  }
  const todayText = `${data.completedToday} DONE`;
  canvas.text(todayText, 126, 54, { font: 'xs', color: theme.soft, align: 'right' });
}

export function drawFinished(canvas: Canvas, { data, theme }: Scene<FocusFinished>): void {
  const accent = modeAccent[data.mode];
  const title = data.mode === 'focus' ? 'FOCUS COMPLETE' : 'BREAK OVER';
  header(canvas, { title, icon: 'check', color: accent, aside: `${data.completedToday} DONE` });
  canvas.draw(icons.check, 57, 15, { scale: 2, tint: accent });
  const headline = data.label.trim() || (data.mode === 'focus' ? 'Nice sprint' : 'Back to work');
  canvas.text(headline, 64, 34, {
    font: pickFont(headline, 122, ['lg', 'md', 'thin']),
    color: theme.text,
    align: 'center',
    max: 122,
  });
  canvas.text(data.nextHint, 64, 50, { font: 'thin', color: theme.soft, align: 'center', max: 122 });
}
