import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { isIP, type Server as NetServer, type Socket } from 'node:net';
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
import { defaultGraceMs, defaultPostKillTimeoutMs, nodeLauncher } from './launcher.ts';
import { closeRouter, createRouter, defaultRouterCloseTimeoutMs, isTrackedRouter } from './router.ts';
import {
  bindAbortableServer,
  destroySocket,
  flattenCloseErrors,
  hasSocketDestroyFailed,
  socketDestroyFailure,
} from './sockets.ts';
import { createSupervisor, type HomeSupervisor, NoFreePortsError } from './supervisor.ts';
import type { Directory, Sealer } from './types.ts';

export interface HostOidcOptions {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

const signalCleanupListeners = new WeakMap<AbortSignal, () => void>();

export function registerSignalCleanupStart(signal: AbortSignal, onCleanupStart: () => void): void {
  signalCleanupListeners.set(signal, onCleanupStart);
}

export class ListenerPortRangeError extends Error {
  override readonly name = 'ListenerPortRangeError';
  readonly listener: 'router' | 'frontDoor';

  constructor(listener: 'router' | 'frontDoor', message: string) {
    super(message);
    this.listener = listener;
  }
}

export interface HostOptions {
  readonly dataDir: string;
  readonly domain: string;
  readonly ports: { readonly first: number; readonly count: number };
  readonly oidc: HostOidcOptions;
  readonly listen?: number;
  readonly listenHost?: string;
  readonly frontDoorPort?: number;
  readonly closeTimeoutMs?: number;
  readonly childStopGraceMs?: number;
  readonly childPostKillTimeoutMs?: number;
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
const maxPortAttempts = 8;
const maxDomainLength = 242;
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const errorsWithCleanupFailure = new WeakSet<object>();
const abortedStartupCleanupFailures = new WeakSet<object>();

export function hasHostCleanupFailed(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && errorsWithCleanupFailure.has(cause);
}

export function hasAbortedHostCleanupFailed(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object' && abortedStartupCleanupFailures.has(cause);
}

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
    const safeDomain = typeof domain === 'string' ? domain.replace(/[\r\n]+/g, ' ') : 'invalid';
    throw new Error(`Invalid host domain "${safeDomain}".`);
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
  try {
    return cause instanceof Error && cause.name === 'AbortError';
  } catch {
    return false;
  }
}

function listenNetServer(
  server: NetServer,
  port: number,
  host: string,
  closeTimeoutMs: number,
  signal?: AbortSignal,
  onAbortCleanupFailure?: (cause: unknown) => void,
  onLateBindCleanupFailure?: (cause: unknown) => void,
): Promise<number> {
  return bindAbortableServer({
    listenerName: 'router',
    server,
    port,
    host,
    signal,
    closeTimeoutMs,
    makeAbortError,
    closeBoundServer: (budgetMs) => closeRouter(server, { timeoutMs: budgetMs }),
    onAbortCleanupFailure,
    onLateBindCleanupFailure,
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

  const requestedFrontDoorPort = options.frontDoorPort ?? 0;
  if (
    !Number.isInteger(requestedFrontDoorPort) ||
    requestedFrontDoorPort < 0 ||
    requestedFrontDoorPort > 65535
  ) {
    throw new Error(
      `Invalid front door port "${String(options.frontDoorPort)}". Use a port between 0 and 65535.`,
    );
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
  const isHomePort = (port: number): boolean => port >= first && port < first + count;
  if (listenPort > 0 && isHomePort(listenPort)) {
    throw new Error('The router listen port must not fall inside the home port range.');
  }
  if (requestedFrontDoorPort > 0 && isHomePort(requestedFrontDoorPort)) {
    throw new Error('The front door listen port must not fall inside the home port range.');
  }
  if (listenPort > 0 && requestedFrontDoorPort > 0 && listenPort === requestedFrontDoorPort) {
    throw new Error('The router listen port and the front door listen port must not be the same.');
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? defaultReadyTimeoutMs;
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0 || readyTimeoutMs > longestTimerMs) {
    throw new Error('Invalid host readyTimeoutMs.');
  }

  const closeTimeoutMs = options.closeTimeoutMs ?? defaultRouterCloseTimeoutMs;
  if (!Number.isFinite(closeTimeoutMs) || closeTimeoutMs <= 0 || closeTimeoutMs > longestTimerMs) {
    throw new Error('Invalid host closeTimeoutMs.');
  }

  const childStopGraceMs = options.childStopGraceMs ?? defaultGraceMs;
  if (!Number.isFinite(childStopGraceMs) || childStopGraceMs < 0 || childStopGraceMs > longestTimerMs) {
    throw new Error('Invalid host childStopGraceMs.');
  }

  const childPostKillTimeoutMs = options.childPostKillTimeoutMs ?? defaultPostKillTimeoutMs;
  if (
    !Number.isFinite(childPostKillTimeoutMs) ||
    childPostKillTimeoutMs < 0 ||
    childPostKillTimeoutMs > longestTimerMs
  ) {
    throw new Error('Invalid host childPostKillTimeoutMs.');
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
  let routerClosedCleanly = false;
  let frontDoorStoppedCleanly = false;
  let frontDoorServerClosedCleanly = false;
  const routerSockets = new Set<Socket>();
  const startupCleanupFailures: unknown[] = [];
  let canReportStartupCleanupFailures = true;
  const recordLateBindCleanupFailure = (lateCause: unknown): void => {
    if (canReportStartupCleanupFailures) {
      startupCleanupFailures.push(lateCause);
    }
  };
  const stickyCloseFailures: Error[] = [];
  let closing = false;
  let completedCleanClose: Promise<void> | undefined;
  let inFlightClose: Promise<void> | undefined;

  const close = (): Promise<void> => {
    if (completedCleanClose !== undefined) return completedCleanClose;
    if (inFlightClose !== undefined) return inFlightClose;
    closing = true;
    if (options.signal !== undefined) {
      signalCleanupListeners.get(options.signal)?.();
    }
    const currentClose = (async () => {
      const failures: Error[] = [];
      const seenFailures = new Set<Error>();
      const pushFailure = (cause: unknown): void => {
        const flat: Error[] = [];
        flattenCloseErrors(cause, flat);
        for (const item of flat) {
          if (!seenFailures.has(item)) {
            seenFailures.add(item);
            failures.push(item);
          }
        }
      };
      for (const item of startupCleanupFailures) {
        pushFailure(item);
      }
      for (const item of stickyCloseFailures) {
        pushFailure(item);
      }

      const closeDeadlineAt = Date.now() + closeTimeoutMs;
      const remainingCloseMs = (): number => Math.max(0, closeDeadlineAt - Date.now());

      if (router !== undefined && !routerClosedCleanly) {
        try {
          await closeRouter(router, { timeoutMs: remainingCloseMs() });
          routerClosedCleanly = true;
        } catch (cause) {
          pushFailure(cause);
        }
      }

      if (routerSockets.size > 0) {
        const socketWaits: Promise<void>[] = [];
        for (const socket of [...routerSockets]) {
          if (socket.closed) continue;
          if (hasSocketDestroyFailed(socket)) {
            const prev = socketDestroyFailure(socket);
            if (prev !== undefined) {
              pushFailure(prev);
            }
            continue;
          }
          const closed = new Promise<void>((resolveSocket) => {
            socket.once('close', () => resolveSocket());
          });
          if (!socket.destroyed) {
            const err = destroySocket(socket);
            if (err !== undefined) {
              pushFailure(err);
              continue;
            }
          }
          socketWaits.push(closed);
        }
        if (socketWaits.length > 0) {
          let fallbackTimedOut = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
          const fallbackDeadline = new Promise<void>((resolveFallback) => {
            fallbackTimer = setTimeout(() => {
              fallbackTimer = undefined;
              fallbackTimedOut = true;
              resolveFallback();
            }, remainingCloseMs());
          });
          try {
            await Promise.race([Promise.allSettled(socketWaits), fallbackDeadline]);
          } finally {
            if (fallbackTimer !== undefined) {
              clearTimeout(fallbackTimer);
            }
          }
          if (fallbackTimedOut && routerSockets.size > 0) {
            const unclosed = routerSockets.size;
            pushFailure(
              new Error(
                `Host router socket close timed out with ${unclosed} unclosed connection${unclosed === 1 ? '' : 's'}.`,
              ),
            );
          }
        }
      }

      const runStep = async (step: () => Promise<void> | undefined): Promise<void> => {
        await step();
      };

      const runFrontDoorStop = async (): Promise<void> => {
        if (frontDoor === undefined || frontDoorStoppedCleanly) return;
        const budget = remainingCloseMs();
        const pending = Promise.resolve().then(() => frontDoor!.stop({ timeoutMs: budget }));
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>((resolveDeadline) => {
          timer = setTimeout(() => {
            timer = undefined;
            timedOut = true;
            resolveDeadline();
          }, budget);
        });
        try {
          await Promise.race([pending, deadline]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
        if (timedOut) {
          pending.catch(() => undefined);
          throw new Error(`Front door stop timed out after ${budget}ms.`);
        }
        frontDoorStoppedCleanly = true;
      };

      const runFrontDoorServerClose = async (): Promise<void> => {
        if (frontDoorServer === undefined || frontDoorServerClosedCleanly) return;
        await frontDoorServer.close({ timeoutMs: remainingCloseMs() });
        frontDoorServerClosedCleanly = true;
      };

      const results = await Promise.allSettled([
        runStep(() => {
          const probeBudget = remainingCloseMs();
          return supervisor?.close({
            timeoutMs: probeBudget,
            childStopTimeoutMs: Math.min(
              longestTimerMs,
              childStopGraceMs + childPostKillTimeoutMs + probeBudget,
            ),
          });
        }),
        runFrontDoorStop(),
        runFrontDoorServerClose(),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') {
          pushFailure(result.reason);
        }
      }

      if (!directoryClosed && directory !== undefined) {
        directoryClosed = true;
        try {
          directory.close();
        } catch (cause) {
          const dirErrors: Error[] = [];
          flattenCloseErrors(cause, dirErrors);
          for (const err of dirErrors) {
            stickyCloseFailures.push(err);
            pushFailure(err);
          }
        }
      }

      for (const item of startupCleanupFailures) {
        pushFailure(item);
      }

      if (failures.length > 0) {
        throw new AggregateError(failures, 'Failed to close Flightdeck host cleanly.', {
          cause: failures[0],
        });
      }
    })();

    inFlightClose = currentClose;
    void currentClose.then(
      () => {
        completedCleanClose = currentClose;
        inFlightClose = undefined;
      },
      () => {
        inFlightClose = undefined;
      },
    );
    return currentClose;
  };

  try {
    throwIfAborted();
    directory = openDirectory(join(resolvedDataDir, 'directory.sqlite'));
    const activeDirectory = directory;

    const launcher = nodeLauncher({
      cli: serverCliPath,
      graceMs: childStopGraceMs,
      postKillTimeoutMs: childPostKillTimeoutMs,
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
      closeTimeoutMs,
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

    if (requestedFrontDoorPort > 0) {
      throwIfAborted();
      frontDoorServer = await serveFrontDoor(frontDoor, requestedFrontDoorPort, {
        signal: options.signal,
        closeTimeoutMs,
        onAbortCleanupFailure: (closeCause) => {
          startupCleanupFailures.push(closeCause);
        },
        onLateBindCleanupFailure: recordLateBindCleanupFailure,
      });
      throwIfAborted();
    } else {
      for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
        throwIfAborted();
        const candidate = await serveFrontDoor(frontDoor, 0, {
          signal: options.signal,
          closeTimeoutMs,
          onAbortCleanupFailure: (closeCause) => {
            startupCleanupFailures.push(closeCause);
          },
          onLateBindCleanupFailure: recordLateBindCleanupFailure,
        });
        if (options.signal?.aborted) {
          try {
            await candidate.close({ timeoutMs: closeTimeoutMs });
          } catch (closeCause) {
            startupCleanupFailures.push(closeCause);
          }
          throw makeAbortError();
        }
        if (!isHomePort(candidate.port) && (listenPort === 0 || candidate.port !== listenPort)) {
          frontDoorServer = candidate;
          break;
        }
        try {
          await candidate.close({ timeoutMs: closeTimeoutMs });
        } catch (closeCause) {
          startupCleanupFailures.push(closeCause);
          throw closeCause;
        }
        throwIfAborted();
      }
      if (frontDoorServer === undefined) {
        throw new ListenerPortRangeError(
          'frontDoor',
          'The front door listener found no port outside the home port range.',
        );
      }
    }

    router = createRouter({
      domain,
      frontDoor: { name: frontDoorHost, port: frontDoorServer.port },
      lookup: activeSupervisor.route,
    });
    router.on('connection', (socket) => {
      if (closing) {
        destroySocket(socket);
        return;
      }
      if (router !== undefined && !isTrackedRouter(router)) {
        routerSockets.add(socket);
        socket.on('close', () => {
          routerSockets.delete(socket);
        });
      }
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

    const recordRouterAbortFailure = (closeCause: unknown) => {
      startupCleanupFailures.push(closeCause);
      router = undefined;
    };
    let boundPort: number | undefined;
    if (listenPort > 0) {
      throwIfAborted();
      boundPort = await listenNetServer(
        router,
        listenPort,
        listenHost,
        closeTimeoutMs,
        options.signal,
        recordRouterAbortFailure,
        recordLateBindCleanupFailure,
      );
      throwIfAborted();
    } else {
      for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
        throwIfAborted();
        const candidatePort = await listenNetServer(
          router,
          0,
          listenHost,
          closeTimeoutMs,
          options.signal,
          recordRouterAbortFailure,
          recordLateBindCleanupFailure,
        );
        if (options.signal?.aborted) {
          try {
            await closeRouter(router, { timeoutMs: closeTimeoutMs });
          } catch (closeCause) {
            startupCleanupFailures.push(closeCause);
            router = undefined;
          }
          throw makeAbortError();
        }
        if (!isHomePort(candidatePort) && candidatePort !== frontDoorServer.port) {
          boundPort = candidatePort;
          break;
        }
        try {
          await closeRouter(router, { timeoutMs: closeTimeoutMs });
        } catch (closeCause) {
          startupCleanupFailures.push(closeCause);
          router = undefined;
          throw closeCause;
        }
        throwIfAborted();
      }
      if (boundPort === undefined) {
        throw new ListenerPortRangeError(
          'router',
          'The router listener found no port outside the home port range.',
        );
      }
    }

    canReportStartupCleanupFailures = false;
    return {
      port: boundPort,
      frontDoorPort: frontDoorServer.port,
      stopHome: (name) => activeSupervisor.stop(name),
      close,
    };
  } catch (cause) {
    const abortedStartup = isAbortError(cause);
    try {
      await close();
    } catch (closeCause) {
      canReportStartupCleanupFailures = false;
      if (abortedStartup) {
        if (closeCause !== null && typeof closeCause === 'object') {
          errorsWithCleanupFailure.add(closeCause);
          abortedStartupCleanupFailures.add(closeCause);
        }
        throw closeCause;
      }
      let startMessage = 'Host startup failed.';
      try {
        if (cause instanceof Error && typeof cause.message === 'string' && cause.message.length > 0) {
          startMessage = cause.message;
        } else if (typeof cause === 'string' && cause.length > 0) {
          startMessage = cause;
        }
      } catch {
        startMessage = 'Host startup failed.';
      }
      const rawCleanupErrors: Error[] = [];
      flattenCloseErrors(closeCause, rawCleanupErrors);
      const cleanupErrors = rawCleanupErrors.filter((item) => item !== cause);
      if (cleanupErrors.length === 0) {
        if (cause !== null && typeof cause === 'object') {
          errorsWithCleanupFailure.add(cause);
        }
        throw cause;
      }
      const combined = new AggregateError([cause, ...cleanupErrors], startMessage, { cause });
      errorsWithCleanupFailure.add(combined);
      throw combined;
    } finally {
      canReportStartupCleanupFailures = false;
    }
    throw cause;
  }
}
