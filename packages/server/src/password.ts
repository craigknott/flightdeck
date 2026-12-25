import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const passwordRecord = z.object({
  salt: z.string(),
  hash: z.string(),
  cost: z
    .int()
    .min(1024)
    .max(2 ** 20),
});

export type PasswordRecord = z.output<typeof passwordRecord>;

export const shortestPassword = 10;
export const longestPassword = 200;
const [blockSize, length] = [8, 32];
const mostWaiting = 4;
let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

export class BusyError extends Error {
  override readonly name = 'BusyError';
}

function derive(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const options = { N: cost, r: blockSize, p: 1, maxmem: 256 * cost * blockSize };
    scrypt(password.normalize('NFKC'), salt, length, options, (cause, key) =>
      cause ? reject(cause) : resolve(key),
    );
  });
}

async function inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
  if (waiting >= mostWaiting) throw new BusyError('Too many people sign in at once. Try again in a moment.');
  waiting += 1;
  const mine = last.then(run, run);
  last = mine.catch(() => undefined);
  try {
    return await mine;
  } finally {
    waiting -= 1;
  }
}

export async function hashPassword(password: string, cost: number): Promise<PasswordRecord> {
  const salt = randomBytes(16);
  const hash = await inTurn(() => derive(password, salt, cost));
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), cost };
}

export async function isPassword(password: string, record: PasswordRecord): Promise<boolean> {
  const { salt, hash, cost } = record;
  const found = await inTurn(() => derive(password, Buffer.from(salt, 'base64'), cost));
  const wanted = Buffer.from(hash, 'base64');
  return found.length === wanted.length && timingSafeEqual(found, wanted);
}
