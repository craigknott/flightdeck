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
import { createRequester, reachOf } from '../src/network.ts';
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
});
