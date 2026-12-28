import { describe, expect, it } from 'vitest';
import {
  cardMessage,
  fadeMessage,
  lightMessage,
  offerMessage,
  pictureBytes,
  pictureMessage,
  timeMessage,
} from '../src/wire.ts';
import { clockCard, listen, plainPicture, rowsIn, weatherCard, withRow } from './support/wall.ts';

describe('messages to the wall', () => {
  it('sends the whole picture first and only the changed rows after it', () => {
    const first = plainPicture(1);
    const whole = pictureMessage(undefined, first);
    expect(whole).toHaveLength(3 + 8 + pictureBytes);
    const second = withRow(withRow(withRow(first, 0, 7), 5, 8), 63, 9);
    const [part] = listen(pictureMessage(first, second) ?? Buffer.alloc(0));
    expect(rowsIn(part?.body ?? Buffer.alloc(8))).toEqual([0, 5, 63]);
    expect(part?.body).toHaveLength(8 + 3 * 256);
  });

  it('says how long a wall fades, in hundredths of a second and at most one second', () => {
    expect(fadeMessage(0.45)).toEqual(Buffer.from([0x56, 1, 0, 45]));
    expect(fadeMessage(0.001)).toEqual(Buffer.from([0x56, 1, 0, 1]));
    expect(fadeMessage(3)).toEqual(Buffer.from([0x56, 1, 0, 100]));
  });

  it('sends nothing when the picture is the same', () => {
    expect(pictureMessage(plainPicture(4), plainPicture(4))).toBeUndefined();
  });

  it('refuses a picture with the wrong size', () => {
    expect(() => pictureMessage(undefined, new Uint8Array(100))).toThrow('16384');
  });

  it.each([
    ['America/Chicago', '2026-12-25T18:00:00Z', -6 * 3600],
    ['America/Chicago', '2026-07-04T18:00:00Z', -5 * 3600],
    ['Asia/Kolkata', '2026-12-25T18:00:00Z', 5.5 * 3600],
    ['Pacific/Kiritimati', '2026-12-25T18:00:00Z', 14 * 3600],
  ])('sends the time and the offset of %s at %s', (timezone, at, offset) => {
    const now = Date.parse(at);
    const [heard] = listen(timeMessage(now + 999, timezone));
    expect(heard?.kind).toBe('T');
    expect(heard?.body.readUInt32LE(0)).toBe(now / 1000);
    expect(heard?.body.readInt32LE(4)).toBe(offset);
  });

  it.each([
    [70, 70],
    [-5, 0],
    [250, 100],
    [33.4, 33],
  ])('sends the light %d as %d', (wish, sent) => {
    expect(listen(lightMessage(wish))[0]?.body).toEqual(Buffer.from([sent]));
  });

  it('keeps a firmware offer inside the 111 bytes that the wall can read', () => {
    const [heard] = listen(offerMessage({ version: '10.20.300', sha256: 'a'.repeat(64), size: 3_000_000 }));
    expect(heard?.body.toString('latin1')).toBe(`10.20.300 ${'a'.repeat(64)} 3000000`);
    expect(heard?.body.length).toBeLessThan(112);
  });

  it('describes a clock in a few bytes instead of a picture', () => {
    const [heard] = listen(cardMessage(clockCard()));
    const body = heard?.body ?? Buffer.alloc(0);
    expect(heard?.kind).toBe('P');
    expect([...body.subarray(0, 2)]).toEqual([1, 1]);
    expect(body.readUInt32LE(2)).toBe(Date.parse('2026-12-26T06:01:00Z') / 1000);
    expect([6, 8, 10, 12].map((at) => body.readUInt16LE(at))).toEqual([0xffff, 0xf800, 0x07e0, 0x001f]);
    expect(body.readUInt8(14)).toBe(3);
    expect(body.subarray(15).toString('latin1')).toBe('FRIDAY\0DEC 25\0');
  });

  it('describes the weather, and says which numbers are missing', () => {
    const whole = listen(cardMessage(weatherCard()))[0]?.body ?? Buffer.alloc(0);
    expect([...whole.subarray(0, 2)]).toEqual([1, 2]);
    expect(whole.readUInt8(14)).toBe(8);
    expect(whole.readUInt8(15)).toBe(3);
    expect([16, 18, 20, 22].map((at) => whole.readInt16LE(at))).toEqual([-18, -40, -12, -25]);
    expect(whole.subarray(24).toString('latin1')).toBe('Heavy snow\0NW 73 mph\0');
    const bare = listen(cardMessage(weatherCard({ feels: null, high: null, low: null })))[0]?.body;
    expect(bare?.readUInt8(15)).toBe(0);
  });

  it('keeps the longest card inside the 111 bytes that the wall can read', () => {
    const long = weatherCard({ words: 'w'.repeat(24), wind: 'x'.repeat(24) });
    expect(listen(cardMessage(long))[0]?.body.length).toBeLessThanOrEqual(111);
  });
});
