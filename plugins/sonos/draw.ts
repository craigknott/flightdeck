import {
  type Bitmap,
  type Canvas,
  dim,
  during,
  ease,
  icons,
  measure,
  mix,
  noise,
  type Scene,
} from '@flightdeck/sdk';

export interface Track {
  readonly rooms: readonly string[];
  readonly state: 'playing' | 'paused';
  readonly kind: 'track' | 'radio' | 'line-in';
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly duration: number;
  readonly position: number;
  readonly at: number;
  readonly art: Bitmap | null;
}

export const artSize = 44;

const [artLeft, artTop] = [2, 2];
const [textLeft, textRight] = [50, 126];
const textRoom = textRight - textLeft;
const middle = (artSize - 1) / 2;

const pad = (value: number) => String(value).padStart(2, '0');

export function clockOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const [hours, minutes] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60];
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(whole % 60)}` : `${minutes}:${pad(whole % 60)}`;
}

export function elapsedOf({ state, position, duration, at }: Track, now: Date): number {
  const moved = state === 'playing' ? Math.max(0, (now.getTime() - at) / 1000) : 0;
  return duration > 0 ? Math.min(duration, position + moved) : position + moved;
}

export function roomsLine(rooms: readonly string[], room: number): string {
  const all = rooms.join(' + ').toUpperCase();
  const [first = ''] = rooms;
  if (rooms.length < 2 || measure(all, 'sm') <= room) return all;
  return `${first.toUpperCase()} +${rooms.length - 1}`;
}

function record(canvas: Canvas, { theme, t }: Scene<Track>, turning: boolean): void {
  canvas.circle(middle, middle, 21, '#1c1f27');
  for (const radius of [11, 14, 17, 20]) canvas.ring(middle, middle, radius, '#343946');
  const turn = turning ? (t * 0.08) % 1 : 0.1;
  for (const side of [0, 0.5]) {
    const from = (turn + side) % 1;
    for (let radius = 10; radius <= 20; radius += 1) {
      canvas.arc(middle, middle, radius, from, from + 0.06, '#aab4c8', { alpha: 0.28 });
    }
  }
  canvas.circle(middle, middle, 7, dim(theme.accent, 0.85));
  canvas.circle(middle, middle, 1.5, 'black');
}

function cover(canvas: Canvas, scene: Scene<Track>, alpha: number): void {
  const { data } = scene;
  const frame = canvas.region(artLeft, artTop, artSize, artSize);
  if (data.art) frame.draw(data.art, 0, 0, { alpha });
  else record(frame, scene, data.state === 'playing');
  if (!data.art && alpha < 1) frame.shade(alpha);
}

function equalizer(canvas: Canvas, { t, theme, data }: Scene<Track>): void {
  if (data.state === 'paused') {
    canvas.draw(icons.pause, 5, 51, { tint: theme.soft });
    return;
  }
  for (let bar = 0; bar < 5; bar += 1) {
    const height = 2 + Math.round(7 * noise(t * 2.4 + bar * 3.7, bar * 1.3));
    const color = mix(theme.accent, theme.second, bar / 6);
    canvas.rect(2 + bar * 3, 59 - height, 2, height, color);
  }
}

function progress(canvas: Canvas, { data, now, theme, t }: Scene<Track>): void {
  const playing = data.state === 'playing';
  const lit = playing ? theme.accent : theme.dim;
  if (data.duration <= 0) {
    const label = data.kind === 'radio' ? 'RADIO' : 'LINE-IN';
    const width = canvas.text(label, 20, 52, { font: 'xs', color: lit });
    const [left, room] = [24 + width, textRight - 24 - width];
    canvas.rect(left, 54, room, 1, dim(theme.accent, 0.3));
    if (!playing) return;
    const place = ease.inOut(Math.abs(((t / 7) % 2) - 1)) * (room - 8);
    canvas.rect(left + Math.round(place), 54, 8, 1, theme.accent);
    return;
  }
  const elapsed = elapsedOf(data, now);
  const start = 20 + canvas.text(clockOf(elapsed), 20, 52, { font: 'xs', color: theme.soft }) + 4;
  const whole = canvas.text(clockOf(data.duration), textRight, 52, {
    font: 'xs',
    color: theme.dim,
    align: 'right',
  });
  const room = textRight - whole - 4 - start;
  canvas.rect(start, 54, room, 1, dim(theme.accent, 0.3));
  canvas.rect(start, 53, Math.max(1, Math.round(room * (elapsed / data.duration))), 3, lit);
}

export function draw(canvas: Canvas, scene: Scene<Track>): void {
  const { data, t, theme } = scene;
  const playing = data.state === 'playing';
  const enter = ease.out(during(t, 0, 0.6));
  const shift = Math.round((1 - enter) * 6);
  cover(canvas, scene, enter * (playing ? 1 : 0.45));
  const large = measure(data.title, 'lg') <= textRoom;
  canvas.marquee(data.title, textLeft + shift, large ? 4 : 6, textRoom - shift, t, {
    font: large ? 'lg' : 'md',
    color: playing ? theme.text : theme.soft,
    alpha: enter,
  });
  canvas.text(data.artist || data.album, textLeft + shift, 22, {
    font: 'thin',
    color: playing ? theme.second : theme.soft,
    max: textRoom - shift,
    alpha: enter,
  });
  canvas.text(roomsLine(data.rooms, textRoom), textLeft, 40, {
    font: 'sm',
    color: playing ? theme.accent : theme.dim,
    max: textRoom,
  });
  equalizer(canvas, scene);
  progress(canvas, scene);
}
