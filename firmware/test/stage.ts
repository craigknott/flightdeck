import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FirmwareStore } from '../../packages/server/src/firmware.ts';
import { checkOta } from './ram.ts';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest();

export function inspectFull(symbols: string, elf: Buffer, image: Buffer) {
  if (!hash(elf).equals(image.subarray(0xb0, 0xd0))) throw new Error('Application ELF digest differs');
  if (image[23] !== 1 || !hash(image.subarray(0, -32)).equals(image.subarray(-32)))
    throw new Error('Invalid ESP image digest');
  for (const name of [
    '_Z5setupv',
    '_Z4loopv',
    'fd_http',
    'fd_event',
    'verifyRollbackLater',
    '_Z27getArduinoLoopTaskStackSizev',
  ]) {
    if (!new RegExp(' T ' + name + '$', 'm').test(symbols))
      throw new Error('Missing strong definition of ' + name);
  }
  if (!/ 00000800 B fd_transfer$/m.test(symbols)) throw new Error('Missing 2048 byte transfer buffer');
  for (const owner of ['3app', '4feed', '3net', '5panel', '5shelf', '3ota', '6portal', '4auth', '6canvas']) {
    if (!symbols.includes('wall_picture4full' + owner)) throw new Error('Missing Rust module ' + owner);
  }
}

export function checkBindings(symbols: string) {
  if (!/ T vendor_tls_connect$/m.test(symbols) || !/ T vendor_pixel$/m.test(symbols))
    throw new Error('Missing generated vendor methods');
  if (/ [bBdDgGsScC] \S+$/m.test(symbols) || / [Tt] (?!vendor_)\S+$/m.test(symbols))
    throw new Error('Unexpected state or code in vendor bindings');
}

export function codeSize(map: string) {
  let total = 0,
    rust = 0,
    bindings = 0,
    executable = false;
  const sections = new Set<string>();
  for (const line of map.split('\n')) {
    if (line.startsWith('.')) {
      const section = /^(\.iram0\.vectors|\.iram0\.text|\.flash\.text)\s+0x[\da-f]+\s+(0x[\da-f]+)/.exec(
        line,
      );
      executable = Boolean(section);
      if (section?.[1] && section[2]) {
        if (sections.has(section[1])) throw new Error('Repeated code section');
        sections.add(section[1]);
        total += Number(section[2]);
      }
    } else if (executable) {
      const object = /^\s+(?:\S+\s+)?0x[\da-f]+\s+(0x[\da-f]+)\s+(.+)$/.exec(line);
      const owner = object?.[2];
      if (!owner || !object?.[1]) continue;
      if (owner.includes('libwall_picture.a(')) {
        if (!/libwall_picture\.a\((?:wall_picture|compiler_builtins)-[^/()]+\.o\)$/.test(owner))
          throw new Error('Unexpected native object in the Rust archive');
        rust += Number(object[1]);
      }
      if (owner.endsWith('/rust-full/src/vendor.cpp.o')) bindings += Number(object[1]);
    }
  }
  if (sections.size !== 3 || !rust || !bindings || total < rust + bindings)
    throw new Error('Incomplete code attribution');
  return { total, rust, bindings, other: total - rust - bindings };
}

export function checkRoots(image: Buffer, header: string) {
  const data = /R"PEM\(([\s\S]+?)\)PEM"/.exec(header)?.[1];
  if (!data || !image.includes(Buffer.from(data + '\0'))) throw new Error('Missing or altered TLS roots');
}

export function checkFresh(
  inputs: number[],
  archive: number,
  generated: number,
  object: number,
  elf: number,
) {
  if (
    !inputs.length ||
    inputs.some((t) => t > archive) ||
    generated > object ||
    object > elf ||
    archive > elf
  )
    throw new Error('Stale firmware outputs. Clean and build rust-full before staging.');
}

