import qrcode from 'qrcode-generator';

export type Level = 'L' | 'M' | 'Q' | 'H';

export interface Code {
  readonly version: 1 | 2 | 3;
  readonly level: Level;
  readonly rows: readonly string[];
}

export interface Network {
  readonly name: string;
  readonly password: string;
  readonly hidden: boolean;
}

const sizes: readonly (readonly [version: 1 | 2 | 3, level: Level, bytes: number])[] = [
  [1, 'H', 7],
  [1, 'Q', 11],
  [1, 'M', 14],
  [2, 'H', 14],
  [2, 'Q', 20],
  [2, 'M', 26],
  [3, 'H', 24],
  [3, 'Q', 32],
  [3, 'M', 42],
  [3, 'L', 53],
];

export const mostBytes = 53;

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const escaped = (value: string) => value.replace(/[\\;,:"]/g, '\\$&');

export function wifiText({ name, password, hidden }: Network): string {
  const key = password === '' ? 'T:nopass;' : 'T:WPA;';
  const secret = password === '' ? '' : `P:${escaped(password)};`;
  return `WIFI:${key}S:${escaped(name)};${secret}${hidden ? 'H:true;' : ''};`;
}

export function encode(text: string): Code | undefined {
  const bytes = new TextEncoder().encode(text);
  const fit = sizes.find(([, , room]) => bytes.length <= room);
  if (!fit || bytes.length === 0) return undefined;
  const [version, level] = fit;
  const code = qrcode(version, level);
  code.addData(String.fromCharCode(...bytes), 'Byte');
  code.make();
  const count = code.getModuleCount();
  const rows = Array.from({ length: count }, (_, row) =>
    Array.from({ length: count }, (_, column) => (code.isDark(row, column) ? '#' : '.')).join(''),
  );
  return { version, level, rows };
}
