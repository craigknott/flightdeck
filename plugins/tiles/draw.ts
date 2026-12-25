import {
  type Canvas,
  type Color,
  during,
  ease,
  font,
  type FontName,
  header,
  type IconName,
  ink,
  marqueeSeconds,
  measure,
  pickFont,
  readable,
  type Scene,
  spark,
  wrap,
} from '@flightdeck/sdk';

export type Layout = 'number' | 'chart' | 'goal' | 'text';

export interface Tone {
  readonly from: number;
  readonly color: string;
}

export interface View {
  readonly title: string;
  readonly icon: IconName;
  readonly layout: Layout;
  readonly color: string;
  readonly tones: readonly Tone[];
  readonly label: string;
  readonly unit: string;
  readonly digits: number;
  readonly goal: number;
  readonly value?: number;
  readonly text?: string;
  readonly history: readonly number[];
  readonly at: number;
  readonly pushed: boolean;
}

const agedAfter = 10 * 60_000;
const leading = '$€£¥';

const toneOf = ({ tones, value }: View): Color | undefined => {
  if (value === undefined) return undefined;
  const match = tones.filter(({ from, color }) => color !== '' && value >= from).at(-1);
  return match ? readable(match.color) : undefined;
};

const figureOf = ({ unit, digits }: View, value: number, scene: Scene<View>) => {
  const number = scene.format.number(value, digits);
  const first = leading.includes(unit) && unit !== '';
  return { number: first ? `${unit}${number}` : number, suffix: first ? '' : unit };
};

interface Figure {
  readonly number: string;
  readonly suffix: string;
}

const suffixFont = (size: FontName): FontName => (font(size).capHeight >= 19 ? 'md' : 'thin');

const widthOf = ({ number, suffix }: Figure, size: FontName) =>
  measure(number, size) + (suffix === '' ? 0 : 3 + measure(suffix, suffixFont(size)));

function drawFigure(
  canvas: Canvas,
  figure: Figure,
  place: { readonly x: number; readonly y: number; readonly size: FontName; readonly center: boolean },
  colors: { readonly number: Color; readonly suffix: Color },
): number {
  const { x, y, size, center } = place;
  const whole = widthOf(figure, size);
  const left = center ? Math.round(x - whole / 2) : x;
  const wide = canvas.text(figure.number, left, y, { font: size, color: colors.number });
  if (figure.suffix !== '') {
    const small = suffixFont(size);
    canvas.text(figure.suffix, left + wide + 3, y + font(size).capHeight - font(small).capHeight, {
      font: small,
      color: colors.suffix,
    });
  }
  return whole;
}

const fitting = (figure: Figure, room: number, sizes: readonly FontName[]): FontName =>
  sizes.find((size) => widthOf(figure, size) <= room) ?? sizes.at(-1) ?? 'md';

interface Look {
  readonly main: Color;
  readonly strong: Color;
}

function bigNumber(canvas: Canvas, scene: Scene<View>, value: number, look: Look): void {
  const { data, theme } = scene;
  const figure = figureOf(data, value, scene);
  const size = fitting(figure, 122, ['4xl', '3xl', '2xl', 'xl', 'lg']);
  const labelled = data.label !== '';
  const room = labelled ? 37 : 51;
  const top = 12 + Math.round((room - font(size).capHeight) / 2);
  drawFigure(
    canvas,
    figure,
    { x: 64, y: top, size, center: true },
    { number: look.strong, suffix: theme.soft },
  );
  if (labelled)
    canvas.text(data.label, 64, 52, { font: 'thin', color: theme.soft, align: 'center', max: 124 });
}

function numberWithChart(canvas: Canvas, scene: Scene<View>, value: number, look: Look): void {
  const { data, theme, t } = scene;
  const figure = figureOf(data, value, scene);
  const size = fitting(figure, 124, ['2xl', 'xl', 'lg', 'md']);
  const wide = drawFigure(
    canvas,
    figure,
    { x: 2, y: 14, size, center: false },
    { number: look.strong, suffix: theme.soft },
  );
  const room = 124 - wide - 6;
  if (data.label !== '' && room >= 24)
    canvas.text(data.label, 126, 14 + font(size).capHeight - 8, {
      font: 'thin',
      color: theme.soft,
      align: 'right',
      max: room,
    });
  const shown = Math.max(2, Math.round(124 * ease.out(during(t, 0, 0.8))));
  spark(canvas.region(2, 35, shown, 27), data.history, 0, 0, 124, 27, { color: look.main });
}

