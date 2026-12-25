import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobRunner } from '../src/jobs.ts';

beforeEach(() => vi.useFakeTimers({ now: Date.parse('2026-12-25T18:00:00Z') }));
afterEach(() => vi.useRealTimers());

function make(run: (signal: AbortSignal) => unknown, options: Record<string, unknown> = {}) {
  const stopper = new AbortController();
  const state = { off: false };
  const errors: unknown[] = [];
  const runner = new JobRunner({
    plugin: 'test',
    id: 'job',
    options: { every: '1m', ...options },
    run,
    stopping: stopper.signal,
    isOff: () => state.off,
    describe: String,
    report: (message) => errors.push(message),
    changed: () => undefined,
  });
  return { runner, stopper, state, errors };
}

describe('jobs', () => {
  it('runs soon after the start and then at its pace', async () => {
    const run = vi.fn();
    const { runner } = make(run);
    runner.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('never runs twice at the same time', async () => {
    let running = 0;
    let most = 0;
    const { runner } = make(
      async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 30_000));
        running -= 1;
      },
      { every: '1s' },
    );
    runner.start();
    await vi.advanceTimersByTimeAsync(5000);
    runner.refresh();
    runner.refresh();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(most).toBe(1);
  });

  it('runs again right away when a refresh came during a run', async () => {
    const run = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    });
    const { runner } = make(run, { every: '1h' });
    runner.refresh();
    await vi.advanceTimersByTimeAsync(5000);
    runner.refresh();
    await vi.advanceTimersByTimeAsync(7000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('tries again after a failure, waits longer each time, and recovers', async () => {
    let fail = true;
    const run = vi.fn(() => {
      if (fail) throw new Error('no answer');
    });
    const { runner, errors } = make(run, { every: '1h' });
    runner.refresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.state).toMatchObject({ failures: 1, error: 'Error: no answer' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(runner.state).toMatchObject({ failures: 0, error: null });
    expect(errors).toHaveLength(2);
  });

  it('gives up on a run that takes too long, even when the run ignores the signal', async () => {
    const { runner } = make(() => new Promise(() => undefined), { every: '1h', timeout: '5s' });
    runner.refresh();
    await vi.advanceTimersByTimeAsync(5001);
    expect(runner.state).toMatchObject({ running: false, error: 'Error: took longer than 5 s' });
  });

  it('waits while the wall is off and catches up when it is on again', async () => {
    const run = vi.fn();
    const { runner, state } = make(run);
    state.off = true;
    runner.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run).not.toHaveBeenCalled();
    state.off = false;
    runner.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps running while the wall is off when the job asks for that', async () => {
    const run = vi.fn();
    const { runner, state } = make(run, { whileOff: true });
    state.off = true;
    runner.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('stops for good', async () => {
    const run = vi.fn();
    const { runner, stopper } = make(run);
    runner.start();
    stopper.abort();
    runner.stop();
    runner.refresh();
    runner.wake();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
