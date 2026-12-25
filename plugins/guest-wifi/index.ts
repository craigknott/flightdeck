import {
  type Canvas,
  definePlugin,
  field,
  type FontName,
  frameAt,
  headerHeight,
  icons,
  ink,
  measure,
  type Scene,
  type ScreenItem,
  sprite,
  z,
} from '@flightdeck/sdk';
import { byteLength, type Code, encode, mostBytes, wifiText } from './code.ts';

const other = z.object({
  title: field.text('Title', { placeholder: 'Photo album', max: 24 }),
  content: field.text('Link or text', { placeholder: 'https://example.com/album', max: 200 }),
});

const config = z.object({
  name: field.text('Network name', {
    placeholder: 'Lakeview Guest',
    max: 32,
    description: 'The name of your guest network, exactly as phones show it.',
  }),
  password: field.secret('Password', {
    description: 'Leave it empty for a network without a password.',
  }),
  hidden: field.toggle('The network is hidden', { advanced: true }),
  showPassword: field.toggle('Also show the password as text', {
    description: 'For guests whose camera does not read the code. Anyone who sees the wall can then read it.',
  }),
  rotate: field.toggle('Keep the codes in the rotation', {
    description: 'When this is off, a code shows only after you run "Show a code".',
  }),
  codes: field.list('Other codes', other, { itemName: 'Code', max: 6 }),
});

interface Page {
  readonly id: string;
  readonly kind: 'wifi' | 'link' | 'text';
  readonly title: string;
  readonly detail: string;
  readonly hint: string;
  readonly code: Code;
}

const paper = [172, 172, 172] as const;
const moduleSize = 2;
const widestQuiet = 8;
const wifiId = 'wifi';
const lineStep = 11;
const textRows = 4;

const fanRows = ['.CCCCC.', 'C.....C', '..BBB..', '.B...B.', '...A...', '...A...', '.......'];
const [lit, unlit] = ['#ffffff', '#8c8c8c'];
const fans = [1, 2, 3, 3].map((level) =>
  sprite(fanRows, { A: lit, B: level > 1 ? lit : unlit, C: level > 2 ? lit : unlit }),
);

function drawCode(canvas: Canvas, { rows }: Code): number {
  const size = rows.length * moduleSize;
  const quiet = Math.min(widestQuiet, Math.floor((canvas.height - size) / 2));
  const tile = size + quiet * 2;
  const top = Math.floor((canvas.height - tile) / 2);
  canvas.rect(0, top, tile, tile, paper);
  rows.forEach((row, y) =>
    [...row].forEach((mark, x) => {
      if (mark === '#')
        canvas.rect(quiet + x * moduleSize, top + quiet + y * moduleSize, moduleSize, moduleSize, ink.black);
    }),
  );
  return tile;
}

