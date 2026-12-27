import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Engine, openStore, settings } from '../../packages/engine/src/index.ts';
import { cardMessage, pictureMessage, timeMessage } from '../../packages/server/src/wire.ts';
import weather from '../../plugins/weather/index.ts';
import { Script, VirtualWall } from './wall.ts';

const zone = 'America/Chicago';
const midnight = Date.parse('2026-12-26T06:00:00Z');
const minute = 60_000;
const day = 86_400;

let wall: VirtualWall;
let engine: Engine;

beforeAll(() => {
  wall = new VirtualWall();
}, 60_000);
afterAll(() => wall.close());
afterEach(() => engine.stop());

const forecast = (at: number) => {
  const every = (count: number, from: number, step: number) =>
    Array.from({ length: count }, (_, index) => from / 1000 + index * step);
  const hours = every(30, Math.floor(at / 3_600_000) * 3_600_000, 3600);
  const quarters = every(13, at, 900);
  const days = every(3, midnight - day * 1000, day);
  return {
    current: {
      time: at / 1000,
      temperature_2m: 5,
      apparent_temperature: 5,
      is_day: 0,
      weather_code: 0,
      wind_speed_10m: 3,
      wind_direction_10m: 220,
      wind_gusts_10m: 4,
      precipitation: 0,
      snowfall: 0,
    },
    hourly: {
      time: hours,
      temperature_2m: hours.map(() => 5),
      precipitation_probability: hours.map(() => 0),
      precipitation: hours.map(() => 0),
      snowfall: hours.map(() => 0),
      weather_code: hours.map(() => 0),
      is_day: hours.map(() => 0),
    },
    daily: {
      time: days,
      weather_code: days.map(() => 0),
      temperature_2m_max: [10, 20, 30],
      temperature_2m_min: [-10, -20, -30],
      precipitation_probability_max: days.map(() => 0),
      snowfall_sum: days.map(() => 0),
    },
    minutely_15: {
      time: quarters,
      precipitation: quarters.map(() => 0),
      snowfall: quarters.map(() => 0),
    },
  };
};

async function serve(read: number, from: number) {
  const clock = { now: from };
  engine = new Engine({
    library: { plugins: [{ plugin: weather, folder: '', builtIn: true }], broken: [] },
    store: openStore(':memory:'),
    media: { read: () => Promise.resolve(undefined) },
    now: () => clock.now,
    request: (url) =>
      Promise.resolve(
        String(url).includes('open-meteo')
          ? Response.json(forecast(read))
          : new Response('', { status: 404 }),
      ),
  });
  engine.configure({
    settings: settings.parse({
      place: { timezone: zone, latitude: 41.88, longitude: -87.63 },
      plugins: { weather: { on: true } },
      display: { theme: 'none' },
    }),
    secrets: {},
    held: {},
  });
  engine.setAudience({ pictures: false, cards: true });
  engine.refresh('weather');
  await vi.waitFor(
    () => {
      engine.showNow('weather/now', { seconds: 600 });
      expect(engine.state().showing.item).toBe('now');
    },
    { timeout: 10_000 },
  );
  const script = new Script().open(0).bytes(0, timeMessage(from, zone));
  const send = (bytes: Uint8Array = Buffer.alloc(0)) =>
    script.bytes(clock.now - from, Buffer.concat([timeMessage(clock.now, zone), bytes]));
  engine.on('card', (card) => card && send(cardMessage(card)));
  engine.on('frame', (frame) => send(pictureMessage(undefined, frame)));
  const play = (until: number) => {
    for (; clock.now < until; clock.now += 100) {
      if ((clock.now - from) % 5000 === 0) send();
      engine.tick();
    }
  };
  return { script, play, at: (time: number) => time - from };
}

describe('the weather that the wall draws', () => {
  it.each([
    ['the day of its high and low ends', midnight - 15 * minute, midnight],
    ['its forecast is too old', midnight + 60 * minute, midnight + 150 * minute],
  ])('leaves the wall the second that %s, however late the server went away', async (_when, read, ends) => {
    for (const left of [4000, 2000, 100]) {
      const { script, play, at } = await serve(read, ends - minute);
      play(ends - left);
      script.look(at(ends - left)).cut(at(ends - left));
      const [before, last, gone] = wall.play(script.look(at(ends) - 1).look(at(ends)));
      expect(before).toMatchObject({ source: 'server', linked: true, card: { kind: 2 } });
      expect(last?.source).toBe('server');
      expect(last?.panel.equals(before?.panel ?? Buffer.alloc(0))).toBe(true);
      expect(gone?.source).toBe('wall');
      await engine.stop();
    }
  });

  it('changes its high and low at midnight without anything in between', async () => {
    const { script, play, at } = await serve(midnight - 15 * minute, midnight - minute);
    for (let time = midnight - 3000; time <= midnight + 3000; time += 100) {
      play(time);
      script.look(at(time));
    }
    const seen = wall.play(script);
    expect(seen.every(({ source, linked }) => source === 'server' && linked)).toBe(true);
    const highs = seen.map(({ card }) => card.degrees[2]);
    expect(new Set(highs)).toEqual(new Set([50, 68]));
    expect(highs.lastIndexOf(50)).toBe(30);
    expect(highs.indexOf(68)).toBe(31);
  });
});
