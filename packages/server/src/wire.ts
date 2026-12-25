export const [columns, rows] = [128, 64];
const rowBytes = columns * 2;
export const pictureBytes = rows * rowBytes;

function message(letter: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(3);
  head.write(letter, 0, 'latin1');
  head.writeUInt16LE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function pictureMessage(before: Uint8Array | undefined, after: Uint8Array): Buffer | undefined {
  if (after.length !== pictureBytes) throw new Error(`A picture has ${pictureBytes} bytes.`);
  const changed: Uint8Array[] = [];
  let mask = 0n;
  for (let row = 0; row < rows; row += 1) {
    const line = after.subarray(row * rowBytes, (row + 1) * rowBytes);
    if (before && Buffer.compare(before.subarray(row * rowBytes, (row + 1) * rowBytes), line) === 0) continue;
    mask |= 1n << BigInt(row);
    changed.push(line);
  }
  if (changed.length === 0) return undefined;
  const head = Buffer.alloc(8);
  head.writeBigUInt64LE(mask);
  return message('F', Buffer.concat([head, ...changed]));
}

export function timeMessage(now: number, timezone: string): Buffer {
  const when = Temporal.Instant.fromEpochMilliseconds(Math.floor(now)).toZonedDateTimeISO(timezone);
  const body = Buffer.alloc(8);
  body.writeUInt32LE(Math.floor(now / 1000), 0);
  body.writeInt32LE(Math.round(when.offsetNanoseconds / 1e9), 4);
  return message('T', body);
}

export const lightMessage = (percent: number): Buffer =>
  message('L', Uint8Array.of(Math.min(100, Math.max(0, Math.round(percent)))));

export interface FirmwareOffer {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export const offerMessage = ({ version, sha256, size }: FirmwareOffer): Buffer =>
  message('U', Buffer.from(`${version} ${sha256} ${size}`, 'latin1'));
