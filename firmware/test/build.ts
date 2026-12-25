import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const firmware = join(import.meta.dirname, '..');
const wall = (...path: string[]) => join(firmware, 'wall', ...path);
const checks = ['-g', '-O1', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-Wall'];
const headers = `-I${wall('lib', 'qrcodegen')}`;

export function buildPictureReader(folder: string): string {
  const code = join(folder, 'qrcodegen.o');
  const program = join(folder, 'pictures');
  execFileSync('cc', [...checks, '-c', wall('lib', 'qrcodegen', 'qrcodegen.c'), '-o', code]);
  const sources = ['canvas.cpp', 'feed.cpp', 'words.cpp'].map((name) => wall('src', name));
  const ours = join(firmware, 'test', 'pictures.cpp');
  execFileSync('c++', ['-std=c++17', ...checks, headers, ours, ...sources, code, '-o', program]);
  return program;
}
