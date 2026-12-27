import { hostPlugin, type TestOptions, type TestRequest } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import weather from './index.ts';
import type { DayColumn, HourPoint, NowPage, RainPage } from './pages.ts';
import type { Warning } from './warnings.ts';

const christmas = '2026-12-25T23:50:00Z';
const midnight = Date.parse('2026-12-25T06:00:00Z') / 1000;

const seconds = (when: string) => Math.floor(Date.parse(when) / 1000);

function forecast(now: string, change: Record<string, unknown> = {}) {
  const hour = Math.floor(seconds(now) / 3600) * 3600;
  const quarter = Math.floor(seconds(now) / 900) * 900;
  const hours = Array.from({ length: 30 }, (_, index) => hour + index * 3600);
  const steps = Array.from({ length: 13 }, (_, index) => quarter + index * 900);
  return {
    current: {
      time: quarter,
      temperature_2m: -1.5,
      apparent_temperature: -6.4,
      is_day: 0,
      weather_code: 0,
      wind_speed_10m: 13.5,
      wind_direction_10m: 220,
      wind_gusts_10m: 38.9,
      precipitation: 0,
      snowfall: 0,
    },
    hourly: {
      time: hours,
      temperature_2m: hours.map((_, index) => 3 + index * 0.1),
      precipitation_probability: hours.map((_, index) => index * 2),
      precipitation: hours.map(() => 0),
      snowfall: hours.map(() => 0),
      weather_code: hours.map(() => 3),
      is_day: hours.map(() => 0),
    },
    daily: {
      time: Array.from({ length: 8 }, (_, index) => midnight + index * 86_400),
      weather_code: [3, 61, 51, 71, 0, 2, 95, 45],
      temperature_2m_max: [0.4, 4.3, 5.6, 1, 2, 3, 4, 5],
      temperature_2m_min: [-7.5, 0.1, 1.5, -3, -2, -1, 0, 1],
      precipitation_probability_max: [2, 25, 38, 60, 0, 0, 80, 10],
      snowfall_sum: [0, 0, 0, 2.1, 0, 0, 0, 0],
    },
    minutely_15: { time: steps, precipitation: steps.map(() => 0), snowfall: steps.map(() => 0) },
    ...change,
  };
}

const feature = (properties: Record<string, unknown>) => ({
  properties: {
    id: 'urn:oid:1',
    event: 'Tornado Warning',
    status: 'Actual',
    messageType: 'Alert',
    severity: 'Extreme',
    response: 'Shelter',
    onset: '2026-12-25T23:40:00Z',
    expires: '2026-12-26T00:30:00Z',
    ends: '2026-12-26T00:30:00Z',
    instruction: 'TAKE COVER NOW! Move to a basement or an interior room on the lowest floor.',
    parameters: { VTEC: ['/O.NEW.KLOT.TO.W.0042.261225T2340Z-261226T0030Z/'] },
    ...properties,
  },
});

interface Sources {
  forecast?: unknown;
  warnings?: unknown;
}

function host(sources: Sources, options: TestOptions = {}) {
  const answer = ({ url }: TestRequest) => {
    const source = url.hostname === 'api.weather.gov' ? sources.warnings : sources.forecast;
    return typeof source === 'number' ? new Response('refused', { status: source }) : (source as object);
  };
  return hostPlugin(weather, { now: christmas, answer, ...options });
}

const first = <Data>(plugin: ReturnType<typeof host>, screen: string) =>
  plugin.items(screen)[0]?.data as Data | undefined;

