import { z } from '@flightdeck/sdk';

export const warningsAnswer = z.object({
  features: z.array(
    z.object({
      properties: z.object({
        id: z.string(),
        event: z.string(),
        status: z.string().nullish(),
        messageType: z.string().nullish(),
        severity: z.string().nullish(),
        response: z.string().nullish(),
        onset: z.string().nullish(),
        effective: z.string().nullish(),
        expires: z.string().nullish(),
        ends: z.string().nullish(),
        instruction: z.string().nullish(),
        parameters: z.object({ VTEC: z.array(z.string()).nullish() }).nullish(),
        references: z
          .array(z.object({ identifier: z.string().nullish(), sent: z.string().nullish() }))
          .nullish(),
      }),
    }),
  ),
});

export type WarningsAnswer = z.output<typeof warningsAnswer>;

export type Level = 'warning' | 'watch' | 'advisory' | 'statement';

export interface Warning {
  readonly id: string;
  readonly event: string;
  readonly name: string;
  readonly level: Level;
  readonly urgent: boolean;
  readonly from: number;
  readonly until: number;
  readonly advice: string;
}

const urgentEvents = ['Tornado Warning', 'Severe Thunderstorm Warning', 'Flash Flood Warning'];

const adviceFor: Readonly<Record<string, string>> = {
  'Tornado Warning': 'Take shelter now',
  'Severe Thunderstorm Warning': 'Go indoors, away from windows',
  'Flash Flood Warning': 'Move to higher ground',
  'Tornado Watch': 'Be ready to take shelter',
  'Severe Thunderstorm Watch': 'Storms are possible',
  'Flood Warning': 'Never drive through water',
  'Flood Watch': 'Flooding is possible',
  'Winter Storm Warning': 'Avoid travel',
  'Winter Storm Watch': 'Heavy snow is possible',
  'Blizzard Warning': 'Stay off the roads',
  'Ice Storm Warning': 'Stay off the roads',
  'Lake Effect Snow Warning': 'Avoid travel',
  'Snow Squall Warning': 'Slow down or wait it out',
  'Winter Weather Advisory': 'Roads may be slick',
  'High Wind Warning': 'Secure loose things outside',
  'Wind Advisory': 'Secure loose things outside',
  'Extreme Heat Warning': 'Stay cool and drink water',
  'Heat Advisory': 'Drink water, rest in the shade',
  'Extreme Cold Warning': 'Cover up or stay inside',
  'Cold Weather Advisory': 'Dress in warm layers',
  'Freeze Warning': 'Protect plants and pipes',
  'Frost Advisory': 'Cover tender plants',
  'Dense Fog Advisory': 'Drive slowly',
  'Air Quality Alert': 'Limit time outside',
  'Red Flag Warning': 'No burning outside',
};

const adviceForResponse: Readonly<Record<string, string>> = {
  Shelter: 'Take shelter now',
  Evacuate: 'Leave the area now',
  Prepare: 'Get ready',
  Execute: 'Act now',
  Avoid: 'Stay away from the area',
  Monitor: 'Stay alert',
};

const levels: readonly (readonly [ending: string, level: Level])[] = [
  ['Warning', 'warning'],
  ['Watch', 'watch'],
  ['Advisory', 'advisory'],
];

const order: Readonly<Record<Level, number>> = { warning: 0, watch: 1, advisory: 2, statement: 3 };
const routine = ['Hazardous Weather Outlook', 'Short Term Forecast', 'Test Message'];
const over = ['CAN', 'EXP'];
const track = /^\/[A-Z]\.([A-Z]{3})\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\./;
const longestAdvice = 60;

type Properties = WarningsAnswer['features'][number]['properties'];

const timeOf = (text: string | null | undefined): number | undefined => {
  const ms = text ? Date.parse(text) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

function identityOf({ id, parameters, references }: Properties): { id: string; ended: boolean } {
  const match = track.exec(parameters?.VTEC?.[0] ?? '');
  if (match) {
    const [, action = '', office, phenomenon, significance, number] = match;
    return { id: `${office}.${phenomenon}.${significance}.${number}`, ended: over.includes(action) };
  }
  const first = [...(references ?? [])]
    .filter(({ identifier }) => identifier)
    .sort((one, two) => (timeOf(one.sent) ?? 0) - (timeOf(two.sent) ?? 0))[0];
  return { id: first?.identifier ?? id, ended: false };
}

function firstSentence(text: string): string {
  const [sentence = ''] = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s/);
  const plain = sentence.replace(/[.!?]+$/, '');
  return plain.length <= longestAdvice ? plain : '';
}

const levelOf = (event: string): Level =>
  levels.find(([ending]) => event.endsWith(ending))?.[1] ?? 'statement';

const nameOf = (event: string): string =>
  levels.reduce(
    (name, [ending]) => (name.endsWith(` ${ending}`) ? name.slice(0, -ending.length - 1) : name),
    event,
  );

export function readWarnings(answer: WarningsAnswer): Warning[] {
  const found = new Map<string, Warning>();
  for (const { properties } of answer.features) {
    const { event, status, messageType, response, instruction } = properties;
    const until = timeOf(properties.ends) ?? timeOf(properties.expires);
    const { id, ended } = identityOf(properties);
    const real = (status ?? 'Actual') === 'Actual' && messageType !== 'Cancel' && !ended;
    if (!real || until === undefined || routine.includes(event) || found.has(id)) continue;
    found.set(id, {
      id,
      event,
      name: nameOf(event),
      level: levelOf(event),
      urgent: urgentEvents.includes(event),
      from: timeOf(properties.onset) ?? timeOf(properties.effective) ?? 0,
      until,
      advice: adviceFor[event] ?? adviceForResponse[response ?? ''] ?? firstSentence(instruction ?? ''),
    });
  }
  return [...found.values()].sort(
    (one, two) =>
      Number(two.urgent) - Number(one.urgent) || order[one.level] - order[two.level] || one.from - two.from,
  );
}
