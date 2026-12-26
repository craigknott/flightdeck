import { type Canvas, dim, header, pickFont, type Scene } from '@flightdeck/sdk';
import { placeAt } from './draw.ts';
import type { Day, Scope } from './model.ts';

const [centerX, centerY, radius] = [32, 32, 29];
const turn = Math.PI * 2;

export function drawScope(canvas: Canvas, { data, t, now, theme }: Scene<Scope>): void {
  canvas.ring(centerX, centerY, 10, dim(theme.dim, 0.5));
  canvas.ring(centerX, centerY, 20, dim(theme.dim, 0.5));
  canvas.ring(centerX, centerY, radius, dim(theme.accent, 0.65));
  canvas.line(centerX - radius, centerY, centerX + radius, centerY, dim(theme.dim, 0.35));
  canvas.line(centerX, centerY - radius, centerX, centerY + radius, dim(theme.dim, 0.35));

  const sweep = ((t * 0.45) % 1) * turn;
  const sweepX = centerX + Math.sin(sweep) * (radius - 1);
  const sweepY = centerY - Math.cos(sweep) * (radius - 1);
  canvas.line(centerX, centerY, sweepX, sweepY, dim(theme.accent, 0.55));
  canvas.circle(centerX, centerY, 1.4, theme.second);

  const reach = Math.max(1, data.reachKm);
  for (const airport of data.airports.slice(0, 4)) {
    const px = centerX + (airport.offset.east / reach) * (radius - 2);
    const py = centerY - (airport.offset.north / reach) * (radius - 2);
    if (Math.hypot(px - centerX, py - centerY) > radius - 2) continue;
    canvas.rect(Math.round(px) - 1, Math.round(py) - 1, 2, 2, dim(theme.soft, 0.6));
  }

  for (const blip of data.blips.slice(0, 24)) {
    const pos = placeAt(blip, now);
    const px = centerX + (pos.east / reach) * (radius - 2);
    const py = centerY - (pos.north / reach) * (radius - 2);
    if (Math.hypot(px - centerX, py - centerY) > radius - 1) continue;
    canvas.dot(px, py, blip.marked ? '#ffaa14' : theme.text, { alpha: blip.marked ? 1 : 0.9 });
  }

  canvas.text('RADAR', 66, 2, { font: 'sm', color: theme.accent });
  canvas.text(data.reach, 126, 2, { font: 'xs', color: theme.soft, align: 'right' });
  const count = String(data.blips.length);
  canvas.text(count, 66, 13, { font: pickFont(count, 58, ['2xl', 'xl']), color: theme.text });
  canvas.text('IN RANGE', 66, 31, { font: 'xs', color: theme.soft });
  if (data.nearest) {
    canvas.text(data.nearest.title, 66, 43, { font: 'md', color: theme.second, max: 60 });
    canvas.text(data.nearest.kind, 66, 54, { font: 'xs', color: theme.soft, max: 60 });
  } else {
    canvas.text('Clear sky', 66, 47, { font: 'thin', color: theme.soft, max: 60 });
  }
}

export function drawDay(canvas: Canvas, { data, format, theme }: Scene<Day>): void {
  header(canvas, { title: 'SKY TODAY', icon: 'plane', color: theme.accent, aside: String(data.count) });

  const peak = Math.max(1, ...data.hours);
  for (let hour = 0; hour < 24; hour += 1) {
    const value = data.hours[hour] ?? 0;
    const height = value > 0 ? Math.max(2, Math.round((value / peak) * 18)) : 1;
    const color = hour === data.hour ? theme.second : value > 0 ? theme.accent : dim(theme.dim, 0.45);
    canvas.rect(2 + hour * 2, 34 - height, 1, height, color);
  }
  canvas.text('0H', 2, 36, { font: 'xs', color: theme.dim });
  canvas.text('12H', 26, 36, { font: 'xs', color: theme.dim, align: 'center' });
  canvas.text('23H', 50, 36, { font: 'xs', color: theme.dim, align: 'right' });

  const stat = (label: string, value: string, row: number, color = theme.text) => {
    const y = 14 + row * 12;
    canvas.text(label, 54, y + 1, { font: 'xs', color: theme.dim });
    canvas.text(value, 126, y, { font: 'sm', color, align: 'right', max: 50 });
  };
  stat('HIGH', data.highest ? format.altitude(Math.round(data.highest.value / 100) * 100) : 'NONE', 0);
  stat('FAST', data.fastest ? format.speed(data.fastest.value) : 'NONE', 1);
  stat('FAR', data.farthest ? format.distance(data.farthest.value) : 'NONE', 2);
  stat('RARE', data.rare ?? 'NONE', 3, data.rare ? theme.second : theme.dim);

  const note = data.highest?.who ?? data.fastest?.who ?? data.farthest?.who ?? '';
  if (note) {
    canvas.text(`TOP ${note}`, 2, 51, { font: 'xs', color: theme.soft, max: 49 });
  }
}
