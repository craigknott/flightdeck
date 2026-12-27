import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RunningServer, startServer, type StartServerOptions } from '../src/index.ts';
import { pictureBytes } from '../src/wire.ts';
import { openStream } from './support/stream.ts';
import { FakeWall } from './support/wall.ts';

const pluginSource = `import { definePlugin, z } from '@flightdeck/sdk';

const always = [{ id: 'now', data: null }];
const samples = [{ name: 'Default', data: null }];

export default definePlugin({
  sdk: 1,
  id: 'demo',
  name: 'Demo',
  summary: 'One page that a wall can draw and one that it cannot.',
  icon: 'clock',
  category: 'tools',
  network: [],
  config: z.object({}),
  setup: (wall) => {
    wall.screen('time', {
      name: 'Time',
      samples,
      items: () => always,
      render: (canvas) => canvas.rect(0, 0, 128, 64, '#ff0000'),
      card: () => ({
        kind: 'clock',
        until: Date.UTC(2100, 0, 1),
        weekday: 'FRIDAY',
        date: 'DEC 25',
        hour12: true,
        seconds: true,
      }),
    });
    wall.screen('chart', {
      name: 'Chart',
      samples,
      items: () => always,
      render: (canvas) => canvas.rect(0, 0, 128, 64, '#0000ff'),
    });
  },
});
`;

const black = Buffer.alloc(pictureBytes);
const red = Buffer.alloc(pictureBytes, Buffer.from([0x00, 0xf8]));
const blue = Buffer.alloc(pictureBytes, Buffer.from([0x1f, 0x00]));
const newWall = '/wall?id=0a1b2c&v=0.3.0&caps=state,card';
const oldWall = '/wall?id=0d1e2f&v=0.1.7';

let root: string;
let running: RunningServer;
const streams: ReturnType<typeof openStream>[] = [];

async function start(options: Partial<StartServerOptions> = {}): Promise<void> {
  running = await startServer({
    dataDir: join(root, 'data'),
    pluginsDir: join(root, 'plugins'),
    apiPort: 0,
    apiHost: '127.0.0.1',
    wallPort: 0,
    wallHost: '127.0.0.1',
    passwordCost: 1024,
    ...options,
  });
  await running.deck.savePluginConfig('demo', { on: true, config: {} });
  await play('time');
  running.deck.access.approveWall('0a1b2c', 'New', '127.0.0.1');
  running.deck.access.approveWall('0d1e2f', 'Old', '127.0.0.1');
}

const play = (screen: string) =>
  running.deck.saveSettings({
    playlist: [{ id: 'only', screen: `demo/${screen}`, on: true, seconds: null, most: null, when: [] }],
  });

function connectWall(path: string) {
  const stream = openStream(running.wallPort, path);
  streams.push(stream);
  const heard = () => {
    const wall = new FakeWall();
    let end = 0;
    while (end + 3 <= stream.stream.length) {
      const size = stream.stream.readUInt16LE(end + 1) + 3;
      if (end + size > stream.stream.length) break;
      end += size;
    }
    wall.write(stream.stream.subarray(0, end));
    return wall;
  };
  return { ...stream, heard };
}

const lastDrawn = (wall: FakeWall) => wall.heard.findLast(({ kind }) => kind === 'P' || kind === 'F')?.kind;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flightdeck-deck-'));
  mkdirSync(join(root, 'plugins', 'demo'), { recursive: true });
  writeFileSync(join(root, 'plugins', 'demo', 'index.ts'), pluginSource);
});

afterEach(async () => {
  for (const stream of streams.splice(0)) stream.close();
  await running.close();
  rmSync(root, { recursive: true, force: true });
});

