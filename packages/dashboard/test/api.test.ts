import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, pairWall, removeWall } from '../src/api.ts';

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
});
