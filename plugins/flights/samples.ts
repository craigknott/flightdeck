import type { Sample } from '@flightdeck/sdk';
import type { Day, Flight, Scope } from './model.ts';

const moment = '2026-12-25T18:00:00Z';
const at = Date.parse(moment) - 4000;

const landing: Flight = {
  id: 'abeb7c',
  title: 'WN 1178',
  caption: 'Boeing 737-800',
  kind: 'Boeing 737-800',
  shape: 'jet',
  color: '#ffbf27',
  logo: null,
  journey: { from: 'OKC', to: 'MDW', cities: 'Oklahoma City to Chicago', progress: 0.94 },
  offset: { east: -4.1, north: -5.2 },
  at,
  track: 57,
  kmh: 533,
  altitude: 4450,
  climb: -1024,
  note: null,
  news: false,
};

const longHaul: Flight = {
  id: '86d5f8',
  title: 'JL 10',
  caption: 'Boeing 777-300ER',
  kind: 'Boeing 777-300ER',
  shape: 'jet',
  color: '#e60012',
  logo: null,
  journey: { from: 'NRT', to: 'ORD', cities: 'Tokyo to Chicago', progress: 0.985 },
  offset: { east: 2.4, north: 9.8 },
  at,
  track: 196,
  kmh: 498,
  altitude: 9175,
  climb: -1408,
  note: null,
  news: false,
};

const longest: Flight = {
  id: 'a9f2c6',
  title: 'CKS8124X',
  caption: 'Boeing 747-400 Dreamlifter freighter',
  kind: 'Boeing 747-400 Dreamlifter freighter',
  shape: 'jet',
  color: '#d8202f',
  logo: null,
  journey: {
    from: 'KSFO',
    to: 'KSLC',
    cities: 'San Francisco to Salt Lake City',
    progress: 0.41,
  },
  offset: { east: -38.7, north: 51.2 },
  at,
  track: 331,
  kmh: 1012,
  altitude: 43000,
  climb: 4672,
  note: 'large',
  news: false,
};

const trainer: Flight = {
  id: 'ac62fc',
  title: 'N172SP',
  caption: 'Small private aircraft',
  kind: 'Cessna 172',
  shape: 'light',
  color: null,
  logo: null,
  journey: null,
  offset: { east: 0.9, north: 0.7 },
  at,
  track: 38,
  kmh: 167,
  altitude: 2300,
  climb: 192,
  note: null,
  news: false,
};

const tanker: Flight = {
  id: 'ae01c5',
  title: 'RCH4539',
  caption: 'US Air Force',
  kind: 'KC-135 Stratotanker',
  shape: 'jet',
  color: null,
  logo: null,
  journey: null,
  offset: { east: -11.2, north: 3.1 },
  at,
  track: 262,
  kmh: 741,
  altitude: 24000,
  climb: 0,
  note: 'military',
  news: false,
};

const helicopter: Flight = {
  id: 'adc6a4',
  title: 'N145ME',
  caption: 'Helicopter',
  kind: 'Airbus H145',
  shape: 'helicopter',
  color: null,
  logo: null,
  journey: null,
  offset: { east: -0.4, north: 0.3 },
  at,
  track: 104,
  kmh: 243,
  altitude: 1100,
  climb: -320,
  note: 'low',
  news: false,
};

const emergency: Flight = {
  id: 'a0b802',
  title: 'UA 2481',
  caption: 'Emergency code 7700',
  kind: 'Airbus A321neo',
  shape: 'jet',
  color: '#2f6bff',
  logo: null,
  journey: { from: 'ORD', to: 'DEN', cities: 'Chicago to Denver', progress: 0.03 },
  offset: { east: -17.6, north: 2.2 },
  at,
  track: 88,
  kmh: 472,
  altitude: 6475,
  climb: -1472,
  note: 'emergency',
  news: true,
};

const taxiing: Flight = {
  id: 'ad6b0f',
  title: 'AA 2152',
  caption: 'American',
  kind: 'Boeing 737-800',
  shape: 'jet',
  color: '#0078d2',
  logo: null,
  journey: null,
  offset: { east: -1.1, north: 0.6 },
  at,
  track: 270,
  kmh: 64,
  altitude: null,
  climb: 0,
  note: null,
  news: false,
};

export const flightSamples: readonly Sample<Flight>[] = [
  { name: 'Landing nearby', data: landing, now: moment },
  { name: 'Long flight', data: longHaul, now: moment },
  { name: 'Longest names', data: longest, now: moment },
  { name: 'Private aircraft', data: trainer, now: moment },
  { name: 'Military', data: tanker, now: moment },
  { name: 'Low helicopter', data: helicopter, now: moment },
  { name: 'Emergency', data: emergency, now: moment },
  { name: 'On the ground', data: taxiing, now: moment },
];

export const scopeSamples: readonly Sample<Scope>[] = [
  {
    name: 'Busy sky',
    now: moment,
    data: {
      reachKm: 20,
      reach: '20 km',
      airports: [
        { code: 'ORD', offset: { east: -8, north: 6 } },
        { code: 'MDW', offset: { east: -3, north: -7 } },
      ],
      blips: [
        { offset: { east: -4.1, north: -5.2 }, at, track: 57, kmh: 533, marked: false },
        { offset: { east: 2.4, north: 9.8 }, at, track: 196, kmh: 498, marked: true },
        { offset: { east: 10.2, north: -2.1 }, at, track: 310, kmh: 620, marked: false },
        { offset: { east: -11.4, north: 3.1 }, at, track: 262, kmh: 741, marked: false },
      ],
      nearest: { title: 'WN 1178', kind: 'Boeing 737-800' },
    },
  },
  {
    name: 'Clear sky',
    now: moment,
    data: {
      reachKm: 120,
      reach: '120 km',
      airports: [{ code: 'KSFO', offset: { east: 15, north: -12 } }],
      blips: [],
      nearest: null,
    },
  },
];

export const daySamples: readonly Sample<Day>[] = [
  {
    name: 'Busy day',
    now: moment,
    data: {
      count: 184,
      hours: [4, 2, 1, 1, 2, 5, 11, 15, 18, 16, 14, 15, 19, 17, 15, 12, 10, 7, 0, 0, 0, 0, 0, 0],
      hour: 17,
      highest: { value: 43000, who: 'BA 295' },
      fastest: { value: 1042, who: 'JL 10' },
      farthest: { value: 10120, who: 'NRT' },
      rare: 'Boeing 747-400 Dreamlifter',
    },
  },
  {
    name: 'Quiet morning',
    now: moment,
    data: {
      count: 3,
      hours: [0, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      hour: 6,
      highest: null,
      fastest: null,
      farthest: null,
      rare: null,
    },
  },
];
