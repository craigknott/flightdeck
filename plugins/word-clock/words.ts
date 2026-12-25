export interface Moment {
  readonly hour: number;
  readonly minute: number;
}

export interface Cell {
  readonly row: number;
  readonly column: number;
}

export interface GridTime {
  readonly words: readonly string[];
  readonly cells: readonly Cell[];
  readonly dots: number;
}

export interface Sentence {
  readonly hour: string;
  readonly minutes: string;
  readonly part: string;
}

export interface Fuzzy {
  readonly lead: string;
  readonly phrase: string;
  readonly tagline: string;
}

export const letters = [
  'ITLISKHALFDTENGB',
  'AQUARTERXTWENTYB',
  'FIVEQPASTRTOJONE',
  'TWOTHREEFOURFIVE',
  'SIXMSEVENCEIGHTK',
  'NINEPTENWELEVENH',
  'TWELVEMKOCLOCKPZ',
] as const;

const hourWords = [
  'twelve',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
] as const;

const hourRows = [6, 2, 3, 3, 3, 3, 4, 4, 4, 5, 5, 5] as const;

const small = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty'] as const;

const steps = [
  [],
  ['five'],
  ['ten'],
  ['a', 'quarter'],
  ['twenty'],
  ['twenty', 'five'],
  ['half'],
  ['twenty', 'five'],
  ['twenty'],
  ['a', 'quarter'],
  ['ten'],
  ['five'],
] as const;

const stepRows: Readonly<Record<string, number>> = {
  five: 2,
  ten: 0,
  a: 1,
  quarter: 1,
  twenty: 1,
  half: 0,
};

const leads = ['', 'just after', 'a bit after', 'nearly', 'almost'] as const;

const taglines = [
  'Way past bedtime',
  'Way past bedtime',
  'Way past bedtime',
  'Way past bedtime',
  'Way past bedtime',
  'Early bird',
  'Early bird',
  'Rise and shine',
  'Rise and shine',
  'Good morning',
  'Good morning',
  'Almost lunch',
  'Lunchtime',
  'Good afternoon',
  'Good afternoon',
  'Snack time',
  'Good afternoon',
  'Almost dinner',
  'Dinner time',
  'Good evening',
  'Good evening',
  'Pajama time',
  'Sweet dreams',
  'Sweet dreams',
] as const;

export function numberWord(value: number): string {
  if (value < 20) return small[value] ?? '';
  const ones = value % 10;
  const ten = tens[Math.floor(value / 10)] ?? '';
  return ones === 0 ? ten : `${ten}-${small[ones] ?? ''}`;
}

export const hourWord = (hour: number): string => hourWords[((hour % 12) + 12) % 12] ?? '';

function cellsOf(word: string, row: number): Cell[] {
  const start = (letters[row] ?? '').indexOf(word.toUpperCase());
  if (start < 0) throw new Error(`The letter grid has no "${word}" in row ${row + 1}.`);
  return Array.from(word, (_, index) => ({ row, column: start + index }));
}

export function gridTime({ hour, minute }: Moment): GridTime {
  const step = Math.floor(minute / 5);
  const named = (hour + (step > 6 ? 1 : 0)) % 12;
  const amount = steps[step] ?? [];
  const link = step === 0 ? [] : [step > 6 ? 'to' : 'past'];
  const words = ['it', 'is', ...amount, ...link, hourWords[named] ?? '', ...(step === 0 ? ['oclock'] : [])];
  const cells = [
    ...cellsOf('it', 0),
    ...cellsOf('is', 0),
    ...amount.flatMap((word) => cellsOf(word, stepRows[word] ?? 0)),
    ...link.flatMap((word) => cellsOf(word, 2)),
    ...cellsOf(hourWords[named] ?? '', hourRows[named] ?? 0),
    ...(step === 0 ? cellsOf('oclock', 6) : []),
  ];
  return { words, cells, dots: minute % 5 };
}

function partOf({ hour, minute }: Moment): string {
  if (minute === 0 && hour === 12) return 'noon';
  if (minute === 0 && hour === 0) return 'midnight';
  if (hour >= 5 && hour < 12) return 'in the morning';
  if (hour >= 12 && hour < 17) return 'in the afternoon';
  return hour >= 17 && hour < 21 ? 'in the evening' : 'at night';
}

export function sentence(moment: Moment): Sentence {
  const { hour, minute } = moment;
  const minutes = minute === 0 ? "o'clock" : minute < 10 ? `oh ${numberWord(minute)}` : numberWord(minute);
  return { hour: hourWord(hour), minutes, part: partOf(moment) };
}

function roundPhrase(hour: number, step: number): string {
  if (step === 0) return hour === 0 ? 'midnight' : hour === 12 ? 'noon' : `${hourWord(hour)} o'clock`;
  const amount = (steps[step] ?? []).filter((word) => word !== 'a').join('-');
  return step > 6 ? `${amount} to ${hourWord(hour + 1)}` : `${amount} past ${hourWord(hour)}`;
}

export function fuzzy({ hour, minute }: Moment): Fuzzy {
  const rest = minute % 5;
  const total = hour * 60 + minute + (rest > 2 ? 5 - rest : -rest);
  const anchor = total % 1440;
  return {
    lead: leads[rest] ?? '',
    phrase: roundPhrase(Math.floor(anchor / 60), (anchor % 60) / 5),
    tagline: taglines[hour] ?? '',
  };
}
