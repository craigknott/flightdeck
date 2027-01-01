import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const firmware = join(import.meta.dirname, '..');
const wall = (...path: string[]) => join(firmware, 'wall', ...path);
const ours = (...path: string[]) => join(firmware, 'test', ...path);
const checks = ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-Wall'];
const current = [`-I${wall('src')}`, `-I${wall('lib', 'qrcodegen')}`];
const frozen = [`-I${ours('legacy-0.1.7')}`, ...current];
const sources = (...names: string[]) => names.map((name) => wall('src', `${name}.cpp`));
const bindings = (...names: string[]) =>
  names.map((name) => join(firmware, 'blood', 'bindings', `${name}.cpp`));
const bloodTest = (...path: string[]) => join(firmware, 'blood', 'tests', ...path);
const compile = promisify(execFile);
const variant = process.env['FLIGHTDECK_WALL_BUILD'] ?? 'wall';
const full = variant === 'rust-full';
const application =
  variant === 'blood-app' || variant === 'blood-app-shared' || variant === 'blood-direct-shared';
if (
  !full &&
  !application &&
  !['wall', 'rust', 'shared', 'rust-shared', 'blood', 'blood-shared'].includes(variant)
)
  throw new Error('Unknown wall build');
const rust = !full && variant.startsWith('rust');
const blood = variant === 'blood' || variant === 'blood-shared';
const bloodOut = join(firmware, '.work/blood');
const appOut = join(bloodOut, 'app');
const sharedFlags = variant.endsWith('shared') ? ['-DFD_SHARED_TRANSFER'] : [];
const defines = [
  ...(rust ? ['-DFD_RUST_PICTURE'] : []),
  ...(blood ? ['-DFD_BLOOD_PICTURE', `-I${bloodOut}/include`] : []),
  ...(application ? [] : sharedFlags),
];
const appFlags = (out: string) => ['-DFD_BLOOD_APP', '-DFD_BLOOD_BENCH', `-I${out}`, ...sharedFlags];

const rustTarget = (folder: string) => join(folder, 'cargo');

function pictureLibraries(folder: string, rustApp = false): string[] {
  if (rustApp) return [join(rustTarget(folder), 'release/libwall_picture.a')];
  if (blood) return [join(bloodOut, 'host.a')];
  if (!rust) return [];
  const out = rustTarget(folder);
  const cwd = join(firmware, 'rust');
  execFileSync('cargo', ['build', '--locked', '--release', '--target-dir', out], { cwd });
  return [join(out, 'release/libwall_picture.a')];
}

const chipOnly = ['panel.cpp', 'portal.cpp'];

function qrCode(folder: string): string {
  const code = join(folder, 'qrcodegen.o');
  execFileSync('cc', [...checks, '-c', wall('lib', 'qrcodegen', 'qrcodegen.c'), '-o', code]);
  return code;
}

function build(folder: string, name: string, flags: readonly string[], files: readonly string[]): string {
  const program = join(folder, name);
  const picture =
    files.includes(wall('src', 'feed.cpp')) || (blood && files.includes(wall('src', 'film.cpp')));
  execFileSync('c++', [
    '-std=c++17',
    ...checks,
    ...flags,
    ...(picture ? defines : []),
    ...files,
    ...(picture ? pictureLibraries(folder) : []),
    '-o',
    program,
  ]);
  return program;
}

function applicationFiles(folder: string): string[] {
  const output = execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target-dir',
      rustTarget(folder),
      '--features',
      'bench',
      '--message-format=json-render-diagnostics',
    ],
    { cwd: join(firmware, 'rust'), encoding: 'utf8' },
  );
  const scripts = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { reason: string; package_id: string; out_dir: string })
    .filter((msg) => msg.reason === 'build-script-executed' && msg.package_id.includes('wall-picture'));
  const directory = scripts[0]?.out_dir;
  if (!directory || scripts.length !== 1) throw new Error('Missing Rust vendor bindings');
  return [
    ...readdirSync(ours('device'))
      .filter((name) => name.endsWith('.cpp') && name !== 'parts.cpp')
      .map((name) => ours('device', name)),
    join(directory, 'abi/vendor.cpp'),
    join(firmware, 'rust/bench/host.cpp'),
  ];
}

