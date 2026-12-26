import {
  type Canvas,
  definePlugin,
  dim,
  field,
  header,
  measure,
  pickFont,
  readable,
  type Scene,
  wrap,
  z,
} from '@flightdeck/sdk';

const config = z.object({
  defaultMinutes: field.number('Default duration', { fallback: 60, min: 1, max: 1440, unit: 'min' }),
  interrupt: field.toggle('Interrupt the wall when a new message arrives', { fallback: true }),
});

const messageRecord = z.object({
  id: z.string(),
  text: z.string(),
  from: z.string(),
  color: z.string(),
  at: z.number(),
  expiresAt: z.number(),
  urgent: z.boolean(),
});

const storeSchema = z.array(messageRecord);

type Message = z.output<typeof messageRecord>;

const maxActive = 10;

function fitAside(value: string, title: string): string | null {
  const room = 126 - (11 + measure(title, 'sm') + 6);
  return room > 0 && measure(value, 'sm') <= room ? value : null;
}

function drawMessage(canvas: Canvas, { data, format, now, theme }: Scene<Message>): void {
  const accent = data.urgent ? '#ff4a3c' : data.color ? readable(data.color) : theme.accent;
  const title = data.from ? data.from.toUpperCase() : 'MESSAGE';
  header(canvas, {
    title,
    icon: data.urgent ? 'alert' : 'chat',
    color: accent,
    aside: fitAside(format.ago(data.at, now), title),
  });
  const fontName = pickFont(data.text, 122, ['lg', 'md', 'thin', 'sm']);
  const lines = wrap(data.text, 122, fontName, fontName === 'sm' ? 4 : 3);
  const step = fontName === 'lg' ? 14 : fontName === 'sm' ? 9 : 11;
  const blockHeight = lines.length * step;
  const startY = Math.max(13, Math.round(12 + (46 - blockHeight) / 2));
  lines.forEach((line, index) => {
    canvas.text(line, 64, startY + index * step, {
      font: fontName,
      color: theme.text,
      align: 'center',
      max: 122,
    });
  });

  const total = Math.max(1, data.expiresAt - data.at);
  const left = Math.max(0, Math.min(1, (data.expiresAt - now.getTime()) / total));
  canvas.rect(2, 61, 124, 2, dim(theme.dim, 0.45));
  if (left > 0) canvas.rect(2, 61, Math.max(2, Math.round(124 * left)), 2, accent);
}

const sampleMoment = '2026-12-25T18:10:00Z';
const ms = (iso: string) => Date.parse(iso);

export default definePlugin({
  sdk: 1,
  id: 'messages',
  name: 'Messages',
  summary: 'Pinned notes and quick announcements sent from phones or scripts.',
  icon: 'chat',
  category: 'home',
  config,
  setup: (wall) => {
    const { defaultMinutes, interrupt } = wall.config;
    const hasMessage = wall.signal('has-message', { name: 'Has an active message', type: 'boolean' });
    const countSignal = wall.signal('count', { name: 'Active message count', type: 'number' });

    const readActive = (): Message[] => {
      const now = wall.now().getTime();
      const stored = wall.storage.get('items', storeSchema) ?? [];
      return stored.filter((item) => item.expiresAt > now);
    };

    const publish = (active: readonly Message[]) => {
      hasMessage.set(active.length > 0);
      countSignal.set(active.length);
    };

    const boardScreen = wall.screen<Message>('board', {
      name: 'Messages',
      summary: 'Active pinned messages on the wall.',
      seconds: 12,
      samples: [
        {
          name: 'Dinner ready',
          now: sampleMoment,
          data: {
            id: 'm1',
            text: 'Dinner is ready',
            from: 'Alex',
            color: '#4ea8ff',
            at: ms('2026-12-25T18:08:00Z'),
            expiresAt: ms('2026-12-25T19:08:00Z'),
            urgent: false,
          },
        },
        {
          name: 'Urgent long note',
          now: sampleMoment,
          data: {
            id: 'm2',
            text: 'Remember to bring the spare keys and lock the side gate before heading out tonight.',
            from: 'Home',
            color: '#ff4a3c',
            at: ms('2026-12-25T18:05:00Z'),
            expiresAt: ms('2026-12-25T18:35:00Z'),
            urgent: true,
          },
        },
      ],
      items: () => readActive().map((item) => ({ id: item.id, data: item })),
      render: drawMessage,
    });

    wall.action('say', {
      name: 'Show a message',
      input: z.object({
        text: field.text('Message', { placeholder: 'Dinner is ready', max: 200 }),
        from: field.text('From', { placeholder: 'Alex', max: 24 }),
        minutes: field.number('Keep for', { fallback: defaultMinutes, min: 1, max: 1440, unit: 'min' }),
        color: field.color('Colour', { fallback: '#4ea8ff' }),
        urgent: field.toggle('Urgent (lights up the wall)', { fallback: false }),
      }),
      hook: {
        guide: 'Pin a short message on the wall from a phone shortcut or script.',
        example: { text: 'Dinner is ready', from: 'Alex' },
      },
      run: ({ text, from, minutes, color, urgent }) => {
        const clean = text.trim();
        if (clean === '') throw new Error('Write a message first.');
        const now = wall.now().getTime();
        const expiresAt = now + minutes * 60_000;
        const id = `msg-${now}-${clean
          .slice(0, 8)
          .toLowerCase()
          .replaceAll(/[^a-z0-9]/g, '')}`;
        const entry: Message = { id, text: clean, from: from.trim(), color, at: now, expiresAt, urgent };
        const next = [entry, ...readActive()].slice(0, maxActive);
        wall.storage.set('items', next);
        publish(next);
        if (interrupt || urgent) {
          boardScreen.alert(entry, {
            id,
            seconds: urgent ? 20 : 12,
            cooldown: '1s',
            priority: urgent ? 'urgent' : 'normal',
          });
        }
        return { id, expiresAt };
      },
    });

    wall.action('clear', {
      name: 'Clear messages',
      input: z.object({
        id: field.text('Message id (leave empty to clear all)', { max: 80 }),
      }),
      hook: {
        guide: 'Clear one message by id or omit id to clear all active messages.',
        example: {},
      },
      run: ({ id }) => {
        const active = readActive();
        const needle = id.trim();
        const next = needle === '' ? [] : active.filter((item) => item.id !== needle);
        const cleared = active.length - next.length;
        wall.storage.set('items', next);
        publish(next);
        return { cleared };
      },
    });

    wall.job('prune', { every: '1m', whileOff: true }, () => {
      const active = readActive();
      publish(active);
    });
  },
});
