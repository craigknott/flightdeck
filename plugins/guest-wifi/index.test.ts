import { type Bitmap } from '@flightdeck/sdk';
import { hostPlugin } from '@flightdeck/engine/testing';
import { describe, expect, it } from 'vitest';
import { encode, wifiText } from './code.ts';
import golden from './golden.json' with { type: 'json' };
import guestWifi from './index.ts';

const lake = { name: 'Lakeview-Guests-5G', password: 'Maple:Street;77' };

const host = (config: Record<string, unknown> = {}) =>
  hostPlugin(guestWifi, { config, secrets: typeof config.password === 'string' ? [config.password] : [] });

const lightAt = ({ pixels, width }: Bitmap, x: number, y: number) => (pixels[(y * width + x) * 4] ?? 0) > 100;

function readModules(picture: Bitmap, count: number): string[] {
  const size = count * 2;
  const quiet = Math.min(8, Math.floor((picture.height - size) / 2));
  const top = Math.floor((picture.height - size - quiet * 2) / 2) + quiet;
  return Array.from({ length: count }, (_, row) =>
    Array.from({ length: count }, (_, column) => {
      const corners = [0, 1].flatMap((down) =>
        [0, 1].map((across) => lightAt(picture, quiet + column * 2 + across, top + row * 2 + down)),
      );
      if (new Set(corners).size !== 1)
        throw new Error(`The module ${row}, ${column} is not one 2 by 2 square.`);
      return corners[0] ? '.' : '#';
    }).join(''),
  );
}

describe('the text inside a Wi-Fi code', () => {
  it('escapes the characters that the format uses itself', () => {
    expect(wifiText({ name: 'a;b,c:d', password: 'p\\q"r', hidden: false })).toBe(
      'WIFI:T:WPA;S:a\\;b\\,c\\:d;P:p\\\\q\\"r;;',
    );
  });

  it('marks a network without a password as open and leaves the password out', () => {
    expect(wifiText({ name: 'Cafe', password: '', hidden: false })).toBe('WIFI:T:nopass;S:Cafe;;');
  });

  it('marks a hidden network', () => {
    expect(wifiText({ name: 'Attic', password: 'pine-cone', hidden: true })).toBe(
      'WIFI:T:WPA;S:Attic;P:pine-cone;H:true;;',
    );
  });
});

describe('the code', () => {
  it.each(['wifi', 'text'] as const)('has the same modules as an independent encoder (%s)', (name) => {
    const { text, version, level, rows } = golden[name];
    expect(encode(text)).toEqual({ version, level, rows });
  });

  it('keeps the smallest size that holds the text, with the strongest repair that fits', () => {
    expect(encode('1234567')).toMatchObject({ version: 1, level: 'H' });
    expect(encode('12345678')).toMatchObject({ version: 1, level: 'Q' });
    expect(encode('a'.repeat(42))).toMatchObject({ version: 3, level: 'M' });
    expect(encode('a'.repeat(53))).toMatchObject({ version: 3, level: 'L' });
  });

  it('refuses a text that needs more than 64 rows, and an empty one', () => {
    expect(encode('a'.repeat(54))).toBeUndefined();
    expect(encode('')).toBeUndefined();
  });

  it('counts letters outside ASCII as the bytes they take', () => {
    expect(encode('\u00e9'.repeat(26))).toMatchObject({ version: 3, level: 'L' });
    expect(encode('\u00e9'.repeat(27))).toBeUndefined();
  });
});

