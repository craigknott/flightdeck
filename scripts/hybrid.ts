import { parseArgs } from 'node:util';
import { Engine } from '../packages/engine/src/engine.ts';
import type { Requester } from '../packages/engine/src/network.ts';
import { settings } from '../packages/engine/src/settings.ts';
import type { Film, Wears } from '../packages/engine/src/film.ts';
import type { Audience } from '../packages/engine/src/show.ts';
import { openStore } from '../packages/engine/src/store.ts';
import { PictureLink } from '../packages/server/src/link.ts';
import {
  cardMessage,
  dressMessage,
  filmMessage,
  lightMessage,
  timeMessage,
} from '../packages/server/src/wire.ts';
import { loadPlugin } from './pictures.ts';

const { values } = parseArgs({
  options: {
    minutes: { type: 'string', default: '30' },
    theme: { type: 'string', default: 'auto' },
  },
});
const minutes = Number(values.minutes);
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) {
  throw new Error('Use: node scripts/hybrid.ts [--minutes 1..60] [--theme auto|none|plugin/theme]');
}

const start = Date.parse('2026-12-25T18:00:00Z');
const hour = 3600;
const screens = ['clock/digital', 'weather/now', 'weather/hours'];
const plugins = await Promise.all(['clock', 'weather', 'holidays'].map(loadPlugin));

const forecast = (() => {
  const now = start / 1000;
  const count = (length: number) => Array.from({ length }, (_, index) => index);
  const hours = count(30).map((index) => now + index * hour);
  const steps = count(13).map((index) => now + index * 900);
  return {
    current: {
      time: now,
      temperature_2m: 4.2,
      apparent_temperature: 0.8,
      is_day: 1,
      weather_code: 61,
      wind_speed_10m: 21,
      wind_direction_10m: 310,
      wind_gusts_10m: 35,
      precipitation: 0.4,
      snowfall: 0,
    },
    hourly: {
      time: hours,
      temperature_2m: hours.map((_, index) => 4 + 3 * Math.cos(index / 4)),
      precipitation_probability: hours.map((_, index) => (index * 7) % 100),
      precipitation: hours.map(() => 0.2),
      snowfall: hours.map(() => 0),
      weather_code: hours.map(() => 61),
      is_day: hours.map((_, index) => Number(index < 6 || index > 19)),
    },
    daily: {
      time: count(8).map((index) => now - 12 * hour + index * 24 * hour),
      weather_code: count(8).map(() => 61),
      temperature_2m_max: count(8).map((index) => 7 + index),
      temperature_2m_min: count(8).map((index) => index - 1),
      precipitation_probability_max: count(8).map(() => 60),
      snowfall_sum: count(8).map(() => 0),
    },
    minutely_15: { time: steps, precipitation: steps.map(() => 0.1), snowfall: steps.map(() => 0) },
  };
})();

const request: Requester = (url) =>
  Promise.resolve(Response.json(url.hostname === 'api.open-meteo.com' ? forecast : { features: [] }));