describe('the forecast', () => {
  it('shows the weather now, the next hours, and the next days', async () => {
    const plugin = host({ forecast: forecast(christmas), warnings: { features: [] } });
    await plugin.run();
    expect(first<NowPage>(plugin, 'now')).toMatchObject({
      temperature: -1.5,
      feels: -6.4,
      look: 'moon',
      words: 'Clear',
      high: 0.4,
      low: -7.5,
      from: 'SW',
    });
    expect(first<HourPoint[]>(plugin, 'hours')).toHaveLength(24);
    expect(first<DayColumn[]>(plugin, 'days')?.map(({ sky }) => sky)).toEqual([
      'cloudy',
      'rain',
      'rain',
      'snow',
      'clear',
      'partly',
    ]);
    expect(plugin.items('rain')).toEqual([]);
    expect(plugin.signal('temperature')).toBe(29.3);
    expect(plugin.signal('condition')).toBe('clear');
    expect(plugin.signal('raining')).toBe(false);
    expect(plugin.signal('rain-soon')).toBe(false);
    expect(plugin.signal('freezing-tonight')).toBe(false);
  });

  it('lets the wall draw the highs and lows of a day no longer than that day', async () => {
    const late = '2026-12-26T05:50:00Z';
    const next = Date.parse('2026-12-26T06:00:00Z');
    const plugin = host({ forecast: forecast(late), warnings: { features: [] } }, { now: late });
    await plugin.run();
    expect(plugin.card('now')).toMatchObject({ until: next, high: 33, low: 19 });
  });

  it('lets the wall draw the weather now until the forecast is stale', async () => {
    const plugin = host({ forecast: forecast(christmas), warnings: { features: [] } });
    await plugin.run();
    expect(plugin.card('now')).toEqual({
      kind: 'weather',
      until: Date.parse('2026-12-26T01:15:00Z'),
      look: 'moon',
      temperature: 29,
      feels: 20,
      high: 33,
      low: 19,
      words: 'Clear',
      wind: 'SW 8 mph',
    });
    expect(plugin.card('hours')).toBeUndefined();
    plugin.setNow('2026-12-26T01:14:59.999Z');
    expect(plugin.items('now')).toHaveLength(1);
    plugin.setNow('2026-12-26T01:15:00Z');
    expect(plugin.items('now')).toHaveLength(0);
  });

  it('sends only the rounded place and reports metric degrees in a metric home', async () => {
    const plugin = host(
      { forecast: forecast(christmas), warnings: { features: [] } },
      { place: { latitude: 41.881_944, longitude: -87.627_778, units: 'metric' } },
    );
    await plugin.run();
    const asked = plugin.requests.map(({ url }) => url.search).join(' ');
    expect(asked).toContain('latitude=41.88&longitude=-87.63');
    expect(asked).not.toContain('41.881');
    expect(plugin.signal('temperature')).toBe(-1.5);
  });

  it('draws what it can when the source leaves fields out', async () => {
    const answer = forecast(christmas, { minutely_15: undefined });
    Object.assign(answer.current, { apparent_temperature: null, wind_speed_10m: null, weather_code: null });
    answer.hourly.temperature_2m[3] = null as unknown as number;
    answer.daily.temperature_2m_max[1] = null as unknown as number;
    const plugin = host({ forecast: answer, warnings: { features: [] } });
    await plugin.run();
    expect(first<NowPage>(plugin, 'now')).toMatchObject({ feels: null, wind: null, look: 'cloud' });
    expect(first<HourPoint[]>(plugin, 'hours')).toHaveLength(24);
    expect(first<DayColumn[]>(plugin, 'days')).toHaveLength(6);
    expect(plugin.signal('rain-soon')).toBeUndefined();
    expect(() => plugin.render('now')).not.toThrow();
    expect(plugin.card('now')).toMatchObject({ feels: null, wind: '' });
  });

  it('shows no page for an answer without hours and days', async () => {
    const empty = { time: [], temperature_2m: [] };
    const answer = forecast(christmas, {
      hourly: empty,
      daily: { time: [], temperature_2m_max: [], temperature_2m_min: [] },
    });
    const plugin = host({ forecast: answer, warnings: { features: [] } });
    await plugin.run();
    expect(plugin.items('hours')).toEqual([]);
    expect(plugin.items('days')).toEqual([]);
    expect(first<NowPage>(plugin, 'now')).toMatchObject({ high: null, low: null });
    expect(plugin.signal('freezing-tonight')).toBeUndefined();
  });

  it('takes the high and low of the local day on both sides of midnight', async () => {
    const before = host({ forecast: forecast('2026-12-26T05:50:00Z') }, { now: '2026-12-26T05:50:00Z' });
    await before.run('forecast');
    expect(first<NowPage>(before, 'now')).toMatchObject({ high: 0.4, low: -7.5 });
    const after = host({ forecast: forecast('2026-12-26T06:10:00Z') }, { now: '2026-12-26T06:10:00Z' });
    await after.run('forecast');
    expect(first<NowPage>(after, 'now')).toMatchObject({ high: 4.3, low: -1.5 });
    expect(first<DayColumn[]>(after, 'days')?.[0]).toMatchObject({ high: 4.3, sky: 'rain' });
  });

  it('keeps each day on its own date when the clocks change inside the forecast', async () => {
    const now = '2026-10-30T17:00:00Z';
    const answer = forecast(now);
    const start = seconds('2026-10-30T05:00:00Z');
    answer.daily.time = answer.daily.time.map((_, index) => start + index * 86_400);
    const plugin = host({ forecast: answer }, { now });
    await plugin.run('forecast');
    const days = first<DayColumn[]>(plugin, 'days') ?? [];
    expect(days.map(({ at }) => plugin.format.weekday(at))).toEqual([
      'Fri',
      'Sat',
      'Sun',
      'Mon',
      'Tue',
      'Wed',
    ]);
  });

  it('ends the night at eight in the morning, also when the clocks go forward', async () => {
    const now = '2027-03-14T04:00:00Z';
    const frost = (at: string) => {
      const answer = forecast(now);
      const index = answer.hourly.time.indexOf(seconds(at));
      answer.hourly.temperature_2m[index] = -2;
      return host({ forecast: answer }, { now });
    };
    const late = frost('2027-03-14T14:00:00Z');
    await late.run('forecast');
    expect(late.signal('freezing-tonight')).toBe(false);
    const early = frost('2027-03-14T12:00:00Z');
    await early.run('forecast');
    expect(early.signal('freezing-tonight')).toBe(true);
  });

  it('stops showing a reading that has grown old, and hours that have passed', async () => {
    const plugin = host({ forecast: forecast(christmas), warnings: { features: [] } });
    await plugin.run();
    plugin.setNow('2026-12-26T03:05:00Z');
    await plugin.run('watch');
    expect(plugin.items('now')).toEqual([]);
    expect(plugin.signal('temperature')).toBeUndefined();
    expect(plugin.signal('condition')).toBeUndefined();
    const hours = first<HourPoint[]>(plugin, 'hours') ?? [];
    expect(hours[0]?.at).toBe(Date.parse('2026-12-26T03:00:00Z'));
    plugin.setNow('2026-12-27T07:05:00Z');
    expect(plugin.items('hours')).toEqual([]);
    expect(first<DayColumn[]>(plugin, 'days')?.[0]).toMatchObject({ high: 5.6 });
  });

  it('explains a failing source in plain words and shows nothing', async () => {
    const plugin = host({ forecast: 502 });
    await expect(plugin.run('forecast')).rejects.toThrow(
      'The forecast could not be read from Open-Meteo (api.open-meteo.com answered 502). The wall tries again soon.',
    );
    expect(plugin.items('now')).toEqual([]);
    await plugin.run('watch');
    expect(plugin.signal('temperature')).toBeUndefined();
  });

  it('asks for a place before it does anything', () => {
    const plugin = host({}, { place: { located: false } });
    expect(plugin.instance.needs).toBe('Set where your wall hangs, under Settings.');
  });
});

