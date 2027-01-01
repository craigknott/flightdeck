import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildAnnouncement,
  buildReply,
  encodeQuery,
  flightdeckServiceType,
  type MdnsQuery,
  type MdnsService,
  parseQuery,
} from '../../packages/server/src/mdns.ts';
import {
  counterOf,
  mac,
  sessionKeys,
  signedPart,
  signTarget,
  streamTag,
} from '../../packages/server/src/wall-auth.ts';
import { pictureBytes } from '../../packages/server/src/wire.ts';
import {
  buildRustTools,
  buildUpstreamChecks,
  buildWallTools,
  checkDeviceSources,
  chipHeaderList,
  shadowedNames,
  wallSource,
  wallSourceNames,
  wallVersion,
} from './build.ts';
import { runWith } from './run.ts';

let folder = '';
let tools = '';
let rustTools = '';
let upstream = '';

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'flightdeck-tools-'));
  tools = buildWallTools(folder);
  if (process.env['FLIGHTDECK_WALL_BUILD'] === 'rust-full') rustTools = buildRustTools(folder);
  upstream = buildUpstreamChecks(folder);
}, 120_000);
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

const run = (words: readonly string[], input: Uint8Array | string = '') =>
  runWith(input, tools, words).toString('utf8').trimEnd();
const lines = (text: string) => (text === '' ? [] : text.split('\n'));

function randomNumbers(seed: number) {
  let state = seed + 1;
  return (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

describe('what the wall signs', () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 37 + 11) & 255));
  const hex = key.toString('hex');

  it.each([0, 1, 31, 55, 56, 63, 64, 65, 119, 120, 200, 319, 320])(
    'has the same HMAC-SHA256 as Node for a text of %i bytes',
    (size) => {
      const text = randomBytes(size);
      expect(run(['hmac', hex], text)).toBe(mac(key, text).toString('hex'));
    },
  );

  it.each([0, 1, 3, 55, 56, 59, 60, 61, 64, 119, 120, 121, 300, 2056, 16_395])(
    'makes the same tag as the server for a message of %i bytes that arrives in pieces',
    (size) => {
      const message = randomBytes(size);
      for (const number of [0, 1, 255, 256, 65_536, 4_294_967_295]) {
        const tag = run(['tag', hex, String(number), String(size + number)], message);
        expect(tag.slice(0, 32)).toBe(streamTag(key, number, message).toString('hex'));
        expect(tag).toHaveLength(64);
      }
      expect(run(['tag', hex, '7', '1'], message).slice(0, 32)).not.toBe(
        streamTag(key, 8, message).toString('hex'),
      );
    },
  );

  it('matches the published test of RFC 4231 for a key of the same size', () => {
    const published = Buffer.from('4a656665'.padEnd(64, '0'), 'hex');
    const sum = run(['hmac', published.toString('hex')], 'what do ya want for nothing?');
    expect(sum).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });

  it('refuses to sign more than it has room for', () => {
    expect(run(['hmac', hex], Buffer.alloc(321, 65))).toBe('long');
    const target = `/alive?id=a1b2c3&x=${'9'.repeat(200)}`;
    expect(run(['sign', hex, target, String(target.length + 69)])).toBe('long');
    expect(run(['sign', hex, target, String(target.length + 70)])).toBe(signTarget(key, target));
  });

  it.each([
    '/wall?id=a1b2c3&v=0.2.0&rssi=-61&heap=41234&starts=13c&caps=rle,state,btn,hmac&n=00112233445566778899aabbccddeeff&wn=0123456789abcdef',
    '/alive?id=a1b2c3&rssi=-70&heap=30000&low=21000&blk=18000&ch=11&rc=3&dr=200&up=86400&c=7',
    '/button?id=a1b2c3&e=2&c=4294967295',
    '/firmware.bin?id=a1b2c3&c=12',
  ])('signs %s so that the server accepts it, and no changed copy of it', (target) => {
    const signed = run(['sign', hex, target, '320']);
    expect(signed).toBe(signTarget(key, target));
    expect(signedPart(key, signed)).toBe(target);
    expect(signedPart(Buffer.alloc(32, 1), signed)).toBeUndefined();
    expect(signedPart(key, signed.replace('a1b2c3', 'a1b2c4'))).toBeUndefined();
    expect(signedPart(key, `${signed}&e=1`)).toBeUndefined();
    expect(signedPart(key, signed.slice(0, -1))).toBeUndefined();
    expect(signedPart(key, signed.toUpperCase())).toBeUndefined();
  });

  it('numbers its requests where the server looks for the number', () => {
    expect(counterOf('/button?id=a1b2c3&e=2&c=4294967295')).toBe(4_294_967_295);
    expect(counterOf('/button?id=a1b2c3&c=5&e=2')).toBeUndefined();
    expect(counterOf('/button?id=a1b2c3&e=2&c=0')).toBeUndefined();
    expect(counterOf('/button?id=a1b2c3&e=2&c=-1')).toBeUndefined();
  });

  it('derives the same proof and connection key as the server', () => {
    for (let round = 0; round < 8; round += 1) {
      const [id, nonce, wallNonce] = [3, 16, 8].map((size) => randomBytes(size).toString('hex'));
      const ours = sessionKeys(key, id ?? '', nonce ?? '', wallNonce ?? '');
      expect(run(['keys', hex, id ?? '', nonce ?? '', wallNonce ?? ''])).toBe(
        `${ours.proof.toString('hex')} ${ours.session.toString('hex')}`,
      );
      expect(ours.proof.equals(ours.session)).toBe(false);
    }
    expect(run(['keys', hex, 'a1b2c3', 'x'.repeat(32), '0'.repeat(16)])).toBe('bad');
    expect(run(['keys', hex, 'a1b2c', '0'.repeat(32), '0'.repeat(16)])).toBe('bad');
    expect(run(['keys', hex, 'a1b2c3', '0'.repeat(32), 'A'.repeat(16)])).toBe('bad');
  });
});