describe('guest-wifi', () => {
  it('draws dark modules of 2 by 2 pixels on a light tile with a quiet edge', () => {
    const plugin = host({ ...lake, rotate: true });
    const picture = plugin.render('wifi');
    expect(readModules(picture, 29)).toEqual(golden.wifi.rows);
    const edge = [0, 1, 2, 61, 62, 63];
    for (const far of edge) {
      for (let along = 0; along < 64; along += 1) {
        expect(lightAt(picture, along, far)).toBe(true);
        expect(lightAt(picture, far, along)).toBe(true);
      }
    }
  });

  it('gives a small code a quiet edge of four modules', () => {
    const plugin = host({ codes: [{ title: 'Door code', content: 'Ring twice' }], rotate: true });
    const picture = plugin.render('code');
    expect(readModules(picture, 21)).toEqual(golden.text.rows);
    expect(lightAt(picture, 0, 3)).toBe(true);
    expect(lightAt(picture, 57, 60)).toBe(true);
    expect(lightAt(picture, 0, 2)).toBe(false);
    expect(lightAt(picture, 58, 30)).toBe(false);
  });

  it('shows nothing until someone asks, and then exactly once', async () => {
    const plugin = host(lake);
    expect(plugin.items('wifi')).toEqual([]);
    expect(await plugin.act('show', {})).toEqual({ showing: 'Guest Wi-Fi', minutes: 2 });
    expect(plugin.alerts).toHaveLength(1);
    expect(plugin.alerts[0]).toMatchObject({
      screen: 'guest-wifi/wifi',
      options: { id: 'wifi', seconds: 120 },
      data: { title: 'Lakeview-Guests-5G', detail: '' },
    });
    expect(plugin.items('wifi')).toEqual([]);
  });

  it('keeps the codes in the rotation when asked to', () => {
    const plugin = host({
      ...lake,
      rotate: true,
      codes: [{ title: 'Menu', content: 'https://www.example.com/menu' }],
    });
    expect(plugin.items('wifi').map(({ id }) => id)).toEqual(['wifi']);
    expect(plugin.items('code')).toMatchObject([
      { id: 'code-0', data: { kind: 'link', title: 'Menu', hint: 'example.com' } },
    ]);
  });

  it('writes the password as text only when the owner chose that', () => {
    expect(host({ ...lake, rotate: true }).items('wifi')[0]?.data).toMatchObject({ detail: '' });
    expect(host({ ...lake, rotate: true, showPassword: true }).items('wifi')[0]?.data).toMatchObject({
      detail: 'Maple:Street;77',
    });
  });

  it('shows another code by its title, whatever the capitals', async () => {
    const plugin = host({ codes: [{ title: 'Photo album', content: 'https://example.com/a' }] });
    await plugin.act('show', { code: 'photo ALBUM', minutes: 5 });
    expect(plugin.alerts.map(({ screen, options }) => [screen, options.id, options.seconds])).toEqual([
      ['guest-wifi/code', 'code-0', 300],
    ]);
  });

  it('says which codes exist when the wanted one does not', async () => {
    const plugin = host({ codes: [{ title: 'Photo album', content: 'https://example.com/a' }] });
    await expect(plugin.act('show', { code: 'Menu' })).rejects.toThrow(
      'There is no code named "Menu". Your codes are "Photo album".',
    );
    await expect(plugin.act('show', {})).rejects.toThrow('The guest network is not set up.');
    expect(plugin.alerts).toHaveLength(0);
  });

  it('refuses a time that is not between 1 and 15 minutes', async () => {
    const plugin = host(lake);
    await expect(plugin.act('show', { minutes: 0 })).rejects.toThrow();
    await expect(plugin.act('show', { minutes: 16 })).rejects.toThrow();
    await expect(plugin.act('show', { minutes: 'long' })).rejects.toThrow();
    expect(plugin.alerts).toHaveLength(0);
  });

  it('lists the codes for the form', async () => {
    const plugin = host({ ...lake, codes: [{ title: 'Menu', content: 'Soup today' }] });
    expect((await plugin.search('codes')).map(({ value }) => value)).toEqual(['wifi', 'Menu']);
    expect((await plugin.search('codes', 'men')).map(({ value }) => value)).toEqual(['Menu']);
  });

  it('asks for the network name first', () => {
    expect(host().instance.needs).toBe('Enter the name of your guest network.');
  });

  it('accepts a name and password that just fit, and says by how much longer ones do not', () => {
    const fits = host({ name: 'n'.repeat(15), password: 'p'.repeat(20), rotate: true });
    expect(fits.instance.needs).toBeNull();
    expect(fits.items('wifi')[0]?.data).toMatchObject({ code: { version: 3, level: 'L' } });
    const long = host({ name: 'n'.repeat(15), password: 'p'.repeat(23) });
    expect(long.instance.needs).toContain('are 3 characters too long');
    expect(long.items('wifi')).toEqual([]);
  });

  it('counts the escapes and the hidden mark against the room', () => {
    expect(host({ name: 'n'.repeat(15), password: `${'p'.repeat(19)};` }).instance.needs).toContain(
      'are 1 character too long',
    );
    expect(host({ name: 'n'.repeat(15), password: 'p'.repeat(20), hidden: true }).instance.needs).toContain(
      'are 7 characters too long',
    );
  });

  it('names the other code that is too long', () => {
    const plugin = host({
      ...lake,
      codes: [{ title: 'Album', content: `https://example.com/${'a'.repeat(40)}` }],
    });
    expect(plugin.instance.needs).toContain('The code "Album" is 7 characters too long.');
  });

  it('ignores a row without any content', () => {
    const plugin = host({ ...lake, rotate: true, codes: [{ title: 'Empty', content: '' }] });
    expect(plugin.instance.needs).toBeNull();
    expect(plugin.items('code')).toEqual([]);
  });
});