async function play(audience: Audience, length = minutes) {
  let now = start;
  const engine = new Engine({
    library: {
      plugins: plugins.map((plugin) => ({ plugin, folder: plugin.id, builtIn: true })),
      broken: [],
    },
    store: openStore(':memory:'),
    media: { read: () => Promise.resolve(undefined) },
    request,
    now: () => now,
  });
  const link = new PictureLink({ write: () => true, close: () => undefined }, { gap: 0, packed: true });
  let film: Film | undefined;
  let loads = 0;
  engine.on('film', (next) => {
    film = next ?? undefined;
    if (!film) return;
    link.tell('film', filmMessage(film));
    loads += film.body.length;
  });
  const dress = (wears: Wears) => (audience.films ? dressMessage(film, wears) : undefined);
  engine.on('card', (card) => {
    if (!card) return;
    link.tell('time', timeMessage(now, 'America/Chicago'));
    link.play([cardMessage(card)], dress(card.wears ?? 'none'));
  });
  engine.on('page', (page) => {
    link.show(page.picture, dress(page.wears));
  });
  engine.on('frame', (frame) => {
    link.show(frame);
  });
  engine.setAudience(audience);
  engine.configure({
    settings: settings.parse({
      place: { latitude: 41.88, longitude: -87.63, timezone: 'America/Chicago' },
      display: { theme: values.theme, transition: 'none' },
      plugins: Object.fromEntries(plugins.map(({ id }) => [id, { on: true, config: {} }])),
      playlist: screens.map((screen) => ({ id: screen.replace('/', '-'), screen })),
    }),
    secrets: {},
    held: {},
  });
  while (engine.state().signals.find(({ key }) => key === 'weather/temperature')?.value === null) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const bytes = Object.fromEntries(screens.map((screen) => [screen, 0]));
  const draws = Object.fromEntries(screens.map((screen) => [screen, 0]));
  const frameMs = 1000 / 12;
  const began = process.threadCpuUsage();
  for (let frame = 0; frame * frameMs < length * 60_000; frame += 1) {
    now = start + frame * frameMs;
    const before = link.bytes;
    if (frame === 0) link.tell('light', lightMessage(70));
    if (frame % 60 === 0) link.tell('time', timeMessage(now, 'America/Chicago'));
    const drawn = engine.tick();
    if (audience.films) engine.shoot(Number.POSITIVE_INFINITY);
    if (frame === 0 && film) engine.setAudience({ pictures: false, cards: false, films: { worn: true } });
    const screen = engine.state().showing.screen ?? '';
    bytes[screen] = (bytes[screen] ?? 0) + link.bytes - before;
    if (drawn) draws[screen] = (draws[screen] ?? 0) + 1;
  }
  const { user, system } = process.threadCpuUsage(began);
  const { pictures, cards, bytes: total } = link;
  link.end();
  await engine.stop();
  return { total: total + loads, loads, pictures, cards, bytes, draws, cpu: (user + system) / 1000 };
}

const everything = { pictures: true, cards: false };
const cardsFirst = { pictures: false, cards: true };
const stored = { pictures: false, cards: true, films: { worn: false } };
for (const audience of [everything, cardsFirst, stored]) await play(audience, 1);
const streamed = await play(everything);
const hybrid = await play(cardsFirst);
const kept = await play(stored);
const sum = (list: Readonly<Record<string, number>>) =>
  Object.values(list).reduce((all, one) => all + one, 0);
const change = (before: number, after: number) =>
  before === 0 ? '' : `${((after / before - 1) * 100).toFixed(2)}%`;
const row = (name: string, before: number, cards: number, themes: number) => ({
  measure: name,
  streamed: Math.round(before),
  cards: Math.round(cards),
  'cards change': change(before, cards),
  'cards and stored theme': Math.round(themes),
  'both change': change(before, themes),
});

console.log(`${minutes} minutes, theme ${values.theme}, pages ${screens.join(', ')}`);
console.table([
  row('bytes to the wall', streamed.total, hybrid.total, kept.total),
  row('  bytes, stored theme', 0, 0, kept.loads),
  ...screens.map((screen) =>
    row(
      `  bytes, ${screen}`,
      streamed.bytes[screen] ?? 0,
      hybrid.bytes[screen] ?? 0,
      kept.bytes[screen] ?? 0,
    ),
  ),
  row('pages drawn by the server', sum(streamed.draws), sum(hybrid.draws), sum(kept.draws)),
  ...screens.map((screen) =>
    row(
      `  drawn, ${screen}`,
      streamed.draws[screen] ?? 0,
      hybrid.draws[screen] ?? 0,
      kept.draws[screen] ?? 0,
    ),
  ),
  row('pictures sent', streamed.pictures, hybrid.pictures, kept.pictures),
  row('cards sent', streamed.cards, hybrid.cards, kept.cards),
  row('server CPU, ms', streamed.cpu, hybrid.cpu, kept.cpu),
]);
process.exit(0);
