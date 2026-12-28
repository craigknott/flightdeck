import { definePlugin, field, type ScreenItem, z } from '@flightdeck/sdk';
import { drawDays, drawHours, drawNow, drawRain, drawWarning } from './draw.ts';
import {
  conditionOf,
  conditions,
  type Forecast,
  forecastAnswer,
  forecastQuery,
  readForecast,
} from './feed.ts';
import {
  type DayColumn,
  daysPage,
  freezesTonight,
  type HourPoint,
  hoursPage,
  isFresh,
  isRaining,
  nowCard,
  type NowPage,
  nowPage,
  type RainPage,
  rainPage,
} from './pages.ts';
import { samples } from './samples.ts';
import { readWarnings, type Warning, warningsAnswer } from './warnings.ts';

const config = z.object({
  interrupt: field.choice(
    'Interrupt the wall for',
    {
      warnings: 'Every weather warning',
      danger: 'Tornado, severe thunderstorm, and flash flood warnings',
      never: 'Nothing',
    },
    {
      fallback: 'warnings',
      description:
        'Warnings come from the US National Weather Service. Tornado, severe thunderstorm, and flash flood warnings also light up a wall that is off.',
    },
  ),
  advisories: field.toggle('Also show watches and advisories', { fallback: true }),
});

const day = 86_400_000;
const mostWarnings = 3;
const outside = z.object({ until: z.number(), latitude: z.number(), longitude: z.number() });
const announcedList = z.record(z.string(), z.number());

const statusOf = (cause: unknown): number | undefined =>
  cause instanceof Error && 'status' in cause && typeof cause.status === 'number' ? cause.status : undefined;

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : 'unknown reason');

