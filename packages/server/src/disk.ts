import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export interface Disk {
  read(path: string): string | undefined;
  create(path: string, text: string): void;
  sync(path: string): void;
  rename(from: string, to: string): void;
  syncFolder(path: string): void;
  remove(path: string): void;
}

function syncPath(path: string): void {
  const handle = openSync(path, 'r');
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

export const realDisk: Disk = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;
      throw cause;
    }
  },
  create: (path, text) => {
    rmSync(path, { force: true });
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
  },
  sync: syncPath,
  rename: renameSync,
  syncFolder: syncPath,
  remove: (path) => rmSync(path, { force: true }),
};

export function replaceFile(disk: Disk, path: string, text: string, replaced?: () => void): void {
  const draft = `${path}.new`;
  disk.create(draft, text);
  disk.sync(draft);
  disk.rename(draft, path);
  replaced?.();
  disk.syncFolder(dirname(path));
}

export interface DataFolder {
  readonly path: string;
  readonly settings: string;
  readonly secrets: string;
  readonly access: string;
  readonly setupCode: string;
  readonly store: string;
  readonly lock: string;
  readonly media: string;
  readonly plugins: string;
  readonly firmware: string;
}

export interface OpenDataFolderOptions {
  readonly createPluginsDir?: boolean;
}

export function openDataFolder(path: string, options: OpenDataFolderOptions = {}): DataFolder {
  const folder: DataFolder = {
    path,
    settings: join(path, 'settings.json'),
    secrets: join(path, 'secrets.json'),
    access: join(path, 'access.json'),
    setupCode: join(path, 'setup-code.txt'),
    store: join(path, 'flightdeck.db'),
    lock: join(path, 'lock.db'),
    media: join(path, 'media'),
    plugins: join(path, 'plugins'),
    firmware: join(path, 'firmware'),
  };
  const folders =
    options.createPluginsDir === false
      ? [path, folder.media, folder.firmware]
      : [path, folder.media, folder.plugins, folder.firmware];
  for (const inner of folders) {
    mkdirSync(inner, { recursive: true, mode: 0o700 });
  }
  return folder;
}