describe('rain on the way', () => {
  const wet = (amounts: number[], snow: number[] = []) => {
    const answer = forecast(christmas);
    amounts.forEach((amount, index) => (answer.minutely_15.precipitation[index] = amount));
    snow.forEach((amount, index) => (answer.minutely_15.snowfall[index] = amount));
    return host({ forecast: answer });
  };

  it('says when rain starts, counted from the start of the first wet quarter hour', async () => {
    const plugin = wet([0, 0, 0, 0.4, 1.2]);
    await plugin.run('forecast');
    expect(first<RainPage>(plugin, 'rain')).toMatchObject({
      kind: 'rain',
      change: 'starts',
      at: Date.parse('2026-12-26T00:15:00Z'),
    });
    expect(plugin.signal('rain-soon')).toBe(true);
    plugin.setNow('2026-12-26T00:20:00Z');
    await plugin.run('watch');
    expect(first<RainPage>(plugin, 'rain')).toMatchObject({
      change: 'stops',
      at: Date.parse('2026-12-26T00:45:00Z'),
    });
    expect(plugin.signal('rain-soon')).toBe(false);
    plugin.setNow('2026-12-26T03:10:00Z');
    await plugin.run('watch');
    expect(plugin.items('rain')).toEqual([]);
    expect(plugin.signal('rain-soon')).toBeUndefined();
  });

  it('says when rain stops, and stays quiet when it goes on or comes back at once', async () => {
    const stopping = wet([0, 0.8, 0.6, 0.2, 0, 0, 0]);
    await stopping.run('forecast');
    expect(first<RainPage>(stopping, 'rain')).toMatchObject({
      change: 'stops',
      at: Date.parse('2026-12-26T00:30:00Z'),
    });
    expect(stopping.signal('rain-soon')).toBe(false);
    const lasting = wet([0, 0.8, 0.6, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1]);
    await lasting.run('forecast');
    expect(lasting.items('rain')).toEqual([]);
    const returning = wet([0, 0.8, 0, 0.5, 0, 0, 0]);
    await returning.run('forecast');
    expect(returning.items('rain')).toEqual([]);
  });

  it('calls it snow when the first wet step brings snow', async () => {
    const plugin = wet([0, 0, 0, 0, 0, 0.3], [0, 0, 0, 0, 0, 0.21]);
    await plugin.run('forecast');
    expect(first<RainPage>(plugin, 'rain')).toMatchObject({ kind: 'snow', change: 'starts' });
  });

  it('does not announce rain that is more than two hours away', async () => {
    const plugin = wet([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0.5, 0.5]);
    await plugin.run('forecast');
    expect(plugin.items('rain')).toEqual([]);
    expect(plugin.signal('rain-soon')).toBe(false);
  });
});

