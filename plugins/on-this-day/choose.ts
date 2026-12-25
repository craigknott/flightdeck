import { type FontName, measure, wrap } from '@flightdeck/sdk';

export interface Raw {
  readonly text: string;
  readonly year?: number | null | undefined;
}

export interface Feed {
  readonly selected?: readonly Raw[] | null | undefined;
  readonly events?: readonly Raw[] | null | undefined;
  readonly births?: readonly Raw[] | null | undefined;
  readonly holidays?: readonly Raw[] | null | undefined;
}

export interface Happening {
  readonly year: number;
  readonly text: string;
}

export interface Birth {
  readonly year: number;
  readonly name: string;
  readonly about: string;
}

export interface Holiday {
  readonly name: string;
  readonly where: string;
}

export interface Chosen {
  readonly events: readonly Happening[];
  readonly births: readonly Birth[];
  readonly holidays: readonly Holiday[];
}

export const room = 122;
export const textLines = 3;
export const aboutLines = 2;
export const creditRoom = 40;
const pool = 24;

const grim = new RegExp(
  `\\b(?:${[
    'wars?',
    'warfare',
    'battle\\w*',
    'kill\\w*',
    'murder\\w*',
    'assassin\\w*',
    'massacre\\w*',
    'genocide',
    'holocaust',
    'nazi\\w*',
    'dead',
    'deaths?',
    'died',
    'dies',
    'suicide\\w*',
    'execut(?:ed|ion|ions|ing)',
    'bomb\\w*',
    'terror\\w*',
    'attack\\w*',
    'assault\\w*',
    'raid\\w*',
    'invad\\w*',
    'invasion\\w*',
    'siege',
    'besieg\\w*',
    'conque\\w*',
    'captur\\w*',
    'surrender\\w*',
    'occupation',
    'occupied',
    'troops',
    'forces',
    'army',
    'armies',
    'military',
    'soldier\\w*',
    'rebel\\w*',
    'revolt\\w*',
    'uprising\\w*',
    'coup',
    'riot\\w*',
    'kidnap\\w*',
    'hostage\\w*',
    'hijack\\w*',
    'crash\\w*',
    'collision\\w*',
    'collid\\w*',
    'derail\\w*',
    'sank',
    'sinks',
    'sunk',
    'sinking',
    'capsiz\\w*',
    'shipwreck\\w*',
    'wreck\\w*',
    'explo(?:sion|sions|ded|des|sive|sives)',
    'earthquake\\w*',
    'tsunami\\w*',
    'hurricane\\w*',
    'typhoon\\w*',
    'cyclone\\w*',
    'tornado\\w*',
    'flood\\w*',
    'famine\\w*',
    'avalanche\\w*',
    'landslide\\w*',
    'erupt\\w*',
    'wildfire\\w*',
    'fires?',
    'burn(?:ed|t|ing|s)',
    'plague\\w*',
    'epidemic\\w*',
    'pandemic\\w*',
    'cholera',
    'outbreak\\w*',
    'disaster\\w*',
    'catastroph\\w*',
    'traged\\w*',
    'victim\\w*',
    'casualt\\w*',
    'injur\\w*',
    'wound\\w*',
    'fatal\\w*',
    'prison\\w*',
    'imprison\\w*',
    'arrest\\w*',
    'convict\\w*',
    'sentenced',
    'guilty',
    'crime\\w*',
    'criminal\\w*',
    'gang\\w*',
    'slave\\w*',
    'rape\\w*',
    'tortur\\w*',
    'lynch\\w*',
    'persecut\\w*',
    'martyr\\w*',
    'dictator\\w*',
    'missile\\w*',
    'nuclear',
    'weapon\\w*',
    'guns?',
    'gunm[ae]n',
    'gunfire',
    'shot',
    'shoots?',
    'shooting\\w*',
    'stab\\w*',
    'robber\\w*',
    'fraud\\w*',
    'scandal\\w*',
    'exile\\w*',
    'condemn\\w*',
    'destroy\\w*',
    'destruction',
    'collaps\\w*',
    'drown\\w*',
    'poison\\w*',
    'abus\\w*',
    'racis\\w*',
    'apartheid',
    'segregat\\w*',
  ].join('|')})\\b`,
  'i',
);

