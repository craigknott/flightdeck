import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { type AddressInfo, isIP, type Server as NetServer, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHttpsOrigin, sealTicket, ticketKeyText } from '@flightdeck/server';
import { openDirectory } from './directory.ts';
import {
  createFrontDoor,
  type FrontDoorServer,
  type RunningFrontDoor,
  serveFrontDoor,
} from './front-door.ts';
import { nodeLauncher } from './launcher.ts';
import { createRouter } from './router.ts';
import { createSupervisor, type HomeSupervisor, NoFreePortsError } from './supervisor.ts';
import type { Directory, Sealer } from './types.ts';

export interface HostOidcOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface HostOptions {
  readonly dataDir: string;
  readonly domain: string;
  readonly ports: { readonly first: number; readonly count: number };
  readonly oidc: HostOidcOptions;
  readonly listen?: number;
  readonly listenHost?: string;
  readonly readyTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly allowLoopbackHttp?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: (home: string, line: string) => void;
}

export interface Host {
  readonly port: number;
  readonly frontDoorPort?: number;
  stopHome(name: string): Promise<void>;
  close(): Promise<void>;
}

const defaultListenHost = '127.0.0.1';
const defaultReadyTimeoutMs = 20_000;
const longestTimerMs = 2_147_483_647;
const maxDomainLength = 242;
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function safeLog(log: ((home: string, line: string) => void) | undefined, home: string, line: string): void {
  if (!log) return;
  try {
    const out: unknown = log(home, line);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && 'then' in out) {
      const then = (out as { then?: unknown }).then;
      if (typeof then === 'function') {
        void Promise.resolve(out).catch(() => undefined);
      }
    }
  } catch {
    void 0;
  }
}

export function validateHostDomain(domain: string): void {
  if (
    typeof domain !== 'string' ||
    domain.length === 0 ||
    domain.length > maxDomainLength ||
    isIP(domain) !== 0 ||
    !domainPattern.test(domain)
  ) {
    throw new Error(`Invalid host domain "${domain}".`);
  }
  parseHttpsOrigin(`https://app.${domain}`, 'domain');
}

function resolveServerCliPath(): string {
  const serverIndexPath = fileURLToPath(import.meta.resolve('@flightdeck/server'));
  return resolve(dirname(serverIndexPath), 'cli.ts');
}

function makeAbortError(): Error {
  const error = new Error('Host startup was aborted.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError';
}

function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  onLateResolve: (value: T) => void,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.then(onLateResolve, () => undefined);
    return Promise.reject(makeAbortError());
  }
  return new Promise<T>((resolveWork, rejectWork) => {
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      rejectWork(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (aborted || signal.aborted) {
          onLateResolve(value);
          if (!aborted) {
            rejectWork(makeAbortError());
          }
          return;
        }
        resolveWork(value);
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (!aborted) {
          rejectWork(cause instanceof Error ? cause : new Error(String(cause), { cause }));
        }
      },
    );
  });
}

