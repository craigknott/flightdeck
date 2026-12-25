import type { Settings } from '@flightdeck/engine';
import { describe, expect, it } from 'vitest';
import type { FormNode } from '../src/secrets.ts';
import { isRef } from '../src/secrets.ts';
import { ConflictError, SecretUseError, Vault, VaultError } from '../src/vault.ts';
import { Crash, CrashDisk, type Loss } from './support/crash-disk.ts';

const files = { settings: '/data/settings.json', secrets: '/data/secrets.json' };

const form: FormNode = {
  properties: {
    name: {},
    key: { secret: true },
    people: { items: { properties: { name: {}, link: { secret: true } } } },
  },
};

const put =
  (id: string, config: Record<string, unknown>) =>
  (settings: Settings): Settings => ({
    ...settings,
    plugins: { ...settings.plugins, [id]: { on: true, config } },
  });

function store(vault: Vault, id: string, config: Record<string, unknown>): void {
  const { stored, added } = vault.prepare(id, form, config);
  vault.save(put(id, stored), { added: { [id]: added } });
}

const plain = (vault: Vault, id: string) => vault.resolved.settings.plugins[id]?.config;

describe('the vault', () => {
  it('starts with defaults and writes nothing by itself', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    expect(vault.settings.display.brightness).toBe(70);
    expect(disk.log).toEqual([]);
  });

  it('keeps secrets out of the settings file and gives them back to the engine', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    store(vault, 'cal', { name: 'Ann', key: 'hush-1', people: [{ name: 'Ben', link: 'hush-2' }] });
    expect(disk.read(files.settings)).not.toContain('hush');
    expect(disk.read(files.settings)).toContain('$secret');
    const again = new Vault(files, disk);
    expect(plain(again, 'cal')).toEqual({
      name: 'Ann',
      key: 'hush-1',
      people: [{ name: 'Ben', link: 'hush-2' }],
    });
    expect(again.resolved.secrets['cal']?.toSorted()).toEqual(['hush-1', 'hush-2']);
  });

  it('keeps a secret whose reference comes back, also after a list changed order', () => {
    const vault = new Vault(files, new CrashDisk());
    store(vault, 'cal', {
      people: [
        { name: 'Ann', link: 'one' },
        { name: 'Ben', link: 'two' },
      ],
    });
    const [ann, ben] = vault.settings.plugins['cal']?.config['people'] as { name: string; link: unknown }[];
    store(vault, 'cal', { people: [ben, ann, { name: 'Cy', link: 'three' }] });
    expect(plain(vault, 'cal')).toEqual({
      people: [
        { name: 'Ben', link: 'two' },
        { name: 'Ann', link: 'one' },
        { name: 'Cy', link: 'three' },
      ],
    });
  });

  it('forgets a secret that nothing uses any more', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    store(vault, 'cal', { key: 'first' });
    store(vault, 'cal', { key: 'second' });
    expect(disk.read(files.secrets)).not.toContain('first');
    store(vault, 'cal', { key: '' });
    expect(disk.read(files.secrets)).not.toContain('second');
  });

  it('refuses a saved secret outside its own field and from another plugin', () => {
    const vault = new Vault(files, new CrashDisk());
    store(vault, 'cal', { key: 'mine' });
    const ref = vault.settings.plugins['cal']?.config['key'];
    expect(isRef(ref)).toBe(true);
    expect(() => vault.prepare('cal', form, { name: ref })).toThrow(SecretUseError);
    expect(vault.prepare('other', form, { key: ref }).plain).toEqual({ key: '' });
    expect(() => vault.prepare('cal', form, { key: 5 })).toThrow(/must be text/);
  });

  it('says which secrets are lost', () => {
    const disk = new CrashDisk();
    store(new Vault(files, disk), 'cal', { key: 'mine' });
    disk.create(files.secrets, '{}');
    const vault = new Vault(files, disk);
    expect(vault.lost('cal')).toHaveLength(1);
    expect(plain(vault, 'cal')).toEqual({ key: '' });
  });

  it('moves a secret that someone typed into the settings file', () => {
    const disk = new CrashDisk();
    const typed = { plugins: { cal: { on: true, config: { name: 'Ann', key: 'typed-by-hand' } } } };
    disk.create(files.settings, JSON.stringify(typed));
    const vault = new Vault(files, disk);
    vault.adopt(new Map([['cal', form]]));
    expect(disk.read(files.settings)).not.toContain('typed-by-hand');
    expect(vault.resolved).toMatchObject({
      settings: { plugins: { cal: { on: true, config: { name: 'Ann', key: 'typed-by-hand' } } } },
      secrets: { cal: ['typed-by-hand'] },
    });
  });

  it('refuses to save over a newer version', () => {
    const vault = new Vault(files, new CrashDisk());
    const { revision } = vault;
    vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 10 } }), {
      revision,
    });
    expect(vault.revision).not.toBe(revision);
    expect(() => vault.save((settings) => settings, { revision })).toThrow(ConflictError);
  });

  it('refuses to save over files that someone edited', () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    store(vault, 'cal', { key: 'mine' });
    disk.create(files.settings, '{}');
    expect(() => store(vault, 'cal', { key: 'other' })).toThrow(/changed outside/);
    expect(disk.read(files.settings)).toBe('{}');
  });

  it.each([
    ['broken JSON', '{', /not valid JSON/],
    ['an impossible value', '{"display":{"brightness":900}}', /display\.brightness/],
    ['a newer version', '{"version":2}', /version/],
  ])('refuses to start with %s and does not touch the file', (_name, text, message) => {
    const disk = new CrashDisk();
    disk.create(files.settings, text);
    expect(() => new Vault(files, disk)).toThrow(VaultError);
    expect(() => new Vault(files, disk)).toThrow(message);
    expect(disk.read(files.settings)).toBe(text);
  });

  it('does not include secret contents in JSON parse errors', () => {
    const disk = new CrashDisk();
    disk.create(files.secrets, '{"cal":{"k": sk-super-secret}}');
    let message = '';
    try {
      new Vault(files, disk);
    } catch (cause) {
      message = cause instanceof Error ? cause.message : '';
    }
    expect(message).toMatch(/not valid JSON/);
    expect(message).not.toContain('sk-super-secret');
  });

  it('never saves settings that it could not read again', () => {
    const vault = new Vault(files, new CrashDisk());
    expect(() =>
      vault.save((settings) => ({ ...settings, display: { ...settings.display, brightness: 900 } })),
    ).toThrow();
    expect(vault.settings.display.brightness).toBe(70);
  });
});

