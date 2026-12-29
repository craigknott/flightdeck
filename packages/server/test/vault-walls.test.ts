import { describe, expect, it } from 'vitest';
import { Vault, VaultError } from '../src/vault.ts';
import { Crash, CrashDisk } from './support/crash-disk.ts';

const files = { settings: '/data/settings.json', secrets: '/data/secrets.json' };
const id = '0a1b2c';
const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const oneWrite = [
  'create secrets.json.new',
  'sync secrets.json.new',
  'rename secrets.json.new',
  'sync folder',
];

const wallsOn = (disk: CrashDisk): unknown =>
  (JSON.parse(disk.read(files.secrets) ?? '{}') as Record<string, unknown>)['@walls'];

describe('a wall key that waits for its wall', () => {
  it('is one entry in the file and is not a key in use', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBe(first);
    expect(wallsOn(disk)).toEqual({ [id]: `waiting:${first}` });
    expect(disk.log).toEqual(oneWrite);
  });

  it('becomes a key in use with one write', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    disk.log.length = 0;
    vault.setWallKey(id, first);
    expect(vault.wallKey(id)).toBe(first);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(wallsOn(disk)).toEqual({ [id]: first });
    expect(disk.log).toEqual(oneWrite);
  });

  it('takes the place of a key in use with one write', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first);
    vault.setWallKey('ffffff', second);
    disk.log.length = 0;
    vault.setWallKey(id, second, true);
    expect(vault.wallKey(id)).toBeUndefined();
    expect(vault.waitingWallKey(id)).toBe(second);
    expect(wallsOn(disk)).toEqual({ ffffff: second, [id]: `waiting:${second}` });
    expect(disk.log).toEqual(oneWrite);
  });

  it('is still waiting after a restart', () => {
    const disk = new CrashDisk();
    new Vault(files, disk).setWallKey(id, first, true);
    const later = new Vault(files, disk.restart('names'));
    expect(later.waitingWallKey(id)).toBe(first);
    expect(later.wallKey(id)).toBeUndefined();
  });

  it('writes nothing when it is saved the same way again', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    disk.log.length = 0;
    vault.setWallKey(id, first, true);
    expect(disk.log).toEqual([]);
  });

  it('goes with the entry when the key is removed', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    vault.setWallKey(id, undefined);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    expect(wallsOn(disk)).toBeUndefined();
  });

  it('stays when settings are saved', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 31 } }));
    expect(new Vault(files, disk).waitingWallKey(id)).toBe(first);
  });

  it('must have 64 hex digits', () => {
    const vault = new Vault(files, new CrashDisk());
    expect(() => vault.setWallKey(id, 'waiting:abc', true)).toThrow(VaultError);
    expect(() => vault.setWallKey(id, `waiting:${first}`)).toThrow(VaultError);
  });

  it.each([0, 1, 2])('leaves the older key in place when the write stops after %i steps', (steps) => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first);
    disk.crashAfter(steps);
    expect(() => vault.setWallKey(id, second, true)).toThrow(Crash);
    expect(vault.wallKey(id)).toBe(first);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    for (const loss of ['nothing', 'names', 'contents'] as const) {
      const later = new Vault(files, disk.restart(loss));
      expect(later.wallKey(id)).toBe(first);
      expect(later.waitingWallKey(id)).toBeUndefined();
    }
  });

  it('holds what the file holds when its folder could not be synced and the file could not be read back', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first);
    const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
    let blind = false;
    disk.syncFolder = (path) => {
      syncFolder(path);
      blind = true;
      throw new Error('The folder could not be synced.');
    };
    disk.read = (path) => {
      if (blind) throw new Error('The file could not be read.');
      return read(path);
    };
    expect(() => vault.setWallKey(id, second, true)).toThrow(/could not be synced/);
    expect(vault.waitingWallKey(id)).toBe(second);
    expect(vault.wallKey(id)).toBeUndefined();
    disk.syncFolder = syncFolder;
    disk.read = read;
    expect(wallsOn(disk)).toEqual({ [id]: `waiting:${second}` });
    const third = 'c'.repeat(64);
    vault.setWallKey(id, third, true);
    expect(vault.waitingWallKey(id)).toBe(third);
    expect(new Vault(files, disk.restart('names')).waitingWallKey(id)).toBe(third);
  });

  it('keeps the older key in use in memory when a key in use could not be synced and could not be read back', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first);
    const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
    let blind = false;
    disk.syncFolder = (path) => {
      syncFolder(path);
      blind = true;
      throw new Error('The folder could not be synced.');
    };
    disk.read = (path) => {
      if (blind) throw new Error('The file could not be read.');
      return read(path);
    };
    expect(() => vault.setWallKey(id, second)).toThrow(/could not be read/);
    expect(vault.wallKey(id)).toBe(first);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    disk.syncFolder = syncFolder;
    disk.read = read;
    expect(new Vault(files, disk.restart('nothing')).wallKey(id)).toBe(second);
  });

  it('becomes a key in use when its folder could not be synced and the file could not be read back', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first, true);
    const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
    let blind = false;
    disk.syncFolder = (path) => {
      syncFolder(path);
      blind = true;
      throw new Error('The folder could not be synced.');
    };
    disk.read = (path) => {
      if (blind) throw new Error('The file could not be read.');
      return read(path);
    };
    vault.setWallKey(id, first);
    expect(vault.wallKey(id)).toBe(first);
    expect(vault.waitingWallKey(id)).toBeUndefined();
    disk.syncFolder = syncFolder;
    disk.read = read;
    expect(wallsOn(disk)).toEqual({ [id]: first });
    vault.setWallKey(id, second, true);
    expect(vault.waitingWallKey(id)).toBe(second);
  });

  it.each([true, false])(
    'is taken out when its folder could not be synced and the file could not be read back (waiting: %s)',
    (waiting) => {
      const disk = new CrashDisk();
      const vault = new Vault(files, disk);
      vault.setWallKey(id, first, true);
      if (!waiting) vault.setWallKey(id, first);
      const [syncFolder, read] = [disk.syncFolder.bind(disk), disk.read.bind(disk)];
      let blind = false;
      disk.syncFolder = (path) => {
        syncFolder(path);
        blind = true;
        throw new Error('The folder could not be synced.');
      };
      disk.read = (path) => {
        if (blind) throw new Error('The file could not be read.');
        return read(path);
      };
      vault.setWallKey(id, undefined);
      expect(vault.wallKey(id)).toBeUndefined();
      expect(vault.waitingWallKey(id)).toBeUndefined();
      disk.syncFolder = syncFolder;
      disk.read = read;
      expect(wallsOn(disk)).toBeUndefined();
      vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 31 } }));
      vault.setWallKey(id, second, true);
      expect(vault.waitingWallKey(id)).toBe(second);
    },
  );

  it('is in the file but not called saved when its folder could not be synced', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    vault.setWallKey(id, first);
    disk.crashAfter(3);
    expect(() => vault.setWallKey(id, second, true)).toThrow(/could not be synced/);
    expect(vault.waitingWallKey(id)).toBe(second);
    expect(vault.wallKey(id)).toBeUndefined();
    expect(new Vault(files, disk.restart('nothing')).waitingWallKey(id)).toBe(second);
    expect(new Vault(files, disk.restart('names')).wallKey(id)).toBe(first);
    disk.crashAfter(Number.POSITIVE_INFINITY);
    const third = 'c'.repeat(64);
    vault.setWallKey(id, third, true);
    expect(new Vault(files, disk.restart('names')).waitingWallKey(id)).toBe(third);
    disk.crashAfter(3);
    vault.setWallKey(id, third);
    expect(vault.wallKey(id)).toBe(third);
  });

  it('is no key at all for a server that does not know about waiting keys', () => {
    const disk = new CrashDisk();
    new Vault(files, disk).setWallKey(id, first, true);
    const entry = (wallsOn(disk) as Record<string, string>)[id] ?? '';
    expect(/^[0-9a-f]{64}$/.test(entry)).toBe(false);
  });
});