describe('how the wall finds the server', () => {
  const service: MdnsService = {
    instance: 'Flightdeck',
    host: 'flightdeck-1a2b3c',
    port: 8772,
    txt: { v: '1' },
  };
  const home = { address: '192.168.1.20', netmask: '255.255.255.0' };
  const from = '192.168.1.77';
  const question = () => execFileSync(tools, ['question']);
  const framed = (packets: readonly Uint8Array[]) =>
    Buffer.concat(
      packets.flatMap((packet) => {
        const size = Buffer.alloc(2);
        size.writeUInt16LE(packet.length);
        return [size, packet];
      }),
    );
  const ports = (packets: readonly Uint8Array[]) => lines(run(['answers'], framed(packets))).map(Number);
  const replyTo = (asked: MdnsQuery, with_: MdnsService) =>
    buildReply(asked, with_, [home], { legacy: true, from }) ?? Buffer.alloc(0);

  it('asks a question that the server understands', () => {
    const asked = parseQuery(question());
    expect(asked?.questions).toEqual([
      { name: `${flightdeckServiceType}.local`, type: 12, unicast: false, klass: 1 },
    ]);
    expect(question().equals(encodeQuery(`${flightdeckServiceType}.local`, 12, asked?.id))).toBe(true);
  });

  it.each([1, 80, 8770, 8772, 65_535])('reads port %i from the answer of the server', (port) => {
    const asked = parseQuery(question()) as MdnsQuery;
    expect(ports([replyTo(asked, { ...service, port })])).toEqual([port]);
    expect(ports([buildAnnouncement({ ...service, port }, home.address, 120)])).toEqual([port]);
  });

  it('reads the answer of a server with a long name', () => {
    const asked = parseQuery(question()) as MdnsQuery;
    const named = { ...service, instance: 'Wohnzimmer Flügel 2 '.padEnd(60, 'x'), host: 'h'.repeat(63) };
    expect(ports([replyTo(asked, named)])).toEqual([8772]);
  });

  it('takes no port from a question, an empty packet, or an answer about something else', () => {
    const other = encodeQuery('_airplay._tcp.local', 12, 7);
    const reply = replyTo(parseQuery(question()) as MdnsQuery, service);
    const renamed = Buffer.from(reply);
    const at = renamed.indexOf('_flightdeck');
    renamed.write('_flightdecx', at, 'latin1');
    const everywhere = Buffer.from(reply);
    for (let next = everywhere.indexOf('_flightdeck'); next >= 0; next = everywhere.indexOf('_flightdeck')) {
      everywhere.write('_flightdecx', next, 'latin1');
    }
    expect(ports([question(), other, Buffer.alloc(0), Buffer.alloc(12), everywhere])).toEqual([
      0, 0, 0, 0, 0,
    ]);
    expect(ports([reply])).toEqual([8772]);
  });

  it('follows a name that points back, but never one that points at itself or forward', () => {
    const head = (answers: number) => Buffer.from([0, 0, 0x84, 0, 0, 0, 0, answers, 0, 0, 0, 0]);
    const name = Buffer.concat([
      Buffer.from([1]),
      Buffer.from('x'),
      Buffer.from([11]),
      Buffer.from('_flightdeck'),
      Buffer.from([4]),
      Buffer.from('_tcp'),
      Buffer.from([5]),
      Buffer.from('local'),
      Buffer.from([0]),
    ]);
    const srv = (owner: Uint8Array, port: number) =>
      Buffer.concat([
        owner,
        Buffer.from([0, 33, 0, 1, 0, 0, 0, 10, 0, 7, 0, 0, 0, 0, port >> 8, port & 255, 0]),
      ]);
    const text = Buffer.concat([name, Buffer.from([0, 16, 0, 1, 0, 0, 0, 10, 0, 1, 0])]);
    const back = Buffer.concat([head(2), text, srv(Buffer.from([0xc0, 12]), 8123)]);
    const self = Buffer.concat([head(1), srv(Buffer.from([0xc0, 12]), 8123)]);
    const forward = Buffer.concat([head(2), srv(Buffer.from([0xc0, 31]), 8123), text]);
    const loop = Buffer.concat([
      head(1),
      Buffer.from([1, 0x78, 0xc0, 12]),
      srv(Buffer.from([0xc0, 12]), 8123),
    ]);
    expect(ports([Buffer.concat([head(1), srv(name, 8123)]), back, self, forward, loop])).toEqual([
      8123, 8123, 0, 0, 0,
    ]);
    expect(ports([Buffer.concat([head(1), srv(name, 0)])])).toEqual([0]);
  });

  it.each(Array.from({ length: 8 }, (_, seed) => seed))(
    'reads cut and damaged answers without going out of bounds (seed %i)',
    (seed) => {
      const random = randomNumbers(seed + 900);
      const reply = replyTo(parseQuery(question()) as MdnsQuery, service);
      const cut = Array.from({ length: reply.length }, (_, size) => reply.subarray(0, size));
      const damaged = Array.from({ length: 400 }, () => {
        const packet = Buffer.from(reply);
        for (let change = 0; change <= random(6); change += 1) {
          packet.writeUInt8(random(4) === 0 ? 0xc0 | random(64) : random(256), random(packet.length));
        }
        return packet;
      });
      const noise = Array.from({ length: 100 }, () => randomBytes(random(300)));
      const found = ports([...cut, ...damaged, ...noise]);
      expect(found).toHaveLength(cut.length + 500);
      expect(found.slice(0, 12).every((port) => port === 0)).toBe(true);
      expect(found.every((port) => Number.isInteger(port) && port >= 0 && port <= 65_535)).toBe(true);
    },
  );

  it.each([
    ['c0a80114', 'c0a8014d', 'ffffff00', 'same'],
    ['c0a80114', 'c0a8024d', 'ffffff00', 'other'],
    ['0a000005', '0a00fe05', 'ffff0000', 'same'],
    ['0a000005', '0a01fe05', 'ffff0000', 'other'],
    ['c0a80114', 'c0a80114', '00000000', 'other'],
  ])('knows that %s and %s under mask %s are on the %s network', (one, two, mask, expected) => {
    expect(run(['network', one, two, mask])).toBe(expected);
  });
});

describe('the button of the wall', () => {
  function presses(downs: readonly (readonly [number, number])[], until: number, start = 0): string[] {
    const samples = Array.from({ length: (until - start) / 5 + 1 }, (_, index) => {
      const at = start + index * 5;
      return `${at} ${downs.some(([from, to]) => at >= from && at < to) ? 1 : 0}`;
    });
    return lines(run(['button'], samples.join('\n')));
  }

  it('reports one short press once no second press followed', () => {
    expect(presses([[100, 220]], 2000)).toEqual(['600 short']);
  });

  it('reports two quick presses as one double press, and nothing more', () => {
    expect(
      presses(
        [
          [100, 200],
          [350, 450],
        ],
        3000,
      ),
    ).toEqual(['480 double']);
  });

  it('reports a hold of three seconds as a long press, while still held, and not again on release', () => {
    expect(presses([[100, 5000]], 8000)).toEqual(['3130 long']);
  });

  it('does not take a press between one and three seconds for anything', () => {
    expect(presses([[100, 1500]], 6000)).toEqual([]);
    expect(presses([[100, 3100]], 6000)).toEqual([]);
  });

  it('ignores chatter shorter than 30 milliseconds', () => {
    expect(
      presses(
        [
          [100, 115],
          [300, 320],
        ],
        3000,
      ),
    ).toEqual([]);
    const bouncy: [number, number][] = [
      [100, 105],
      [110, 115],
      [120, 300],
      [305, 310],
    ];
    expect(presses(bouncy, 3000)).toEqual(['690 short']);
  });

  it('reports three quick presses as a double press and a short press', () => {
    const three: [number, number][] = [
      [100, 200],
      [300, 400],
      [500, 600],
    ];
    expect(presses(three, 3000)).toEqual(['430 double', '980 short']);
  });

  it('never reports a line that is down from the start, such as a board without the button', () => {
    expect(presses([[0, 20_000]], 20_000)).toEqual([]);
    expect(
      presses(
        [
          [0, 4000],
          [5000, 5100],
        ],
        8000,
      ),
    ).toEqual(['5480 short']);
  });

  it('keeps working when the clock of the chip starts again from zero', () => {
    const late = 4_294_967_295 - 1000;
    const samples = Array.from({ length: 600 }, (_, index) => {
      const at = (late + index * 5) % 4_294_967_296;
      return `${at} ${index >= 150 && index < 250 ? 1 : 0}`;
    });
    expect(lines(run(['button'], samples.join('\n')))).toEqual([
      `${(late + 250 * 5 + 30 + 350) % 4_294_967_296} short`,
    ]);
  });
});

