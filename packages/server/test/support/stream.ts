import { connect as tcpConnect } from 'node:net';

export function parseHead(chunk: Buffer): {
  statusLine: string;
  headers: Record<string, string>;
  rest: Buffer;
} {
  const split = chunk.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('Incomplete HTTP response headers.');
  const lines = chunk.subarray(0, split).toString('latin1').split('\r\n');
  const statusLine = lines[0] ?? '';
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { statusLine, headers, rest: chunk.subarray(split + 4) };
}

export function openStream(port: number, path: string) {
  const socket = tcpConnect(port, '127.0.0.1');
  let buffer: Buffer = Buffer.alloc(0);
  let headerParsed: { statusLine: string; headers: Record<string, string> } | undefined;
  let stream: Buffer = Buffer.alloc(0);
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  socket.on('connect', () => {
    socket.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    if (!headerParsed) {
      const split = buffer.indexOf('\r\n\r\n');
      if (split >= 0) {
        const parsed = parseHead(buffer);
        headerParsed = { statusLine: parsed.statusLine, headers: parsed.headers };
        stream = parsed.rest;
        buffer = Buffer.alloc(0);
      }
    } else {
      stream = Buffer.concat([stream, buffer]);
      buffer = Buffer.alloc(0);
    }
    notify();
  });
  const waitUntil = (check: () => boolean, timeoutMs = 2000) =>
    new Promise<void>((resolve, reject) => {
      if (check()) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error('Timed out waiting for stream bytes.')), timeoutMs);
      const poll = () => {
        if (check()) {
          clearTimeout(timer);
          resolve();
          return;
        }
        waiters.push(poll);
      };
      waiters.push(poll);
    });
  return {
    socket,
    get head() {
      return headerParsed;
    },
    get stream() {
      return stream;
    },
    waitUntil,
    close: () => socket.destroy(),
  };
}
