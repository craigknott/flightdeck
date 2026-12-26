import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const firmware = join(import.meta.dirname, '..');
const wall = (...path: string[]) => join(firmware, 'wall', ...path);
const ours = (...path: string[]) => join(firmware, 'test', ...path);
const checks = ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-Wall'];
const current = [`-I${wall('src')}`, `-I${wall('lib', 'qrcodegen')}`];
const frozen = [`-I${ours('legacy-0.1.7')}`, ...current];
const sources = (...names: string[]) => names.map((name) => wall('src', `${name}.cpp`));

function qrCode(folder: string): string {
  const code = join(folder, 'qrcodegen.o');
  execFileSync('cc', [...checks, '-c', wall('lib', 'qrcodegen', 'qrcodegen.c'), '-o', code]);
  return code;
}

function build(folder: string, name: string, flags: readonly string[], files: readonly string[]): string {
  const program = join(folder, name);
  execFileSync('c++', ['-std=c++17', ...checks, ...flags, ...files, '-o', program]);
  return program;
}

export function buildPictureReader(folder: string): string {
  const files = [ours('pictures.cpp'), ...sources('canvas', 'feed', 'words', 'sign'), ours('sha256.cpp')];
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
    ...sources('canvas', 'feed', 'screens', 'words', 'sign'),
    ours('sha256.cpp'),
  ];
  return build(folder, 'host', current, [...files, qrCode(folder)]);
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

export function checkDeviceSources(folder: string): string[] {
  const page = readFileSync(wall('src', 'page.html'), 'utf8');
  writeFileSync(
    join(folder, 'page.h'),
    `#pragma once\n#include <Arduino.h>\nstatic const char PAGE[] PROGMEM = R"PAGE(${page})PAGE";\n`,
  );
  const names = readdirSync(wall('src')).filter((name) => name.endsWith('.cpp'));
  const flags = [
    '-std=gnu++11',
    '-fsyntax-only',
    '-Wall',
    `-I${ours('arduino')}`,
    `-I${folder}`,
    ...current,
    `-DFW_VERSION="${wallVersion()}"`,
    '-DSERVER_ADDRESS=""',
    '-DNO_GFX',
  ];
  for (const name of names) execFileSync('c++', [...flags, wall('src', name)], { stdio: 'pipe' });
  return names;
}