function checkGenerated(firmware: string, full: string) {
  const dependency = readFileSync(join(full, 'src/vendor.cpp.d'), 'utf8');
  const source = /^\s*(.+\/abi\/vendor\.cpp)\s*\\?$/m.exec(dependency)?.[1]?.replaceAll('\\ ', ' ');
  if (!source) throw new Error('Missing compiled binding source');
  const actual = dirname(dirname(source));
  const archive = join(firmware, 'rust/target/full/xtensa-esp32s3-none-elf/release/libwall_picture');
  const dependencies = readFileSync(archive + '.d', 'utf8')
    .trim()
    .split(/(?<!\\) +/)
    .slice(1);
  const modified = (path: string) => statSync(path.replaceAll('\\ ', ' ')).mtimeMs;
  checkFresh(
    [...dependencies, join(firmware, 'rust/Cargo.toml'), join(firmware, 'rust/Cargo.lock')].map(modified),
    modified(archive + '.a'),
    modified(source),
    modified(join(full, 'src/vendor.cpp.o')),
    modified(join(full, 'firmware.elf')),
  );

  const out = mkdtempSync(join(tmpdir(), 'flightdeck-check-bindings-'));
  try {
    const cwd = join(firmware, 'rust');
    const build = join(out, 'build');
    execFileSync('rustc', ['--edition=2024', 'build.rs', '-o', build], { cwd });
    const env = { ...process.env, OUT_DIR: out, CARGO_FEATURE_FULL: '1' };
    Reflect.deleteProperty(env, 'CARGO_FEATURE_BENCH');
    execFileSync(build, [], { cwd, env });
    for (const file of ['abi/vendor.cpp', 'vendor.rs', 'roots.pem', 'fonts.rs']) {
      if (!readFileSync(join(out, file)).equals(readFileSync(join(actual, file))))
        throw new Error('Stale generated file: ' + file);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function stage() {
  const firmware = join(import.meta.dirname, '..');
  const build = join(firmware, 'wall/.pio/build');
  const full = join(build, 'rust-full');
  const file = join(full, 'firmware');
  const map = readFileSync(file + '.map', 'utf8');
  const elf = readFileSync(file + '.elf');
  const image = readFileSync(file + '.bin');
  const version = readFileSync(join(firmware, 'rust/FULL_VERSION'), 'utf8').trim();
  for (const control of ['wall', 'rust']) {
    if (readFileSync(join(firmware, control, 'VERSION'), 'utf8').trim() === version)
      throw new Error('Expected distinct Rust version');
  }
  if (!/^[0-9A-Za-z._-]{1,23}$/.test(version)) throw new Error('Invalid Rust version');
  for (const env of ['wall', 'rust-full']) {
    const driver = join(firmware, 'wall/.pio/libdeps', env, 'ESP32 HUB75 LED MATRIX PANEL DMA Display');
    const head = execFileSync('git', ['-C', driver, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (head !== 'f17fb7fe9d487e9643f919eb5aeedea8d9d1f8d7')
      throw new Error('Unexpected HUB75 revision for ' + env);
  }
  for (const name of ['partitions.bin', 'bootloader.bin']) {
    if (!readFileSync(join(build, 'wall', name)).equals(readFileSync(join(full, name))))
      throw new Error('Changed ' + name);
  }
  if (!/^qrcodegen_encodeText\s+\.pio\/build\/rust-full\/[^/]+\/libqrcodegen\.a\(/m.test(map))
    throw new Error('Unexpected QR library');
  const tool = (program: string, args: string[], input = file + '.elf') => {
    const name = 'xtensa-esp32s3-elf-' + program;
    const installed = join(
      process.env['PLATFORMIO_CORE_DIR'] ?? join(homedir(), '.platformio'),
      'packages/toolchain-xtensa-esp32s3/bin',
      name,
    );
    return execFileSync(existsSync(installed) ? installed : name, [...args, input], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
  };
  checkGenerated(firmware, full);
  checkBindings(tool('nm', ['-S', '--defined-only'], join(full, 'src/vendor.cpp.o')));
  const sizes = codeSize(map);
  const symbols = tool('nm', ['-S']);
  inspectFull(symbols, elf, image);
  checkRoots(image, readFileSync(join(firmware, 'wall/src/roots.h'), 'utf8'));
  const definition = (name: string) => {
    const entry = new RegExp('^([0-9a-f]+) ([0-9a-f]+) T ' + name + '$', 'm').exec(symbols);
    if (!entry?.[1] || !entry[2]) throw new Error('No code for ' + name);
    const start = parseInt(entry[1], 16);
    return tool('objdump', [
      '-d',
      '--start-address=' + start,
      '--stop-address=' + (start + parseInt(entry[2], 16)),
    ]);
  };
  if (!/movi(\.n)?\s+a2, 1\s*$/m.test(definition('verifyRollbackLater')))
    throw new Error('Trial confirmation is not deferred');
  const stack = definition('_Z27getArduinoLoopTaskStackSizev');
  const literal = /l32r\s+a2, ([0-9a-f]+)/.exec(stack)?.[1];
  if (!literal) throw new Error('Unknown Arduino loop stack override');
  const start = parseInt(literal, 16);
  const data = tool('objdump', ['-s', '--start-address=' + start, '--stop-address=' + (start + 4)]);
  if (!data.includes('00300000')) throw new Error('Expected a 12288 byte loop stack');
  checkOta(map, image, image, version, 'rust-full');
  const work = join(firmware, '.work');
  const folder = join(work, 'rust-full-ota');
  for (const path of [work, folder]) {
    if (!existsSync(path)) mkdirSync(path);
    if (!lstatSync(path).isDirectory()) throw new Error('Expected a local staging directory');
  }
  const sha256 = hash(image).toString('hex');
  const name = sha256 + '.bin';
  const staged = join(folder, name);
  if (!existsSync(staged)) writeFileSync(staged, image, { flag: 'wx' });
  if (!lstatSync(staged).isFile()) throw new Error('Expected a local file');
  checkOta(map, image, readFileSync(staged), version, 'rust-full');
  const temporary = join(folder, `manifest-${process.pid}.tmp`);
  writeFileSync(temporary, JSON.stringify({ version, file: name, sha256 }) + '\n', { flag: 'wx' });
  renameSync(temporary, join(folder, 'manifest.json'));
  const candidate = new FirmwareStore(folder).read();
  if (
    !candidate ||
    candidate.offer.version !== version ||
    candidate.offer.sha256 !== sha256 ||
    !candidate.bytes.equals(image)
  )
    throw new Error('Manifest readback failed');
  console.log(folder, candidate.offer, { codeBytes: sizes });
}
if (import.meta.main) stage();