function listenNetServer(
  server: NetServer,
  port: number,
  host: string,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolveListen, rejectListen) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      server.off('error', onError);
      server.off('listening', onListening);
      server.once('listening', () => {
        server.close();
      });
      if (server.listening) {
        server.close();
      }
      rejectListen(makeAbortError());
    };
    const onError = (cause: Error) => {
      if (settled) return;
      settled = true;
      server.off('listening', onListening);
      signal?.removeEventListener('abort', onAbort);
      rejectListen(cause);
    };
    const onListening = () => {
      if (settled) return;
      settled = true;
      server.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        server.close(() => rejectListen(makeAbortError()));
        return;
      }
      const address = server.address() as AddressInfo | null;
      resolveListen(address?.port ?? port);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startHost(options: HostOptions): Promise<Host> {
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) {
      throw makeAbortError();
    }
  };
  throwIfAborted();

  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new Error('Data folder cannot be empty.');
  }
  validateHostDomain(options.domain);

  const listenPort = options.listen ?? 0;
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error(`Invalid listen port "${String(options.listen)}". Use a port between 0 and 65535.`);
  }

  const listenHost = options.listenHost ?? defaultListenHost;
  if (
    typeof listenHost !== 'string' ||
    listenHost.trim().length === 0 ||
    listenHost.trim() !== listenHost ||
    hasControlChars(listenHost)
  ) {
    throw new Error('Invalid listen host address.');
  }

  const { first, count } = options.ports;
  if (
    !Number.isInteger(first) ||
    first < 1 ||
    first > 65535 ||
    !Number.isInteger(count) ||
    count < 2 ||
    first + count - 1 > 65535
  ) {
    throw new Error('Invalid home port range: need at least 2 ports within 1..65535.');
  }
  if (listenPort > 0 && listenPort >= first && listenPort < first + count) {
    throw new Error('The router listen port must not fall inside the home port range.');
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0 || readyTimeoutMs > longestTimerMs) {
    throw new Error('Invalid host readyTimeoutMs.');
  }

  const resolvedDataDir = resolve(options.dataDir);
  if (!existsSync(resolvedDataDir)) {
    mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  }

  const { domain } = options;
  const frontDoorHost = `app.${domain}`;
  const frontDoorOrigin = `https://${frontDoorHost}`;

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicTicketKey = ticketKeyText(publicKey);
  const seal: Sealer = (claims) => sealTicket(claims, privateKey);

  const serverCliPath = resolveServerCliPath();

  let directory: Directory | undefined;
  let directoryClosed = false;
  let supervisor: HomeSupervisor | undefined;
  let frontDoor: RunningFrontDoor | undefined;
  let frontDoorServer: FrontDoorServer | undefined;
  let router: NetServer | undefined;
  const routerSockets = new Set<Socket>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closing = true;
    closePromise = (async () => {
      const routerClosed =
        router !== undefined && router.listening
          ? new Promise<void>((resolveClose) => {
              router?.close(() => resolveClose());
            })
          : Promise.resolve();
      for (const socket of [...routerSockets]) {
        socket.destroy();
      }
      await routerClosed;

      const results = await Promise.allSettled([
        supervisor?.close(),
        frontDoor?.stop(),
        frontDoorServer?.close(),
      ]);
      if (!directoryClosed && directory !== undefined) {
        directoryClosed = true;
        directory.close();
      }
      for (const result of results) {
        if (result.status === 'rejected') {
          throw result.reason;
        }
      }
    })();
    return closePromise;
  };

  try {
    throwIfAborted();
    directory = openDirectory(join(resolvedDataDir, 'directory.sqlite'));
    const activeDirectory = directory;

    const launcher = nodeLauncher({
      cli: serverCliPath,
      log: options.log,
    });

    supervisor = createSupervisor({
      root: resolvedDataDir,
      domain,
      frontDoor: frontDoorOrigin,
      ticketKey: publicTicketKey,
      launcher,
      ports: { first, count },
      startupTimeoutMs: options.startupTimeoutMs,
      log: options.log,
    });
    const activeSupervisor = supervisor;

    frontDoor = createFrontDoor({
      origin: frontDoorOrigin,
      domain,
      issuer: options.oidc.issuer,
      clientId: options.oidc.clientId,
      clientSecret: options.oidc.clientSecret,
      directory: activeDirectory,
      seal,
      maxHomes: Math.floor(count / 2),
      readyTimeoutMs,
      allowLoopbackHttp: options.allowLoopbackHttp,
      ready: async (homeName) => {
        if (closing || activeDirectory.home(homeName) === undefined) {
          return false;
        }
        return await activeSupervisor.waitReady(homeName, readyTimeoutMs);
      },
    });

    throwIfAborted();
    frontDoorServer = await raceAbort(serveFrontDoor(frontDoor, 0), options.signal, (started) => {
      void started.close().catch(() => undefined);
    });
    throwIfAborted();

    router = createRouter({
      domain,
      frontDoor: { name: frontDoorHost, port: frontDoorServer.port },
      lookup: activeSupervisor.route,
    });
    router.on('connection', (socket) => {
      routerSockets.add(socket);
      socket.on('close', () => {
        routerSockets.delete(socket);
      });
    });

    for (const home of activeDirectory.homes()) {
      throwIfAborted();
      try {
        activeSupervisor.start(home.name);
      } catch (cause) {
        if (cause instanceof NoFreePortsError) {
          activeSupervisor.park(home.name);
          safeLog(options.log, home.name, 'no free ports');
          continue;
        }
        throw cause;
      }
    }

    throwIfAborted();
    const boundPort = await listenNetServer(router, listenPort, listenHost, options.signal);
    throwIfAborted();

    return {
      port: boundPort,
      frontDoorPort: frontDoorServer.port,
      stopHome: (name) => activeSupervisor.stop(name),
      close,
    };
  } catch (cause) {
    try {
      await close();
    } catch (closeCause) {
      if (isAbortError(cause)) {
        throw closeCause;
      }
    }
    throw cause;
  }
}
