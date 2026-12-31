import type { TicketClaims } from '@flightdeck/server';

export interface Person {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string;
}

export interface Account extends Person {
  readonly id: number;
  readonly createdAt: number;
  readonly lastUsedAt: number;
}

export interface UidRange {
  readonly first: number;
  readonly count: number;
}

export interface RetiredHome {
  readonly name: string;
  readonly retiredAt: number;
  readonly uid?: number;
  readonly uidReleased: boolean;
}

export interface Home {
  readonly name: string;
  readonly createdAt: number;
  readonly uid?: number;
}

export interface Admission {
  readonly account: Account;
  readonly home: Home;
  readonly created: boolean;
}

export interface AdmissionLimits {
  readonly maxHomes?: number;
  readonly uidRange?: UidRange;
}

export interface Directory {
  invite(email: string, now: number): boolean;
  uninvite(email: string): boolean;
  invitations(): readonly string[];
  admit(person: Person, now: number): Admission | undefined;
  admit(person: Person, now: number, limits?: AdmissionLimits): Admission | 'full' | undefined;
  account(issuer: string, subject: string): Account | undefined;
  homeOf(accountId: number): Home | undefined;
  membersOf(home: string): readonly Account[];
  homes(): readonly Home[];
  home(name: string): Home | undefined;
  retired(name: string): boolean;
  retiredHome(name: string): RetiredHome | undefined;
  unreleasedRetiredHomes(): readonly RetiredHome[];
  releaseRetiredUid(name: string): boolean;
  removeHome(name: string, now: number): boolean;
  close(): void;
}

export interface HomePorts {
  readonly wall: number;
  readonly dashboard: number;
}

export interface HomeSockets {
  readonly wall: string;
  readonly dashboard: string;
}

export type Route =
  | { readonly state: 'running'; readonly ports: HomePorts; readonly sockets?: undefined }
  | { readonly state: 'running'; readonly sockets: HomeSockets; readonly ports?: undefined }
  | { readonly state: 'starting' }
  | { readonly state: 'stopped' }
  | { readonly state: 'unknown' };

export type Lookup = (name: string) => Route;

interface LaunchCommon {
  readonly name: string;
  readonly dataDir: string;
  readonly origin: string;
  readonly frontDoor: string;
  readonly ticketKey: string;
  readonly uid?: number;
}

export type Launch =
  | (LaunchCommon & { readonly ports: HomePorts; readonly sockets?: undefined })
  | (LaunchCommon & { readonly sockets: HomeSockets; readonly ports?: undefined });

export interface Launched {
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  stop(): Promise<void>;
}

export type Launcher = (launch: Launch) => Launched;

export type { TicketClaims };

export type Sealer = (claims: TicketClaims) => string;
