import { parentPort, workerData } from 'node:worker_threads';
import { readCalendar, type Scope } from './feed.ts';

export interface Task {
  readonly bytes: Uint8Array;
  readonly scope: Scope;
  readonly skip: readonly string[];
}

const { bytes, scope, skip } = workerData as Task;
const reading = readCalendar(new TextDecoder().decode(bytes), scope, {
  skip,
  onRule: (uid) => parentPort?.postMessage({ type: 'rule', uid }),
});
parentPort?.postMessage({ type: 'done', reading });