function folded(text: string, width: number, font: FontName): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/(?<=[ _-])/)) {
    if (measure((line + word).trimEnd(), font) <= width) {
      line += word;
      continue;
    }
    if (line.trim() !== '') lines.push(line.trimEnd());
    line = '';
    for (const character of word) {
      if (line !== '' && measure(line + character, font) > width) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  return line.trim() === '' ? lines : [...lines, line.trimEnd()];
}

function draw(canvas: Canvas, { data, t, theme }: Scene<Page>): void {
  const tile = drawCode(canvas, data.code);
  const side = canvas.region(tile + 4, 0, canvas.width - tile - 5, canvas.height);
  const wifi = data.kind === 'wifi';
  const mark = wifi ? frameAt(fans, t, 1.4) : icons[data.kind === 'link' ? 'globe' : 'chat'];
  side.draw(mark, 0, 1, { tint: theme.accent });
  side.text(wifi ? 'WI-FI' : data.kind === 'link' ? 'LINK' : 'TEXT', 10, 1, {
    font: 'sm',
    color: theme.accent,
  });
  side.rect(0, headerHeight - 2, side.width, 1, theme.accent, { alpha: 0.35 });
  const detail = folded(data.detail, side.width, 'thin').slice(0, textRows - 1);
  const room = textRows - Math.max(1, detail.length);
  const font: FontName = folded(data.title, side.width, 'md').length <= room ? 'md' : 'thin';
  const title = folded(data.title, side.width, font);
  const shown = title.length > room ? [...title.slice(0, room - 1), `${title[room - 1]}\u2026`] : title;
  const first = headerHeight + 3;
  shown.forEach((line, row) =>
    side.text(line, 0, first + row * lineStep, { font, color: theme.text, max: side.width }),
  );
  detail.forEach((line, row) =>
    side.text(line, 0, first + (textRows - detail.length + row) * lineStep, {
      font: 'thin',
      color: theme.second,
      max: side.width,
    }),
  );
  if (detail.length === 0)
    side.text(data.hint, 0, first + (textRows - 1) * lineStep + 6, {
      font: 'thin',
      color: theme.soft,
      max: side.width,
    });
}

const sample = (page: Omit<Page, 'code'>, text: string): Page => {
  const code = encode(text);
  if (!code) throw new Error(`The sample "${page.title}" does not fit a code.`);
  return { ...page, code };
};

const samples = [
  {
    name: 'Guest network',
    data: sample(
      { id: wifiId, kind: 'wifi', title: 'Lakeview Guest', detail: '', hint: 'Scan to join' },
      wifiText({ name: 'Lakeview Guest', password: 'sunny-day-42', hidden: false }),
    ),
  },
  {
    name: 'Longest name with the password',
    data: sample(
      {
        id: wifiId,
        kind: 'wifi',
        title: 'Lakeview-Guests-5G',
        detail: 'Maple:Street;77',
        hint: 'Scan to join',
      },
      wifiText({ name: 'Lakeview-Guests-5G', password: 'Maple:Street;77', hidden: false }),
    ),
  },
  {
    name: 'Open network',
    data: sample(
      { id: wifiId, kind: 'wifi', title: 'Cafe', detail: '', hint: 'Scan to join' },
      wifiText({ name: 'Cafe', password: '', hidden: false }),
    ),
  },
  {
    name: 'A link',
    data: sample(
      { id: 'code-0', kind: 'link', title: 'Holiday photo album', detail: '', hint: 'example.com' },
      'https://example.com/album/winter-2026',
    ),
  },
  {
    name: 'A short text',
    data: sample(
      { id: 'code-1', kind: 'text', title: 'Door code', detail: '', hint: 'Scan to read' },
      'Ring twice',
    ),
  },
] as const;

const isLink = (content: string) => /^https?:\/\//i.test(content);

const hostOf = (link: string) => (URL.canParse(link) ? new URL(link).hostname.replace(/^www\./, '') : link);

const over = (text: string) => byteLength(text) - mostBytes;

const characters = (count: number) => `${count} character${count === 1 ? '' : 's'}`;

export default definePlugin({
  sdk: 1,
  id: 'guest-wifi',
  name: 'Guest Wi-Fi',
  summary: 'A code that guests scan with their phone camera to join your guest network or open a link.',
  icon: 'wifi',
  category: 'home',
  config,
  setup: (wall) => {
    const { name, password, hidden, showPassword, rotate, codes } = wall.config;
    const others = codes.filter(({ content }) => content !== '');
    const network = wifiText({ name, password, hidden });
    const tooLong = others.find(({ content }) => over(content) > 0);

    if (name === '' && others.length === 0) wall.needs('Enter the name of your guest network.');
    else if (name !== '' && over(network) > 0)
      wall.needs(
        `The network name and password are ${characters(over(network))} too long for a code that phones can scan from the wall. Use a shorter password for the guest network.`,
      );
    else if (tooLong)
      wall.needs(
        `The code "${tooLong.title || tooLong.content.slice(0, 20)}" is ${characters(over(tooLong.content))} too long. A code on the wall holds ${mostBytes} characters. Use a shorter link.`,
      );

    const wifiCode = name === '' ? undefined : encode(network);
    const wifiPage: Page | undefined = wifiCode && {
      id: wifiId,
      kind: 'wifi',
      title: name,
      detail: showPassword ? password : '',
      hint: 'Scan to join',
      code: wifiCode,
    };
    const otherPages = others.flatMap(({ title, content }, index): Page[] => {
      const code = encode(content);
      if (!code) return [];
      const link = isLink(content);
      return [
        {
          id: `code-${index}`,
          kind: link ? 'link' : 'text',
          title: title || (link ? hostOf(content) : 'Scan me'),
          detail: '',
          hint: link ? hostOf(content) : 'Scan to read',
          code,
        },
      ];
    });
    const pageOf = (page: Page): ScreenItem<Page> => ({ id: page.id, data: page });

    const wifi = wall.screen<Page>('wifi', {
      name: 'Guest Wi-Fi code',
      summary: 'The code to join the guest network, with its name.',
      seconds: 20,
      background: 'none',
      samples: samples.slice(0, 3),
      items: () => (rotate && wifiPage ? [pageOf(wifiPage)] : []),
      render: draw,
    });

    const code = wall.screen<Page>('code', {
      name: 'Code for a link or text',
      summary: 'One page for each of your other codes.',
      seconds: 20,
      background: 'none',
      samples: samples.slice(3),
      items: () => (rotate ? otherPages.map(pageOf) : []),
      render: draw,
    });

    wall.options('codes', (query) =>
      [
        ...(wifiPage ? [{ value: wifiId, label: 'Guest Wi-Fi', detail: wifiPage.title }] : []),
        ...otherPages.map(({ title, hint }) => ({ value: title, label: title, detail: hint })),
      ].filter(({ label }) => label.toLowerCase().includes(query.trim().toLowerCase())),
    );

    wall.action('show', {
      name: 'Show a code',
      summary: 'Puts a code on the wall at once and keeps it there for a few minutes.',
      input: z.object({
        code: field.pick('Which code', 'codes', {
          fallback: wifiId,
          description: 'The title of one of your other codes. Leave it as it is for the guest Wi-Fi.',
        }),
        minutes: field.number('Keep it up for', { fallback: 2, min: 1, max: 15, unit: 'min' }),
      }),
      hook: {
        guide:
          'For "Hey Siri, guest Wi-Fi": in the Shortcuts app, make a shortcut with the action Get Contents of URL. Use the address and key shown here, the method POST, and the request body JSON. Add "minutes" as a number when two minutes are not enough.',
        example: { minutes: 2 },
      },
      run: ({ code: wanted, minutes }) => {
        const named = wanted.trim().toLowerCase();
        const page =
          named === wifiId || named === ''
            ? wifiPage
            : otherPages.find(({ title }) => title.toLowerCase() === named);
        if (!page && (named === wifiId || named === ''))
          throw new Error('The guest network is not set up. Enter its name in the settings.');
        if (!page) {
          const known = otherPages.map(({ title }) => `"${title}"`).join(', ');
          throw new Error(
            `There is no code named "${wanted}". ${known === '' ? 'Add it under Other codes.' : `Your codes are ${known}.`}`,
          );
        }
        (page.kind === 'wifi' ? wifi : code).alert(page, {
          id: page.id,
          seconds: minutes * 60,
          cooldown: '5s',
        });
        return { showing: page.kind === 'wifi' ? 'Guest Wi-Fi' : page.title, minutes };
      },
    });
  },
});
