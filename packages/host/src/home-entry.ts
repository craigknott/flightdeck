import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface RuntimeIdentity {
  readonly uid: number | undefined;
  readonly euid: number | undefined;
  readonly gid: number | undefined;
  readonly egid: number | undefined;
  readonly groups: readonly number[] | undefined;
}

const minUnprivilegedId = 1_000;
const maxUnprivilegedUid = 0x7fff_fffe;
const capNames = ['CapInh', 'CapPrm', 'CapEff', 'CapAmb'] as const;

function statusField(lines: readonly string[], name: string): readonly string[] | null {
  const prefix = `${name}:`;
  const line = lines.find((item) => item.startsWith(prefix));
  if (line === undefined) return null;
  const rest = line.slice(prefix.length).trim();
  return rest === '' ? [] : rest.split(/\s+/);
}

export function verifySystemdProcessIdentity(
  expectedUid: number,
  runtime: RuntimeIdentity,
  statusText: string,
): boolean {
  if (!Number.isInteger(expectedUid) || expectedUid < minUnprivilegedId || expectedUid > maxUnprivilegedUid) {
    return false;
  }
  if (
    runtime.uid !== expectedUid ||
    runtime.euid !== expectedUid ||
    runtime.gid !== expectedUid ||
    runtime.egid !== expectedUid
  ) {
    return false;
  }
  if (runtime.groups === undefined || runtime.groups.some((group) => group !== expectedUid)) {
    return false;
  }
  const lines = statusText.split(/\r?\n/);
  const uidText = String(expectedUid);
  const uidFields = statusField(lines, 'Uid');
  const gidFields = statusField(lines, 'Gid');
  const groupFields = statusField(lines, 'Groups');
  const nnpFields = statusField(lines, 'NoNewPrivs');
  if (uidFields === null || uidFields.length !== 4 || uidFields.some((item) => item !== uidText)) {
    return false;
  }
  if (gidFields === null || gidFields.length !== 4 || gidFields.some((item) => item !== uidText)) {
    return false;
  }
  if (groupFields === null || groupFields.length !== 0) {
    return false;
  }
  if (nnpFields === null || nnpFields.length !== 1 || nnpFields[0] !== '1') {
    return false;
  }
  return capNames.every((name) => {
    const parts = statusField(lines, name);
    return parts !== null && parts.length === 1 && parts[0] !== undefined && /^0+$/.test(parts[0]);
  });
}

function sameEntry(left: string | undefined, right: string): boolean {
  if (left === undefined || left.length === 0) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

async function main(): Promise<void> {
  const rawUid = process.argv[2];
  const serverCli = process.argv[3];
  if (
    rawUid === undefined ||
    !/^\d+$/.test(rawUid) ||
    serverCli === undefined ||
    !isAbsolute(serverCli) ||
    serverCli.includes('\0')
  ) {
    process.stderr.write('Refusing to start home server: invalid home entry arguments.\n');
    process.exit(1);
  }
  const expectedUid = Number(rawUid);
  let statusText = '';
  try {
    statusText = readFileSync('/proc/self/status', 'utf8');
  } catch {
    process.stderr.write('Refusing to start home server: process identity mismatch.\n');
    process.exit(1);
  }
  const runtime: RuntimeIdentity = {
    uid: process.getuid?.(),
    euid: process.geteuid?.(),
    gid: process.getgid?.(),
    egid: process.getegid?.(),
    groups: process.getgroups?.(),
  };
  if (!verifySystemdProcessIdentity(expectedUid, runtime, statusText)) {
    process.stderr.write('Refusing to start home server: process identity mismatch.\n');
    process.exit(1);
  }
  process.argv = [process.argv[0]!, serverCli, ...process.argv.slice(4)];
  await import(pathToFileURL(serverCli).href);
}

if (sameEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
