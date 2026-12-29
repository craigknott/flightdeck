import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, pairWall, readWallsUpdate, removeWall } from '../src/api.ts';
import type { WallInfo } from '../src/types.ts';

const wall: WallInfo = {
  id: 'ab12cd',
  name: 'Office Wall',
  location: { latitude: 52.1, longitude: 4.3 },
  approved: true,
  moved: false,
  number: null,
  connected: true,
  seen: 1,
  address: '192.168.1.50',
  version: '0.6.0',
  signal: -50,
  heap: 100_000,
  lowestHeap: 90_000,
  largestBlock: 60_000,
  channel: 6,
  rejoins: 0,
  dropReason: 0,
  uptime: 60,
  slowest: null,
  theme: 'stored',
  starts: null,
  update: null,
  pictures: 10,
  cards: null,
  bytes: 1000,
  caps: ['hmac'],
  secured: true,
  lostKey: false,
  bound: true,
  pairing: null,
};

const list = {
  walls: [],
  pairByNumber: true,
  waiting: { total: 1, numbered: 1 },
  wallsOrder: { start: 9, n: 4 },
};

function answerWith(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
      ),
    ),
  );
}

async function failureOf(call: () => Promise<unknown>): Promise<ApiError> {
  try {
    await call();
  } catch (cause) {
    if (cause instanceof ApiError) return cause;
    throw cause;
  }
  throw new Error('The request did not fail.');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the error of a failed request', () => {
  it('carries the wall list of the answer, with its message and status', async () => {
    answerWith(503, { error: 'The pairing could not be saved.', state: 'failed', ...list });
    const failure = await failureOf(() => pairWall('592814', 'Office Wall', true));
    expect(failure.status).toBe(503);
    expect(failure.message).toBe('The pairing could not be saved.');
    expect(failure.walls).toEqual(list);

    answerWith(500, { error: 'Something went wrong.', ...list });
    expect((await failureOf(() => removeWall('ab12cd'))).walls).toEqual(list);
  });

  it('carries no list when the answer has none, or one that cannot be read', async () => {
    answerWith(403, { error: 'Not allowed.' });
    const refused = await failureOf(() => removeWall('ab12cd'));
    expect(refused.message).toBe('Not allowed.');
    expect(refused.walls).toBeUndefined();

    for (const wallsOrder of [undefined, { start: 9 }, { start: 0, n: 4 }, { start: 9, n: 1.5 }, 'newest']) {
      answerWith(503, { error: 'The pairing could not be saved.', ...list, wallsOrder });
      const failure = await failureOf(() => pairWall('592814', 'Office Wall'));
      expect(failure.message).toBe('The pairing could not be saved.');
      expect(failure.walls).toBeUndefined();
    }

    answerWith(503, { error: 'The pairing could not be saved.', ...list, walls: 'none' });
    expect((await failureOf(() => pairWall('592814', 'Office Wall'))).walls).toBeUndefined();
  });

  it('carries no list when one entry of the list is not a wall', async () => {
    answerWith(503, { error: 'The pairing could not be saved.', ...list, walls: [wall] });
    expect((await failureOf(() => pairWall('592814', 'Office Wall'))).walls).toEqual({
      ...list,
      walls: [wall],
    });

    for (const entry of [null, 'ab12cd', [], {}, { id: 'ab12cd' }]) {
      answerWith(503, { error: 'The pairing could not be saved.', ...list, walls: [wall, entry] });
      const failure = await failureOf(() => pairWall('592814', 'Office Wall'));
      expect(failure.message).toBe('The pairing could not be saved.');
      expect(failure.walls).toBeUndefined();
    }
  });
});

describe('the check of a list of walls', () => {
  const read = (walls: readonly unknown[]) => readWallsUpdate({ ...list, walls });

  it('takes whole walls, with and without the values that may be null', () => {
    const bare: WallInfo = {
      ...wall,
      name: null,
      location: null,
      number: '123 456',
      address: null,
      version: null,
      signal: null,
      heap: null,
      lowestHeap: null,
      largestBlock: null,
      channel: null,
      rejoins: null,
      dropReason: null,
      uptime: null,
      theme: null,
      starts: 'power',
      update: '0.6.1',
      cards: 4,
      caps: [],
      pairing: 'stalled',
    };
    expect(read([wall, bare])?.walls).toEqual([wall, bare]);
    expect(read([])?.walls).toEqual([]);
  });

  it('refuses a list with an entry that lacks a value or has one of a wrong kind', () => {
    for (const key of Object.keys(wall) as (keyof WallInfo)[]) {
      const lacking: Record<string, unknown> = { ...wall };
      delete lacking[key];
      expect(read([wall, lacking]), `without ${key}`).toBeUndefined();
      expect(read([{ ...wall, [key]: undefined }]), `${key} undefined`).toBeUndefined();
      expect(read([{ ...wall, [key]: { odd: true } }]), `${key} an object`).toBeUndefined();
    }
    for (const changed of [
      { id: '' },
      { id: 7 },
      { name: 7 },
      { approved: 'yes' },
      { connected: null },
      { seen: null },
      { seen: Number.NaN },
      { signal: '-50' },
      { location: { latitude: 52.1 } },
      { location: { latitude: '52.1', longitude: 4.3 } },
      { location: [52.1, 4.3] },
      { theme: 'painted' },
      { pairing: 'paired' },
      { pairing: false },
      { caps: 'hmac' },
      { caps: ['hmac', 7] },
    ]) {
      expect(read([{ ...wall, ...changed }]), JSON.stringify(changed)).toBeUndefined();
    }
  });
});