const cheer =
  /\b(?:first|invent\w*|introduc\w*|discover\w*|launch\w*|open(?:ed|s)|premier\w*|releas\w*|found(?:ed|ing)|publish\w*|patent\w*|land(?:ed|s|ing)|flight|flew|record\w*|won|wins|champion\w*|complet\w*|observ\w*|perform\w*|debut\w*|telescope|comet|moon|space\w*|music\w*|song\w*|album|film|movie|book|novel|olympic\w*|nobel)\b/gi;

const pictureNote = /\s*\((?:[^()]*\s)?(?:pictured|depicted|shown|illustrated)(?:\s[^()]*)?\)/gi;
const deathNote = /\s*\((?:died|d\.)[^()]*\)/gi;
const opener =
  /^(?:In|At|On|During|After|Aboard|Following|Near|Off|Under|From|Based on|As part of|Amid|With)\s[^,]{2,70},\s+/;
const topic = /^[A-Z][^:.]{2,40}:\s+/;
const starters =
  'and|but|which|who|whom|whose|where|when|while|after|before|as|because|although|though|until|since|for which|in which|with|making|becoming|leading|ending|beginning|marking|creating|starting|later';
const softCut = new RegExp(`,\\s+(?=(?:${starters}|[a-z]+ing)\\b)`, 'g');
const wordCut = /\s+(?=(?:which|who|after|when|while|before|until|because)\s)/g;
const title = 'St|Dr|Mr|Mrs|Ms|Jr|Sr|Mt|Ft|vs|No|Gen|Col|Lt|Sgt|Capt|Prof|Rev|Gov|Sen|Rep|Inc|Ltd|Co|ca';
const hardCut = new RegExp(`(?:;\\s+|(?<=[a-z\\d)"'])(?<!\\b(?:${title}))\\.\\s+(?=[A-Z"']))`, 'g');
const asideCut = /\s+(?:[–—]\s+|(?=\())/g;
const looseCut = /(?:,\s+|\s+and\s+|;\s+|\s+(?=\())/g;

export const isGrim = (text: string): boolean => grim.test(text);

export const yearsAgo = (year: number, thisYear: number): number => thisYear - year - (year < 0 ? 1 : 0);

export const tidy = (text: string): string =>
  text
    .replace(pictureNote, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim();

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function fits(text: string, font: FontName, lines: number, width = room, tail = width): boolean {
  const rows = wrap(text, width, font);
  const last = rows.length === lines ? measure(rows.at(-1) ?? '', font) : 0;
  return (
    rows.length <= lines &&
    last <= tail &&
    rows.every((row) => measure(row, font) <= width) &&
    rows.join(' ') === text
  );
}

export const fitsAbout = (text: string): boolean => fits(text, 'thin', aboutLines, room, room - creditRoom);

const indexes = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(({ index }) => index);

function inList(text: string, index: number): boolean {
  const before = text.slice(0, index);
  const comma = before.lastIndexOf(',');
  const joins = /^,\s+(?:and|but)\b/.test(text.slice(index));
  return (
    joins &&
    comma >= 0 &&
    before
      .slice(comma + 1)
      .trim()
      .split(' ').length <= 3
  );
}

function cutsOf(text: string, loose: boolean, lead: number): number[] {
  if (loose) return indexes(text, looseCut).sort((a, b) => b - a);
  const soft = [
    ...indexes(text, softCut).filter((index) => !inList(text, index)),
    ...indexes(text, wordCut),
    ...indexes(text, asideCut),
  ].filter((index) => index > lead);
  const first = soft.length > 0 ? [Math.min(...soft)] : [];
  return [...indexes(text, hardCut), ...first].filter((index) => index > lead).sort((a, b) => b - a);
}

const closed = (text: string) => `${text.replace(/[\s,;:.–—-]+$/, '')}.`;

export function shortenAt(
  text: string,
  fit: (candidate: string) => boolean,
  { loose = false, fewestWords = 4 }: { loose?: boolean; fewestWords?: number } = {},
): string | undefined {
  const whole = tidy(text);
  const variants = [
    ...new Set([whole, whole.replace(topic, ''), whole.replace(topic, '').replace(opener, '')]),
  ]
    .filter(Boolean)
    .map(capital);
  const complete = variants.find(fit);
  if (complete !== undefined) return complete;
  const shorter = variants.flatMap((variant) => {
    const lead = opener.exec(variant)?.[0].length ?? 0;
    const best = cutsOf(variant, loose, lead)
      .map((index) => (loose ? variant.slice(0, index) : closed(variant.slice(0, index))))
      .find((candidate) => candidate.split(' ').length >= fewestWords && fit(candidate));
    return best === undefined ? [] : [best];
  });
  return shorter.sort((a, b) => b.length - a.length)[0];
}

const hides = (words: readonly string[]) => {
  const wanted = words.map((word) => word.trim().toLowerCase()).filter(Boolean);
  return (text: string) => wanted.some((word) => text.toLowerCase().includes(word));
};

function happenings(feed: Feed, thisYear: number): Happening[] {
  const sources = [
    { list: feed.selected ?? [], bonus: 2 },
    { list: feed.events ?? [], bonus: 0 },
  ];
  const scored = sources.flatMap(({ list, bonus }) =>
    list.flatMap(({ text, year }) => {
      if (typeof year !== 'number' || year === 0 || year >= thisYear || isGrim(text)) return [];
      const short = shortenAt(text, (candidate) => fits(candidate, 'thin', textLines));
      if (short === undefined) return [];
      const praise = new Set((short.match(cheer) ?? []).map((word) => word.toLowerCase())).size;
      return [{ year, text: short, score: bonus + Math.min(3, praise) }];
    }),
  );
  const years = new Set<number>();
  return scored
    .sort((a, b) => b.score - a.score)
    .filter(({ year }) => !years.has(year) && years.add(year))
    .slice(0, pool)
    .map(({ year, text }) => ({ year, text }));
}

const roundness = (years: number) => (years % 100 === 0 ? 0 : years % 50 === 0 ? 1 : 2);

function births(feed: Feed, thisYear: number): Birth[] {
  return (feed.births ?? [])
    .flatMap(({ text, year }) => {
      if (typeof year !== 'number' || year === 0) return [];
      const years = yearsAgo(year, thisYear);
      const plain = tidy(text.replace(deathNote, ''));
      const comma = plain.indexOf(', ');
      if (years <= 0 || years % 25 !== 0 || comma < 0 || isGrim(plain)) return [];
      const name = plain.slice(0, comma);
      const about = shortenAt(plain.slice(comma + 2), fitsAbout, {
        loose: true,
        fewestWords: 1,
      });
      if (about === undefined || measure(name, 'thin') > room) return [];
      return [{ year, name, about: capital(about), years }];
    })
    .sort((a, b) => roundness(a.years) - roundness(b.years) || b.years - a.years)
    .slice(0, pool)
    .map(({ year, name, about }) => ({ year, name, about }));
}

function placeOf(where: string): string {
  if (measure(where, 'thin') <= room) return where;
  const parts = where.split(', ');
  const kept: string[] = [];
  for (const part of parts) {
    if (measure([...kept, part].join(', ') + ' and more', 'thin') > room) break;
    kept.push(part);
  }
  return kept.length === 0 ? '' : `${kept.join(', ')} and more`;
}

function holidays(feed: Feed, home: string): Holiday[] {
  const rank = ({ where }: Holiday) =>
    home !== '' && where.includes(home) ? 0 : where === '' || /international/i.test(where) ? 1 : 2;
  return (feed.holidays ?? [])
    .flatMap(({ text }) => {
      if (/\n|feast day|liturgic/i.test(text) || isGrim(text)) return [];
      const plain = tidy(text);
      const open = plain.indexOf(' (');
      const head = open < 0 ? plain : plain.slice(0, open);
      const where = open < 0 ? '' : plain.slice(open + 2).replace(/\)\.?$/, '');
      const name = (head.split(/, |\. /)[0] ?? '').replace(/\.$/, '');
      if (name === '' || !fits(name, 'md', 2)) return [];
      return [{ name, where: placeOf(where) }];
    })
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, pool);
}

export function choose(feed: Feed, thisYear: number, home: string): Chosen {
  return {
    events: happenings(feed, thisYear),
    births: births(feed, thisYear),
    holidays: holidays(feed, home),
  };
}

export function without<Item extends Happening | Birth | Holiday>(
  items: readonly Item[],
  words: readonly string[],
): Item[] {
  const hidden = hides(words);
  return items.filter((item) => !hidden(Object.values(item).join(' ')));
}
