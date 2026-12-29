import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { realDisk } from '../../packages/server/src/disk.ts';

const flag = process.env['FLIGHTDECK_E2E_KEY_SYNC_FAULT'];
if (flag === undefined || flag === '') {
  throw new Error('FLIGHTDECK_E2E_KEY_SYNC_FAULT must name the file that asks for the fault.');
}

const real = { ...realDisk };
let armed = false;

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
    throw new Error('The folder could not be synced.');
  }
  real.syncFolder(path);
};

await import('../../packages/server/src/cli.ts');
