import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { type AddressInfo, isIP, type Server as NetServer, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHttpsOrigin, sealTicket, ticketKeyText } from '@flightdeck/server';
import { openDirectory } from './directory.ts';
import { createFrontDoor, type FrontDoorServer, serveFrontDoor } from './front-door.ts';
import { nodeLauncher } from './launcher.ts';
import { createRouter } from './router.ts';
import { createSupervisor, type Supervisor } from './supervisor.ts';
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
  readonly log?: (home: string, line: string) => void;
}

export interface Host {
  readonly port: number;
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

function listenNetServer(server: NetServer, port: number, host: string): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (cause: Error) => {
      server.off('listening', onListening);
      rejectListen(cause);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address() as AddressInfo | null;
      resolveListen(address?.port ?? port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startHost(options: HostOptions): Promise<Host> {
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
  let supervisor: Supervisor | undefined;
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

      const results = await Promise.allSettled([supervisor?.close(), frontDoorServer?.close()]);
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

    const frontDoor = createFrontDoor({
      origin: frontDoorOrigin,
      domain,
      issuer: options.oidc.issuer,
      clientId: options.oidc.clientId,
      clientSecret: options.oidc.clientSecret,
      directory: activeDirectory,
      seal,
      readyTimeoutMs,
      allowLoopbackHttp: options.allowLoopbackHttp,
      ready: async (homeName) => {
        if (closing || activeDirectory.home(homeName) === undefined) {
          return false;
        }
        return await activeSupervisor.waitReady(homeName, readyTimeoutMs);
      },
    });

    frontDoorServer = await serveFrontDoor(frontDoor, 0);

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
      activeSupervisor.start(home.name);
    }

    const boundPort = await listenNetServer(router, listenPort, listenHost);

    return {
      port: boundPort,
      stopHome: (name) => activeSupervisor.stop(name),
      close,
    };
  } catch (cause) {
    await close().catch(() => undefined);
    throw cause;
  }
}
