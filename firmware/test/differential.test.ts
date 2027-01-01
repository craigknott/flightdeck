import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taggedPipe } from '../../packages/server/src/link.ts';
import {
  cardMessage,
  dressMessage,
  fadeMessage,
  lightMessage,
  packedPictureMessage,
  pictureMessage,
  proofMessage,
  timeMessage,
} from '../../packages/server/src/wire.ts';
import { clockCard, plainPicture, withRow } from '../../packages/server/test/support/wall.ts';
import { liveFilm } from './film.ts';
import { Script, VirtualWall, wallSession } from './wall.ts';

const start = Date.parse('2026-12-25T18:00:00Z');
const clock = timeMessage(start, 'America/Chicago');
const card = cardMessage(clockCard({ until: start + 29000, seconds: true }));
const red = plainPicture(3);
const next = withRow(red, 16, 0xe7);

describe.skipIf(process.env['FLIGHTDECK_WALL_BUILD'] !== 'rust-full')(
  'the full Rust loop against the stock loop',
  () => {
    let rust: VirtualWall;
    let reference: VirtualWall;
    beforeAll(() => {
      rust = new VirtualWall();
      reference = new VirtualWall(true);
    }, 120000);
    afterAll(() => {
      rust.close();
      reference.close();
    });
    function compare(script: Script, paired: boolean) {
      const a = reference.play(script, paired);
      const b = rust.play(script, paired);
      expect(b.length).toBe(a.length);
      for (const [i, { panel, ...state }] of a.entries()) {
        const seen = b[i];
        if (!seen) throw new Error('Missing panel');
        const { panel: actual, ...other } = seen;
        expect(other, 'step ' + i).toEqual(state);
        expect(actual.equals(panel), 'panel ' + i).toBe(true);
      }
      return b;
    }
    it('matches legacy raw rows, malformed framing, recovery, card expiry and the disconnected clock', () => {
      const whole = pictureMessage(undefined, red)!;
      const script = new Script()
        .open(0)
        .bytes(0, clock)
        .bytes(1, whole.subarray(0, 1))
        .look(2)
        .bytes(3, whole.subarray(1))
        .look(4)
        .bytes(5, pictureMessage(red, next)!)
        .look(6)
        .bytes(7, Buffer.from([70, 1, 0, 0]))
        .look(8)
        .open(3500)
        .bytes(3501, card)
        .look(3502)
        .cut(3503)
        .look(16000)
        .look(29000)
        .look(55000);
      compare(script, false);
    });
    it.each([false, true])(
      'checks every tag before switching a moving theme or lighting a faded picture, packed %s',
      (packed) => {
        const encode = packed ? packedPictureMessage : pictureMessage;
        const film = liveFilm(1, 30);
        const parts = [proofMessage(wallSession.proof)];
        const pipe = taggedPipe(
          { write: (b) => parts.push(Buffer.from(b)) > 0, close: () => undefined },
          wallSession.session,
        );
        const send = (...data: Buffer[]) => {
          for (const b of data) pipe.write(b);
          return Buffer.concat(parts.splice(0));
        };
        const script = new Script()
          .hold(0, film.body)
          .open(1)
          .bytes(2, send(clock, lightMessage(62), dressMessage(film, 'theme'), encode(undefined, red)!))
          .look(3)
          .walk(1000)
          .look(1000);
        const change = send(fadeMessage(0.45), encode(red, next)!);
        script
          .bytes(2000, change.subarray(0, -1))
          .look(2050)
          .bytes(2070, change.subarray(-1))
          .walk(2300)
          .look(2300)
          .walk(2600)
          .look(2600);
        const bad = send(encode(next, red)!);
        bad[bad.length - 1] = bad.readUInt8(bad.length - 1) ^ 1;
        script
          .bytes(4000, bad.subarray(0, -9))
          .look(4100)
          .bytes(4200, bad.subarray(-9))
          .look(4201)
          .look(18500);
        const seen = compare(script, true);
        expect(seen.at(-2)?.linked).toBe(false);
        expect(seen.at(-2)?.panel.equals(seen.at(-3)!.panel)).toBe(true);
      },
    );
  },
);
