import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { root } from './pictures.ts';

const source = (name: string) => readFileSync(join(root, 'packages/server/src', name), 'utf8');
const files: Readonly<Record<string, string>> = {
  Hub: source('hub.ts'),
  NumberBook: source('numbers.ts'),
  Deck: source('deck.ts'),
  Vault: source('vault.ts'),
  Access: source('access.ts'),
};
const [hub, wallServer] = [source('hub.ts'), source('wall-server.ts')];
const outsideTheServer = ['`ForgetKey`', '`Crash`'];

const readme = readFileSync(join(root, 'formal/README.md'), 'utf8');
const map = readme.slice(
  readme.indexOf('### From the model to the rules and the code'),
  readme.indexOf('The variables that only record history'),
);
const rows = map
  .split('\n')
  .filter((line) => line.startsWith('| `'))
  .map((line) => line.split('|').map((cell) => cell.trim()))
  .map((cells) => ({ step: cells[1] ?? '', code: cells[4] ?? '' }));

function isThere(token: string): boolean {
  const [owner = '', part = ''] = token.split('.');
  if (token.startsWith('/')) return wallServer.includes(`'${token}'`);
  if (owner === 'keys') return new RegExp(String.raw`\bkeys\??\.${part}\(`).test(hub);
  const file = files[owner];
  return file !== undefined && new RegExp(String.raw`^  (?:private |get )?${part}\(`, 'm').test(file);
}

const named = (code: string) =>
  [...code.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '').filter((token) => /^\/|\w\.\w/.test(token));

describe('the map from the pairing model to the code', () => {
  it('has a row for every step that the server takes', () => {
    expect(rows.length).toBeGreaterThanOrEqual(18);
    const empty = rows.filter(({ code }) => named(code).length === 0).map(({ step }) => step);
    expect(empty).toEqual(outsideTheServer);
  });

  it('names only parts that are in the code', () => {
    const missing = rows.flatMap(({ code }) => named(code)).filter((token) => !isThere(token));
    expect(missing).toEqual([]);
  });

  it('finds a part that is gone', () => {
    expect(isThere('Hub.pair')).toBe(true);
    expect(isThere('NumberBook.hasRation')).toBe(true);
    expect(isThere('keys.hold')).toBe(true);
    expect(isThere('/firmware.bin')).toBe(true);
    expect(isThere('Hub.pairs')).toBe(false);
    expect(isThere('Vault.pair')).toBe(false);
    expect(isThere('keys.keep')).toBe(false);
    expect(isThere('/firmware')).toBe(false);
  });
});
