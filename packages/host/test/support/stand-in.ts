import * as net from 'node:net';

export interface StandInServer {
  readonly server: net.Server;
  readonly port: number;
  readonly sockets: Set<net.Socket>;
  readonly connections: number;
  close(): Promise<void>;
}

export async function listenServer(server: net.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address info');
  }
  return address.port;
}

export function closeNetServer(server: net.Server, sockets?: Iterable<net.Socket>): Promise<void> {
  if (sockets) {
    for (const socket of sockets) {
      socket.destroy();
    }
  }
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

export async function createStandInServer(onSocket: (socket: net.Socket) => void): Promise<StandInServer> {
  const sockets = new Set<net.Socket>();
  let totalConnections = 0;
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    totalConnections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
    });
    onSocket(socket);
  });
  const port = await listenServer(server);
  return {
    server,
    port,
    sockets,
    get connections() {
      return totalConnections;
    },
    close: () => closeNetServer(server, sockets),
  };
}

export function getServerConnectionCount(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.getConnections((err, count) => {
      if (err) reject(err);
      else resolve(count);
    });
  });
}

export function sendRawRequest(port: number, payload: Buffer | string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setNoDelay(true);
    const received: Buffer[] = [];
    let settled = false;
    socket.on('connect', () => {
      socket.write(payload);
    });
    socket.on('data', (chunk) => {
      received.push(Buffer.from(chunk));
    });
    socket.on('end', () => {
      socket.end();
    });
    socket.on('close', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(received));
      }
    });
    socket.on('error', (cause) => {
      if (!settled) {
        settled = true;
        if (received.length > 0) {
          resolve(Buffer.concat(received));
        } else {
          reject(cause);
        }
      }
    });
  });
}

export interface FirmwareParsedReply {
  readonly code: number;
  readonly length: number;
  readonly done: boolean;
  readonly bad: boolean;
  readonly body: Buffer;
}

export function parseAsWallFirmware(raw: Buffer): FirmwareParsedReply {
  const maxLine = 47;
  const maxLines = 48;
  const maxBytes = 2048;

  let code = 0;
  let length = -1;
  let done = false;
  let bad = false;
  let line = '';
  let lines = 0;
  let total = 0;
  let cut = false;
  let offset = 0;

  const endLine = () => {
    if (line.length > 0 && line.endsWith('\r') && !cut) {
      line = line.slice(0, -1);
    }
    if (lines === 0) {
      const right =
        line.length >= 12 &&
        line.startsWith('HTTP/1.') &&
        /^\d$/.test(line[7] ?? '') &&
        line[8] === ' ' &&
        /^\d{3}$/.test(line.slice(9, 12)) &&
        (line.length === 12 || line[12] === ' ');
      if (right) {
        code = Number(line.slice(9, 12));
      } else {
        bad = true;
      }
    } else if (line.length === 0 && !cut) {
      done = true;
    } else if (lines >= maxLines) {
      bad = true;
    } else if (line.toLowerCase().startsWith('content-length:')) {
      const rest = line.slice('content-length:'.length).replace(/^[ \t]+|[ \t]+$/g, '');
      if (cut || !/^\d{1,9}$/.test(rest)) {
        bad = true;
      } else {
        const parsed = Number(rest);
        if (length >= 0 && length !== parsed) {
          bad = true;
        } else {
          length = parsed;
        }
      }
    }
    lines += 1;
    line = '';
    cut = false;
  };

  while (offset < raw.length && !done && !bad) {
    const byte = raw[offset]!;
    offset += 1;
    total += 1;
    if (total > maxBytes) {
      bad = true;
      break;
    }
    const ch = String.fromCharCode(byte);
    if (ch === '\n') {
      endLine();
    } else if (line.length < maxLine) {
      line += ch;
    } else {
      cut = true;
    }
  }

  return {
    code,
    length,
    done,
    bad,
    body: raw.subarray(offset),
  };
}