describe('severe weather', () => {
  const sources = (...features: unknown[]): Sources => ({
    forecast: forecast(christmas),
    warnings: { features },
  });

  it('shows a tornado warning and interrupts once with the instruction in few words', async () => {
    const plugin = host(sources(feature({})));
    await plugin.run();
    expect(first<Warning>(plugin, 'warning')).toMatchObject({
      id: 'KLOT.TO.W.0042',
      name: 'Tornado',
      level: 'warning',
      advice: 'Take shelter now',
    });
    expect(plugin.alerts.map(({ options }) => [options.id, options.priority])).toEqual([
      ['KLOT.TO.W.0042', 'urgent'],
    ]);
    expect(plugin.signal('severe')).toBe(true);
    await plugin.run('warnings');
    expect(plugin.alerts).toHaveLength(1);
  });

  it('stays quiet when the same warning comes back as an update or after a restart', async () => {
    const live: Sources = sources(feature({}));
    const plugin = host(live);
    await plugin.run('warnings');
    live.warnings = {
      features: [
        feature({
          id: 'urn:oid:2',
          messageType: 'Update',
          ends: '2026-12-26T00:45:00Z',
          parameters: { VTEC: ['/O.CON.KLOT.TO.W.0042.000000T0000Z-261226T0045Z/'] },
        }),
      ],
    };
    await plugin.run('warnings');
    expect(plugin.alerts).toHaveLength(1);
    expect(first<Warning>(plugin, 'warning')?.until).toBe(Date.parse('2026-12-26T00:45:00Z'));
    const restarted = host(live, { store: plugin.store });
    await restarted.run('warnings');
    expect(restarted.alerts).toHaveLength(0);
    live.warnings = {
      features: [
        feature({
          id: 'urn:oid:3',
          parameters: { VTEC: ['/O.NEW.KLOT.TO.W.0043.261225T2350Z-261226T0100Z/'] },
        }),
      ],
    };
    await restarted.run('warnings');
    expect(restarted.alerts.map(({ options }) => options.id)).toEqual(['KLOT.TO.W.0043']);
  });

  it('follows the first message of a warning that has no tracking code', async () => {
    const original = { identifier: 'urn:oid:first', sent: '2026-12-25T20:00:00Z' };
    const live: Sources = sources(feature({ id: 'urn:oid:first', event: 'Flood Warning', parameters: {} }));
    const plugin = host(live);
    await plugin.run('warnings');
    live.warnings = {
      features: [
        feature({
          id: 'urn:oid:second',
          event: 'Flood Warning',
          parameters: null,
          references: [{ identifier: 'urn:oid:later', sent: '2026-12-25T22:00:00Z' }, original],
        }),
      ],
    };
    await plugin.run('warnings');
    expect(plugin.alerts.map(({ options }) => [options.id, options.priority])).toEqual([
      ['urn:oid:first', 'normal'],
    ]);
  });

  it('drops a warning when it ends, was cancelled, or is only a test', async () => {
    const cancelled = feature({
      id: 'urn:oid:4',
      event: 'Flash Flood Warning',
      parameters: { VTEC: ['/O.CAN.KLOT.FF.W.0007.000000T0000Z-261226T0100Z/'] },
    });
    const test = feature({ id: 'urn:oid:5', status: 'Test', parameters: {} });
    const plugin = host(sources(feature({}), cancelled, test));
    await plugin.run();
    expect(plugin.items('warning').map(({ id }) => id)).toEqual(['KLOT.TO.W.0042']);
    plugin.setNow('2026-12-26T00:31:00Z');
    await plugin.run('watch');
    expect(plugin.items('warning')).toEqual([]);
    expect(plugin.signal('severe')).toBe(false);
  });

  it('puts danger first and shows a warning that has not begun without calling it in effect', async () => {
    const storm = feature({
      id: 'urn:oid:6',
      event: 'Winter Storm Warning',
      response: 'Prepare',
      onset: '2026-12-26T09:00:00Z',
      ends: '2026-12-27T04:00:00Z',
      parameters: { VTEC: ['/O.NEW.KLOT.WS.W.0009.261226T0900Z-261227T0400Z/'] },
    });
    const fog = feature({
      id: 'urn:oid:7',
      event: 'Dense Fog Advisory',
      parameters: { VTEC: ['/O.NEW.KLOT.FG.Y.0011.261225T2300Z-261226T0400Z/'] },
    });
    const plugin = host(sources(fog, storm));
    await plugin.run();
    expect(plugin.items('warning').map(({ id }) => id)).toEqual(['KLOT.WS.W.0009', 'KLOT.FG.Y.0011']);
    expect(first<Warning>(plugin, 'warning')).toMatchObject({ name: 'Winter Storm', advice: 'Avoid travel' });
    expect(plugin.alerts.map(({ options }) => [options.id, options.priority])).toEqual([
      ['KLOT.WS.W.0009', 'normal'],
    ]);
    expect(plugin.signal('severe')).toBe(false);
  });

  it('follows the settings for interruptions and advisories', async () => {
    const storm = feature({
      event: 'Winter Storm Warning',
      parameters: { VTEC: ['/O.NEW.KLOT.WS.W.0009.261225T2300Z-261227T0400Z/'] },
    });
    const fog = feature({
      event: 'Dense Fog Advisory',
      parameters: { VTEC: ['/O.NEW.KLOT.FG.Y.0011.261225T2300Z-261226T0400Z/'] },
    });
    const danger = host(sources(storm, fog, feature({})), {
      config: { interrupt: 'danger', advisories: false },
    });
    await danger.run('warnings');
    expect(danger.alerts.map(({ options }) => options.id)).toEqual(['KLOT.TO.W.0042']);
    expect(danger.items('warning').map(({ id }) => id)).toEqual(['KLOT.TO.W.0042', 'KLOT.WS.W.0009']);
    const never = host(sources(storm, feature({})), { config: { interrupt: 'never' } });
    await never.run('warnings');
    expect(never.alerts).toEqual([]);
  });

  it('uses the response type or a short first sentence when it knows no advice for the event', async () => {
    const plugin = host(
      sources(
        feature({ event: 'Dust Storm Warning', response: 'Avoid', parameters: {}, id: 'urn:oid:8' }),
        feature({
          event: 'Special Weather Statement',
          response: 'None',
          instruction: 'Slow down and allow extra time.\n\nMore text follows here.',
          parameters: {},
          id: 'urn:oid:9',
        }),
        feature({
          event: 'Marine Weather Statement',
          response: null,
          instruction: null,
          parameters: {},
          id: 'x',
        }),
      ),
    );
    await plugin.run('warnings');
    expect(plugin.items('warning').map(({ data }) => (data as Warning).advice)).toEqual([
      'Stay away from the area',
      'Slow down and allow extra time',
      '',
    ]);
  });

  it('treats a place outside the United States as not covered, and asks again only after a week', async () => {
    const plugin = host(
      { forecast: forecast(christmas), warnings: 400 },
      { place: { latitude: 51.5072, longitude: -0.1276, timezone: 'Europe/London' } },
    );
    const asked = () => plugin.requests.filter(({ url }) => url.hostname === 'api.weather.gov').length;
    await plugin.run();
    await plugin.run('warnings');
    expect(asked()).toBe(1);
    expect(plugin.logs).toEqual([]);
    expect(plugin.signal('severe')).toBeUndefined();
    expect(plugin.items('warning')).toEqual([]);
    plugin.setNow('2027-01-02T00:00:00Z');
    await plugin.run('warnings');
    expect(asked()).toBe(2);
  });

  it('reports a broken warning service and keeps the warning it already has', async () => {
    const live: Sources = sources(feature({}));
    const plugin = host(live);
    await plugin.run('warnings');
    live.warnings = 503;
    await expect(plugin.run('warnings')).rejects.toThrow(
      'Weather warnings could not be read from the National Weather Service (api.weather.gov answered 503). The wall tries again soon.',
    );
    expect(plugin.items('warning')).toHaveLength(1);
  });
});
