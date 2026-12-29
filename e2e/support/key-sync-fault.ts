import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { realDisk } from '../../packages/server/src/disk.ts';

const flag = process.env['FLIGHTDECK_E2E_KEY_SYNC_FAULT'];
if (flag === undefined || flag === '') {
  throw new Error('FLIGHTDECK_E2E_KEY_SYNC_FAULT must name the file that asks for the fault.');
}
const readFlag = process.env['FLIGHTDECK_E2E_KEY_READ_FAULT'];

const real = { ...realDisk };
let armed = false;
let readArmed = false;

realDisk.rename = (from, to) => {
  real.rename(from, to);
  if (basename(to) === 'secrets.json' && existsSync(flag)) {
    rmSync(flag);
    armed = true;
  }
};

realDisk.syncFolder = (path) => {
  if (armed) {
    armed = false;
    if (readFlag !== undefined && readFlag !== '' && existsSync(readFlag)) {
      rmSync(readFlag);
      readArmed = true;
      queueMicrotask(() => {
        readArmed = false;
      });
    }
    throw new Error('The folder could not be synced.');
  }
  real.syncFolder(path);
};

realDisk.read = (path) => {
  if (readArmed && basename(path) === 'secrets.json') {
    readArmed = false;
    throw new Error('The file could not be read.');
  }
  return real.read(path);
};

await import('../../packages/server/src/cli.ts');