describe('what the wall writes by itself', () => {
  it('writes the time and the date like the calendar does, in both styles', () => {
    const random = randomNumbers(77);
    const fixed = [
      0, 43_200, 86_399, 951_782_400, 1_835_395_200, 1_798_308_300, 4_102_444_799, 253_402_300_799,
    ];
    const seconds = [...fixed, ...Array.from({ length: 300 }, () => random(2_147_483_647) * 3)];
    const expected = seconds.map((second) => {
      const when = Temporal.Instant.fromEpochMilliseconds(second * 1000).toZonedDateTimeISO('UTC');
      const minute = String(when.minute).padStart(2, '0');
      const day = when.toLocaleString('en-US', { weekday: 'short' });
      const month = when.toLocaleString('en-US', { month: 'short' });
      return [
        `${when.hour % 12 === 0 ? 12 : when.hour % 12}:${minute}`,
        `${String(when.hour).padStart(2, '0')}:${minute}`,
        `${day} ${when.day} ${month}`,
        `${day} ${month} ${when.day}`,
      ].join('|');
    });
    expect(lines(run(['dates'], seconds.join('\n')))).toEqual(expected);
    expect(run(['dates'], '-5')).toBe('12:00|00:00|Thu 1 Jan|Thu Jan 1');
  });

  it('says what is wrong with the Wi-Fi in words that fit', () => {
    const reasons = Array.from({ length: 256 }, (_, reason) => String(reason)).join('\n');
    const said = new Set(lines(run(['trouble'], reasons)));
    expect([...said].sort()).toEqual([
      'Check the password',
      'Joining again',
      'Network not found',
      'Signal lost',
    ]);
    expect(run(['trouble', '15'])).toBe('Check the password');
    expect(run(['trouble', '201'])).toBe('Network not found');
    expect(run(['trouble', '200'])).toBe('Signal lost');
    expect(run(['trouble', '-3'])).toBe('Joining again');
  });

  it('fits every line it writes on the panel', () => {
    const small = [
      'Server unreachable',
      'Waiting for approval',
      'Not paired: hold button',
      'New server: hold button',
      'New server found',
      'Not paired',
      'Wi-Fi down',
      'Server busy',
      'Server refused',
      'Sat 26 Dec',
      'Wed Sep 30',
      'Check the password',
      'Network not found',
      'Looking for Flightdeck',
      'Hold the button 3 s',
      'to pair it again',
      'Approve this wall',
      '255.255.255.255:65535',
    ];
    for (const text of small) expect(Number(run(['width', 'small', text]))).toBeLessThanOrEqual(128);
    for (const text of ['Flightdeck', 'Setup'])
      expect(Number(run(['width', 'small', text]))).toBeLessThanOrEqual(60);
  });

  it.skipIf(process.env['FLIGHTDECK_WALL_BUILD'] !== 'rust-full')(
    'preserves the result of failed NVS key, commit, erase and counter writes after reopening the namespace',
    () => {
      expect(
        execFileSync(rustTools, ['nvs', join(folder, 'nvs.data')], {
          timeout: 5000,
          encoding: 'utf8',
        }).trim(),
      ).toBe('ok');
    },
  );
  it.skipIf(process.env['FLIGHTDECK_WALL_BUILD'] !== 'rust-full')(
    'releases the Rust TLS slot after a refused connection or constructor allocation failure',
    () => {
      for (const fault of ['refused', 'allocation'])
        expect(execFileSync(rustTools, ['tls', fault], { timeout: 5000, encoding: 'utf8' }).trim()).toBe(
          'ok',
        );
    },
  );
  it.skipIf(process.env['FLIGHTDECK_WALL_BUILD'] !== 'rust-full')(
    'drains the Rust portal during a slow form upload or a pending reply',
    () => {
      for (const mode of ['slow', 'reply'])
        expect(execFileSync(rustTools, ['portal', mode], { timeout: 5000, encoding: 'utf8' }).trim()).toBe(
          'ok',
        );
    },
  );

  it('draws all of its screens, each one different, the clock in both styles', () => {
    const out = join(folder, 'screens');
    execFileSync('mkdir', ['-p', out]);
    run(['screens', out]);
    const names = readdirSync(out).sort();
    expect(names).toHaveLength(14);
    if (rustTools) {
      const other = join(folder, 'rust-screens');
      mkdirSync(other);
      runWith('', rustTools, ['screens', other]);
      expect(readdirSync(other).sort()).toEqual(names);
      for (const name of names)
        expect(readFileSync(join(other, name)).equals(readFileSync(join(out, name))), name).toBe(true);
    }
    const pictures = names.map((name) => readFileSync(join(out, name)));
    expect(
      pictures.every((picture) => picture.length === pictureBytes && picture.some((byte) => byte !== 0)),
    ).toBe(true);
    expect(new Set(pictures.map((picture) => picture.toString('hex'))).size).toBe(14);
  });
});