function progress(canvas: Canvas, scene: Scene<View>, value: number, look: Look): void {
  const { data, theme, t } = scene;
  const part = data.goal === 0 ? 0 : Math.min(1, Math.max(0, value / data.goal));
  const [x, y, radius] = [28, 37, 21];
  canvas.ring(x, y, radius, ink.faint, { width: 5 });
  canvas.arc(x, y, radius, 0, part * ease.out(during(t, 0, 0.9)), look.main, { width: 5 });
  canvas.text(`${Math.round(part * 100)}%`, x + 1, y - 4, {
    color: part >= 1 ? look.main : theme.text,
    align: 'center',
  });
  const figure = figureOf(data, value, scene);
  const size = fitting(figure, 70, ['2xl', 'xl', 'lg', 'md']);
  drawFigure(
    canvas,
    figure,
    { x: 56, y: 17, size, center: false },
    { number: look.strong, suffix: theme.soft },
  );
  canvas.text(`of ${figureOf(data, data.goal, scene).number}`, 56, 37, {
    font: 'thin',
    color: theme.soft,
    max: 70,
  });
  if (data.label !== '') canvas.text(data.label, 56, 50, { font: 'thin', color: theme.dim, max: 70 });
}

const textRoom = 122;
const textLines = (labelled: boolean) => (labelled ? 3 : 4);

const isScrolling = ({ text = '', label }: Pick<View, 'text' | 'label'>) =>
  wrap(text, textRoom, 'md', textLines(label !== '') + 1).length > textLines(label !== '');

export const secondsFor = (view: Pick<View, 'text' | 'label'>): number | undefined =>
  isScrolling(view)
    ? Math.min(45, Math.ceil(marqueeSeconds(view.text ?? '', textRoom, { font: 'lg' }) + 3))
    : undefined;

function words(canvas: Canvas, { data, theme, t }: Scene<View>, text: string, look: Look): void {
  const labelled = data.label !== '';
  const room = labelled ? 38 : 51;
  const size = pickFont(text, textRoom, ['xl', 'lg']);
  if (measure(text, size) <= textRoom) {
    const top = 12 + Math.round((room - font(size).capHeight) / 2);
    canvas.text(text, 64, top, { font: size, color: look.strong, align: 'center' });
  } else if (isScrolling(data)) {
    canvas.marquee(text, 3, 12 + Math.round((room - 11) / 2), textRoom, t, {
      font: 'lg',
      color: look.strong,
    });
  } else {
    const lines = wrap(text, textRoom, 'md', textLines(labelled));
    const top = 12 + Math.max(1, Math.round((room - (lines.length * 12 - 4)) / 2));
    lines.forEach((line, row) =>
      canvas.text(line, 64, top + row * 12, { color: look.strong, align: 'center' }),
    );
  }
  if (labelled)
    canvas.text(data.label, 64, 53, { font: 'thin', color: theme.soft, align: 'center', max: 124 });
}

const ageOf = (ms: number) =>
  ms < 3_600_000 ? `${Math.round(ms / 60_000)} MIN AGO` : `${Math.round(ms / 3_600_000)} H AGO`;

export function drawTile(canvas: Canvas, scene: Scene<View>): void {
  const { data, theme, now } = scene;
  const main = data.color === '' ? theme.accent : readable(data.color);
  const look: Look = { main: toneOf(data) ?? main, strong: toneOf(data) ?? theme.text };
  const age = now.getTime() - data.at;
  header(canvas, {
    title: data.title.toUpperCase(),
    icon: data.icon,
    color: main,
    aside: data.pushed && age > agedAfter ? ageOf(age) : undefined,
  });
  if (data.layout === 'text' || data.value === undefined) return words(canvas, scene, data.text ?? '', look);
  if (data.layout === 'goal') return progress(canvas, scene, data.value, look);
  if (data.layout === 'chart' && data.history.length > 1)
    return numberWithChart(canvas, scene, data.value, look);
  bigNumber(canvas, scene, data.value, look);
}
