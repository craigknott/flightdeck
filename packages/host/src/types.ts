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

export interface Home {
  readonly name: string;
  readonly createdAt: number;
}

export interface Admission {
  readonly account: Account;
  readonly home: Home;
  readonly created: boolean;
}

export interface Directory {
  invite(email: string, now: number): boolean;
  uninvite(email: string): boolean;
  invitations(): readonly string[];
  admit(person: Person, now: number): Admission | undefined;
  account(issuer: string, subject: string): Account | undefined;
  homeOf(accountId: number): Home | undefined;
  membersOf(home: string): readonly Account[];
  homes(): readonly Home[];
  home(name: string): Home | undefined;
  retired(name: string): boolean;
  removeHome(name: string, now: number): boolean;
  close(): void;
}

export interface HomePorts {
  readonly wall: number;
  readonly dashboard: number;
}

export type Route =
  | { readonly state: 'running'; readonly ports: HomePorts }
  | { readonly state: 'starting' }
  | { readonly state: 'stopped' }
  | { readonly state: 'unknown' };

export type Lookup = (name: string) => Route;

export interface Launch {
  readonly name: string;
  readonly dataDir: string;
  readonly origin: string;
  readonly frontDoor: string;
  readonly ticketKey: string;
  readonly ports: HomePorts;
}

export interface Launched {
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  stop(): Promise<void>;
}

export type Launcher = (launch: Launch) => Launched;

export interface TicketClaims {
  readonly v: 1;
  readonly home: string;
  readonly iss: string;
  readonly sub: string;
  readonly email: string;
  readonly bind: string;
  readonly id: string;
  readonly at: number;
}

export type Sealer = (claims: TicketClaims) => string;