describe('the rest of the firmware', () => {
  it("passes the upstream project's own checks of the trial, addresses, forms and offers", () => {
    expect(execFileSync(upstream, [], { encoding: 'utf8' }).trim()).toBe('ok');
  });

  it('has a version that a 0.1.7 wall accepts in an offer', () => {
    expect(wallVersion()).toMatch(/^[0-9A-Za-z._-]{1,23}$/);
    expect(wallVersion()).not.toBe('0.1.7');
  });

  it('still holds the parser of 0.1.7 exactly as it was copied', () => {
    const frozen = fileURLToPath(new URL('./legacy-0.1.7/', import.meta.url));
    const hashes = readdirSync(frozen)
      .sort()
      .map((name) => {
        const text = readFileSync(join(frozen, name), 'latin1').replaceAll('\r\n', '\n');
        return `${name} ${createHash('sha256').update(text, 'latin1').digest('hex')}`;
      });
    expect(hashes).toEqual([
      'feed.cpp 48c233db015c5926116b5463581120a79bea5df6d60bc0fb477a167ade78cad0',
      'feed.h 52958b1e79fc40e4ef55c112c0c818c258aa09c4169ac761d3ad69e596ec096f',
      'words.cpp 3f8987f3e169193b1470c1fba2c781f71c751c76d4fbb2a32cdda52fc331be7e',
      'words.h a8b43fc501cc13276c166df5761469fbefee88e8b0e0e1f80fc5a9212d05e285',
    ]);
  });

  it("names no file like a header of the chip's own software, whatever the case of its letters", () => {
    expect(shadowedNames(chipHeaderList(), wallSourceNames())).toEqual([]);
    expect(shadowedNames(chipHeaderList(), ['update.h', 'MDNS.H', 'wifi.h', 'ota.h'])).toEqual([
      'update.h',
      'MDNS.H',
      'wifi.h',
    ]);
  });

  it('reads the list of chip headers the same with Windows line ends and stray spaces', () => {
    const names = ['update.h', 'mdns.h', 'ota.h', 'Arduino.h'];
    const found = ['update.h', 'mdns.h', 'Arduino.h'];
    expect(shadowedNames('Update.h\nmdns.h\nArduino.h\n', names)).toEqual(found);
    expect(shadowedNames('Update.h\r\nmdns.h\r\nArduino.h\r\n', names)).toEqual(found);
    expect(shadowedNames(' Update.h \r\n\r\n\tmdns.h\r\nArduino.h', names)).toEqual(found);
    expect(shadowedNames(chipHeaderList().replaceAll('\n', '\r\n'), ['update.h', 'mdns.h'])).toEqual([
      'update.h',
      'mdns.h',
    ]);
    expect(shadowedNames('\r\n', ['', 'ota.h'])).toEqual([]);
  });

  it('hashes only through the checked helpers, so no failed hash goes unnoticed', () => {
    const direct = wallSourceNames()
      .filter((name) => /\.(cpp|h)$/.test(name) && name !== 'sha.cpp')
      .filter((name) => wallSource(name).includes('mbedtls_sha256'));
    expect(direct).toEqual([]);
  });

  it('compiles every source file as C++11 against the Arduino interfaces that it uses', () => {
    const checked = checkDeviceSources(folder);
    expect(checked).toEqual(
      expect.arrayContaining(['main.cpp', 'net.cpp', 'portal.cpp', 'store.cpp', 'ota.cpp']),
    );
    expect(checked.length).toBeGreaterThanOrEqual(13);
  }, 120_000);

  it('passes no source file that gives a warning, and reads the page from page.html whatever header lies beside it', () => {
    const copy = join(folder, 'sources');
    const out = join(folder, 'checked');
    mkdirSync(copy);
    mkdirSync(out);
    for (const name of wallSourceNames()) writeFileSync(join(copy, name), wallSource(name));
    writeFileSync(join(copy, 'page.h'), '#error "a page from an earlier build"\n');
    expect(checkDeviceSources(out, copy)).toContain('portal.cpp');
    const planted = '#include <stdio.h>\nvoid planted() { printf("%d\\n", "text"); }\n';
    writeFileSync(join(copy, 'words.cpp'), `${wallSource('words.cpp')}\n${planted}`);
    expect(() => checkDeviceSources(out, copy)).toThrow(
      'words.cpp does not pass as C++11 without a warning.',
    );
  }, 120_000);
});

describe('the answer of the server to a request of the wall', () => {
  const reply = (text: string, most = 100_000) => run(['reply', String(most)], text);
  const head =
    'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 32\r\nConnection: close\r\n\r\n';

  it('reads the code and the length and stops at the blank line, before the body', () => {
    expect(reply(`${head}0123456789abcdef0123456789abcdef`)).toBe(`200 32 1 0 ${String(head.length)}`);
    expect(reply('HTTP/1.0 404 Not Found\n\nbody')).toBe('404 -1 1 0 24');
    expect(reply('HTTP/1.1 503\r\ncontent-length:0\r\n\r\n')).toBe('503 0 1 0 34');
    expect(reply('HTTP/1.1 200 OK\r\nCONTENT-LENGTH: \t879696 \r\n\r\n')).toBe('200 879696 1 0 45');
  });

  it('is not done when the answer stops anywhere before the blank line', () => {
    for (let most = 0; most < head.length; most++) {
      const [, , done, bad, used] = reply(head, most).split(' ');
      expect([most, done, bad, used]).toEqual([most, '0', '0', String(most)]);
    }
  });

  it('refuses a first line that is not an answer', () => {
    for (const first of [
      '',
      'HTTP/2 200',
      'HTTP/1.1 20',
      'HTTP/1.1 2000 OK',
      'HTTP/1.x 200 OK',
      'GET / HTTP/1.1',
      'HTTP/1.1  200 OK',
    ])
      expect(reply(`${first}\r\n\r\n`).split(' ').slice(2, 4)).toEqual(['0', '1']);
  });

  it('refuses a length that is not a plain number, that is too long, or that is given twice with two values', () => {
    const withLength = (line: string) => reply(`HTTP/1.1 200 OK\r\n${line}\r\n\r\n`).split(' ').slice(1, 4);
    expect(withLength('Content-Length: 12')).toEqual(['12', '1', '0']);
    expect(withLength('Content-Length: 12\r\nContent-Length: 12')).toEqual(['12', '1', '0']);
    expect(withLength('Content-Length: 12\r\nContent-Length: 13')).toEqual(['12', '0', '1']);
    expect(withLength('Content-Length: -1')).toEqual(['-1', '0', '1']);
    expect(withLength('Content-Length: 1x')).toEqual(['-1', '0', '1']);
    expect(withLength('Content-Length:')).toEqual(['-1', '0', '1']);
    expect(withLength('Content-Length: 1234567890')).toEqual(['-1', '0', '1']);
    expect(withLength(`Content-Length: ${' '.repeat(40)}12`)).toEqual(['-1', '0', '1']);
    expect(withLength('X-Content-Length: 99')).toEqual(['-1', '1', '0']);
  });

  it('skips long lines it has no use for, and gives up on an answer with too many lines or bytes', () => {
    const long = `X-Long: ${'a'.repeat(300)}`;
    expect(reply(`HTTP/1.1 200 OK\r\n${long}\r\nContent-Length: 8\r\n\r\n`).split(' ').slice(0, 4)).toEqual([
      '200',
      '8',
      '1',
      '0',
    ]);
    expect(
      reply(`HTTP/1.1 200 OK\r\n${'a'.repeat(47)}\r\n\r\n`)
        .split(' ')
        .slice(0, 4),
    ).toEqual(['200', '-1', '1', '0']);
    expect(
      reply(`HTTP/1.1 200 OK\r\n${'a'.repeat(48)}\r\n\r\n`)
        .split(' ')
        .slice(0, 4),
    ).toEqual(['200', '-1', '1', '0']);
    const many = `HTTP/1.1 200 OK\r\n${'A: b\r\n'.repeat(48)}\r\n`;
    expect(reply(many).split(' ').slice(2, 4)).toEqual(['0', '1']);
    expect(
      reply(`HTTP/1.1 200 OK\r\n${'A: b\r\n'.repeat(47)}\r\n`)
        .split(' ')
        .slice(2, 4),
    ).toEqual(['1', '0']);
    const endless = `HTTP/1.1 200 OK\r\n${'a'.repeat(5000)}`;
    expect(reply(endless)).toBe('200 -1 0 1 2049');
    expect(reply('a'.repeat(5000))).toBe('0 -1 0 1 2049');
  });
});

