import { createSocket } from 'node:dgram';
import { lookup as systemLookup } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { definePlugin, z } from '@flightdeck/sdk';
import sharp from 'sharp';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { PluginHost } from '../src/host.ts';
import {
  createPublicLookup,
  createRequester,
  installDatagramGuard,
  isHomeName,
  isPrivateAddress,
  reachOf,
} from '../src/network.ts';
import { hostPlugin } from '../src/testing.ts';
import { settingsOf, temporaryFolder } from './helpers.ts';
import { write } from './plugin-files.ts';

const hostsToStop: PluginHost[] = [];
afterEach(async () => {
  await Promise.all(hostsToStop.splice(0).map((host) => host.stop()));
});

describe('publicOnly plugin network isolation', () => {
  it.each([
    ['api.example.com', ['api.example.com'], 'public'],
    ['api.example.com', ['api.example.com', 'home'], 'public'],
    ['api.example.com', ['*', 'home'], 'public'],
    ['sub.api.example.com', ['*.api.example.com', 'home'], 'public'],
    ['127.0.0.1', ['*', 'home', '127.0.0.1'], undefined],
    ['192.168.1.5', ['*', 'home', '192.168.1.5'], undefined],
    ['10.0.0.1', ['*', 'home', '10.0.0.1'], undefined],
    ['169.254.169.254', ['*', 'home', '169.254.169.254'], undefined],
    ['[::1]', ['*', 'home', '[::1]'], undefined],
    ['[fd00::1]', ['*', 'home', '[fd00::1]'], undefined],
    ['[::ffff:7f00:1]', ['*', 'home'], undefined],
    ['nas.local', ['*', 'home', 'nas.local'], undefined],
    ['nas.local.', ['*', 'home', 'nas.local'], undefined],
    ['metadata.google.internal', ['*', 'home', 'metadata.google.internal'], undefined],
    ['localhost', ['*', 'home', 'localhost'], undefined],
    ['router', ['*', 'home', 'router'], undefined],
  ])('reachOf(%s, %j, true) -> %s', (host, patterns, expected) => {
    expect(reachOf(host, patterns, true)).toBe(expected);
  });

  it('matches pre-hosted isHomeName and reachOf results without publicOnly while keeping multi-dot home names blocked in publicOnly mode', () => {
    const preHostedTable: readonly (readonly [string, boolean])[] = [
      ['router', true],
      ['nas.local', true],
      ['api.example.com', false],
      ['router.', true],
      ['nas.local.', true],
      ['api.example.com.', false],
      ['router..', false],
      ['nas.local..', false],
      ['api.example.com..', false],
      ['127.0.0.1.', true],
      ['127.0.0.1..', false],
      ['', true],
      ['.', true],
      ['..', false],
      ['...', false],
    ];

    for (const [name, expected] of preHostedTable) {
      expect(isHomeName(name)).toBe(expected);
      expect(reachOf(name, ['*'])).toBe(expected ? undefined : 'public');
    }

    for (const hostedBlocked of ['router..', 'nas.local..', '127.0.0.1..', '', '.', '..', '...']) {
      expect(reachOf(hostedBlocked, ['*', 'home'], true)).toBeUndefined();
    }
  });

  it('refuses IPv4-compatible, IPv4-translated, 64:ff9b:1::/48, 6to4, and site-local IPv6 forms on the hosted lookup and preserves pre-hosted results without publicOnly', async () => {
    const hostedBlockedV6Forms = [
      '::7f00:1',
      '::127.0.0.1',
      '::8.8.8.8',
      '::ffff:0:7f00:1',
      '::ffff:0:127.0.0.1',
      '::ffff:0:8.8.8.8',
      '64:ff9b:1::1',
      '64:ff9b:1::7f00:1',
      '64:ff9b:1:abcd::c0a8:101',
      '2002::1',
      '2002:7f00:1::1',
      '2002:0808:0808::1',
      'fec0::1',
      'feff::1',
    ] as const;

    let resolvedAddress = '::7f00:1';
    const lookupCalls: string[] = [];
    const tableLookup = ((
      hostname: string,
      options: unknown,
      callback?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
    ) => {
      lookupCalls.push(hostname);
      const cb = typeof options === 'function' ? (options as typeof callback) : callback;
      const opts = typeof options === 'object' && options !== null ? (options as { all?: boolean }) : {};
      if (opts.all) {
        cb?.(null, [{ address: resolvedAddress, family: 6 }]);
      } else {
        cb?.(null, resolvedAddress, 6);
      }
    }) as typeof systemLookup;

    const hostedRequester = createRequester(tableLookup, true);
    const v6ProbePlugin = definePlugin({
      sdk: 1,
      id: 'v6probe',
      name: 'V6 Probe',
      summary: 'Probes IPv6 transition ranges through fetcher lookup.',
      icon: 'globe',
      category: 'tools',
      network: ['*'],
      credits: [{ name: 'Example', url: 'https://example.com' }],
      config: z.object({}),
      setup: (wall) => {
        wall.screen('main', {
          name: 'Main',
          samples: [{ name: 'Default', data: 'ok' }],
          items: () => [{ id: '1', data: 'ok' }],
          render: (canvas) => {
            canvas.text('ok', 2, 10);
          },
        });
        wall.action('fetch-url', {
          name: 'Fetch URL',
          input: z.object({ url: z.string() }),
          run: async ({ url }) => await wall.fetch.text(url),
        });
      },
    });

    const hostedPlugin = hostPlugin(v6ProbePlugin, { network: hostedRequester, publicOnly: true });
    onTestFinished(() => hostedPlugin.stop());

    for (const [idx, address] of hostedBlockedV6Forms.entries()) {
      expect(isPrivateAddress(address, true)).toBe(true);
      expect(reachOf(`[${address}]`, ['*', 'home'], true)).toBeUndefined();
      resolvedAddress = address;
      await expect(
        hostedPlugin.act('fetch-url', { url: `http://v6-${idx}.example.com/data` }),
      ).rejects.toThrow(/inside the home network/);
    }
    expect(lookupCalls).toHaveLength(hostedBlockedV6Forms.length);

    expect(isPrivateAddress('8.8.8.8', true)).toBe(false);
    expect(isPrivateAddress('2606:4700:4700::1111', true)).toBe(false);

    const preHostedAddressTable: readonly (readonly [string, boolean])[] = [
      ['::7f00:1', false],
      ['::127.0.0.1', false],
      ['::ffff:0:7f00:1', false],
      ['::ffff:0:127.0.0.1', false],
      ['64:ff9b:1::1', false],
      ['64:ff9b:1:abcd::7f00:1', false],
      ['2002::1', false],
      ['2002:7f00:1::1', false],
      ['fec0::1', false],
      ['feff::1', false],
      ['64:ff9b::7f00:1', true],
      ['::1', true],
      ['::', true],
      ['fc00::1', true],
      ['fe80::1', true],
      ['ff02::1', true],
      ['::ffff:127.0.0.1', true],
      ['127.0.0.1', true],
      ['8.8.8.8', false],
      ['2606:4700:4700::1111', false],
    ];

    const defaultLookup = createPublicLookup(tableLookup, false);
    for (const [address, expected] of preHostedAddressTable) {
      expect(isPrivateAddress(address)).toBe(expected);
      expect(isPrivateAddress(address, false)).toBe(expected);
      resolvedAddress = address;
      const err = await new Promise<NodeJS.ErrnoException | null>((resolveLookup) => {
        defaultLookup('probe.example.com', { all: true }, (cause) => resolveLookup(cause));
      });
      if (expected) {
        expect(err?.code).toBe('EHOMEADDRESS');
      } else {
        expect(err).toBeNull();
      }
    }
  });

  it('blocks private IPs, .local names, DNS-to-private names, and redirects across fetch, pictures, actions, and options in publicOnly mode, while allowing them without publicOnly', async () => {
    const pngBytes = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();

    let port = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      if (url.pathname === '/to-loopback') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
        res.end();
        return;
      }
      if (url.pathname === '/to-local') {
        res.writeHead(302, { Location: `http://nas.local:${port}/secret` });
        res.end();
        return;
      }
      if (url.pathname === '/to-rebind') {
        res.writeHead(302, { Location: `http://rebind.example.com:${port}/secret` });
        res.end();
        return;
      }
      if (url.pathname === '/pic.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('private-secret');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => void server.close());
    port = (server.address() as AddressInfo).port;

    const lookedUp: string[] = [];
    const customLookup = ((
      hostname: string,
      options: unknown,
      callback?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
    ) => {
      lookedUp.push(hostname);
      const cb = typeof options === 'function' ? (options as typeof callback) : callback;
      const opts = typeof options === 'object' && options !== null ? (options as { all?: boolean }) : {};
      if (hostname === 'rebind.example.com' || hostname === 'nas.local') {
        if (opts.all) {
          cb?.(null, [{ address: '127.0.0.1', family: 4 }]);
        } else {
          cb?.(null, '127.0.0.1', 4);
        }
        return;
      }
      (systemLookup as (...args: unknown[]) => void)(hostname, options, callback);
    }) as typeof systemLookup;

    const realRequester = createRequester(customLookup);
    const network = async (url: URL, init: RequestInit, reach: 'public' | 'any') => {
      if (url.hostname === 'public-hop.example.com') {
        const target = url.searchParams.get('to') ?? '';
        return new Response(null, { status: 302, headers: { Location: target } });
      }
      return realRequester(url, init, reach);
    };

    const probePlugin = definePlugin({
      sdk: 1,
      id: 'probe',
      name: 'Probe',
      summary: 'Probes network reach across plugin surfaces.',
      icon: 'globe',
      category: 'tools',
      network: ['*', 'home', '127.0.0.1', '192.168.1.50', 'nas.local', 'rebind.example.com'],
      credits: [{ name: 'Example', url: 'https://example.com' }],
      config: z.object({}),
      setup: (wall) => {
        wall.screen('main', {
          name: 'Main',
          samples: [{ name: 'Default', data: 'ok' }],
          items: () => [{ id: '1', data: 'ok' }],
          render: (canvas) => {
            canvas.text('ok', 2, 10);
          },
        });
        wall.action('fetch-url', {
          name: 'Fetch URL',
          input: z.object({ url: z.string() }),
          hook: { guide: 'Fetch a URL.', example: { url: 'https://example.com' } },
          run: async ({ url }) => await wall.fetch.text(url),
        });
        wall.action('load-pic', {
          name: 'Load picture',
          input: z.object({ url: z.string() }),
          run: async ({ url }) => {
            const pic = await wall.pictures.load(url, { width: 8, height: 8 });
            return { loaded: pic !== null };
          },
        });
        wall.options('endpoints', async (url) => {
          const text = await wall.fetch.text(url);
          return [{ value: text, label: text }];
        });
      },
    });

    const hosted = hostPlugin(probePlugin, { network, publicOnly: true });
    onTestFinished(() => hosted.stop());

    await expect(hosted.act('fetch-url', { url: `http://127.0.0.1:${port}/secret` })).rejects.toThrow(
      /may not reach 127\.0\.0\.1/,
    );
    await expect(hosted.act('fetch-url', { url: `http://192.168.1.50:${port}/secret` })).rejects.toThrow(
      /may not reach 192\.168\.1\.50/,
    );
    await expect(hosted.act('fetch-url', { url: `http://nas.local:${port}/secret` })).rejects.toThrow(
      /may not reach nas\.local/,
    );
    expect(lookedUp).toEqual([]);

    await expect(
      hosted.act('fetch-url', { url: `http://rebind.example.com:${port}/secret` }),
    ).rejects.toThrow(/inside the home network/);

    await expect(
      hosted.act('fetch-url', {
        url: `https://public-hop.example.com/go?to=${encodeURIComponent(`https://127.0.0.1:${port}/secret`)}`,
      }),
    ).rejects.toThrow(/may not reach 127\.0\.0\.1/);
    await expect(
      hosted.act('fetch-url', {
        url: `https://public-hop.example.com/go?to=${encodeURIComponent(`https://nas.local:${port}/secret`)}`,
      }),
    ).rejects.toThrow(/may not reach nas\.local/);
    await expect(
      hosted.act('fetch-url', {
        url: `http://public-hop.example.com/go?to=${encodeURIComponent(`http://rebind.example.com:${port}/secret`)}`,
      }),
    ).rejects.toThrow(/inside the home network/);

    await expect(hosted.act('load-pic', { url: `http://127.0.0.1:${port}/pic.png` })).resolves.toEqual({
      loaded: false,
    });
    await expect(
      hosted.act('load-pic', { url: `http://rebind.example.com:${port}/pic.png` }),
    ).resolves.toEqual({ loaded: false });

    await expect(hosted.search('endpoints', `http://127.0.0.1:${port}/secret`)).rejects.toThrow(
      /may not reach 127\.0\.0\.1/,
    );

    const local = hostPlugin(probePlugin, { network, publicOnly: false });
    onTestFinished(() => local.stop());

    await expect(local.act('fetch-url', { url: `http://127.0.0.1:${port}/secret` })).resolves.toBe(
      'private-secret',
    );
    await expect(local.act('fetch-url', { url: `http://nas.local:${port}/secret` })).resolves.toBe(
      'private-secret',
    );
    await expect(local.act('fetch-url', { url: `http://rebind.example.com:${port}/secret` })).resolves.toBe(
      'private-secret',
    );
    await expect(local.act('fetch-url', { url: `http://127.0.0.1:${port}/to-loopback` })).resolves.toBe(
      'private-secret',
    );
    await expect(local.act('load-pic', { url: `http://127.0.0.1:${port}/pic.png` })).resolves.toEqual({
      loaded: true,
    });
    await expect(local.search('endpoints', `http://127.0.0.1:${port}/secret`)).resolves.toEqual([
      { value: 'private-secret', label: 'private-secret' },
    ]);
  });

  it('blocks UDP datagrams to private and multicast addresses in a publicOnly worker thread', async () => {
    const udpListener = createSocket('udp4');
    const received: string[] = [];
    udpListener.on('message', (msg) => received.push(msg.toString('utf8')));
    await new Promise<void>((resolveBind) => udpListener.bind(0, '127.0.0.1', () => resolveBind()));
    onTestFinished(() => void udpListener.close());
    const udpPort = udpListener.address().port;

    const pluginCode = `import { createSocket } from 'node:dgram';
import { definePlugin, z } from '@flightdeck/sdk';

export default definePlugin({
  sdk: 1,
  id: 'udpprobe',
  name: 'UDP Probe',
  summary: 'Tests UDP socket guard in worker thread.',
  icon: 'wifi',
  category: 'tools',
  network: ['home', '*'],
  credits: [{ name: 'Example', url: 'https://example.com' }],
  config: z.object({}),
  setup: (wall) => {
    wall.screen('main', {
      name: 'Main',
      samples: [{ name: 'Default', data: 1 }],
      items: () => [{ id: '1', data: 1 }],
      render: (canvas) => { canvas.text('udp', 2, 10); },
    });
    wall.action('ping', {
      name: 'Ping',
      input: z.object({ host: z.string(), port: z.number() }),
      run: ({ host, port }) =>
        new Promise((resolve) => {
          const sock = createSocket('udp4');
          sock.on('error', (err) => {
            sock.close();
            resolve({ sent: false, code: (err as NodeJS.ErrnoException).code ?? err.message });
          });
          sock.send(Buffer.from('hello'), port, host, (err) => {
            sock.close();
            if (err) resolve({ sent: false, code: (err as NodeJS.ErrnoException).code ?? err.message });
            else resolve({ sent: true, code: null });
          });
        }),
    });
  },
});
`;

    const folder = temporaryFolder();
    write(folder, 'udpprobe', pluginCode);
    const config = {
      settings: settingsOf({
        plugins: { udpprobe: { on: true } },
        playlist: [{ id: '1', screen: 'udpprobe/main', seconds: 5 }],
        display: { theme: 'none' },
      }),
      secrets: {},
    };

    const hostedData = temporaryFolder();
    const hostedHost = new PluginHost({
      folders: [{ path: folder, builtIn: true }],
      store: join(hostedData, 'store.db'),
      media: hostedData,
      publicOnly: true,
    });
    hostsToStop.push(hostedHost);
    await hostedHost.start(config);

    await expect(
      hostedHost.call('act', 'udpprobe/ping', { host: '127.0.0.1', port: udpPort }, 'dashboard'),
    ).resolves.toEqual({ sent: false, code: 'EHOMEADDRESS' });
    await expect(
      hostedHost.call('act', 'udpprobe/ping', { host: '239.255.255.250', port: 1900 }, 'dashboard'),
    ).resolves.toEqual({ sent: false, code: 'EHOMEADDRESS' });
    expect(received).toEqual([]);

    const localData = temporaryFolder();
    const localHost = new PluginHost({
      folders: [{ path: folder, builtIn: true }],
      store: join(localData, 'store.db'),
      media: localData,
      publicOnly: false,
    });
    hostsToStop.push(localHost);
    await localHost.start(config);

    await expect(
      localHost.call('act', 'udpprobe/ping', { host: '127.0.0.1', port: udpPort }, 'dashboard'),
    ).resolves.toEqual({ sent: true, code: null });
  });

  it('refuses every UDP send form, connect target, and membership in a publicOnly worker thread while leaving non-hosted workers untouched', async () => {
    const udpListener = createSocket('udp4');
    const received: string[] = [];
    udpListener.on('message', (msg) => received.push(msg.toString('utf8')));
    await new Promise<void>((resolveBind) => udpListener.bind(0, '127.0.0.1', () => resolveBind()));
    onTestFinished(() => void udpListener.close());
    const udpPort = udpListener.address().port;

    const pluginCode = `import { createSocket } from 'node:dgram';
import { definePlugin, z } from '@flightdeck/sdk';

export default definePlugin({
  sdk: 1,
  id: 'udpprobe',
  name: 'UDP Probe',
  summary: 'Tests UDP socket guard in worker thread.',
  icon: 'wifi',
  category: 'tools',
  network: ['home', '*'],
  credits: [{ name: 'Example', url: 'https://example.com' }],
  config: z.object({}),
  setup: (wall) => {
    wall.screen('main', {
      name: 'Main',
      samples: [{ name: 'Default', data: 1 }],
      items: () => [{ id: '1', data: 1 }],
      render: (canvas) => { canvas.text('udp', 2, 10); },
    });
    wall.action('probe-send', {
      name: 'Probe send',
      input: z.object({
        mode: z.enum([
          'unconnected-cb',
          'unconnected-nocb',
          'unconnected-slice-cb',
          'unconnected-slice-nocb',
          'connected-cb',
          'connected-nocb',
          'connected-slice-cb',
          'connected-slice-nocb',
        ]),
        host: z.string().optional(),
        port: z.number(),
      }),
      run: ({ mode, host, port }) =>
        new Promise((resolve) => {
          const sock = createSocket('udp4');
          const buf = Buffer.from('blocked-packet');
          let settled = false;
          const finish = (sent: boolean, via: string, code: string | null) => {
            if (settled) return;
            settled = true;
            try { sock.close(); } catch {}
            resolve({ sent, via, code });
          };
          sock.on('error', (err) => {
            if (mode.startsWith('connected-') && !readyForConnectedSend) return;
            finish(false, 'error', (err as NodeJS.ErrnoException).code ?? err.message);
          });
          let readyForConnectedSend = false;
          if (mode === 'unconnected-cb') {
            sock.send(buf, port, host, (err) =>
              finish(!err, 'callback', err ? ((err as NodeJS.ErrnoException).code ?? err.message) : null),
            );
          } else if (mode === 'unconnected-nocb') {
            sock.send(buf, port, host);
          } else if (mode === 'unconnected-slice-cb') {
            sock.send(buf, 0, buf.length, port, host, (err) =>
              finish(!err, 'callback', err ? ((err as NodeJS.ErrnoException).code ?? err.message) : null),
            );
          } else if (mode === 'unconnected-slice-nocb') {
            sock.send(buf, 0, buf.length, port, host);
          } else if (mode === 'connected-cb') {
            readyForConnectedSend = true;
            sock.send(buf, (err) =>
              finish(!err, 'callback', err ? ((err as NodeJS.ErrnoException).code ?? err.message) : null),
            );
          } else if (mode === 'connected-nocb') {
            readyForConnectedSend = true;
            sock.send(buf);
          } else if (mode === 'connected-slice-cb') {
            readyForConnectedSend = true;
            sock.send(buf, 0, buf.length, (err) =>
              finish(!err, 'callback', err ? ((err as NodeJS.ErrnoException).code ?? err.message) : null),
            );
          } else if (mode === 'connected-slice-nocb') {
            readyForConnectedSend = true;
            sock.send(buf, 0, buf.length);
          }
        }),
    });
    wall.action('probe-connect', {
      name: 'Probe connect',
      input: z.object({ host: z.string().optional(), port: z.number(), withCallback: z.boolean() }),
      run: ({ host, port, withCallback }) =>
        new Promise((resolve) => {
          const sock = createSocket('udp4');
          let settled = false;
          const finish = (connected: boolean, code: string | null) => {
            if (settled) return;
            settled = true;
            try { sock.close(); } catch {}
            resolve({ connected, code });
          };
          sock.on('error', (err) => {
            finish(false, (err as NodeJS.ErrnoException).code ?? err.message);
          });
          if (host !== undefined && withCallback) {
            sock.connect(port, host, () => finish(true, null));
          } else if (host !== undefined) {
            sock.on('connect', () => finish(true, null));
            sock.connect(port, host);
          } else if (withCallback) {
            sock.connect(port, () => finish(true, null));
          } else {
            sock.on('connect', () => finish(true, null));
            sock.connect(port);
          }
        }),
    });
    wall.action('probe-membership', {
      name: 'Probe membership',
      input: z.object({ group: z.string() }),
      run: ({ group }) => {
        const sock = createSocket('udp4');
        try {
          sock.addMembership(group);
          return { joined: true, code: null };
        } catch (err) {
          return { joined: false, code: (err as NodeJS.ErrnoException).code ?? (err as Error).message };
        } finally {
          sock.close();
        }
      },
    });
  },
});
`;

    const folder = temporaryFolder();
    write(folder, 'udpprobe', pluginCode);
    const config = {
      settings: settingsOf({
        plugins: { udpprobe: { on: true } },
        playlist: [{ id: '1', screen: 'udpprobe/main', seconds: 5 }],
        display: { theme: 'none' },
      }),
      secrets: {},
    };

    const hostedData = temporaryFolder();
    const hostedHost = new PluginHost({
      folders: [{ path: folder, builtIn: true }],
      store: join(hostedData, 'store.db'),
      media: hostedData,
      publicOnly: true,
    });
    hostsToStop.push(hostedHost);
    await hostedHost.start(config);

    for (const target of ['127.0.0.1', '8.8.8.8', '239.255.255.250', 'example.com']) {
      const targetPort = target === '127.0.0.1' ? udpPort : 1900;
      await expect(
        hostedHost.call(
          'act',
          'udpprobe/probe-send',
          { mode: 'unconnected-cb', host: target, port: targetPort },
          'dashboard',
        ),
      ).resolves.toEqual({ sent: false, via: 'callback', code: 'EHOMEADDRESS' });
      await expect(
        hostedHost.call(
          'act',
          'udpprobe/probe-send',
          { mode: 'unconnected-nocb', host: target, port: targetPort },
          'dashboard',
        ),
      ).resolves.toEqual({ sent: false, via: 'error', code: 'EHOMEADDRESS' });
      await expect(
        hostedHost.call(
          'act',
          'udpprobe/probe-send',
          { mode: 'unconnected-slice-cb', host: target, port: targetPort },
          'dashboard',
        ),
      ).resolves.toEqual({ sent: false, via: 'callback', code: 'EHOMEADDRESS' });
      await expect(
        hostedHost.call(
          'act',
          'udpprobe/probe-send',
          { mode: 'unconnected-slice-nocb', host: target, port: targetPort },
          'dashboard',
        ),
      ).resolves.toEqual({ sent: false, via: 'error', code: 'EHOMEADDRESS' });
    }

    await expect(
      hostedHost.call('act', 'udpprobe/probe-send', { mode: 'connected-cb', port: udpPort }, 'dashboard'),
    ).resolves.toEqual({ sent: false, via: 'callback', code: 'EHOMEADDRESS' });
    await expect(
      hostedHost.call('act', 'udpprobe/probe-send', { mode: 'connected-nocb', port: udpPort }, 'dashboard'),
    ).resolves.toEqual({ sent: false, via: 'error', code: 'EHOMEADDRESS' });
    await expect(
      hostedHost.call(
        'act',
        'udpprobe/probe-send',
        { mode: 'connected-slice-cb', port: udpPort },
        'dashboard',
      ),
    ).resolves.toEqual({ sent: false, via: 'callback', code: 'EHOMEADDRESS' });
    await expect(
      hostedHost.call(
        'act',
        'udpprobe/probe-send',
        { mode: 'connected-slice-nocb', port: udpPort },
        'dashboard',
      ),
    ).resolves.toEqual({ sent: false, via: 'error', code: 'EHOMEADDRESS' });

    for (const host of ['8.8.8.8', '127.0.0.1', 'example.com', undefined]) {
      const targetPort = host === '127.0.0.1' || host === undefined ? udpPort : 53;
      for (const withCallback of [true, false]) {
        await expect(
          hostedHost.call(
            'act',
            'udpprobe/probe-connect',
            { ...(host !== undefined ? { host } : {}), port: targetPort, withCallback },
            'dashboard',
          ),
        ).resolves.toEqual({ connected: false, code: 'EHOMEADDRESS' });
      }
    }

    await expect(
      hostedHost.call('act', 'udpprobe/probe-membership', { group: '239.255.255.250' }, 'dashboard'),
    ).resolves.toEqual({ joined: false, code: 'EHOMEADDRESS' });

    const preConnected = createSocket('udp4');
    onTestFinished(() => {
      try {
        preConnected.close();
      } catch {
        void 0;
      }
    });
    await new Promise<void>((resolveConnect) =>
      preConnected.connect(udpPort, '127.0.0.1', () => resolveConnect()),
    );
    installDatagramGuard(preConnected);
    const payload = Buffer.from('connected-blocked');

    const connectedCbErr = await new Promise<NodeJS.ErrnoException | null>((resolveCb) => {
      preConnected.send(payload, (err) => resolveCb(err));
    });
    expect(connectedCbErr?.code).toBe('EHOMEADDRESS');

    const connectedSliceCbErr = await new Promise<NodeJS.ErrnoException | null>((resolveCb) => {
      preConnected.send(payload, 0, payload.length, (err) => resolveCb(err));
    });
    expect(connectedSliceCbErr?.code).toBe('EHOMEADDRESS');

    const connectedEventErr = once(preConnected, 'error') as Promise<[NodeJS.ErrnoException]>;
    preConnected.send(payload);
    expect((await connectedEventErr)[0].code).toBe('EHOMEADDRESS');

    const connectedSliceEventErr = once(preConnected, 'error') as Promise<[NodeJS.ErrnoException]>;
    preConnected.send(payload, 0, payload.length);
    expect((await connectedSliceEventErr)[0].code).toBe('EHOMEADDRESS');
    preConnected.close();

    const fence = createSocket('udp4');
    onTestFinished(() => {
      try {
        fence.close();
      } catch {
        void 0;
      }
    });
    const fenceArrived = once(udpListener, 'message');
    fence.send(Buffer.from('fence'), udpPort, '127.0.0.1');
    await fenceArrived;
    fence.close();
    expect(received).toEqual(['fence']);

    const localData = temporaryFolder();
    const localHost = new PluginHost({
      folders: [{ path: folder, builtIn: true }],
      store: join(localData, 'store.db'),
      media: localData,
      publicOnly: false,
    });
    hostsToStop.push(localHost);
    await localHost.start(config);

    const localArrived = once(udpListener, 'message');
    await expect(
      localHost.call(
        'act',
        'udpprobe/probe-send',
        { mode: 'unconnected-cb', host: '127.0.0.1', port: udpPort },
        'dashboard',
      ),
    ).resolves.toEqual({ sent: true, via: 'callback', code: null });
    await localArrived;
    expect(received).toEqual(['fence', 'blocked-packet']);
  });
});
