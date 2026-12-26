import { setTimeout as pause } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { Reading, Scope } from './feed.ts';
import type { Task } from './worker.ts';

type Note = { type: 'rule'; uid: string } | { type: 'done'; reading: Reading };
type Outcome = { reading: Reading } | { stuck: string | undefined };

const beat = 250;
const mostStuck = 3;

async function attempt(task: Task, signal: AbortSignal, patience: number): Promise<Outcome> {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: task });
  const watch = new AbortController();
  let [notes, rule]: [number, string | undefined] = [0, undefined];
  const finished = new Promise<Outcome>((resolve, reject) => {
    worker.on('message', (note: Note) => {
      notes += 1;
      if (note.type === 'done') resolve({ reading: note.reading });
      else rule = note.uid;
    });
    worker.on('error', reject);
    worker.on('exit', () => reject(new Error('the reader stopped early')));
  });
  const stalled = async (): Promise<Outcome> => {
    const stop = AbortSignal.any([signal, watch.signal]);
    for (let [seen, quiet] = [notes, 0]; quiet < patience; seen = notes) {
      try {
        await pause(beat, undefined, { signal: stop });
      } catch (cause) {
        if (signal.aborted && signal.reason !== undefined) throw signal.reason;
        throw cause;
      }
      quiet = notes === seen ? quiet + beat : 0;
    }
    return { stuck: rule };
  };
  const waiting = stalled();
  waiting.catch(() => undefined);
  try {
    return await Promise.race([finished, waiting]);
  } finally {
    watch.abort();
    await worker.terminate();
  }
}

export async function readInBackground(
  bytes: Uint8Array,
  scope: Scope,
  signal: AbortSignal,
  patience = 5000,
): Promise<Reading> {
  const skip: string[] = [];
  for (;;) {
    const outcome = await attempt({ bytes, scope, skip }, signal, patience);
    if ('reading' in outcome) return outcome.reading;
    if (outcome.stuck === undefined || skip.length >= mostStuck) throw new Error('it takes too long to read');
    skip.push(outcome.stuck);
  }
}