describe('the hash of a downloaded update', () => {
  const pieces = [randomBytes(1), randomBytes(200), randomBytes(64), Buffer.alloc(0), randomBytes(33)];
  const words = pieces.map((piece) => piece.toString('hex'));
  const right = createHash('sha256').update(Buffer.concat(pieces)).digest('hex');
  const digest = (failAt: number, expected: string, data: readonly string[] = words) =>
    run(['digest', String(failAt), expected, ...data]);
  const steps = 2 + pieces.length;

  it('matches only the right hash, written as the offer writes it', () => {
    expect(digest(-1, right)).toBe(`1 ${pieces.length} 1 ${steps}`);
    expect(digest(-1, right.toUpperCase()).split(' ')[2]).toBe('0');
    expect(digest(-1, right.slice(0, 62)).split(' ')[2]).toBe('0');
    expect(digest(-1, `${right}00`).split(' ')[2]).toBe('0');
    expect(digest(-1, '0'.repeat(64)).split(' ')[2]).toBe('0');
    expect(digest(-1, right, words.slice(1)).split(' ')[2]).toBe('0');
    const empty = createHash('sha256').update('').digest('hex');
    expect(digest(-1, empty, [])).toBe('1 0 1 2');
  });

  it('matches nothing when the hash fails at its start, at any piece, or at its end', () => {
    const zero = '0'.repeat(64);
    const ofZero = createHash('sha256').update(Buffer.alloc(32)).digest('hex');
    for (let failAt = 0; failAt < steps; failAt++) {
      const [started, added, matches] = digest(failAt, right).split(' ');
      expect(started).toBe(failAt === 0 ? '0' : '1');
      expect(added).toBe(String(Math.max(0, Math.min(failAt - 1, pieces.length))));
      expect(matches).toBe('0');
      for (const forged of [zero, ofZero]) expect(digest(failAt, forged).split(' ')[2]).toBe('0');
    }
    expect(digest(steps, right).split(' ')[2]).toBe('1');
  });
});

describe('the address of a server', () => {
  const read = (typed: string) => run(['address', typed]).trimEnd();

  it.each([
    ['192.168.1.5:8772', '192.168.1.5:8772|192.168.1.5:8772|192.168.1.5|8772|0'],
    [' Http://Server.local/ ', 'Server.local|Server.local|Server.local|8770|0'],
    ['https://wall.example.com', 'https://wall.example.com|wall.example.com|wall.example.com|443|1'],
    [
      ' HTTPS://wall.example.com:8443// ',
      'https://wall.example.com:8443|wall.example.com:8443|wall.example.com|8443|1',
    ],
    ['https://1.2.3.example4', 'https://1.2.3.example4|1.2.3.example4|1.2.3.example4|443|1'],
  ])('is read from %s', (typed, wanted) => {
    expect(read(typed)).toBe(wanted);
  });

  it.each([
    'https://192.168.1.5',
    'https://192.168.1.5:443',
    'https://wall',
    'https://wall.example.com.',
    'https://wall.example.com/path',
    'https://user@wall.example.com',
    'https://wall.example.com:0',
    'https://',
    'https://https://wall.example.com',
    'ftp://wall.example.com',
    '',
  ])('is refused when it is %s', (typed) => {
    expect(read(typed)).toMatch(/\|\|0\|[01]$/);
  });
});

describe('the certificates that the wall trusts', () => {
  const text = wallSource('roots.h');
  const roots = (text.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []).map(
    (pem) => new X509Certificate(pem),
  );

  it('are the six roots of two authorities, and no other', () => {
    expect(roots.map((root) => [root.subject.split('\n').at(-1), root.fingerprint256])).toEqual([
      [
        'CN=ISRG Root X1',
        '96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6',
      ],
      [
        'CN=ISRG Root X2',
        '69:72:9B:8E:15:A8:6E:FC:17:7A:57:AF:B7:17:1D:FC:64:AD:D2:8C:2F:CA:8C:F1:50:7E:34:45:3C:CB:14:70',
      ],
      [
        'CN=Root YE',
        'E1:4F:FC:AD:5B:00:25:73:10:06:CA:A4:3A:12:1A:22:D8:E9:70:0F:4F:B9:CF:85:2F:02:A7:08:AA:5D:56:66',
      ],
      [
        'CN=Root YR',
        'E5:7B:7E:6F:15:0C:41:91:02:E8:D5:C0:55:72:9F:F9:67:B9:D1:A8:29:BF:00:CE:C8:9C:A6:04:EB:F4:A8:6F',
      ],
      [
        'CN=GTS Root R1',
        'D9:47:43:2A:BD:E7:B7:FA:90:FC:2E:6B:59:10:1B:12:80:E0:E1:C7:E4:E4:0F:A3:C6:88:7F:FF:57:A7:F4:CF',
      ],
      [
        'CN=GTS Root R4',
        '34:9D:FA:40:58:C5:E2:63:12:3B:39:8A:E7:95:57:3C:4E:13:13:C8:3F:E6:8F:93:55:6C:D5:E8:03:1B:3C:7D',
      ],
    ]);
    expect(text.split('-----BEGIN').length - 1).toBe(roots.length);
  });

  it('are roots that signed themselves and still count for years', () => {
    for (const root of roots) {
      expect([root.subject, root.ca, root.verify(root.publicKey)]).toEqual([root.issuer, true, true]);
      expect(root.validToDate.getUTCFullYear()).toBeGreaterThan(2034);
    }
  });
});