function fullBench(folder: string, name: string): string {
  const program = join(folder, name);
  execFileSync('c++', [
    '-std=c++17',
    ...checks,
    ...current,
    `-I${ours('device')}`,
    '-DFD_BENCH',
    `-I${join(firmware, 'rust/bench')}`,
    '-DSERVER_ADDRESS=""',
    '-DFW_VERSION="0.0.0-test"',
    ...applicationFiles(folder),
    qrCode(folder),
    ...pictureLibraries(folder, true),
    '-o',
    program,
  ]);
  return program;
}

export function buildRustTools(folder: string): string {
  return fullBench(folder, 'rust-tools');
}

export function buildPictureReader(folder: string): string {
  if (full) return fullBench(folder, 'pictures');
  const files = [
    ours('pictures.cpp'),
    ...sources('canvas', 'card', 'feed', 'film', 'words', 'sign'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'pictures', current, [...files, qrCode(folder)]);
}

export function buildLegacyPictureReader(folder: string): string {
  const files = [
    ours('pictures.cpp'),
    wall('src', 'canvas.cpp'),
    ours('legacy-0.1.7', 'feed.cpp'),
    ours('legacy-0.1.7', 'words.cpp'),
  ];
  return build(folder, 'legacy', ['-DLEGACY', ...frozen], [...files, qrCode(folder)]);
}

export function buildWallTools(folder: string): string {
  const files = [
    ours('tools.cpp'),
    ...sources('canvas', 'screens', 'words', 'sign', 'discovery'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'tools', current, [...files, qrCode(folder)]);
}

export function buildUpstreamChecks(folder: string): string {
  const files = [
    wall('test', 'host.cpp'),
    ...sources('canvas', 'card', 'feed', 'film', 'screens', 'words', 'sign'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'host', current, [...files, qrCode(folder)]);
}

export function buildScriptedWall(folder: string, reference = false): string {
  if (full && !reference) return fullBench(folder, 'scripted');
  const flags = [`-I${ours('device')}`, ...current, '-DSERVER_ADDRESS=""', '-DFW_VERSION="0.0.0-test"'];
  if (application) {
    const out = join(bloodOut, 'scripted');
    return build(
      folder,
      'scripted',
      [...flags, ...appFlags(out), '-DFD_SCRIPTED'],
      [
        bloodTest('scripted', 'wall.cpp'),
        bloodTest('scripted', 'net.cpp'),
        ...bindings('board', 'crypto', 'render', 'panel', 'portal'),
        ours('device', 'board.cpp'),
        ours('device', 'cellar.cpp'),
        ours('sha256.cpp'),
        qrCode(folder),
        join(out, 'host.a'),
      ],
    );
  }
  const files = [
    ours('wall.cpp'),
    ours('device', 'board.cpp'),
    ours('device', 'cellar.cpp'),
    ...sources('canvas', 'card', 'feed', 'film', 'player', 'screens', 'shelf', 'words', 'sign'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'scripted', flags, [...files, qrCode(folder)]);
}

export function buildFilmBench(folder: string): string {
  if (full) return fullBench(folder, 'films');
  const flags = [`-I${ours('device')}`, ...current];
  if (application) {
    const out = join(appOut, 'films');
    return build(
      folder,
      'films',
      [...flags, `-I${out}`, '-DFD_BLOOD_BENCH', '-DFD_FILM_BENCH'],
      [
        ours('films.cpp'),
        ours('device', 'cellar.cpp'),
        ours('sha256.cpp'),
        ...bindings('panel'),
        bloodTest('panel', 'films.cpp'),
        join(out, 'host.a'),
      ],
    );
  }
  const files = [
    ours('films.cpp'),
    ours('device', 'cellar.cpp'),
    ...sources('film', 'shelf', 'sign'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'films', flags, files);
}

export function wallVersion(): string {
  return readFileSync(wall('VERSION'), 'utf8').trim();
}

export function chipHeaderList(): string {
  return readFileSync(ours('chip-headers.txt'), 'utf8');
}

export function shadowedNames(list: string, names: readonly string[]): string[] {
  const taken = new Set(
    list
      .split(/\r?\n/)
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
  return names.filter((name) => taken.has(name.toLowerCase()));
}

export function wallSourceNames(): string[] {
  return readdirSync(wall('src'));
}

export function wallSource(name: string): string {
  return readFileSync(wall('src', name), 'utf8');
}

export function checkDeviceSources(folder: string, sources = wall('src')): string[] {
  const page = readFileSync(join(sources, 'page.html'), 'utf8');
  writeFileSync(
    join(folder, 'page.h'),
    `#pragma once\n#include <Arduino.h>\nstatic const char PAGE[] PROGMEM = R"PAGE(${page})PAGE";\n`,
  );
  const names = readdirSync(sources).filter((name) => name.endsWith('.cpp'));
  const flags = [
    '-std=gnu++11',
    '-fsyntax-only',
    '-Wall',
    '-Werror',
    `-I${ours('arduino')}`,
    `-I${folder}`,
    `-I${sources}`,
    ...current,
    ...defines,
    `-DFW_VERSION="${wallVersion()}"`,
    '-DSERVER_ADDRESS=""',
    '-DNO_GFX',
    '-x',
    'c++',
    '-',
  ];
  for (const name of names) {
    try {
      execFileSync('c++', flags, { input: readFileSync(join(sources, name)), cwd: folder, stdio: 'pipe' });
    } catch (cause) {
      throw new Error(`${name} does not pass as C++11 without a warning.`, { cause });
    }
  }
  return names;
}

async function together(jobs: readonly (() => Promise<unknown>)[]): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const job = jobs[next];
      next += 1;
      await job?.();
    }
  };
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, lane));
}

export function deviceBenchNames(): string[] {
  return readdirSync(ours('device'), { recursive: true, encoding: 'utf8' }).map((name) => basename(name));
}

export async function buildDevice(
  folder: string,
  versions: readonly string[],
  stock = false,
  certificate?: string,
): Promise<Map<string, string>> {
  const rustApp = full && !stock;
  const prefix = process.env['OPENSSL_PREFIX'];
  const tlsFlags = certificate
    ? [`-DFD_TEST_CERT=${JSON.stringify(certificate)}`, ...(prefix ? ['-I' + join(prefix, 'include')] : [])]
    : [];
  const app = application && !stock;
  const flags = [
    '-std=gnu++11',
    ...checks,
    ...(rustApp ? ['-DFD_BENCH', `-I${join(firmware, 'rust/bench')}`] : []),
    ...tlsFlags,
    `-I${ours('device')}`,
    ...current,
    ...(stock ? [] : app ? appFlags(appOut) : defines),
    '-DSERVER_ADDRESS=""',
  ];
  const isSource = (name: string) => name.endsWith('.cpp');
  const implementation = app
    ? [
        ...bindings('board', 'update', 'render', 'portal', 'panel', 'crypto', 'net'),
        ...sources('canvas', 'screens', 'words'),
        ours('sha256.cpp'),
      ]
    : readdirSync(wall('src'))
        .filter((name) => isSource(name) && !chipOnly.includes(name))
        .map((name) => wall('src', name));
  const files = rustApp
    ? applicationFiles(folder).map((file) => ({ file, object: basename(file, '.cpp') }))
    : [
        ...readdirSync(ours('device'))
          .filter(isSource)
          .map((name) => ({ file: ours('device', name), object: `bench-${basename(name, '.cpp')}` })),
        ...implementation.map((file) => ({ file, object: basename(file, '.cpp') })),
      ];
  const shared = [qrCode(folder)];
  const own = new Map(versions.map((version) => [version, [] as string[]]));
  const jobs: (() => Promise<unknown>)[] = [];
  for (const { file, object } of files) {
    const versioned = readFileSync(file, 'utf8').includes('FW_VERSION');
    for (const version of versioned ? versions : [undefined]) {
      const made = join(folder, version === undefined ? `${object}.o` : `${object}-${version}.o`);
      const named = version === undefined ? [] : [`-DFW_VERSION="${version}"`];
      (version === undefined ? shared : (own.get(version) ?? [])).push(made);
      jobs.push(() => compile('c++', [...flags, ...named, '-c', file, '-o', made]));
    }
  }
  await together(jobs);
  const libraries = stock ? [] : app ? [join(appOut, 'host.a')] : pictureLibraries(folder, rustApp);
  if (certificate) libraries.push(...(prefix ? ['-L' + join(prefix, 'lib')] : []), '-lssl', '-lcrypto');
  const programs = new Map<string, string>();
  await together(
    versions.map((version) => async () => {
      const program = join(folder, `wall-${version}`);
      await compile('c++', [...checks, ...shared, ...(own.get(version) ?? []), ...libraries, '-o', program]);
      programs.set(version, program);
    }),
  );
  return programs;
}
