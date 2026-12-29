import { randomInt } from 'node:crypto';

const letters = 'abcdefghjkmnpqrstuvwxyz';
const alphabet = `${letters}23456789`;
const nameLength = 10;
const namePattern = /^[abcdefghjkmnpqrstuvwxyz][abcdefghjkmnpqrstuvwxyz23456789]{9}$/;

function choose(pool: string, pick: (max: number) => number): string {
  const index = pick(pool.length);
  const character = pool[index];
  if (character === undefined) {
    throw new RangeError(`Pick returned ${index}, outside 0..${pool.length - 1}.`);
  }
  return character;
}

export function drawName(pick: (max: number) => number = (max) => randomInt(max)): string {
  let result = choose(letters, pick);
  while (result.length < nameLength) {
    result += choose(alphabet, pick);
  }
  return result;
}

export function isName(text: string): boolean {
  return namePattern.test(text);
}