describe('what the wall decides by itself', () => {
  const table = () => lines(run(['rules']));
  const rows = (start: string) =>
    table()
      .filter((line) => line.startsWith(`${start} `))
      .map((line) => line.slice(start.length + 1));

  it('is on trial when the chip or its record says new or pending, settled only when both are sure of a state they know, and unsure otherwise', () => {
    const boots = rows('boot');
    expect(boots).toHaveLength(96);
    for (const line of boots) {
      const [lookup = '', image = '', record = ''] = line.split(' ');
      const pending = image === 'new' || image === 'pending';
      const known = image !== 'five' && image !== 'odd';
      const expected =
        lookup === 'answered'
          ? pending || record === 'trying'
            ? 'trying'
            : known && record === 'settled'
              ? 'settled'
              : 'unsure'
          : lookup === 'not-ota'
            ? 'settled'
            : lookup === 'no-entry'
              ? record
              : 'unsure';
      expect(line).toBe(`${lookup} ${image} ${record} ${expected}`);
    }
    expect(boots).toContain('answered new settled trying');
    expect(boots).toContain('answered pending unsure trying');
    expect(boots).toContain('answered valid trying trying');
    expect(boots).toContain('answered valid unsure unsure');
    expect(boots).toContain('answered five settled unsure');
    expect(boots).toContain('answered odd settled unsure');
    expect(boots).toContain('answered odd trying trying');
    expect(boots).toContain('answered aborted settled settled');
    expect(boots).toContain('answered invalid settled settled');
    expect(boots).toContain('answered undefined settled settled');
    expect(boots).toContain('no-entry valid trying trying');
    expect(boots).toContain('no-entry valid unsure unsure');
    expect(boots).toContain('failed valid settled unsure');
  });

  const sumOf = (sequence: number) => {
    let sum = 0;
    for (let at = 0; at < 4; at += 1) {
      sum ^= (sequence >>> (8 * at)) & 0xff;
      for (let bit = 0; bit < 8; bit += 1) sum = sum & 1 ? (sum >>> 1) ^ 0xedb88320 : sum >>> 1;
    }
    return ~sum >>> 0;
  };
  const entry = (sequence: number, state: number, sum = sumOf(sequence)) => {
    const bytes = Buffer.alloc(32, 0xff);
    bytes.writeUInt32LE(sequence >>> 0, 0);
    bytes.writeUInt32LE(state >>> 0, 24);
    bytes.writeUInt32LE(sum >>> 0, 28);
    return bytes.toString('hex');
  };
  const blank = entry(0xffffffff, 0xffffffff);
  const record = (first: string, second: string, slot: number, slots = 2, read = 1) =>
    run(['record', first, second, String(slot), String(slots), String(read)]);

  it('reads the record of the chip as the chip itself wrote it', () => {
    const stockFirst = `01000000${'ff'.repeat(20)}020000009a984347`;
    const stockSecond = `02000000${'ff'.repeat(20)}020000007437f655`;
    expect(entry(1, 2)).toBe(stockFirst);
    expect(entry(2, 2)).toBe(stockSecond);
    expect(record(stockFirst, stockSecond, 1)).toBe('settled');
    expect(record(stockFirst, stockSecond, 0)).toBe('settled');
    expect(record(stockFirst, `02000000${'ff'.repeat(20)}010000007437f655`, 1)).toBe('trying');
  });

  it('goes by the newest entry of the record that the chip would use, and by no entry that it would skip', () => {
    const zeroed = '00'.repeat(32);
    const cabled = `00000000${'ff'.repeat(28)}`;
    expect(record(zeroed, entry(2, 2), 1)).toBe('settled');
    expect(record(entry(2, 2), zeroed, 1)).toBe('settled');
    expect(record(entry(1, 0xffffffff), cabled, 0)).toBe('settled');
    expect(record(entry(1, 0xffffffff), cabled, 1)).toBe('settled');
    expect(record(entry(2, 2), entry(4, 1, 0), 1)).toBe('settled');
    expect(record(entry(4, 1, sumOf(2)), entry(2, 2), 1)).toBe('settled');
    expect(record(entry(2, 1, 0), blank, 1)).toBe('settled');
    expect(record(entry(3, 2), entry(1, 0), 0)).toBe('settled');
    expect(record(entry(1, 1), entry(3, 2), 0)).toBe('settled');
    expect(record(entry(3, 1), entry(1, 2), 0)).toBe('trying');
    expect(record(entry(2, 1), entry(4, 3), 1)).toBe('trying');
    expect(record(entry(2, 1), entry(4, 4), 1)).toBe('trying');
    expect(record(entry(2, 2), entry(2, 1), 1)).toBe('settled');
    expect(record(entry(2, 1), entry(2, 2), 1)).toBe('trying');
  });

  it('finds a trial in either sector of the record of the chip, for the slot it runs from', () => {
    expect(record(blank, blank, 0)).toBe('settled');
    expect(record(blank, blank, 1)).toBe('settled');
    expect(record(entry(1, 2), entry(2, 1), 1)).toBe('trying');
    expect(record(entry(2, 1), entry(1, 2), 1)).toBe('trying');
    expect(record(entry(1, 2), entry(2, 0), 1)).toBe('trying');
    expect(record(entry(1, 2), entry(2, 1), 0)).toBe('settled');
    expect(record(entry(1, 2), entry(2, 2), 1)).toBe('settled');
    expect(record(entry(3, 0xffffffff), entry(2, 2), 0)).toBe('settled');
    expect(record(entry(3, 1), entry(2, 2), 0)).toBe('trying');
    expect(record(entry(1, 2), entry(3, 1), 0)).toBe('trying');
    expect(record(entry(1, 2), entry(3, 2), 0)).toBe('settled');
    expect(record(entry(7, 4), entry(8, 3), 1)).toBe('settled');
  });

  it('is unsure when the record could not be read or makes no sense', () => {
    expect(record(entry(1, 2), entry(2, 1), 1, 2, 0)).toBe('unsure');
    expect(record(blank, blank, 0, 0)).toBe('unsure');
    expect(record(blank, blank, 2, 2)).toBe('unsure');
  });

  it('is unsure when the record of its own slot holds a state it does not know, and ignores such a state for the other slot', () => {
    expect(record(entry(1, 2), entry(2, 5), 1)).toBe('unsure');
    expect(record(entry(1, 2), entry(2, 0xffffff01), 1)).toBe('unsure');
    expect(record(entry(2, 0xffffff01), entry(1, 2), 1)).toBe('unsure');
    expect(record(entry(1, 2), entry(2, 0xffffff01), 0)).toBe('settled');
    expect(record(entry(2, 1), entry(4, 0xffffff01), 1)).toBe('unsure');
    expect(record(entry(2, 2), entry(2, 4), 1)).toBe('settled');
    expect(record(entry(2, 4), entry(2, 2), 1)).toBe('settled');
  });

  it('neither asks for a key nor takes an update while a state it does not know leaves it unsure', () => {
    expect(rows('wall')).toContain('unsure 0 caps=rle,state,card,fade enrol=00');
    expect(rows('update').filter((line) => line.startsWith('unsure ') && line.endsWith(' 1'))).toEqual([]);
  });

  it('asks the server again, this time for a key, once its firmware has settled on a connection that did not ask', () => {
    const again = rows('again').filter((line) => line.endsWith(' 1'));
    expect(again).toEqual(['settled 00 1']);
    expect(rows('again')).toHaveLength(12);
  });

  it('looks for a server in setup only when no address was typed or the saved one is silent, and never saves what it found', () => {
    expect(rows('search')).toEqual(['000 1', '001 0', '010 1', '011 0', '100 0', '101 0', '110 1', '111 0']);
    expect(rows('step')).toEqual([
      '000 none',
      '001 none',
      '010 ask',
      '011 prove',
      '100 use',
      '101 use',
      '110 use',
      '111 use',
    ]);
  });

  it('asks for a key only when it has none and its firmware is settled, and takes one only from its saved server', () => {
    expect(rows('wall')).toEqual([
      'settled 0 caps=rle,state,btn,hmac,card,fade enrol=01',
      'settled 1 caps=rle,state,btn,hmac,card,fade enrol=00',
      'trying 0 caps=rle,state,card,fade enrol=00',
      'trying 1 caps=rle,state,btn,hmac,card,fade enrol=00',
      'unsure 0 caps=rle,state,card,fade enrol=00',
      'unsure 1 caps=rle,state,btn,hmac,card,fade enrol=00',
    ]);
  });

  it('takes new firmware only when settled, from the server it saved, at most three times', () => {
    const allowed = rows('update').filter((line) => line.endsWith(' 1'));
    expect(allowed).toEqual(['settled 0 1 1', 'settled 1 1 1', 'settled 2 1 1']);
    expect(rows('update')).toHaveLength(24);
  });

  it('marks a version bad when it tried it and runs another, and forgets the mark when the power came back', () => {
    expect(rows('mark')).toEqual([
      '000 stays',
      '001 cleared',
      '010 stays',
      '011 cleared',
      '100 set',
      '101 cleared',
      '110 stays',
      '111 cleared',
    ]);
  });

  it('looks for another server by itself only with a key', () => {
    expect(rows('found')).toEqual(['0 look=0 safe=0', '1 look=1 safe=0']);
  });

  it('never looks for another server than the one it reaches over TLS, and sends that one nothing without a signature', () => {
    expect(new Set(rows('safeseek'))).toEqual(new Set(['0']));
    expect(rows('safereport')).toEqual(['stays 1111']);
  });

  it('gives a server on the internet more time, and asks it less often while it is away', () => {
    expect(rows('gap')).toEqual([
      '0 3000 10000',
      '1 3000 10000',
      '2 3000 10000',
      '3 3000 30000',
      '1000 3000 30000',
    ]);
    expect(rows('on')).toEqual(['0 1 1', '14000 1 1', '14001 1 0', '4294967295 1 0']);
  });

  it('tries an address that it could not check during setup after five minutes, and no other address without a check', () => {
    expect(rows('setup')).toEqual([
      '00 unchecked=0 pause=60000',
      '01 unchecked=1 pause=300000',
      '10 unchecked=0 pause=300000',
      '11 unchecked=0 pause=300000',
    ]);
  });

  it('closes a link on which no whole message came for a minute, signed or not', () => {
    expect(rows('wordless')).toEqual(
      ['00', '01', '10', '11'].flatMap((bits) => [
        `${bits} 0 stays`,
        `${bits} 60000 stays`,
        `${bits} 60001 silent`,
      ]),
    );
  });

  it('closes a quiet link, closes a signed link that gave no proof six seconds after it opened, and reports only on a link that stays', () => {
    const reports = rows('report');
    expect(reports).toHaveLength(256);
    for (const line of reports) {
      const [bits = '', quiet = '', open = '', link, told] = line.split(' ');
      const [signedIn, proven, idle, due] = [...bits].map((bit) => bit === '1');
      const silent = Number(quiet) > 15_000;
      const unproven = !silent && signedIn === true && proven !== true && Number(open) > 6000;
      const expected = silent ? 'silent' : unproven ? 'unproven' : 'stays';
      const tells =
        expected === 'stays' && idle === true && due === true && (signedIn !== true || proven === true);
      expect(`${bits} ${quiet} ${open} ${link ?? ''} ${told ?? ''}`).toBe(
        `${bits} ${quiet} ${open} ${expected} ${tells ? 1 : 0}`,
      );
    }
    expect(reports).toContain('1011 0 6001 unproven 0');
    expect(reports).toContain('1011 0 6000 stays 0');
    expect(reports).toContain('1011 6001 6000 stays 0');
    expect(reports).toContain('1111 0 60000 stays 1');
    expect(reports).toContain('1111 15001 60000 silent 0');
    expect(reports).toContain('0011 15000 60000 stays 1');
    expect(reports).toContain('0011 15001 0 silent 0');
    expect(reports).toContain('0001 0 0 stays 0');
    expect(reports).toContain('0010 0 0 stays 0');
  });

  it('forgets its key for a new pairing only once the server it was given answered', () => {
    expect(rows('forget')).toEqual([
      '0 use 0',
      '0 prove 0',
      '0 ask 0',
      '0 none 0',
      '1 use 1',
      '1 prove 0',
      '1 ask 0',
      '1 none 0',
    ]);
  });

  it('counts a server that says it holds no key for the wall as heard during a trial, only at the saved address', () => {
    const hears = rows('hears');
    expect(hears).toHaveLength(20);
    expect(hears.filter((line) => line.endsWith(' 1'))).toEqual(['unpaired 11 1']);
    expect(hears).toContain('unpaired 01 0');
    expect(hears).toContain('unpaired 10 0');
    expect(hears).toContain('fine 11 0');
  });

  it('takes a server to hold no key for it only when that server said so, not when a signature was refused', () => {
    const none = rows('nokey');
    expect(none).toHaveLength(10);
    expect(none.filter((line) => line.endsWith(' 1'))).toEqual(['unpaired 1 1']);
  });

  it('asks the owner to pair again when its server refuses its key, or when it is gone and another server answers that has none', () => {
    expect(rows('hint')).toEqual([
      'fine 0 0',
      'fine 1 0',
      'unreachable 0 0',
      'unreachable 1 1',
      'busy 0 0',
      'busy 1 0',
      'refused 0 0',
      'refused 1 0',
      'unpaired 0 1',
      'unpaired 1 1',
    ]);
  });

  it('keeps a page that it draws itself only while its server is silent, not when a server turned it away', () => {
    expect(rows('keeps').filter((line) => line.endsWith(' 1'))).toEqual([
      'fine 0 1',
      'fine 1 1',
      'unreachable 0 1',
    ]);
    expect(rows('keeps')).toHaveLength(10);
  });

  it('stores themes only with a key, on firmware that is settled, and with a place for them', () => {
    const films = rows('films');
    expect(films).toHaveLength(12);
    expect(films.filter((line) => line.includes(' 1 ') || line.includes('film'))).toEqual([
      'settled 11 1 rle,state,btn,hmac,card,film,fade',
    ]);
    expect(rows('reopen').filter((line) => line.endsWith(' 1'))).toEqual(['settled 1101 1']);
  });

  it('says in every state that it can fade by itself', () => {
    const said = [...rows('films'), ...rows('wall')];
    expect(said).toHaveLength(18);
    expect(said.filter((line) => !/,fade( |$)/.test(line))).toEqual([]);
  });

  it('dims for half of a fade, waits in the dark for a whole picture, and comes back in the other half', () => {
    expect(rows('veil')).toEqual([
      '1 256@0 dark@5 in@700 shows@700 clear@705',
      '4 256@0 dark@20 in@700 shows@700 clear@720',
      '45 256@0 147@100 38@200 dark@225 in@700 shows@700 54@750 163@850 clear@925',
      '100 256@0 207@100 158@200 109@300 52@400 dark@500 0@500 in@700 shows@700 24@750 73@850 122@950 172@1050 229@1150 clear@1200',
      '255 256@0 207@100 158@200 109@300 52@400 dark@500 0@500 in@700 shows@700 24@750 73@850 122@950 172@1050 229@1150 clear@1200',
    ]);
  });

  it('dims in steps that only go down, and hides the new picture until the dark', () => {
    expect(rows('dims')).toEqual(['15 0 0 226']);
    expect(rows('clear')).toEqual(['256 0 0']);
  });

  it('stays dark for two seconds at most when no whole picture comes, then comes back without one', () => {
    expect(rows('waits')).toEqual(['1 0 1']);
    expect(rows('gives-up')).toEqual(['0 0 1 0']);
  });

  it('takes one step at most for every 16 ms of each half of a fade, and one more at its end', () => {
    expect(rows('steps')).toEqual(['1 1 1 1', '4 2 2 2', '45 15 15 15', '100 32 32 32']);
  });

  it('starts no fade inside a fade or in the second after one, also after one that was cut short', () => {
    expect(rows('rests')).toEqual(['1 0 0 1 0 1']);
    expect(rows('rests-cut')).toEqual(['0 1 1']);
  });

  it('counts the way up from the moment the picture was shown, and only on the way up', () => {
    expect(rows('shown')).toEqual(['1 0 18 1 1 1']);
  });

  it('starts no fade of no length', () => {
    expect(rows('no-time')).toEqual(['0 1 1']);
  });

  it('is as bright as before without a veil, and dark under a closed one', () => {
    expect(rows('glow-as-before')).toEqual(['0']);
    expect(rows('glow')).toEqual([
      '-5 0 0 0 0 0 0 0 0',
      '0 0 0 0 0 0 0 0 0',
      '1 0 0 0 0 1 1 2 2',
      '2 0 0 0 0 1 1 2 2',
      '30 0 0 0 9 19 37 38 38',
      '70 0 0 0 22 44 88 89 89',
      '100 0 0 0 32 64 127 128 128',
    ]);
  });

  it('writes three themes after a start and one an hour after that, and saves up at most four', () => {
    expect(rows('loads')).toEqual(['0 1', '59 3', '60 4', '179 5', '3000 6', '3009 9', '5999 58']);
  });

  it('offers to pair again by itself only when its server said it holds no key, or another server answered that has none', () => {
    const ticked = rows('ticked');
    expect(ticked).toHaveLength(20);
    expect(ticked.filter((line) => line.endsWith(' 1'))).toEqual([
      'unreachable 01 1',
      'unreachable 11 1',
      'unpaired 10 1',
      'unpaired 11 1',
    ]);
  });

  it('counts a link as heard only when its bytes can be trusted: any on a link without a key, none before the proof on one with', () => {
    expect(rows('well')).toEqual(['000 0', '001 1', '010 0', '011 1', '100 0', '101 0', '110 0', '111 1']);
  });

  it('forgets its key before anything else, then takes an update, and a new key last', () => {
    expect(rows('command')).toEqual([
      '000 none',
      '001 update',
      '010 none',
      '011 update',
      '100 key',
      '101 update',
      '110 forget',
      '111 forget',
    ]);
  });

  it('names the address it dialled inside what it signs only at a server it has not saved', () => {
    expect(rows('names')).toEqual(['00 0', '01 0', '10 1', '11 0']);
  });

  it('reads the answer of the server to its request as fine, unreachable, busy, unpaired or refused', () => {
    expect(rows('code')).toEqual([
      '-1 unreachable unreachable',
      '0 unreachable unreachable',
      '101 refused fine',
      '200 fine refused',
      '204 refused refused',
      '301 refused refused',
      '401 unpaired unpaired',
      '403 refused refused',
      '404 refused refused',
      '500 refused refused',
      '503 busy busy',
    ]);
  });

  it('counts a link that opened as a miss until a keyed wall saw the proof, and never counts past its limit', () => {
    const misses = rows('misses');
    expect(misses).toHaveLength(50);
    for (const line of misses) {
      const [before = '', trouble = '', keyed = '', after = ''] = line.split(' ');
      const expected =
        trouble === 'fine' ? (keyed === '1' ? Number(before) : 0) : Math.min(Number(before) + 1, 1000);
      expect(`${before} ${trouble} ${keyed} ${after}`).toBe(
        `${before} ${trouble} ${keyed} ${String(expected)}`,
      );
    }
    expect(misses).toContain('5 fine 1 5');
    expect(misses).toContain('5 fine 0 0');
    expect(misses).toContain('5 unpaired 1 6');
    expect(misses).toContain('1000 unreachable 1 1000');
    expect(rows('unproven')).toEqual([
      '0 00 0',
      '0 01 0',
      '0 10 1',
      '0 11 0',
      '5 00 5',
      '5 01 5',
      '5 10 6',
      '5 11 5',
      '6 00 6',
      '6 01 6',
      '6 10 7',
      '6 11 6',
      '999 00 999',
      '999 01 999',
      '999 10 1000',
      '999 11 999',
      '1000 00 1000',
      '1000 01 1000',
      '1000 10 1000',
      '1000 11 1000',
    ]);
  });

  it('looks for another server only with a key, after six misses or with no address, and not more often than it may', () => {
    const seeks = rows('seek');
    expect(seeks).toHaveLength(400);
    for (const line of seeks) {
      const [misses = '', bits = '', left = '', seek = ''] = line.split(' ');
      const [keyed, hasAddress, rested] = [...bits].map((bit) => bit === '1');
      const wanted = Number(misses) >= 6 || hasAddress !== true;
      const expected = keyed === true && rested === true && wanted && Number(left) > 52;
      expect(`${misses} ${bits} ${left} ${seek}`).toBe(`${misses} ${bits} ${left} ${expected ? 1 : 0}`);
    }
    expect(seeks).toContain('6 111 4294967295 1');
    expect(seeks).toContain('5 111 4294967295 0');
    expect(seeks).toContain('0 101 4294967295 1');
    expect(seeks).toContain('1000 011 4294967295 0');
    expect(seeks).toContain('6 110 4294967295 0');
  });

  it('starts nothing that could keep it busy past the end of the card it draws', () => {
    const lefts = ['0', '1', '2', '13', '14', '42', '43', '52', '53', '4294967295'];
    const from = (least: number) => lefts.map((left) => `${left} ${Number(left) >= least ? 1 : 0}`);
    const longest = (left: string, held: number) =>
      Number(left) > 1 ? 1000 : left === '1' && held > 5000 ? 500 : 0;
    expect(rows('call')).toEqual(
      lefts.flatMap((left) => [0, 5000, 5001].map((held) => `${left} ${held} ${longest(left, held)}`)),
    );
    expect(rows('dial')).toEqual(from(14).map((line, at) => `${line} ${at >= 6 ? 1 : 0}`));
    const seeks = rows('seek').filter((line) => line.startsWith('6 111 '));
    expect(seeks).toEqual(from(53).map((end) => `6 111 ${end}`));
  });

  it('never reports on a link that it closes, whatever else is true', () => {
    const after = rows('after');
    expect(after).toHaveLength(48);
    for (const line of after.filter((row) => !row.startsWith('stays ')))
      expect(line.endsWith(' 0')).toBe(true);
    expect(after).toContain('silent 0011 0');
    expect(after).toContain('unproven 0011 0');
    expect(after).toContain('unproven 1111 0');
    expect(after).toContain('stays 0011 1');
  });

  it('keeps a server only on its proof, and without a key never one it did not save', () => {
    const known = rows('knows');
    expect(known).toHaveLength(64);
    for (const line of known) {
      const [bits = '', kept] = line.split(' ');
      const [signedIn, proven, styled, pending, pictured, atSaved] = [...bits].map((bit) => bit === '1');
      const expected = signedIn ? proven : atSaved === true && (styled ? !pending : pictured);
      expect(`${bits} ${kept ?? ''}`).toBe(`${bits} ${expected === true ? 1 : 0}`);
    }
    expect(known).toContain('001111 0');
    expect(known).toContain('001000 0');
    expect(known).toContain('001010 0');
    expect(known).toContain('001001 1');
    expect(known).toContain('100011 0');
    expect(known).toContain('110000 1');
    expect(known).toContain('000010 0');
    expect(known).toContain('000011 1');
  });
});