describe('a power cut while saving', () => {
  const before = { name: 'Ann', key: 'old-key', people: [{ name: 'Ben', link: 'old-link' }] };
  const after = { name: 'Ann', key: 'new-key', people: [{ name: 'Ben', link: 'old-link' }] };

  const prepared = () => {
    const disk = new CrashDisk();
    const vault = new Vault(files, disk);
    store(vault, 'cal', before);
    const [ben] = vault.settings.plugins['cal']?.config['people'] as unknown[];
    return { disk, vault, next: { ...after, people: [ben] } };
  };

  const total = (() => {
    const { disk, vault, next } = prepared();
    disk.crashAfter(Number.POSITIVE_INFINITY);
    store(vault, 'cal', next);
    return disk.stepsTaken;
  })();

  it('has twelve moments to test', () => {
    expect(total).toBe(12);
  });

  const losses: Loss[] = ['nothing', 'names', 'contents'];
  const cases = losses.flatMap((loss) =>
    Array.from({ length: total + 1 }, (_, step) => [step, loss] as const),
  );

  it.each(cases)('leaves whole settings with their secrets after step %i when %s is lost', (step, loss) => {
    const { disk, vault, next } = prepared();
    disk.crashAfter(step);
    try {
      store(vault, 'cal', next);
    } catch (cause) {
      expect(cause).toBeInstanceOf(Crash);
    }
    const again = new Vault(files, disk.restart(loss));
    expect([before, after]).toContainEqual(plain(again, 'cal'));
    expect(again.lost('cal')).toEqual([]);
    if (step === total) expect(plain(again, 'cal')).toEqual(after);
  });

  it('goes on working after a disk error', () => {
    for (let step = 0; step < total; step += 1) {
      const { disk, vault, next } = prepared();
      disk.crashAfter(step);
      let saved = true;
      try {
        store(vault, 'cal', next);
      } catch {
        saved = false;
      }
      expect(plain(vault, 'cal')).toEqual(saved ? after : before);
      disk.crashAfter(Number.POSITIVE_INFINITY);
      store(vault, 'cal', next);
      expect(plain(vault, 'cal')).toEqual(after);
      expect(plain(new Vault(files, disk), 'cal')).toEqual(after);
      expect(disk.read(files.secrets)).not.toContain('old-key');
    }
  });
});
