import { drawName, isName } from '../../src/names.ts';
import type {
  Account,
  Admission,
  AdmissionLimits,
  Directory,
  Home,
  Person,
  RetiredHome,
} from '../../src/types.ts';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface MemoryDirectoryOptions {
  readonly homeNames?: readonly string[];
}

export class MemoryDirectory implements Directory {
  static readonly allocatedNames: string[] = [];

  private readonly invitedEmails = new Map<string, number>();
  private readonly accountsByKey = new Map<string, Account>();
  private readonly accountsById = new Map<number, Account>();
  private readonly homesByName = new Map<string, Home>();
  private readonly accountHome = new Map<number, string>();
  private readonly retiredHomes = new Set<string>();
  private readonly retiredRecords = new Map<string, RetiredHome>();
  private readonly plannedNames: string[];
  private nextId = 1;
  readonly admitCalls: Array<{ readonly person: Person; readonly now: number }> = [];

  constructor(options: MemoryDirectoryOptions = {}) {
    for (const candidate of options.homeNames ?? []) {
      if (!isName(candidate)) {
        throw new Error(`Invalid planned home name: ${candidate}`);
      }
    }
    this.plannedNames = [...(options.homeNames ?? [])];
  }

  private accountKey(issuer: string, subject: string): string {
    return `${JSON.stringify(issuer)}:${JSON.stringify(subject)}`;
  }

  private allocateHomeName(): string {
    while (this.plannedNames.length > 0) {
      const candidate = this.plannedNames.shift();
      if (
        candidate !== undefined &&
        isName(candidate) &&
        !this.homesByName.has(candidate) &&
        !this.retiredHomes.has(candidate)
      ) {
        MemoryDirectory.allocatedNames.push(candidate);
        return candidate;
      }
    }
    while (true) {
      const candidate = drawName();
      if (!this.homesByName.has(candidate) && !this.retiredHomes.has(candidate)) {
        MemoryDirectory.allocatedNames.push(candidate);
        return candidate;
      }
    }
  }

  invite(email: string, now: number): boolean {
    const normalized = normalizeEmail(email);
    if (normalized.length === 0 || this.invitedEmails.has(normalized)) {
      return false;
    }
    this.invitedEmails.set(normalized, now);
    return true;
  }

  uninvite(email: string): boolean {
    return this.invitedEmails.delete(normalizeEmail(email));
  }

  invitations(): readonly string[] {
    return [...this.invitedEmails.keys()];
  }

  admit(person: Person, now: number): Admission | undefined;
  admit(person: Person, now: number, limits?: AdmissionLimits): Admission | 'full' | undefined;
  admit(person: Person, now: number, limits?: AdmissionLimits): Admission | 'full' | undefined {
    const maxHomes = limits?.maxHomes;
    if (maxHomes !== undefined && (!Number.isSafeInteger(maxHomes) || maxHomes < 0)) {
      throw new Error('Invalid maxHomes limit.');
    }
    this.admitCalls.push({ person, now });
    const key = this.accountKey(person.issuer, person.subject);
    const existing = this.accountsByKey.get(key);
    if (existing) {
      const homeName = this.accountHome.get(existing.id);
      const existingHome = homeName === undefined ? undefined : this.homesByName.get(homeName);
      if (existingHome) {
        const updated: Account = {
          ...existing,
          email: person.email,
          lastUsedAt: now,
        };
        this.accountsByKey.set(key, updated);
        this.accountsById.set(updated.id, updated);
        return {
          account: updated,
          home: existingHome,
          created: false,
        };
      }
    }

    const normalizedEmail = normalizeEmail(person.email);
    if (!this.invitedEmails.has(normalizedEmail)) {
      return undefined;
    }
    if (maxHomes !== undefined && this.homesByName.size >= maxHomes) {
      return 'full';
    }
    this.invitedEmails.delete(normalizedEmail);

    const homeName = this.allocateHomeName();
    const createdHome: Home = {
      name: homeName,
      createdAt: now,
    };
    const createdAccount: Account = {
      id: this.nextId,
      issuer: person.issuer,
      subject: person.subject,
      email: person.email,
      createdAt: now,
      lastUsedAt: now,
    };
    this.nextId += 1;

    this.homesByName.set(homeName, createdHome);
    this.accountsByKey.set(key, createdAccount);
    this.accountsById.set(createdAccount.id, createdAccount);
    this.accountHome.set(createdAccount.id, homeName);

    return {
      account: createdAccount,
      home: createdHome,
      created: true,
    };
  }

  account(issuer: string, subject: string): Account | undefined {
    return this.accountsByKey.get(this.accountKey(issuer, subject));
  }

  homeOf(accountId: number): Home | undefined {
    const name = this.accountHome.get(accountId);
    return name === undefined ? undefined : this.homesByName.get(name);
  }

  membersOf(home: string): readonly Account[] {
    const members: Account[] = [];
    for (const [accountId, homeName] of this.accountHome) {
      if (homeName === home) {
        const member = this.accountsById.get(accountId);
        if (member) {
          members.push(member);
        }
      }
    }
    return members;
  }

  homes(): readonly Home[] {
    return [...this.homesByName.values()];
  }

  home(name: string): Home | undefined {
    return this.homesByName.get(name);
  }

  retired(name: string): boolean {
    return this.retiredHomes.has(name);
  }

  retiredHome(name: string): RetiredHome | undefined {
    return this.retiredRecords.get(name);
  }

  unreleasedRetiredHomes(): readonly RetiredHome[] {
    return [...this.retiredRecords.values()].filter((entry) => entry.uid !== undefined && !entry.uidReleased);
  }

  releaseRetiredUid(name: string): boolean {
    const existing = this.retiredRecords.get(name);
    if (!existing || existing.uidReleased) {
      return false;
    }
    this.retiredRecords.set(name, { ...existing, uidReleased: true });
    return true;
  }

  removeHome(name: string, now: number): boolean {
    const home = this.homesByName.get(name);
    if (!home) {
      return false;
    }
    this.homesByName.delete(name);
    this.retiredHomes.add(name);
    this.retiredRecords.set(name, {
      name,
      retiredAt: now,
      ...(home.uid !== undefined ? { uid: home.uid } : {}),
      uidReleased: home.uid === undefined,
    });
    for (const [accountId, homeName] of [...this.accountHome]) {
      if (homeName === name) {
        this.accountHome.delete(accountId);
        const member = this.accountsById.get(accountId);
        if (member) {
          this.accountsById.delete(accountId);
          this.accountsByKey.delete(this.accountKey(member.issuer, member.subject));
        }
      }
    }
    return true;
  }

  close(): void {}
}
