import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  approveWall,
  dismissWall,
  isConsistentPairWallAnswer,
  pairWall,
  readFirmwareStatus,
  readPairWallResponse,
  readWallsUpdate,
  removeWall,
  updateWall,
} from '../src/api.ts';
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

function answerWithText(status: number, text: string, contentType = 'text/plain'): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(text, { status, headers: { 'Content-Type': contentType } }))),
  );
}

function answerWith(status: number, body: unknown): void {
  answerWithText(status, JSON.stringify(body), 'application/json');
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
  it('carries the wall list of the answer, with its message and status, for every server error shape and drops it when error is missing or ok or an invalid state is present', async () => {
    answerWith(503, { error: 'The pairing could not be saved.', state: 'failed', ...list });
    const failure = await failureOf(() => pairWall('592814', 'Office Wall', true));
    expect(failure.status).toBe(503);
    expect(failure.message).toBe('The pairing could not be saved.');
    expect(failure.walls).toEqual(list);

    answerWith(404, { error: 'No waiting wall shows that number.', state: 'unknown', ...list });
    expect((await failureOf(() => pairWall('592814', 'Office Wall'))).walls).toEqual(list);

    const nonPairList = { ...list, pairByNumber: false, waiting: { total: 0, numbered: 0 } };
    answerWith(409, { error: 'This server does not pair walls by number.', ...nonPairList });
    expect((await failureOf(() => pairWall('592814', 'Office Wall'))).walls).toEqual(nonPairList);

    answerWith(500, { error: 'Something went wrong.', ...list });
    expect((await failureOf(() => removeWall('ab12cd'))).walls).toEqual(list);

    for (const badPairError of [
      { status: 503, body: { ok: true, state: 'sent', id: 'ab12cd', ...list, walls: [wall] } },
      { status: 503, body: { error: 'Bad.', ok: true, ...list } },
      { status: 503, body: { error: 'Bad.', ok: false, ...list } },
      { status: 503, body: { error: '', ...list } },
      { status: 503, body: { ...list } },
      { status: 503, body: { error: 'Bad.', state: 'sent', ...list } },
      { status: 503, body: { error: 'Bad.', state: 'confirm', ...list } },
      { status: 404, body: { error: 'Bad.', state: 'failed', ...list } },
      { status: 503, body: { error: 'Bad.', state: 'unknown', ...list } },
      { status: 503, body: { error: 'Bad.', state: 'failed', ...nonPairList } },
      { status: 404, body: { error: 'Bad.', state: 'unknown', ...nonPairList } },
    ]) {
      answerWith(badPairError.status, badPairError.body);
      expect(
        (await failureOf(() => pairWall('592814', 'Office Wall', true))).walls,
        JSON.stringify(badPairError),
      ).toBeUndefined();
    }

    for (const nonPairState of ['sent', 'confirm', 'failed', 'unknown']) {
      answerWith(503, { error: 'Something went wrong.', state: nonPairState, ...list });
      expect((await failureOf(() => removeWall('ab12cd'))).walls, nonPairState).toBeUndefined();
    }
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
      id: 'ef34ab',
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

  it('refuses a list with duplicate wall ids or waiting.numbered above waiting.total', () => {
    const waitingCopy: WallInfo = { ...wall, connected: false, pairing: 'waiting' };
    expect(read([wall, waitingCopy])).toBeUndefined();
    expect(read([wall, { ...wall, id: 'ef34ab' }])).toBeDefined();

    expect(readWallsUpdate({ ...list, waiting: { total: 2, numbered: 2 } })).toBeDefined();
    expect(readWallsUpdate({ ...list, waiting: { total: 2, numbered: 0 } })).toBeDefined();
    expect(readWallsUpdate({ ...list, waiting: { total: 2, numbered: 3 } })).toBeUndefined();
    expect(readWallsUpdate({ ...list, waiting: { total: 0, numbered: 1 } })).toBeUndefined();
  });
});

describe('the check of a successful wall change answer', () => {
  const calls: readonly { readonly name: string; readonly run: () => Promise<unknown> }[] = [
    { name: 'pairWall', run: () => pairWall('592814', 'Office Wall') },
    { name: 'pairWall again', run: () => pairWall('592814', 'Office Wall', true) },
    { name: 'approveWall', run: () => approveWall('ab12cd', 'Office Wall', '192.168.1.50') },
    { name: 'updateWall name', run: () => updateWall('ab12cd', { name: 'Hall Wall' }) },
    {
      name: 'updateWall location',
      run: () => updateWall('ab12cd', { location: { latitude: 52.1, longitude: 4.3 } }),
    },
    { name: 'updateWall firmware', run: () => updateWall('ab12cd', { update: '0.6.1' }) },
    { name: 'dismissWall', run: () => dismissWall('ab12cd') },
    { name: 'removeWall', run: () => removeWall('ab12cd') },
  ];

  it.each(calls)(
    '$name throws an ApiError without a list when status 200 cannot be read',
    async ({ run }) => {
      for (const give of [
        () => answerWithText(200, ''),
        () => answerWithText(200, 'not json'),
        () =>
          answerWith(200, {
            ok: true,
            state: 'sent',
            id: 'ab12cd',
            ...list,
            walls: [null],
          }),
        () => answerWith(200, 'ok'),
        () => answerWith(200, []),
      ]) {
        give();
        const failure = await failureOf(run);
        expect(failure.status).toBe(200);
        expect(failure.message).toBe("The server's answer could not be read.");
        expect(failure.walls).toBeUndefined();
      }
    },
  );

  it('accepts valid wall change answers and rejects unknown or contradictory pairing answers without keeping the list', async () => {
    const waitingWall: WallInfo = { ...wall, connected: false, pairing: 'waiting' };
    const sentWalls = { ...list, walls: [waitingWall] };
    const validWalls = { ...list, walls: [wall] };

    answerWith(200, { ok: true, state: 'sent', id: 'ab12cd', ...sentWalls });
    expect(await pairWall('592814', 'Office Wall')).toEqual({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      ...sentWalls,
    });
    expect(await pairWall('592814', 'Office Wall', true)).toEqual({
      ok: true,
      state: 'sent',
      id: 'ab12cd',
      ...sentWalls,
    });

    answerWith(200, { ok: false, state: 'confirm', id: 'ab12cd', name: 'Office Wall', ...validWalls });
    expect(await pairWall('592814', 'Office Wall')).toEqual({
      ok: false,
      state: 'confirm',
      id: 'ab12cd',
      name: 'Office Wall',
      ...validWalls,
    });

    answerWith(200, { ok: false, state: 'confirm', id: 'ab12cd', name: 'Office Wall', ...validWalls });
    const confirmOnAgain = await failureOf(() => pairWall('592814', 'Office Wall', true));
    expect(confirmOnAgain.message).toBe("The server's answer could not be read.");
    expect(confirmOnAgain.walls).toBeUndefined();

    for (const badPair of [
      { ok: true, ...sentWalls },
      { ok: true, state: 'unknown', id: 'ab12cd', ...sentWalls },
      { ok: true, state: 'failed', id: 'ab12cd', ...sentWalls },
      { ok: true, state: 'sent', id: '', ...sentWalls },
      { ok: true, state: 'sent', id: 'ab12cd', ...validWalls },
      { ok: true, state: 'sent', id: 'ef34ab', ...sentWalls },
      { ok: true, state: 'sent', id: 'ab12cd', ...list, walls: [] },
      { ok: false, state: 'confirm', id: 'ab12cd', ...validWalls },
      { ok: false, state: 'confirm', id: 'ef34ab', name: 'Office Wall', ...validWalls },
      { ok: false, state: 'confirm', id: 'ab12cd', name: 'Office Wall', ...list, walls: [] },
    ]) {
      answerWith(200, badPair);
      const failure = await failureOf(() => pairWall('592814', 'Office Wall'));
      expect(failure.message).toBe("The server's answer could not be read.");
      expect(failure.walls).toBeUndefined();
    }

    answerWith(200, { ok: true, ...validWalls });
    expect(await approveWall('ab12cd', 'Office Wall')).toEqual({ ok: true, ...validWalls });
    expect(await updateWall('ab12cd', { name: 'Office Wall' })).toEqual({ ok: true, ...validWalls });
    expect(await dismissWall('ab12cd')).toEqual({ ok: true, ...validWalls });
    expect(await removeWall('ab12cd')).toEqual({ ok: true, ...validWalls });
  });

  it('checks pairing answers against the request without React', () => {
    const waitingWall: WallInfo = { ...wall, connected: false, pairing: 'waiting' };
    const stalledWall: WallInfo = { ...wall, connected: false, pairing: 'stalled' };
    const sentWaiting = {
      ok: true as const,
      state: 'sent' as const,
      id: 'ab12cd',
      ...list,
      walls: [waitingWall],
    };
    const sentStalled = {
      ok: true as const,
      state: 'sent' as const,
      id: 'ab12cd',
      ...list,
      walls: [stalledWall],
    };
    const sentNullPairing = {
      ok: true as const,
      state: 'sent' as const,
      id: 'ab12cd',
      ...list,
      walls: [wall],
    };
    const sentMissingWall = {
      ok: true as const,
      state: 'sent' as const,
      id: 'ef34ab',
      ...list,
      walls: [waitingWall],
    };
    const confirmPresent = {
      ok: false as const,
      state: 'confirm' as const,
      id: 'ab12cd',
      name: 'Office Wall',
      ...list,
      walls: [wall],
    };
    const confirmMissingWall = {
      ok: false as const,
      state: 'confirm' as const,
      id: 'ef34ab',
      name: 'Office Wall',
      ...list,
      walls: [wall],
    };

    expect(isConsistentPairWallAnswer({ again: false }, sentWaiting)).toBe(true);
    expect(isConsistentPairWallAnswer({ again: true }, sentWaiting)).toBe(true);
    expect(isConsistentPairWallAnswer({ again: false }, sentStalled)).toBe(true);
    expect(isConsistentPairWallAnswer({ again: false }, sentNullPairing)).toBe(false);
    expect(isConsistentPairWallAnswer({ again: true }, sentNullPairing)).toBe(false);
    expect(isConsistentPairWallAnswer({ again: false }, sentMissingWall)).toBe(false);

    expect(isConsistentPairWallAnswer({ again: false }, confirmPresent)).toBe(true);
    expect(isConsistentPairWallAnswer({ again: true }, confirmPresent)).toBe(false);
    expect(isConsistentPairWallAnswer({ again: false }, confirmMissingWall)).toBe(false);
    expect(isConsistentPairWallAnswer({ again: false }, { ...sentWaiting, pairByNumber: false })).toBe(false);
    expect(isConsistentPairWallAnswer({ again: true }, { ...sentWaiting, pairByNumber: false })).toBe(false);
    expect(isConsistentPairWallAnswer({ again: false }, { ...confirmPresent, pairByNumber: false })).toBe(
      false,
    );

    expect(readPairWallResponse(sentWaiting, { again: true })).toEqual(sentWaiting);
    expect(readPairWallResponse({ ...sentWaiting, pairByNumber: false }, { again: true })).toBeUndefined();
    expect(readPairWallResponse(sentNullPairing, { again: true })).toBeUndefined();
    expect(readPairWallResponse(confirmPresent, { again: false })).toEqual(confirmPresent);
    expect(
      readPairWallResponse({ ...confirmPresent, pairByNumber: false }, { again: false }),
    ).toBeUndefined();
    expect(readPairWallResponse(confirmPresent, { again: true })).toBeUndefined();
    expect(readPairWallResponse(confirmMissingWall, { again: false })).toBeUndefined();
  });
});

describe('the check of firmware status', () => {
  it('accepts null and whole firmware offers and rejects malformed values', () => {
    expect(readFirmwareStatus({ available: null, error: null })).toEqual({ available: null, error: null });
    expect(readFirmwareStatus({ available: null, error: 'Bad archive' })).toEqual({
      available: null,
      error: 'Bad archive',
    });
    const offer = { version: '0.6.1', sha256: 'abc123def456', size: 204_800 };
    expect(readFirmwareStatus({ available: offer, error: null })).toEqual({ available: offer, error: null });

    for (const bad of [
      null,
      undefined,
      {},
      [],
      '0.6.1',
      { available: null },
      { error: null },
      { available: null, error: 7 },
      { available: null, error: {} },
      { available: [], error: null },
      { available: {}, error: null },
      { available: { sha256: 'abc', size: 100 }, error: null },
      { available: { version: '0.6.1', size: 100 }, error: null },
      { available: { version: '0.6.1', sha256: 'abc' }, error: null },
      { available: { version: '', sha256: 'abc', size: 100 }, error: null },
      { available: { version: '0.6.1', sha256: '', size: 100 }, error: null },
      { available: { version: '0.6.1', sha256: 'abc', size: -1 }, error: null },
      { available: { version: '0.6.1', sha256: 'abc', size: 1.5 }, error: null },
      { available: { version: '0.6.1', sha256: 'abc', size: Number.NaN }, error: null },
    ]) {
      expect(readFirmwareStatus(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});