describe('cards in a running server', () => {
  it('sends a card to a wall that draws cards and stops drawing pictures', async () => {
    await start();
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(wall.heard())).toBe('P'));
    expect(running.deck.host.audience).toEqual({ pictures: false, cards: true });

    let drawn = 0;
    running.deck.host.on('frame', () => (drawn += 1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(drawn).toBe(0);
    expect(wall.heard().of('P')).toHaveLength(1);
  });

  it('streams a whole picture when the next page is not a card', async () => {
    await start();
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(wall.heard())).toBe('P'));
    await play('chart');
    await running.deck.skip();
    await vi.waitFor(() => expect(wall.heard().picture.equals(blue)).toBe(true));
    expect(wall.heard().of('F').at(-1)).toHaveLength(8 + pictureBytes);
  });

  it('keeps streaming to an old wall next to a new one', async () => {
    await start();
    const modern = connectWall(newWall);
    const legacy = connectWall(oldWall);
    await vi.waitFor(() => {
      expect(lastDrawn(modern.heard())).toBe('P');
      expect(legacy.heard().picture.equals(red)).toBe(true);
    });
    expect(legacy.heard().of('P')).toEqual([]);
    expect(running.deck.host.audience).toEqual({ pictures: true, cards: true });

    legacy.close();
    await vi.waitFor(() => expect(running.deck.host.audience).toEqual({ pictures: false, cards: true }));
  });

  it('draws pictures again while somebody watches the dashboard', async () => {
    await start();
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(running.deck.liveFrame()).toBeUndefined());

    const frames: Buffer[] = [];
    running.deck.on('frame', (frame) => frames.push(Buffer.from(frame)));
    running.deck.setViewers(1);
    await vi.waitFor(() => expect(frames.at(-1)?.equals(red)).toBe(true));
    expect(Buffer.from(running.deck.liveFrame() ?? []).equals(red)).toBe(true);
    expect(lastDrawn(wall.heard())).toBe('P');

    running.deck.setViewers(0);
    expect(running.deck.liveFrame()).toBeUndefined();
    expect(running.deck.host.audience).toEqual({ pictures: false, cards: true });
  });

  it('brings an old wall the page although it stands still and the dashboard had it before', async () => {
    await start();
    const modern = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(modern.heard())).toBe('P'));
    running.deck.setViewers(1);
    await vi.waitFor(() => expect(running.deck.liveFrame()).toBeDefined());
    const legacy = connectWall(oldWall);
    await vi.waitFor(() => expect(legacy.heard().picture.equals(red)).toBe(true));
    expect(legacy.heard().of('F')[0]).toHaveLength(8 + pictureBytes);
  });

  it.each([
    ['time', ['P']],
    ['chart', ['F']],
  ])('greets its first wall with the page "%s" once, in the way that it is shown', async (screen, wanted) => {
    await start();
    await play(screen);
    await running.deck.skip();
    const color = screen === 'time' ? red : blue;
    await vi.waitFor(() => expect(Buffer.from(running.deck.liveFrame() ?? []).equals(color)).toBe(true));
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(wall.heard())).toBe(wanted[0]));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pages = wall
      .heard()
      .heard.map(({ kind }) => kind)
      .filter((kind) => 'FRP'.includes(kind));
    expect(pages).toEqual(wanted);
  });

  it('draws one picture on request while no pictures are drawn', async () => {
    await start();
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(wall.heard())).toBe('P'));
    expect(Buffer.from(await running.deck.picture()).equals(red)).toBe(true);
    expect(running.deck.host.audience).toEqual({ pictures: false, cards: true });
    expect(lastDrawn(wall.heard())).toBe('P');
  });

  it('answers a black picture when the plugin host cannot draw', async () => {
    await start();
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(lastDrawn(wall.heard())).toBe('P'));
    await running.deck.host.stop();
    expect(Buffer.from(await running.deck.picture()).equals(black)).toBe(true);
  });

  it('streams everything when cards are turned off', async () => {
    await start({ streamOnly: true });
    const wall = connectWall(newWall);
    await vi.waitFor(() => expect(wall.heard().picture.equals(red)).toBe(true));
    expect(wall.heard().of('P')).toEqual([]);
    expect(running.deck.host.audience).toEqual({ pictures: true, cards: false });
  });
});