export default definePlugin({
  sdk: 1,
  id: 'weather',
  name: 'Weather',
  summary: 'The weather now, the next hours and days, rain on the way, and severe weather warnings.',
  icon: 'sun',
  category: 'weather',
  network: ['api.open-meteo.com', 'api.weather.gov'],
  pace: { 'api.open-meteo.com': '1s', 'api.weather.gov': '5s' },
  credits: [
    { name: 'Weather data by Open-Meteo.com (CC BY 4.0)', url: 'https://open-meteo.com/' },
    { name: 'US National Weather Service', url: 'https://www.weather.gov/documentation/services-web-api' },
  ],
  config,
  setup: (wall) => {
    const { place, format } = wall;
    const { interrupt, advisories } = wall.config;
    if (!place.located) wall.needs('Set where your wall hangs, under Settings.');
    let forecast: Forecast | undefined;
    let warnings: readonly Warning[] | undefined;
    const time = () => wall.now().getTime();
    const one = <Data>(id: string, data: Data | undefined): readonly ScreenItem<Data>[] =>
      data === undefined ? [] : [{ id, data }];

    wall.screen<NowPage>('now', {
      name: 'Weather now',
      summary: 'The temperature, the sky, how it feels, the high and low, and the wind.',
      samples: samples.now,
      items: () => one('now', forecast && nowPage(forecast, time(), format)),
      render: drawNow,
      card: ({ data }) => nowCard(data, format),
    });

    wall.screen<readonly HourPoint[]>('hours', {
      name: 'Next hours',
      still: { after: 1 },
      summary: 'The temperature as a curve, with the chance of rain below it.',
      samples: samples.hours,
      items: () => one('hours', forecast && hoursPage(forecast, time())),
      render: drawHours,
    });

    wall.screen<readonly DayColumn[]>('days', {
      name: 'Next days',
      still: { after: 1 },
      summary: 'Six days with the sky and the high and low on one scale.',
      samples: samples.days,
      items: () => one('days', forecast && daysPage(forecast, time(), format)),
      render: drawDays,
    });

    wall.screen<RainPage>('rain', {
      name: 'Rain on the way',
      summary: 'When rain or snow starts or stops. Only shown within two hours of it.',
      samples: samples.rain,
      items: () => one('rain', forecast && rainPage(forecast, time())),
      render: drawRain,
    });

    const shown = (): readonly Warning[] =>
      (warnings ?? [])
        .filter(({ until, level }) => until > time() && (advisories || level === 'warning'))
        .slice(0, mostWarnings);

    const warningScreen = wall.screen<Warning>('warning', {
      name: 'Weather warning',
      summary: 'Warnings, watches, and advisories for your area while they are active.',
      seconds: 12,
      samples: samples.warning,
      items: () => shown().map((warning) => ({ id: warning.id, data: warning })),
      render: drawWarning,
    });

    const signals = {
      temperature: wall.signal('temperature', {
        name: 'Temperature outside',
        type: 'number',
        unit: place.units === 'metric' ? '\u00b0C' : '\u00b0F',
      }),
      raining: wall.signal('raining', { name: 'It is raining or snowing', type: 'boolean' }),
      rainSoon: wall.signal('rain-soon', {
        name: 'Rain or snow starts within two hours',
        type: 'boolean',
      }),
      freezing: wall.signal('freezing-tonight', {
        name: 'It freezes before tomorrow morning',
        type: 'boolean',
      }),
      condition: wall.signal('condition', { name: 'The sky', type: 'text', choices: conditions }),
      severe: wall.signal('severe', { name: 'A weather warning is in effect', type: 'boolean' }),
    };

    const publish = () => {
      const now = time();
      const fresh = forecast && isFresh(forecast, now) ? forecast : undefined;
      const degrees =
        fresh && (place.units === 'metric' ? fresh.now.temperature : fresh.now.temperature * 1.8 + 32);
      signals.temperature.set(degrees === undefined ? undefined : Math.round(degrees * 10) / 10);
      signals.raining.set(fresh && isRaining(fresh));
      signals.condition.set(fresh && conditionOf(fresh.now));
      signals.rainSoon.set(
        forecast?.steps.some(({ at }) => at > now) ? rainPage(forecast, now)?.change === 'starts' : undefined,
      );
      signals.freezing.set(forecast && freezesTonight(forecast, now, format));
      signals.severe.set(
        warnings?.some(({ level, from, until }) => level === 'warning' && from <= now && until > now),
      );
    };

    const announce = () => {
      const now = time();
      const known = Object.entries(wall.storage.get('announced', announcedList) ?? {});
      const announced = new Map(known.filter(([, until]) => until > now));
      for (const warning of warnings ?? []) {
        const wanted = interrupt === 'warnings' ? warning.level === 'warning' : warning.urgent;
        if (interrupt === 'never' || !wanted || warning.until <= now || announced.has(warning.id)) continue;
        announced.set(warning.id, warning.until + day);
        warningScreen.alert(warning, {
          id: warning.id,
          seconds: 20,
          priority: warning.urgent ? 'urgent' : 'normal',
          cooldown: '12h',
          expires: '10m',
        });
      }
      if (announced.size !== known.length) wall.storage.set('announced', Object.fromEntries(announced));
    };

    wall.job('forecast', { every: '10m' }, async () => {
      const answer = await wall.fetch
        .json('https://api.open-meteo.com/v1/forecast', forecastAnswer, {
          query: { ...place.rough, timezone: place.timezone, ...forecastQuery },
          maxAge: '8m',
          staleFor: '6h',
        })
        .catch((cause: unknown) => {
          throw new Error(
            `The forecast could not be read from Open-Meteo (${reasonOf(cause)}). The wall tries again soon.`,
          );
        });
      forecast = readForecast(answer);
      publish();
    });

    wall.job('warnings', { every: '2m', whileOff: true }, async () => {
      const { latitude, longitude } = place.rough;
      const rest = wall.storage.get('outside', outside);
      if (rest && rest.until > time() && rest.latitude === latitude && rest.longitude === longitude) return;
      try {
        const answer = await wall.fetch.json('https://api.weather.gov/alerts/active', warningsAnswer, {
          query: { point: `${latitude},${longitude}` },
          headers: { accept: 'application/geo+json' },
        });
        warnings = readWarnings(answer);
      } catch (cause) {
        const status = statusOf(cause);
        if (status !== 400 && status !== 404)
          throw new Error(
            `Weather warnings could not be read from the National Weather Service (${reasonOf(cause)}). The wall tries again soon.`,
            { cause },
          );
        warnings = undefined;
        wall.storage.set('outside', { until: time() + 7 * day, latitude, longitude });
      }
      announce();
      publish();
    });

    wall.job('watch', { every: '1m', whileOff: true }, publish);
  },
});
