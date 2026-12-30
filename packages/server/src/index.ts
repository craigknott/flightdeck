import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { createApi, type HostedOptions, validateHostedOptions } from './api.ts';
import { Deck } from './deck.ts';
import type { Disk } from './disk.ts';
import { namedHosts } from './hosts.ts';
import { discoveryState, interfacesFor, MdnsAdvertiser, mdnsHostLabel, privateInterfaces } from './mdns.ts';
import { createWallServer } from './wall-server.ts';

export { Access, AccessError, scope, ThrottledError, wallId } from './access.ts';
export type { Caller, Revocation, Scope, Session, Token, Wall } from './access.ts';
export { createApi, validateHostedOptions } from './api.ts';
export type { ApiHandle, ApiOptions, HostedOptions, ValidatedHosted } from './api.ts';
export { ConfigValidationError, Deck, maxMediaBytes, rgb565ToPng } from './deck.ts';
export type { DeckEvents, DeckOptions, LogEntry, MediaInfo, PngOptions, SettingsPatch } from './deck.ts';
export { openDataFolder, realDisk, replaceFile } from './disk.ts';
export type { DataFolder, Disk, OpenDataFolderOptions } from './disk.ts';
export { FirmwareStore, maxFirmwareBytes, maxFirmwareOfferBytes, minFirmwareOfferBytes } from './firmware.ts';
export type { FirmwareBundle, FirmwareStatus } from './firmware.ts';
export {
  hasCorsHeaders,
  hasProxyHeaders,
  isAllowedDashboardHost,
  isAllowedWallHost,
  isHostedDashboardHost,
  isPrivateIp,
  isSameOrigin,
  normalizeAddress,
  parseHostHeader,
  parseHttpsOrigin,
} from './hosts.ts';
export type { ParsedHost, ParsedHttpsOrigin, SameOriginInput } from './hosts.ts';
export { pairingPicture, waitingPicture, WallHub } from './hub.ts';
export type {
  HubOptions,
  Light,
  Pairing,
  WaitingWalls,
  WallCap,
  WallHello,
  WallInfo,
  WallKeys,
  WallReport,
} from './hub.ts';
export { AlreadyRunningError, claimFolder, LockFileError, lockFolder } from './lock.ts';
export { flightdeckServiceType, MdnsAdvertiser } from './mdns.ts';
export type { MdnsAdvertiserOptions, MdnsInterface, MdnsService } from './mdns.ts';
export { bindOf, sealLeave, sealTicket, TicketGate, ticketKeyFrom, ticketKeyText } from './ticket.ts';
export type { LeaveClaims, TicketClaims, TicketGateOptions } from './ticket.ts';
export { ConflictError, SecretUseError, Vault, VaultError } from './vault.ts';
export { createWallServer, lastWordMs } from './wall-server.ts';
export type { WallServerOptions } from './wall-server.ts';

export interface StartServerOptions {
  readonly dataDir: string;
  readonly pluginsDir: string;
  readonly dashboardDir?: string;
  readonly apiPort?: number;
  readonly apiHost?: string;
  readonly wallPort?: number;
  readonly wallHost?: string;
  readonly allowedHosts?: readonly string[];
  readonly streamOnly?: boolean;
  readonly passwordCost?: number;
  readonly now?: () => number;
  readonly discovery?: boolean;
  readonly pairByNumber?: boolean;
  readonly hosted?: HostedOptions;
  readonly disk?: Disk;
}

export interface RunningServer {
  readonly deck: Deck;
  readonly wallServer: Server;
  readonly apiServer: Server;
  readonly wallPort: number;
  readonly apiPort: number;
  readonly setupCode: string | undefined;
  readonly announcing: 'off' | 'waiting' | 'on';
  readonly close: () => Promise<void>;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (cause: Error) => {
      server.off('listening', onListening);
      reject(cause);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address() as AddressInfo | null;
      resolve(address?.port ?? port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const {
    dataDir,
    pluginsDir,
    dashboardDir,
    apiPort = 8771,
    apiHost = '0.0.0.0',
    wallPort = 8770,
    wallHost = '0.0.0.0',
    allowedHosts,
    streamOnly,
    passwordCost,
    now,
    discovery = false,
    pairByNumber: asked = false,
    hosted,
    disk,
  } = options;
  const home = hosted === undefined ? undefined : validateHostedOptions(hosted);
  const pairByNumber = asked || home !== undefined;
  const wallNames = home === undefined ? allowedHosts : [home.host];
  if (pairByNumber && namedHosts(wallNames).size === 0) {
    throw new Error('Pairing by number needs the name of this server: give it with --allow-host.');
  }
  const startedAt = home === undefined ? undefined : (now ?? Date.now)();
  const deck = new Deck({
    dataDir,
    pluginsDir,
    streamOnly,
    passwordCost,
    now,
    pairByNumber,
    hosted: home !== undefined,
  });
  const wallServer = createWallServer({ hub: deck.hub, firmware: deck.firmware, allowedHosts: wallNames });
  let api: ReturnType<typeof createApi>;
  try {
    api = createApi({ deck, allowedHosts, dashboardDir, hosted, startedAt, now, disk });
  } catch (cause) {
    await deck.stop();
    throw cause;
  }
  let advertiser: MdnsAdvertiser | undefined;
  const close = async () => {
    const wallClosed = closeServer(wallServer);
    try {
      await Promise.allSettled([api.close(), deck.beginStop(), advertiser?.stop()]);
    } finally {
      try {
        await deck.stop();
      } finally {
        wallServer.closeAllConnections();
        await wallClosed;
      }
    }
  };
  try {
    await deck.start();
    const boundWallPort = await listen(wallServer, wallPort, wallHost);
    const boundApiPort = await listen(api.server, apiPort, apiHost);
    if (discovery && hosted === undefined) {
      advertiser = new MdnsAdvertiser({
        service: {
          instance: 'Flightdeck',
          host: mdnsHostLabel(hostname()),
          port: boundWallPort,
          txt: { v: '1' },
        },
        interfaces: () => interfacesFor(wallHost, privateInterfaces()),
        note: (message) => deck.note(message),
      });
    }
    const started = (await advertiser?.start()) ?? false;
    const running = advertiser;
    return {
      deck,
      wallServer,
      apiServer: api.server,
      wallPort: boundWallPort,
      apiPort: boundApiPort,
      setupCode: deck.access.setupCode,
      get announcing() {
        return discoveryState(started, running);
      },
      close,
    };
  } catch (cause) {
    await close();
    throw cause;
  }
}
