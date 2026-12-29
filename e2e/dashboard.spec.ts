import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as tcpConnect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type APIResponse, expect, type Page, type Route, test } from '@playwright/test';
import sharp from 'sharp';
import { SimWall } from '../packages/server/test/support/sim-wall.ts';
import { pictureFromFrames, readWaitingNumber } from '../packages/server/test/support/wall.ts';

interface SpawnedServer {
  readonly apiPort: number;
  readonly wallPort: number;
  readonly setupCode: string;
  readonly dataDir: string;
  readonly close: () => Promise<void>;
}

interface SimulatedWall {
  readonly socket: Socket;
  readonly headers: () => Record<string, string>;
  readonly frameCount: () => number;
  readonly waitForHeaders: (timeoutMs?: number) => Promise<Record<string, string>>;
  readonly waitForFrames: (minCount: number, timeoutMs?: number) => Promise<void>;
  readonly close: () => void;
}

const repoRoot = resolve(import.meta.dirname, '..');
const cliPath = join(repoRoot, 'packages', 'server', 'src', 'cli.ts');
const keySyncFaultPath = join(repoRoot, 'e2e', 'support', 'key-sync-fault.ts');
const pluginsDir = join(repoRoot, 'plugins');
const dashboardDir = join(repoRoot, 'packages', 'dashboard', 'dist');

async function startFlightdeck(
  extraArgs: readonly string[] = [],
  options: {
    readonly dataDir?: string;
    readonly apiPort?: number;
    readonly wallPort?: number;
    readonly keepDataDirOnClose?: boolean;
    readonly expectSetupCode?: boolean;
    readonly entry?: string;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<SpawnedServer> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'flightdeck-e2e-'));
  const expectSetupCode = options.expectSetupCode ?? true;
  const child: ChildProcess = spawn(
    process.execPath,
    [
      options.entry ?? cliPath,
      'start',
      '--data',
      dataDir,
      '--host',
      '127.0.0.1',
      '--port',
      String(options.apiPort ?? 0),
      '--wall-host',
      '127.0.0.1',
      '--wall-port',
      String(options.wallPort ?? 0),
      '--no-mdns',
      '--dashboard',
      dashboardDir,
      '--plugins',
      pluginsDir,
      ...extraArgs,
    ],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...options.env },
    },
  );

  let stdout = '';
  let stderr = '';
  const started = await new Promise<{ apiPort: number; wallPort: number; setupCode: string }>(
    (resolveStart, rejectStart) => {
      const timer = setTimeout(() => {
        rejectStart(new Error(`Timed out starting Flightdeck.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 20_000);

      const check = () => {
        const apiMatch = /Dashboard:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
        const wallMatch = /Wall feed:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
        const codeMatch = /One-time setup code:\s+(\S+)/.exec(stdout);
        const dataMatch = /Data dir:\s+/.test(stdout);
        if (apiMatch?.[1] && wallMatch?.[1] && (expectSetupCode ? Boolean(codeMatch?.[1]) : dataMatch)) {
          clearTimeout(timer);
          resolveStart({
            apiPort: Number(apiMatch[1]),
            wallPort: Number(wallMatch[1]),
            setupCode: codeMatch?.[1] ?? '',
          });
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        check();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        rejectStart(
          new Error(`Flightdeck exited early (${code ?? signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`),
        );
      });
      child.once('error', (cause) => {
        clearTimeout(timer);
        rejectStart(cause);
      });
    },
  );

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        const fallback = setTimeout(() => {
          child.kill('SIGKILL');
        }, 5000);
        child.once('exit', () => {
          clearTimeout(fallback);
          resolveExit();
        });
        child.kill('SIGTERM');
      });
    }
    if (!options.keepDataDirOnClose) {
      rmSync(dataDir, { recursive: true, force: true });
    }
  };

  return { ...started, dataDir, close };
}

function connectWall(port: number, id: string): SimulatedWall {
  const socket = tcpConnect(port, '127.0.0.1');
  let buffer: Buffer = Buffer.alloc(0);
  let headerMap: Record<string, string> | null = null;
  let fCount = 0;
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };

  const drainStream = () => {
    while (buffer.length >= 3) {
      const kind = buffer.subarray(0, 1).toString('latin1');
      const len = buffer.readUInt16LE(1);
      if (buffer.length < 3 + len) break;
      if (kind === 'F') fCount += 1;
      buffer = buffer.subarray(3 + len);
    }
  };

  socket.on('connect', () => {
    socket.write(
      `GET /wall?id=${id}&v=0.1.7&rssi=-52&heap=140000 HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
    );
  });

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    if (!headerMap) {
      const split = buffer.indexOf('\r\n\r\n');
      if (split >= 0) {
        const lines = buffer.subarray(0, split).toString('latin1').split('\r\n');
        const map: Record<string, string> = {};
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon >= 0) {
            map[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        headerMap = map;
        buffer = buffer.subarray(split + 4);
      }
    }
    if (headerMap) drainStream();
    notify();
  });

  const waitUntil = (check: () => boolean, timeoutMs = 10_000) =>
    new Promise<void>((resolveWait, rejectWait) => {
      if (check()) {
        resolveWait();
        return;
      }
      const timer = setTimeout(() => rejectWait(new Error('Timed out waiting for wall stream.')), timeoutMs);
      const poll = () => {
        if (check()) {
          clearTimeout(timer);
          resolveWait();
          return;
        }
        waiters.push(poll);
      };
      waiters.push(poll);
    });

  return {
    socket,
    headers: () => headerMap ?? {},
    frameCount: () => fCount,
    waitForHeaders: async (timeoutMs) => {
      await waitUntil(() => headerMap !== null, timeoutMs);
      return headerMap ?? {};
    },
    waitForFrames: async (minCount, timeoutMs) => {
      await waitUntil(() => fCount >= minCount, timeoutMs);
    },
    close: () => {
      if (!socket.destroyed) socket.destroy();
    },
  };
}

interface BrowserGlobal {
  readonly innerWidth: number;
  readonly document: {
    readonly documentElement: { readonly scrollWidth: number };
    querySelector(selector: string): unknown;
  };
}

interface CanvasLike {
  readonly width: number;
  readonly height: number;
  getContext(kind: '2d'): {
    getImageData(x: number, y: number, w: number, h: number): { readonly data: Uint8ClampedArray };
  } | null;
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const win = globalThis as unknown as BrowserGlobal;
    return {
      scrollWidth: win.document.documentElement.scrollWidth,
      innerWidth: win.innerWidth,
    };
  });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
}

test('full dashboard flow: setup, live matrix, presence hook privacy, and wall pairing', async ({
  page,
}, testInfo) => {
  const server = await startFlightdeck();
  let wall: SimulatedWall | null = null;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.context().grantPermissions(['geolocation'], { origin: baseUrl });
    await page.context().setGeolocation({ latitude: 30.2672, longitude: -97.7431 });
    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Set up Flightdeck' })).toBeVisible();
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();

    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    const canvas = page.getByLabel('Live FlightWall LED preview');
    await expect(canvas).toHaveAttribute('data-connection', 'live');

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const win = globalThis as unknown as BrowserGlobal;
          const el = win.document.querySelector(
            'canvas[aria-label="Live FlightWall LED preview"]',
          ) as CanvasLike | null;
          if (!el) return 0;
          const ctx = el.getContext('2d');
          if (!ctx) return 0;
          const pixels = ctx.getImageData(0, 0, el.width, el.height).data;
          let lit = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const r = pixels[i] ?? 0;
            const g = pixels[i + 1] ?? 0;
            const b = pixels[i + 2] ?? 0;
            if (r > 60 || g > 60 || b > 60) lit += 1;
          }
          return lit;
        }),
      )
      .toBeGreaterThan(50);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({ path: join(repoRoot, 'test-results', `e2e-${testInfo.project.name}-live.png`) });

    await nav.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await page.getByLabel('Latitude', { exact: true }).fill('30.2');
    await expect(page.getByText('Enter both latitude and longitude.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save place' })).toBeDisabled();
    await page.getByRole('button', { name: 'Use current location' }).click();
    await expect(page.getByLabel('Latitude', { exact: true })).toHaveValue('30.2672');
    await expect(page.getByLabel('Longitude', { exact: true })).toHaveValue('-97.7431');
    await page.getByRole('button', { name: 'Save place' }).click();
    await expect(page.getByText('Place settings saved.')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await nav.getByRole('button', { name: 'Plugins' }).click();
    await expect(page.getByRole('heading', { name: 'Plugins' })).toBeVisible();
    await page.getByRole('button', { name: /Presence/i }).click();
    await expect(page.getByRole('heading', { name: 'Presence' })).toBeVisible();

    await page.getByText('Google Home setup', { exact: true }).click();
    await expect(page.getByText('Enable Presence and Track household occupancy, then save.')).toBeVisible();
    await page.getByRole('switch', { name: 'Enable Presence' }).click();
    await page.getByRole('switch', { name: 'Track household occupancy' }).click();
    await page.getByRole('button', { name: 'Add Person' }).click();
    const personCard = page.locator('.schema-list-item').first();
    await personCard.getByLabel('Key').fill('alex');
    await personCard.getByLabel('Name').fill('Alex');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved Presence.')).toBeVisible();
    await expect(page.locator('.plugin-head .badge')).toHaveText('Running');

    const bridgeAddress = page.getByLabel('Flightdeck address reachable by Home Assistant');
    await expect(bridgeAddress).toHaveValue('');
    await bridgeAddress.fill(baseUrl);
    await expect(
      page.getByText('Use this address only if Home Assistant shares Flightdeck’s network host.'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Generate Google Home setup' }).click();
    const packageYaml = page.getByLabel('Home Assistant package', { exact: true });
    await expect(packageYaml).toContainText(`${baseUrl}/hooks/presence/update-household`);
    const secretYaml = await page.getByLabel('Home Assistant secret', { exact: true }).innerText();
    const bridgeSecret = /"Bearer ([^"]+)"/.exec(secretYaml)?.[1];
    expect(bridgeSecret).toBeTruthy();
    await expect(packageYaml).toContainText('authorization: !secret flightdeck_presence_authorization');
    await expect(packageYaml).toContainText('minutes: "/5"');
    await bridgeAddress.fill('http://-deck.local:8771');
    await expect(packageYaml).toHaveCount(0);
    await bridgeAddress.fill('https://deck.example.com');
    await expect(page.getByText('If Flightdeck rejects this hostname, add it with')).toBeVisible();
    await bridgeAddress.fill('http://192.168.1.50:8771');
    await expect(packageYaml).toContainText('http://192.168.1.50:8771/hooks/presence/update-household');
    await expect(page.getByLabel('Home Assistant secret', { exact: true })).toHaveText(secretYaml);
    await bridgeAddress.fill(baseUrl);
    const bridgeHeaders = { Authorization: `Bearer ${bridgeSecret}`, 'Content-Type': 'application/json' };
    const wrongScope = await fetch(`${baseUrl}/hooks/presence/update`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ person: 'alex', state: 'away' }),
    });
    expect(wrongScope.status).toBe(403);
    const householdUrl = `${baseUrl}/hooks/presence/update-household`;
    for (const state of ['home', 'away']) {
      const update = await fetch(householdUrl, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({ state }),
      });
      expect(update.status).toBe(200);
      expect(await update.json()).toEqual({ ok: true, result: { status: state } });
    }

    await assertNoHorizontalOverflow(page);
    await page.getByText('Google Home setup', { exact: true }).click();
    await page.screenshot({
      path: join(repoRoot, 'test-results', `e2e-${testInfo.project.name}-plugins.png`),
    });

    await page.getByRole('button', { name: 'Create hook token' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    const pinnedField = page.getByLabel('Pinned JSON input (always overrides caller body)');
    await expect(pinnedField).toHaveValue(/"person":\s*"alex"/);
    const prefilled = JSON.parse(await pinnedField.inputValue()) as Record<string, unknown>;
    expect(prefilled).toEqual({ person: 'alex' });
    await page.getByLabel('Token name').fill('Alex Phone');
    await page.getByRole('button', { name: 'Create token' }).click();

    const secretEl = page.getByTestId('revealed-token-secret');
    await expect(secretEl).toBeVisible();
    const hookSecret = (await secretEl.innerText()).trim();
    expect(hookSecret.length).toBeGreaterThan(10);

    const invalidHookResponse = await fetch(`${baseUrl}/hooks/presence/update`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hookSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state: 'auto' }),
    });
    expect(invalidHookResponse.status).toBe(400);

    const hookResponse = await fetch(`${baseUrl}/hooks/presence/update`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hookSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ person: 'spoofed', latitude: 30.2672, longitude: -97.7431 }),
    });
    expect(hookResponse.status).toBe(200);
    const hookBody = (await hookResponse.json()) as {
      readonly ok: boolean;
      readonly result: { readonly person: string; readonly status: string; readonly changed: boolean };
    };
    expect(hookBody).toEqual({
      ok: true,
      result: { person: 'alex', status: 'home', changed: true },
    });

    const db = new DatabaseSync(join(server.dataDir, 'flightdeck.db'), { readOnly: true });
    try {
      const rows = db.prepare("SELECT key, value FROM saved WHERE plugin = 'presence'").all() as Array<{
        key: string;
        value: string;
      }>;
      expect(rows.length).toBeGreaterThan(0);
      const blob = JSON.stringify(rows);
      expect(blob).not.toContain('30.2672');
      expect(blob).not.toContain('-97.7431');
      expect(blob).not.toContain('latitude');
      expect(blob).not.toContain('longitude');
    } finally {
      db.close();
    }

    const settingsRaw = readFileSync(join(server.dataDir, 'settings.json'), 'utf8');
    const settingsParsed = JSON.parse(settingsRaw) as { plugins?: { presence?: unknown } };
    const presenceConfigBlob = JSON.stringify(settingsParsed.plugins?.presence ?? {});
    expect(presenceConfigBlob).not.toContain('30.2672');
    expect(presenceConfigBlob).not.toContain('-97.7431');

    await nav.getByRole('button', { name: 'Live' }).click();
    await expect(page.locator('[data-signal-key="presence/household-home"]')).toContainText('No');
    await expect(page.locator('[data-signal-key="presence/anyone-home"]')).toContainText('Yes');
    await expect(page.locator('[data-signal-key="presence/home-count"]')).toContainText('1');

    wall = connectWall(server.wallPort, 'ab12cd');
    const wallHeaders = await wall.waitForHeaders();
    expect(wallHeaders['connection']).toBe('close');
    expect(wallHeaders['transfer-encoding']).toBeUndefined();
    await wall.waitForFrames(1);

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    const pendingRow = page.locator('[data-wall-id="ab12cd"]');
    await expect(pendingRow).toBeVisible();
    await expect(pendingRow.locator('.pairing-code')).toHaveText(/^\d{3} \d{3}$/);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: join(repoRoot, 'test-results', `e2e-${testInfo.project.name}-walls-pending.png`),
    });

    const framesBeforeApprove = wall.frameCount();
    await page.getByLabel('Wall name for ab12cd').fill('Office Wall');
    await pendingRow.getByRole('button', { name: 'Approve' }).click();

    const approvedRow = page.locator('[data-wall-id="ab12cd"]');
    await expect(approvedRow).toContainText('Office Wall');
    await expect(approvedRow).toContainText('Connected');
    await wall.waitForFrames(framesBeforeApprove + 1);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: join(repoRoot, 'test-results', `e2e-${testInfo.project.name}-walls-approved.png`),
    });

    const tile = await sharp({
      create: { width: 256, height: 256, channels: 3, background: '#e5dfd3' },
    })
      .png()
      .toBuffer();
    const tilePattern = 'https://tile.openstreetmap.org/**';
    await page.route(tilePattern, (route) => route.fulfill({ contentType: 'image/png', body: tile }));
    await approvedRow.getByRole('button', { name: 'Set location' }).click();
    await expect(approvedRow.getByRole('button', { name: 'Open shared place settings' })).toBeVisible();
    const tileRequest = page.waitForRequest(tilePattern);
    await approvedRow.getByRole('button', { name: 'Choose on map' }).click();
    expect((await tileRequest).headers()['referer']).toBe(`${baseUrl}/`);
    const map = approvedRow.getByRole('region', { name: 'Location map' });
    await expect(map).toBeVisible();
    await expect(map.getByRole('link', { name: 'OpenStreetMap' })).toHaveAttribute('target', '_blank');
    await assertNoHorizontalOverflow(page);

    await approvedRow.getByLabel('Latitude').fill('47.6062');
    await approvedRow.getByLabel('Longitude').fill('-122.3321');
    await approvedRow.getByRole('button', { name: 'Center on pin' }).click();
    await approvedRow.getByRole('button', { name: 'Use map center' }).click();
    const centerLatitude = await approvedRow.getByLabel('Latitude').inputValue();
    const centerLongitude = await approvedRow.getByLabel('Longitude').inputValue();
    expect(Number(centerLatitude)).toBeCloseTo(47.6062, 3);
    expect(Number(centerLongitude)).toBeCloseTo(-122.3321, 3);

    await approvedRow.getByLabel('Latitude').fill('35.6762');
    await approvedRow.getByLabel('Longitude').fill('139.6503');
    const position = { x: 120, y: 100 };
    if (isMobile) {
      await page.setViewportSize({ width: 412, height: 844 });
      await page.evaluate(() => {
        const { navigator } = globalThis as unknown as { navigator: { geolocation: object } };
        Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { value: () => undefined });
      });
      const locate = approvedRow.getByRole('button', { name: 'Use current location' });
      await locate.tap();
      await expect(locate).toBeDisabled();
      await map.scrollIntoViewIfNeeded();
      const before = await map.boundingBox();
      if (!before) throw new Error('Expected a visible location map.');
      const session = await page.context().newCDPSession(page);
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: before.x + position.x, y: before.y + position.y }],
      });
      await expect(locate).toBeEnabled();
      expect((await map.boundingBox())?.y).toBeCloseTo(before.y, 1);
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await session.detach();
    } else {
      await map.click({ position, delay: 100 });
    }
    await expect(approvedRow.getByLabel('Latitude')).not.toHaveValue('35.6762');
    const wallLatitude = await approvedRow.getByLabel('Latitude').inputValue();
    const wallLongitude = await approvedRow.getByLabel('Longitude').inputValue();
    expect(wallLatitude).not.toBe('');
    expect(wallLatitude).not.toBe(centerLatitude);
    expect(wallLongitude).not.toBe('');
    expect(Number(wallLatitude)).toBeCloseTo(47.6062, 1);
    expect(Number(wallLongitude)).toBeCloseTo(-122.3321, 1);
    await page.screenshot({
      path: join(repoRoot, 'test-results', `e2e-${testInfo.project.name}-wall-location.png`),
    });
    await approvedRow.getByRole('button', { name: 'Save location' }).click();
    await expect(approvedRow.getByRole('button', { name: 'Edit location' })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    await nav.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByLabel('Latitude', { exact: true })).toHaveValue('30.2672');
    await expect(page.getByLabel('Location source')).toHaveValue('auto');
    await expect(page.getByText('Office Wall supplies the show’s coordinates.')).toBeVisible();
    await page.getByLabel('Location source').selectOption('manual');
    await page.getByRole('button', { name: 'Save place' }).click();
    await expect(page.getByText('Place settings saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Manage wall locations' }).click();
    await approvedRow.getByRole('button', { name: 'Edit location' }).click();
    await expect(approvedRow.getByLabel('Latitude')).toHaveValue(wallLatitude);
    await expect(approvedRow.getByLabel('Longitude')).toHaveValue(wallLongitude);

    await page.route('**/assets/LocationMap-*.js', (route) =>
      route.fulfill({ contentType: 'text/javascript', body: 'throw new Error("Map bundle unavailable");' }),
    );
    await approvedRow.getByRole('button', { name: 'Choose on map' }).click();
    await expect(approvedRow.getByRole('status')).toHaveText(
      'The map could not load. Enter coordinates or reload to try the map again.',
    );
    await approvedRow.getByLabel('Latitude').fill('47.61');
    await approvedRow.getByLabel('Longitude').fill('-122.33');
    await approvedRow.getByRole('button', { name: 'Save location' }).click();
    await expect(approvedRow).toContainText('47.61000, -122.33000');

    await approvedRow.getByRole('button', { name: 'Edit location' }).click();
    await approvedRow.getByRole('button', { name: 'Clear coordinates' }).click();
    await approvedRow.getByRole('button', { name: 'Save location' }).click();
    await expect(approvedRow).toContainText('No location set');

    await approvedRow.getByRole('button', { name: 'Set location' }).click();
    await approvedRow.getByRole('button', { name: 'Open shared place settings' }).click();
    await expect(page.getByRole('heading', { name: 'Shared place' })).toBeVisible();
    await expect(page.getByLabel('Location source')).toHaveValue('manual');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    wall?.close();
    await server.close();
  }
});

test('secret replace/clear safety and revision conflict recovery', async ({ page }, testInfo) => {
  const server = await startFlightdeck();
  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Plugins' }).click();
    await page
      .locator('.plugin-item')
      .filter({ has: page.locator('.plugin-item-name', { hasText: /^GitHub$/ }) })
      .click();
    await expect(page.getByRole('heading', { name: 'GitHub', exact: true })).toBeVisible();

    await page.getByLabel('Access token', { exact: true }).fill('ghp_example_secret_123456');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved secret kept')).toBeVisible();
    expect(readFileSync(join(server.dataDir, 'secrets.json'), 'utf8')).toContain('ghp_example_secret_123456');

    await page.getByRole('button', { name: 'Replace' }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved secret kept')).toBeVisible();
    expect(readFileSync(join(server.dataDir, 'secrets.json'), 'utf8')).toContain('ghp_example_secret_123456');

    await page.getByRole('button', { name: 'Replace' }).click();
    await page.getByLabel('Access token', { exact: true }).fill('ghp_replacement_secret_654321');
    let markGithubStarted: () => void = () => undefined;
    const githubStarted = new Promise<void>((resolve) => {
      markGithubStarted = resolve;
    });
    let releaseGithub: () => void = () => undefined;
    const githubGate = new Promise<void>((resolve) => {
      releaseGithub = resolve;
    });
    let githubFulfilled: () => void = () => undefined;
    const githubDone = new Promise<void>((resolve) => {
      githubFulfilled = resolve;
    });
    const githubRoute = '**/api/plugins/github';
    await page.route(githubRoute, async (route) => {
      const response = await route.fetch();
      markGithubStarted();
      await githubGate;
      await route.fulfill({ response });
      githubFulfilled();
    });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await githubStarted;
    await page.getByRole('button', { name: 'Keep saved' }).click();
    releaseGithub();
    await githubDone;
    await page.unroute(githubRoute);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reload latest' })).toBeVisible();
    expect(readFileSync(join(server.dataDir, 'secrets.json'), 'utf8')).toContain(
      'ghp_replacement_secret_654321',
    );
    await page.getByRole('button', { name: 'Reload latest' }).click();
    await expect(page.getByText('Saved secret kept')).toBeVisible();

    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByLabel('Access token', { exact: true })).toBeVisible();
    const secretsAfterClear = readFileSync(join(server.dataDir, 'secrets.json'), 'utf8');
    expect(secretsAfterClear).not.toContain('ghp_example_secret_123456');
    expect(secretsAfterClear).not.toContain('ghp_replacement_secret_654321');

    const backToPlugins = page.getByRole('button', { name: 'All plugins' });
    const delayedWeatherSave = async (optionValue?: string) => {
      if (await backToPlugins.isVisible()) await backToPlugins.click();
      await page.locator('.plugin-item', { hasText: /^Weather/ }).click();
      await expect(page.getByRole('heading', { name: 'Weather' })).toBeVisible();
      if (optionValue !== undefined) {
        await page.getByLabel('Interrupt the wall for').selectOption(optionValue);
      }
      let markWeatherStarted: () => void = () => undefined;
      const weatherStarted = new Promise<void>((resolve) => {
        markWeatherStarted = resolve;
      });
      let releaseWeather: () => void = () => undefined;
      const weatherGate = new Promise<void>((resolve) => {
        releaseWeather = resolve;
      });
      let weatherFulfilled: () => void = () => undefined;
      const weatherDone = new Promise<void>((resolve) => {
        weatherFulfilled = resolve;
      });
      const weatherRoute = '**/api/plugins/weather';
      await page.route(weatherRoute, async (route) => {
        const response = await route.fetch();
        markWeatherStarted();
        await weatherGate;
        await route.fulfill({ response });
        weatherFulfilled();
      });
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await weatherStarted;
      if (await backToPlugins.isVisible()) await backToPlugins.click();
      await page.locator('.plugin-item', { hasText: /^Clock/ }).click();
      await expect(page.getByRole('heading', { name: 'Clock' })).toBeVisible();
      releaseWeather();
      await weatherDone;
      await page.unroute(weatherRoute);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByText('Saved Clock.')).toBeVisible();
    };

    if (await backToPlugins.isVisible()) await backToPlugins.click();
    await page.locator('.plugin-item', { hasText: /^Weather/ }).click();
    await expect(page.getByRole('heading', { name: 'Weather' })).toBeVisible();
    await page.getByLabel('Interrupt the wall for').selectOption('danger');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved Weather.')).toBeVisible();

    await delayedWeatherSave();
    const afterNoop = JSON.parse(readFileSync(join(server.dataDir, 'settings.json'), 'utf8')) as {
      plugins: Record<string, { on: boolean; config: Record<string, unknown> }>;
    };
    expect(afterNoop.plugins['clock']?.on).toBe(true);
    expect(afterNoop.plugins['clock']?.config ?? {}).not.toHaveProperty('interrupt');
    expect(afterNoop.plugins['clock']?.config ?? {}).not.toHaveProperty('advisories');
    expect(afterNoop.plugins['weather']?.on).toBe(false);
    expect(afterNoop.plugins['weather']?.config['interrupt']).toBe('danger');

    await delayedWeatherSave('never');
    const savedSettings = JSON.parse(readFileSync(join(server.dataDir, 'settings.json'), 'utf8')) as {
      plugins: Record<string, { on: boolean; config: Record<string, unknown> }>;
    };
    expect(savedSettings.plugins['clock']?.on).toBe(true);
    expect(savedSettings.plugins['clock']?.config ?? {}).not.toHaveProperty('interrupt');
    expect(savedSettings.plugins['clock']?.config ?? {}).not.toHaveProperty('advisories');
    expect(savedSettings.plugins['weather']?.on).toBe(false);
    expect(savedSettings.plugins['weather']?.config['interrupt']).toBe('never');

    if (await backToPlugins.isVisible()) await backToPlugins.click();
    await page.locator('.plugin-item', { hasText: /^Weather/ }).click();
    await expect(page.getByRole('heading', { name: 'Weather' })).toBeVisible();
    await page.getByLabel('Interrupt the wall for').selectOption('warnings');
    let markRoundTripStarted: () => void = () => undefined;
    const roundTripStarted = new Promise<void>((resolve) => {
      markRoundTripStarted = resolve;
    });
    let releaseRoundTrip: () => void = () => undefined;
    const roundTripGate = new Promise<void>((resolve) => {
      releaseRoundTrip = resolve;
    });
    let roundTripFulfilled: () => void = () => undefined;
    const roundTripDone = new Promise<void>((resolve) => {
      roundTripFulfilled = resolve;
    });
    let releaseSettings: () => void = () => undefined;
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    const settingsPending: Promise<void>[] = [];
    const weatherRoundTripRoute = '**/api/plugins/weather';
    const settingsRoute = '**/api/settings';
    await page.route(weatherRoundTripRoute, async (route) => {
      const response = await route.fetch();
      markRoundTripStarted();
      await roundTripGate;
      await route.fulfill({ response });
      roundTripFulfilled();
    });
    await page.route(settingsRoute, async (route) => {
      const done = (async () => {
        const response = await route.fetch();
        await settingsGate;
        await route.fulfill({ response });
      })();
      settingsPending.push(done);
      await done;
    });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await roundTripStarted;
    if (await backToPlugins.isVisible()) await backToPlugins.click();
    await page.locator('.plugin-item', { hasText: /^Clock/ }).click();
    await expect(page.getByRole('heading', { name: 'Clock' })).toBeVisible();
    if (await backToPlugins.isVisible()) await backToPlugins.click();
    await page.locator('.plugin-item', { hasText: /^Weather/ }).click();
    await expect(page.getByRole('heading', { name: 'Weather' })).toBeVisible();
    await page.getByRole('switch', { name: 'Enable Weather' }).click();
    releaseRoundTrip();
    releaseSettings();
    await roundTripDone;
    await Promise.all(settingsPending);
    await page.unroute(weatherRoundTripRoute);
    await page.unroute(settingsRoute);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Reload latest' })).toBeVisible();
    const afterRoundTrip = JSON.parse(readFileSync(join(server.dataDir, 'settings.json'), 'utf8')) as {
      plugins: Record<string, { on: boolean; config: Record<string, unknown> }>;
    };
    expect(afterRoundTrip.plugins['weather']?.config['interrupt']).toBe('warnings');
    expect(afterRoundTrip.plugins['weather']?.on).toBe(false);
    await page.getByRole('button', { name: 'Reload latest' }).click();
    await expect(page.getByRole('button', { name: 'Reload latest' })).toBeHidden();

    if (await backToPlugins.isVisible()) await backToPlugins.click();
    await page.locator('.plugin-item', { hasText: /^Clock/ }).click();
    await expect(page.getByRole('heading', { name: 'Clock' })).toBeVisible();
    await expect(page.locator('.plugin-head .badge')).toHaveText('Running');
    await expect(page.getByRole('switch', { name: 'Enable Clock' })).toHaveAttribute('aria-checked', 'true');
    const page2 = await page.context().newPage();
    try {
      const nav2 = page2.locator(
        isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
      );
      await page2.goto(baseUrl);
      await expect(page2.getByRole('heading', { name: 'Live console' })).toBeVisible();
      await nav2.getByRole('button', { name: 'Plugins' }).click();
      await page2.locator('.plugin-item', { hasText: /^Clock/ }).click();
      await expect(page2.getByRole('heading', { name: 'Clock' })).toBeVisible();
      await page2.getByRole('switch', { name: 'Enable Clock' }).click();
      await page2.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page2.getByText('Saved Clock.')).toBeVisible();

      await expect(page.locator('.plugin-head .badge')).toHaveText('Off');
      await expect(page.getByRole('switch', { name: 'Enable Clock' })).toHaveAttribute(
        'aria-checked',
        'false',
      );
      if (!isMobile) {
        await expect(page.locator('.plugin-item', { hasText: /^Clock/ }).locator('.badge')).toHaveText('Off');
      }

      await page2.getByRole('switch', { name: 'Enable Clock' }).click();
      await page2.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page2.getByText('Saved Clock.')).toBeVisible();

      await expect(page.locator('.plugin-head .badge')).toHaveText('Running');
      await expect(page.getByRole('switch', { name: 'Enable Clock' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      if (!isMobile) {
        await expect(page.locator('.plugin-item', { hasText: /^Clock/ }).locator('.badge')).toHaveText(
          'Running',
        );
      }
    } finally {
      await page2.close();
    }

    await nav.getByRole('button', { name: 'Playlist' }).click();
    await expect(page.getByRole('heading', { name: 'Playlist' })).toBeVisible();
    await page.getByRole('button', { name: 'Add screen' }).click();
    await expect(page.getByText('Unsaved changes')).toBeVisible();

    await page.evaluate(async () => {
      const current = (await (await fetch('/api/settings')).json()) as { revision: string };
      const res = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: current.revision, playlist: [] }),
      });
      if (!res.ok) throw new Error(`Concurrent update failed: ${res.status}`);
    });

    await page.getByRole('button', { name: 'Save playlist' }).click();
    await expect(page.getByRole('button', { name: 'Reload latest' })).toBeVisible();
    await page.getByRole('button', { name: 'Reload latest' }).click();
    await expect(
      page.getByText('Your playlist is empty. Add a screen above to start rotating.'),
    ).toBeVisible();
  } finally {
    await server.close();
  }
});

test('pair by number flow: waiting count, wrong number, pairing, signing, and pairing again', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await expect(page.getByRole('heading', { name: 'Set up Flightdeck' })).toBeVisible();
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
    await assertNoHorizontalOverflow(page);

    const first = await openWaiting();
    const spacedFirst = `${first.number.slice(0, 3)} ${first.number.slice(3)}`;
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await expect(page.locator(`[data-wall-id="${wallId}"]`)).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(first.number);
    await expect(page.locator('body')).not.toContainText(spacedFirst);
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);

    const settlingWall = new SimWall(server.wallPort, 'fe98dc', '0.6.0');
    settlingWall.host = wallHost;
    walls.push(settlingWall);
    const settlingFeed = await settlingWall.open('state,card');
    await settlingFeed.until(() => settlingFeed.of('F').length >= 1);
    await expect(page.getByText('2 walls waiting to pair.')).toBeVisible();
    await expect(page.getByText('1 wall is waiting for a number and will get one soon.')).toBeVisible();
    await expect(page.locator('[data-wall-id="fe98dc"]')).toHaveCount(0);
    settlingWall.drop();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await assertNoHorizontalOverflow(page);

    const wrongNumber = first.number === '000000' ? '111111' : '000000';
    await page.getByLabel('Pairing number').fill(wrongNumber);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(
      page.getByText('No waiting wall shows that number. Check the panel and try again.'),
    ).toBeVisible();
    expect(first.feed.of('K')).toEqual([]);

    await page.getByLabel('Pairing number').fill(spacedFirst);
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText('Office Wall');
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/paired/i);
    await assertNoHorizontalOverflow(page);

    await first.feed.until(() => first.feed.ended);
    expect(first.feed.of('K')).toHaveLength(1);

    const retry = await openWaiting();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await page.getByLabel('Pairing number').fill(retry.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/paired/i);
    expect(retry.feed.of('K')).toEqual([]);

    await page.getByRole('button', { name: 'Pair again' }).click();
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.locator('body')).not.toContainText(/paired/i);

    await retry.feed.until(() => retry.feed.ended);
    retry.wall.key = retry.feed.of('K')[0];
    expect(retry.wall.key).toBeDefined();
    const firstSigned = await retry.wall.open(caps);
    await firstSigned.until(() => firstSigned.heard.length >= 3);

    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveCount(0);
    await assertNoHorizontalOverflow(page);

    const second = await openWaiting();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Renamed Attempt');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    expect(second.feed.of('K')).toEqual([]);
    await assertNoHorizontalOverflow(page);

    await page.getByRole('button', { name: 'Pair again' }).click();
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(row).toContainText('Office Wall');

    await second.feed.until(() => second.feed.ended);
    second.wall.key = second.feed.of('K')[0];
    expect(second.wall.key).toBeDefined();
    const secondSigned = await second.wall.open(caps);
    await secondSigned.until(() => secondSigned.heard.length >= 3);

    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');
    await assertNoHorizontalOverflow(page);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: delayed pairing response does not overwrite signed wall state', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'cd34ef';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];

  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const waitingFeed = await wall.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(waitingFeed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    let markPairFetched: () => void = () => undefined;
    const pairFetched = new Promise<void>((resolve) => {
      markPairFetched = resolve;
    });
    let releasePair: () => void = () => undefined;
    const pairGate = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    let markPairDone: () => void = () => undefined;
    const pairDone = new Promise<void>((resolve) => {
      markPairDone = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      markPairFetched();
      await pairGate;
      await route.fulfill({ response });
      markPairDone();
    });

    await page.getByLabel('Pairing number').fill(number);
    await page.getByLabel('Wall name').fill('Hall Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await pairFetched;

    await waitingFeed.until(() => waitingFeed.ended);
    wall.key = waitingFeed.of('K')[0];
    expect(wall.key).toBeDefined();
    const signedFeed = await wall.open(caps);
    await signedFeed.until(() => signedFeed.heard.length >= 3);

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');
    await expect(page.getByRole('button', { name: 'Pairing…' })).toBeDisabled();

    releasePair();
    await pairDone;
    await page.unroute(pairRoute);

    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    await expect(page.getByLabel('Pairing number')).toBeEnabled();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveCount(0);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: wraps a 60-character unbroken wall name inside the confirmation', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ef56ab';
  const caps = 'state,btn,hmac';
  const longName = 'W'.repeat(60);
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    const first = await openWaiting();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill(longName);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.locator(`[data-wall-id="${wallId}"]`)).toBeVisible();
    await first.feed.until(() => first.feed.ended);

    const second = await openWaiting();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Replacement');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const confirm = page.getByRole('status');
    const nameEl = confirm.locator('strong');
    await expect(nameEl).toHaveText(longName);

    const viewport = page.viewportSize();
    const nameBox = await nameEl.boundingBox();
    const confirmBox = await confirm.boundingBox();
    if (!viewport || !nameBox || !confirmBox) {
      throw new Error('Expected viewport and confirmation bounding boxes.');
    }
    expect(nameBox.x).toBeGreaterThanOrEqual(0);
    expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(viewport.width);
    expect(confirmBox.x).toBeGreaterThanOrEqual(0);
    expect(confirmBox.x + confirmBox.width).toBeLessThanOrEqual(viewport.width);
    await assertNoHorizontalOverflow(page);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: keeps paired entry without live socket when refresh finishes while pairing is held', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];
  let getWallsRequests = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/walls') && req.method() === 'GET') {
      getWallsRequests += 1;
    }
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const waitingFeed = await wall.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(waitingFeed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    const requestsBeforePair = getWallsRequests;
    expect(requestsBeforePair).toBe(2);

    let markPairReached: () => void = () => undefined;
    const pairReached = new Promise<void>((resolve) => {
      markPairReached = resolve;
    });
    let releasePair: () => void = () => undefined;
    const pairGate = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    let markPairDone: () => void = () => undefined;
    const pairDone = new Promise<void>((resolve) => {
      markPairDone = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      markPairReached();
      await pairGate;
      const response = await route.fetch();
      await route.fulfill({ response });
      markPairDone();
    });

    await page.getByLabel('Pairing number').fill(number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await pairReached;

    const refreshDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    const refreshRes = await refreshDone;
    expect(refreshRes.status()).toBe(200);
    await refreshRes.finished();
    expect(getWallsRequests).toBe(requestsBeforePair + 1);

    releasePair();
    await pairDone;
    await page.unroute(pairRoute);

    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText('Office Wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    expect(getWallsRequests).toBe(requestsBeforePair + 1);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('wall approval without live socket: keeps approved state when refresh finishes while approve is held', async ({
  page,
}, testInfo) => {
  const server = await startFlightdeck();
  let wall: SimulatedWall | null = null;
  const pageErrors: string[] = [];
  let getWallsRequests = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/walls') && req.method() === 'GET') {
      getWallsRequests += 1;
    }
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    wall = connectWall(server.wallPort, 'ab12cd');
    await wall.waitForFrames(1);

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    const row = page.locator('[data-wall-id="ab12cd"]');
    await expect(row.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Dismiss' })).toBeVisible();
    const requestsBeforeApprove = getWallsRequests;
    expect(requestsBeforeApprove).toBe(2);

    let markApproveReached: () => void = () => undefined;
    const approveReached = new Promise<void>((resolve) => {
      markApproveReached = resolve;
    });
    let releaseApprove: () => void = () => undefined;
    const approveGate = new Promise<void>((resolve) => {
      releaseApprove = resolve;
    });
    let markApproveDone: () => void = () => undefined;
    const approveDone = new Promise<void>((resolve) => {
      markApproveDone = resolve;
    });
    const approveRoute = '**/api/walls/ab12cd/approve';
    await page.route(approveRoute, async (route) => {
      markApproveReached();
      await approveGate;
      const response = await route.fetch();
      await route.fulfill({ response });
      markApproveDone();
    });

    await page.getByLabel('Wall name for ab12cd').fill('Office Wall');
    await row.getByRole('button', { name: 'Approve' }).click();
    await approveReached;

    const refreshDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    const refreshRes = await refreshDone;
    expect(refreshRes.status()).toBe(200);
    await refreshRes.finished();
    expect(getWallsRequests).toBe(requestsBeforeApprove + 1);

    releaseApprove();
    await approveDone;
    await page.unroute(approveRoute);

    await expect(row).toContainText('Office Wall');
    await expect(row).toContainText('Connected');
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    expect(getWallsRequests).toBe(requestsBeforeApprove + 1);
    expect(pageErrors).toEqual([]);
  } finally {
    wall?.close();
    await server.close();
  }
});

test('wall approval without live socket: keeps both walls approved when first approve is held until second finishes', async ({
  page,
}, testInfo) => {
  const server = await startFlightdeck();
  let firstWall: SimulatedWall | null = null;
  let secondWall: SimulatedWall | null = null;
  let heldWallA: SimulatedWall | null = null;
  let lostWallB: SimulatedWall | null = null;
  const pageErrors: string[] = [];
  let getWallsRequests = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/walls') && req.method() === 'GET') {
      getWallsRequests += 1;
    }
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    firstWall = connectWall(server.wallPort, 'aa11bb');
    secondWall = connectWall(server.wallPort, 'cc22dd');
    await firstWall.waitForFrames(1);
    await secondWall.waitForFrames(1);

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    const firstRow = page.locator('[data-wall-id="aa11bb"]');
    const secondRow = page.locator('[data-wall-id="cc22dd"]');
    await expect(firstRow.getByRole('button', { name: 'Approve' })).toBeVisible();
    await expect(secondRow.getByRole('button', { name: 'Approve' })).toBeVisible();
    const requestsBeforeApprovals = getWallsRequests;
    expect(requestsBeforeApprovals).toBe(2);

    let markFirstFetched: () => void = () => undefined;
    const firstFetched = new Promise<void>((resolve) => {
      markFirstFetched = resolve;
    });
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstDone: () => void = () => undefined;
    const firstDone = new Promise<void>((resolve) => {
      markFirstDone = resolve;
    });
    const firstApproveRoute = '**/api/walls/aa11bb/approve';
    await page.route(firstApproveRoute, async (route) => {
      const response = await route.fetch();
      markFirstFetched();
      await firstGate;
      await route.fulfill({ response });
      markFirstDone();
    });

    await page.getByLabel('Wall name for aa11bb').fill('First Wall');
    await firstRow.getByRole('button', { name: 'Approve' }).click();
    await firstFetched;

    await page.getByLabel('Wall name for cc22dd').fill('Second Wall');
    await secondRow.getByRole('button', { name: 'Approve' }).click();
    await expect(secondRow).toContainText('Second Wall');
    await expect(secondRow).toContainText('Connected');

    releaseFirst();
    await firstDone;
    await page.unroute(firstApproveRoute);

    await expect(firstRow).toContainText('First Wall');
    await expect(firstRow).toContainText('Connected');
    await expect(secondRow).toContainText('Second Wall');
    await expect(secondRow).toContainText('Connected');
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Dismiss', exact: true })).toHaveCount(0);
    expect(getWallsRequests).toBe(requestsBeforeApprovals);

    heldWallA = connectWall(server.wallPort, 'dd33ee');
    lostWallB = connectWall(server.wallPort, 'ff44aa');
    await heldWallA.waitForFrames(1);
    await lostWallB.waitForFrames(1);

    await page.getByRole('button', { name: 'Refresh' }).click();
    const rowA = page.locator('[data-wall-id="dd33ee"]');
    const rowB = page.locator('[data-wall-id="ff44aa"]');
    await expect(rowA.getByRole('button', { name: 'Approve' })).toBeEnabled();
    await expect(rowB.getByRole('button', { name: 'Approve' })).toBeEnabled();

    let markAReached: () => void = () => undefined;
    const reachedA = new Promise<void>((resolve) => {
      markAReached = resolve;
    });
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markADone: () => void = () => undefined;
    const doneA = new Promise<void>((resolve) => {
      markADone = resolve;
    });
    const approveARoute = '**/api/walls/dd33ee/approve';
    await page.route(approveARoute, async (route) => {
      markAReached();
      await gateA;
      const response = await route.fetch();
      await route.fulfill({ response });
      markADone();
    });

    await page.getByLabel('Wall name for dd33ee').fill('Wall A');
    await rowA.getByRole('button', { name: 'Approve' }).click();
    await reachedA;
    await expect(page.getByLabel('Wall name for dd33ee')).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    await expect(rowB.getByRole('button', { name: 'Approve' })).toBeEnabled();

    await nav.getByRole('button', { name: 'Live' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    const returnWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await returnWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByLabel('Wall name for dd33ee')).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    await expect(rowB.getByRole('button', { name: 'Approve' })).toBeEnabled();

    let statusB = 0;
    let markBLost: () => void = () => undefined;
    const lostB = new Promise<void>((resolve) => {
      markBLost = resolve;
    });
    const approveBRoute = '**/api/walls/ff44aa/approve';
    await page.route(approveBRoute, async (route) => {
      const response = await route.fetch();
      statusB = response.status();
      await route.abort('connectionreset');
      markBLost();
    });

    let markBRecovery: () => void = () => undefined;
    const recoveryB = new Promise<void>((resolve) => {
      markBRecovery = resolve;
    });
    const listRoute = '**/api/walls';
    await page.route(listRoute, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Recovery failed.' }),
        });
        markBRecovery();
        return;
      }
      await route.continue();
    });

    await page.getByLabel('Wall name for ff44aa').fill('Wall B');
    await rowB.getByRole('button', { name: 'Approve' }).click();
    await lostB;
    expect(statusB).toBe(200);
    await recoveryB;
    await expect(page.locator('[data-walls-unsure]')).toBeVisible();

    await page.unroute(listRoute);
    await page.unroute(approveBRoute);
    await page.getByRole('button', { name: 'Refresh' }).click();

    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await expect(rowB).toContainText('Wall B');
    await expect(rowB).toContainText('Connected');
    await expect(rowB.getByRole('button', { name: 'Rename' })).toBeEnabled();
    await expect(rowB.getByRole('button', { name: 'Remove' })).toBeEnabled();
    await expect(rowB.getByRole('button', { name: 'Set location' })).toBeEnabled();

    await expect(page.getByLabel('Wall name for dd33ee')).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await expect(rowA.getByRole('button', { name: 'Dismiss' })).toBeDisabled();

    releaseA();
    await doneA;
    await page.unroute(approveARoute);

    await expect(rowA).toContainText('Wall A');
    await expect(rowA).toContainText('Connected');
    await expect(page.getByLabel('Rename Wall A')).toBeEnabled();
    await expect(rowA.getByRole('button', { name: 'Rename' })).toBeEnabled();
    await expect(rowA.getByRole('button', { name: 'Remove' })).toBeEnabled();
    await expect(rowA.getByRole('button', { name: 'Set location' })).toBeEnabled();
    expect(pageErrors).toEqual([]);
  } finally {
    firstWall?.close();
    secondWall?.close();
    heldWallA?.close();
    lostWallB?.close();
    await server.close();
  }
});

test('pair by number: clears waiting wall count after pairing without live socket', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];
  let getWallsRequests = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/walls') && req.method() === 'GET') {
      getWallsRequests += 1;
    }
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const waitingFeed = await wall.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(waitingFeed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    const requestsBeforePair = getWallsRequests;
    expect(requestsBeforePair).toBe(2);

    await page.getByLabel('Pairing number').fill(number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row).toBeVisible();
    await expect(row).toContainText('Office Wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toHaveCount(0);
    await expect(nav.locator('.nav-badge')).toHaveCount(0);
    expect(getWallsRequests).toBe(requestsBeforePair);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: refuses a 257-character pasted input instead of truncating it to a valid number', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];
  let pairRequests = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (req.url().endsWith('/api/walls/pair')) pairRequests += 1;
  });

  try {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const waitingFeed = await wall.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(waitingFeed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    const tooLong = `${' '.repeat(250)}${number}7`;
    expect(tooLong).toHaveLength(257);

    const numberField = page.getByLabel('Pairing number');
    await numberField.focus();
    await page.keyboard.insertText(tooLong);
    await expect(numberField).toHaveValue(tooLong);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    await expect(page.getByRole('alert')).toHaveText('Enter the six-digit number shown on the wall.');
    expect(pairRequests).toBe(0);

    const tooLongInUnits = `${' '.repeat(250)}${number}\u{1D7D5}`;
    expect(tooLongInUnits).toHaveLength(258);
    expect(Array.from(tooLongInUnits)).toHaveLength(257);
    await numberField.fill('');
    await numberField.focus();
    await page.keyboard.insertText(tooLongInUnits);
    await expect(numberField).toHaveValue(tooLongInUnits);
    await page.getByRole('button', { name: 'Pair wall' }).click();

    await expect(page.getByRole('alert')).toHaveText('Enter the six-digit number shown on the wall.');
    expect(pairRequests).toBe(0);
    expect(waitingFeed.of('K')).toEqual([]);
    await expect(page.locator(`[data-wall-id="${wallId}"]`)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: confirmed re-pair replaces signed wall state after refresh when later refreshes fail without live socket', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const first = await openWaiting();

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const second = await openWaiting();
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();

    const externalRename = await page.context().request.patch(`${baseUrl}/api/walls/${wallId}`, {
      headers: { Origin: baseUrl },
      data: { name: 'Study Wall' },
    });
    expect(externalRename.status()).toBe(200);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Study Wall already has an entry. Pair it again?')).toBeVisible();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toHaveCount(0);

    const externalRenameBack = await page.context().request.patch(`${baseUrl}/api/walls/${wallId}`, {
      headers: { Origin: baseUrl },
      data: { name: 'Office Wall' },
    });
    expect(externalRenameBack.status()).toBe(200);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();

    second.wall.drop();
    await expect
      .poll(async () => {
        const res = await page.context().request.get(`${baseUrl}/api/walls`);
        return ((await res.json()) as { readonly waiting: { readonly numbered: number } }).waiting.numbered;
      })
      .toBe(0);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.getByText('already has an entry. Pair it again?')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Pair again' })).toHaveCount(0);

    const third = await openWaiting();
    await page.getByLabel('Pairing number').fill(third.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();

    let markRepairReached: () => void = () => undefined;
    const repairReached = new Promise<void>((resolve) => {
      markRepairReached = resolve;
    });
    let releaseRepair: () => void = () => undefined;
    const repairGate = new Promise<void>((resolve) => {
      releaseRepair = resolve;
    });
    let markRepairDone: () => void = () => undefined;
    const repairDone = new Promise<void>((resolve) => {
      markRepairDone = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      markRepairReached();
      await repairGate;
      const response = await route.fetch();
      await route.fulfill({ response });
      markRepairDone();
    });

    await page.getByRole('button', { name: 'Pair again' }).click();
    await repairReached;

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    await page.route('**/api/walls', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Could not refresh walls.' }),
        });
        return;
      }
      await route.continue();
    });

    releaseRepair();
    await repairDone;
    await page.unroute(pairRoute);

    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: a second pairing whose key was not saved for good shows Did not finish without a live socket and without a refresh', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const faultDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-fault-'));
  const faultFlag = join(faultDir, 'fail-the-next-key-sync');
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
    entry: keySyncFaultPath,
    env: { FLIGHTDECK_E2E_KEY_SYNC_FAULT: faultFlag },
  });
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const first = await openWaiting();

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const second = await openWaiting();
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');

    let listReads = 0;
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() === 'GET' && (pathname === '/api/walls' || pathname === '/api/state')) {
        listReads += 1;
      }
    });
    const isPairAnswer = (response: { url(): string; request(): { method(): string } }) =>
      new URL(response.url()).pathname === '/api/walls/pair' && response.request().method() === 'POST';

    writeFileSync(faultFlag, '');
    const failedAnswer = page.waitForResponse(isPairAnswer);
    await page.getByRole('button', { name: 'Pair again' }).click();
    const failed = await failedAnswer;
    expect(failed.status()).toBe(503);
    expect(existsSync(faultFlag)).toBe(false);

    await expect(row.locator('[data-wall-pairing="stalled"]')).toHaveText('Did not finish');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');
    await expect(page.getByRole('alert')).toContainText('The pairing could not be saved.');
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await signed.until(() => signed.ended);
    expect(second.feed.of('K')).toEqual([]);
    expect(second.feed.ended).toBe(false);
    expect(listReads).toBe(0);

    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    const sentAnswer = page.waitForResponse(isPairAnswer);
    await page.getByRole('button', { name: 'Pair again' }).click();
    expect((await sentAnswer).status()).toBe(200);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    await second.feed.until(() => second.feed.ended);
    expect(second.feed.of('K')).toHaveLength(1);
    expect(listReads).toBe(0);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
    rmSync(faultDir, { recursive: true, force: true });
  }
});

test('pair by number: a second pairing whose answer is lost shows no state of the wall until the list is read again', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const first = await openWaiting();

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    const isPairResponse = (res: { url(): string; request(): { method(): string } }) =>
      new URL(res.url()).pathname === '/api/walls/pair' && res.request().method() === 'POST';

    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    const firstPairAnswered = page.waitForResponse(isPairResponse);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const firstSentBody: unknown = await (await firstPairAnswered).json();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    const isWallsGetResponse = (res: { url(): string; request(): { method(): string } }) =>
      new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET';
    const initialPairedList = page.waitForResponse(isWallsGetResponse);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const olderPairedWallsBody = (await (await initialPairedList).json()) as Record<string, unknown>;
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'An answer with a broken list.',
          walls: [null, { id: wallId }],
          pairByNumber: true,
          waiting: { total: 0, numbered: 0 },
          wallsOrder: { start: Number.MAX_SAFE_INTEGER, n: 1 },
        }),
      });
    });
    await page.getByLabel('Pairing number').fill('000000');
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByRole('alert')).toContainText('An answer with a broken list.');
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await page.unroute(pairRoute);

    let lastConfirmBody: unknown = null;

    const losses: readonly {
      readonly name: string;
      readonly expectedError: string;
      readonly deliver: (route: Route, response: APIResponse) => Promise<void>;
    }[] = [
      {
        name: 'connection reset',
        expectedError: 'Could not pair wall.',
        deliver: async (route) => {
          await route.abort('connectionreset');
        },
      },
      {
        name: 'empty 200',
        expectedError: "The server's answer could not be read.",
        deliver: async (route) => {
          await route.fulfill({ status: 200, contentType: 'application/json', body: '' });
        },
      },
      {
        name: 'non-JSON 200',
        expectedError: "The server's answer could not be read.",
        deliver: async (route) => {
          await route.fulfill({ status: 200, contentType: 'text/plain', body: 'not json' });
        },
      },
      {
        name: '200 with null wall entry',
        expectedError: "The server's answer could not be read.",
        deliver: async (route, response) => {
          const realBody = (await response.json()) as { readonly walls: readonly unknown[] };
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...realBody,
              walls: realBody.walls.map((entry, idx) => (idx === 0 ? null : entry)),
            }),
          });
        },
      },
      {
        name: '200 with wall pairing changed to null',
        expectedError: "The server's answer could not be read.",
        deliver: async (route, response) => {
          const realBody = (await response.json()) as {
            readonly walls: readonly Record<string, unknown>[];
          };
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...realBody,
              walls: realBody.walls.map((entry) =>
                entry['id'] === wallId ? { ...entry, pairing: null } : entry,
              ),
            }),
          });
        },
      },
      {
        name: '200 with previous confirm answer',
        expectedError: "The server's answer could not be read.",
        deliver: async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(lastConfirmBody),
          });
        },
      },
      {
        name: '200 with first pairing old sent answer',
        expectedError: "The server's answer could not be read.",
        deliver: async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(firstSentBody),
          });
        },
      },
      {
        name: '200 with duplicate wall id from old signed entry',
        expectedError: "The server's answer could not be read.",
        deliver: async (route, response) => {
          const realBody = (await response.json()) as { readonly walls: readonly unknown[] };
          const oldSignedEntry = (
            (olderPairedWallsBody['walls'] as readonly Record<string, unknown>[]) ?? []
          ).find((entry) => entry['id'] === wallId);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...realBody,
              walls: [...realBody.walls, oldSignedEntry],
            }),
          });
        },
      },
      {
        name: '200 with pairByNumber changed to false',
        expectedError: "The server's answer could not be read.",
        deliver: async (route, response) => {
          const realBody = (await response.json()) as Record<string, unknown>;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...realBody,
              pairByNumber: false,
            }),
          });
        },
      },
      {
        name: '503 with sent body and wall pairing changed to null',
        expectedError: 'Request failed (503).',
        deliver: async (route, response) => {
          const realBody = (await response.json()) as {
            readonly walls: readonly Record<string, unknown>[];
          };
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              ...realBody,
              walls: realBody.walls.map((entry) =>
                entry['id'] === wallId ? { ...entry, pairing: null } : entry,
              ),
            }),
          });
        },
      },
    ];

    let currentSigned = signed;
    let previousKey = first.wall.key;
    const listRoute = '**/api/walls';

    for (let idx = 0; idx < losses.length; idx += 1) {
      const loss = losses[idx]!;
      const next = await openWaiting();
      await page.getByLabel('Pairing number').fill(next.number);
      await page.getByLabel('Wall name').fill('Office Wall');
      const confirmAnswered = page.waitForResponse(isPairResponse);
      await page.getByRole('button', { name: 'Pair wall' }).click();
      lastConfirmBody = await (await confirmAnswered).json();
      expect(lastConfirmBody, loss.name).toMatchObject({ state: 'confirm', id: wallId });
      await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
      await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
      await expect(nav.locator('.nav-badge')).toHaveText('1');

      let lostStatus = 0;
      let markLost: () => void = () => undefined;
      const lost = new Promise<void>((resolve) => {
        markLost = resolve;
      });
      await page.route(pairRoute, async (route) => {
        const response = await route.fetch();
        lostStatus = response.status();
        await loss.deliver(route, response);
        markLost();
      });

      const replayStaleRecovery = loss.name === 'connection reset';
      let listReads = 0;
      let markRecovery: () => void = () => undefined;
      const recoveryDone = new Promise<void>((resolve) => {
        markRecovery = resolve;
      });
      let markEqualRecovery: () => void = () => undefined;
      const equalRecoveryDone = new Promise<void>((resolve) => {
        markEqualRecovery = resolve;
      });
      await page.route(listRoute, async (route) => {
        if (route.request().method() === 'GET') {
          listReads += 1;
          if (replayStaleRecovery && listReads === 1) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(olderPairedWallsBody),
            });
            markRecovery();
            return;
          }
          if (replayStaleRecovery && listReads === 2) {
            const pageOrder = (lastConfirmBody as { readonly wallsOrder: unknown }).wallsOrder;
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ ...olderPairedWallsBody, wallsOrder: pageOrder }),
            });
            markEqualRecovery();
            return;
          }
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'The list could not be read again.' }),
          });
          markRecovery();
          return;
        }
        await route.continue();
      });

      await page.getByRole('button', { name: 'Pair again' }).click();
      await lost;
      expect(lostStatus, loss.name).toBe(200);
      await recoveryDone;

      await next.feed.until(() => next.feed.ended);
      const sentKeys = next.feed.of('K');
      expect(sentKeys, loss.name).toHaveLength(1);
      expect(sentKeys[0], loss.name).not.toEqual(previousKey);
      previousKey = sentKeys[0];
      await currentSigned.until(() => currentSigned.ended);

      const truth = await page.context().request.get(`${baseUrl}/api/walls`);
      expect(truth.status(), loss.name).toBe(200);
      expect(await truth.json(), loss.name).toMatchObject({
        walls: [{ id: wallId, connected: false, pairing: 'waiting' }],
        waiting: { total: 0, numbered: 0 },
      });

      const assertUnsureWithoutAffirmativeState = async () => {
        await expect(page.locator('[data-walls-unsure]')).toBeVisible();
        await expect(row).toHaveCount(0);
        await expect(page.locator('[data-wall-pairing]')).toHaveCount(0);
        await expect(page.locator('.view-wrap')).not.toContainText('Paired');
        await expect(page.locator('.view-wrap')).not.toContainText('Connected');
        await expect(page.locator('.view-wrap')).not.toContainText('Signed');
        await expect(nav.locator('.nav-badge')).toHaveCount(0);
        await expect(page.locator('.nav-badge')).toHaveCount(0);
        await expect(page.getByText('1 wall waiting to pair.')).toHaveCount(0);
        await expect(page.getByLabel('Pairing number')).toHaveCount(0);
      };

      await assertUnsureWithoutAffirmativeState();
      await expect(page.getByRole('alert')).toContainText(loss.expectedError);
      await expect(page.getByText('The list could not be read again.')).toHaveCount(0);
      expect(listReads, loss.name).toBe(1);

      if (replayStaleRecovery) {
        await page.getByRole('button', { name: 'Refresh' }).click();
        await equalRecoveryDone;
        expect(listReads, loss.name).toBe(2);
        await assertUnsureWithoutAffirmativeState();
      }

      await page.unroute(listRoute);
      await page.unroute(pairRoute);
      await page.getByRole('button', { name: 'Refresh' }).click();
      await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
      await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
      await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
      await expect(row).not.toContainText('Paired');
      await expect(row).not.toContainText('Connected');

      if (idx + 1 < losses.length) {
        await page.getByRole('button', { name: 'Dismiss' }).click();
        await expect(page.getByRole('alert')).toHaveCount(0);
        next.wall.key = sentKeys[0];
        expect(next.wall.key).toBeDefined();
        currentSigned = await next.wall.open(caps);
        await currentSigned.until(() => currentSigned.heard.length >= 3);
        await page.getByRole('button', { name: 'Refresh' }).click();
        await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
        await expect(row).toContainText('Connected');
      }
    }

    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: a first pairing whose answer is lost shows no empty state until the list is read again', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const waitingFeed = await wall.open(caps);
    await waitingFeed.until(() => waitingFeed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(waitingFeed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    await expect(nav.locator('.nav-badge')).toHaveText('1');
    await expect(page.locator('.section-title', { hasText: 'Walls' })).toContainText('0');
    await expect(page.getByText(/No walls yet\./)).toBeVisible();

    let lostStatus = 0;
    let markLost: () => void = () => undefined;
    const lost = new Promise<void>((resolve) => {
      markLost = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      lostStatus = response.status();
      await route.abort('connectionreset');
      markLost();
    });

    let listReads = 0;
    let markRecovery: () => void = () => undefined;
    const recoveryDone = new Promise<void>((resolve) => {
      markRecovery = resolve;
    });
    const listRoute = '**/api/walls';
    await page.route(listRoute, async (route) => {
      if (route.request().method() === 'GET') {
        listReads += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'The list could not be read again.' }),
        });
        markRecovery();
        return;
      }
      await route.continue();
    });

    await page.getByLabel('Pairing number').fill(number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await lost;
    expect(lostStatus).toBe(200);
    await recoveryDone;

    await waitingFeed.until(() => waitingFeed.ended);
    expect(waitingFeed.of('K')).toHaveLength(1);

    const truth = await page.context().request.get(`${baseUrl}/api/walls`);
    expect(truth.status()).toBe(200);
    expect(await truth.json()).toMatchObject({
      walls: [{ id: wallId, name: 'Office Wall', approved: true, connected: false, pairing: 'waiting' }],
      waiting: { total: 0, numbered: 0 },
    });

    await expect(page.locator('[data-walls-unsure]')).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Could not pair wall.');
    await expect(page.locator('.section-title')).toHaveCount(0);
    await expect(page.getByText(/No walls yet/)).toHaveCount(0);
    await expect(page.getByLabel('Pairing number')).toHaveCount(0);
    await expect(nav.locator('.nav-badge')).toHaveCount(0);
    await expect(page.locator('.nav-badge')).toHaveCount(0);
    await expect(page.locator(`[data-wall-id="${wallId}"]`)).toHaveCount(0);
    expect(listReads).toBe(1);

    await page.unroute(listRoute);
    await page.unroute(pairRoute);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await expect(row).toContainText('Office Wall');
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('wall approval without live socket: an approval whose answer is lost shows no pending or empty state until the list is read again', async ({
  page,
}, testInfo) => {
  const server = await startFlightdeck();
  let wall: SimulatedWall | null = null;
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    wall = connectWall(server.wallPort, 'ab12cd');
    await wall.waitForFrames(1);

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('Waiting for approval', { exact: true })).toBeVisible();
    await expect(page.getByText('Approved walls', { exact: true })).toBeVisible();
    await expect(nav.locator('.nav-badge')).toHaveText('1');

    const pendingRow = page.locator('[data-wall-id="ab12cd"]');
    await expect(pendingRow.locator('.pairing-code')).toHaveText(/^\d{3} \d{3}$/);
    const shownNumber = (await pendingRow.locator('.pairing-code').innerText()).trim();
    await expect(pendingRow.getByRole('button', { name: 'Approve' })).toBeVisible();

    let lostStatus = 0;
    let markLost: () => void = () => undefined;
    const lost = new Promise<void>((resolve) => {
      markLost = resolve;
    });
    const approveRoute = '**/api/walls/ab12cd/approve';
    await page.route(approveRoute, async (route) => {
      const response = await route.fetch();
      lostStatus = response.status();
      await route.abort('connectionreset');
      markLost();
    });

    let listReads = 0;
    let markRecovery: () => void = () => undefined;
    const recoveryDone = new Promise<void>((resolve) => {
      markRecovery = resolve;
    });
    const listRoute = '**/api/walls';
    await page.route(listRoute, async (route) => {
      if (route.request().method() === 'GET') {
        listReads += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'The list could not be read again.' }),
        });
        markRecovery();
        return;
      }
      await route.continue();
    });

    await page.getByLabel('Wall name for ab12cd').fill('Office Wall');
    await pendingRow.getByRole('button', { name: 'Approve' }).click();
    await lost;
    expect(lostStatus).toBe(200);
    await recoveryDone;

    const truth = await page.context().request.get(`${baseUrl}/api/walls`);
    expect(truth.status()).toBe(200);
    expect(await truth.json()).toMatchObject({
      walls: [{ id: 'ab12cd', name: 'Office Wall', approved: true, connected: true }],
    });

    await expect(page.locator('[data-walls-unsure]')).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Could not approve wall.');
    await expect(page.getByText('Waiting for approval')).toHaveCount(0);
    await expect(page.getByText('Approved walls')).toHaveCount(0);
    await expect(page.locator('.pairing-code')).toHaveCount(0);
    await expect(page.locator('.view-wrap')).not.toContainText(shownNumber);
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
    await expect(nav.locator('.nav-badge')).toHaveCount(0);
    await expect(page.locator('.nav-badge')).toHaveCount(0);
    await expect(page.locator('[data-wall-id="ab12cd"]')).toHaveCount(0);
    expect(listReads).toBe(1);

    await page.unroute(listRoute);
    await page.unroute(approveRoute);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const approvedRow = page.locator('[data-wall-id="ab12cd"]');
    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await expect(page.getByText('Waiting for approval')).toHaveCount(0);
    await expect(page.getByText('Approved walls', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
    await expect(approvedRow).toContainText('Office Wall');
    await expect(approvedRow).toContainText('Connected');
    expect(pageErrors).toEqual([]);
  } finally {
    wall?.close();
    await server.close();
  }
});

test('pair by number: held GET /api/walls from before a server restart does not lock out re-pairing', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-restart-'));
  let activeServer: SpawnedServer | null = null;
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async (wallPort: number) => {
    const wall = new SimWall(wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      keepDataDirOnClose: true,
    });
    const { apiPort, wallPort } = activeServer;
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const first = await openWaiting(wallPort);

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(activeServer.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    let markFirstWallsCaptured: () => void = () => undefined;
    const firstWallsCaptured = new Promise<void>((resolve) => {
      markFirstWallsCaptured = resolve;
    });
    let markStateReached: () => void = () => undefined;
    const stateReached = new Promise<void>((resolve) => {
      markStateReached = resolve;
    });
    let releaseSecondServerRequests: () => void = () => undefined;
    const secondServerReady = new Promise<void>((resolve) => {
      releaseSecondServerRequests = resolve;
    });
    let releaseFirstWalls: () => void = () => undefined;
    const firstWallsReleaseGate = new Promise<void>((resolve) => {
      releaseFirstWalls = resolve;
    });
    let markSecondStateFulfilled: () => void = () => undefined;
    const secondStateFulfilled = new Promise<void>((resolve) => {
      markSecondStateFulfilled = resolve;
    });
    let markFirstWallsFulfilled: () => void = () => undefined;
    const firstWallsFulfilled = new Promise<void>((resolve) => {
      markFirstWallsFulfilled = resolve;
    });

    let interceptedWalls = false;
    let interceptedState = false;
    const wallsPattern = '**/api/walls';
    const statePattern = '**/api/state';
    const deferredLoadPatterns = ['**/api/logs*', '**/api/settings', '**/api/plugins', '**/api/media'];

    await page.route(wallsPattern, async (route) => {
      if (!interceptedWalls && route.request().method() === 'GET') {
        interceptedWalls = true;
        const response = await route.fetch();
        const status = response.status();
        const headers = response.headers();
        const body = await response.body();
        markFirstWallsCaptured();
        await firstWallsReleaseGate;
        await route.fulfill({ status, headers, body });
        markFirstWallsFulfilled();
        return;
      }
      await route.continue();
    });

    await page.route(statePattern, async (route) => {
      if (!interceptedState && route.request().method() === 'GET') {
        interceptedState = true;
        markStateReached();
        await secondServerReady;
        const response = await route.fetch();
        await route.fulfill({ response });
        markSecondStateFulfilled();
        return;
      }
      await route.continue();
    });

    for (const pattern of deferredLoadPatterns) {
      await page.route(pattern, async (route) => {
        await secondServerReady;
        await route.continue();
      });
    }

    let dropReloadSocket = true;
    await page.routeWebSocket('**/api/live', (ws) => {
      if (dropReloadSocket) {
        dropReloadSocket = false;
        void ws.close();
        return;
      }
      ws.connectToServer();
    });

    const reloadDone = page.reload();
    await Promise.all([firstWallsCaptured, stateReached]);

    for (const wall of walls.splice(0)) wall.drop();
    await activeServer.close();
    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      apiPort,
      wallPort,
      keepDataDirOnClose: true,
      expectSetupCode: false,
    });

    releaseSecondServerRequests();
    await secondStateFulfilled;
    releaseFirstWalls();
    await firstWallsFulfilled;
    await reloadDone;

    await page.unroute(wallsPattern);
    await page.unroute(statePattern);
    for (const pattern of deferredLoadPatterns) {
      await page.unroute(pattern);
    }

    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    const second = await openWaiting(wallPort);
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    await page.getByRole('button', { name: 'Pair again' }).click();

    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await activeServer?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('wall approval without live socket: a quiet recovery read with malformed firmware keeps the last good staged firmware without a page error', async ({
  page,
}, testInfo) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-fw-'));
  const firmwareDir = join(dataDir, 'firmware');
  mkdirSync(firmwareDir, { recursive: true });
  writeFileSync(join(firmwareDir, 'VERSION'), '0.6.1\n', 'utf8');
  const firmwareBytes = Buffer.alloc(100_005, 0);
  firmwareBytes[0] = 0xe9;
  writeFileSync(join(firmwareDir, 'firmware.bin'), firmwareBytes);

  const server = await startFlightdeck([], { dataDir });
  let wall: SimulatedWall | null = null;
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    wall = connectWall(server.wallPort, 'ab12cd');
    await wall.waitForFrames(1);

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const tabWallsDone = page.waitForResponse(
      (res) => res.url().endsWith('/api/walls') && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await tabWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText(/Staged firmware/)).toContainText('0.6.1');

    const pendingRow = page.locator('[data-wall-id="ab12cd"]');
    await page.getByLabel('Wall name for ab12cd').fill('Office Wall');
    await pendingRow.getByRole('button', { name: 'Approve' }).click();

    const approvedRow = page.locator('[data-wall-id="ab12cd"]');
    await expect(approvedRow).toContainText('Office Wall');
    await expect(approvedRow.getByRole('button', { name: 'Update to 0.6.1' })).toBeVisible();

    const renameRoute = '**/api/walls/ab12cd';
    await page.route(renameRoute, async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Rename gateway failed.' }),
        });
        return;
      }
      await route.continue();
    });

    let markQuietDone: () => void = () => undefined;
    const quietDone = new Promise<void>((resolve) => {
      markQuietDone = resolve;
    });
    const listRoute = '**/api/walls';
    await page.route(listRoute, async (route) => {
      if (route.request().method() === 'GET') {
        const response = await route.fetch();
        const realBody = (await response.json()) as Record<string, unknown>;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...realBody, firmware: {} }),
        });
        markQuietDone();
        return;
      }
      await route.continue();
    });

    await page.getByLabel('Rename Office Wall').fill('Hall Wall');
    await approvedRow.getByRole('button', { name: 'Rename' }).click();
    await quietDone;

    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await expect(approvedRow).toContainText('Office Wall');
    await expect(page.getByText(/Staged firmware/)).toContainText('0.6.1');
    await expect(approvedRow.getByRole('button', { name: 'Update to 0.6.1' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Rename gateway failed.');
    await expect(page.getByRole('alert')).not.toContainText('could not be read');
    expect(pageErrors).toEqual([]);
  } finally {
    wall?.close();
    await server.close();
  }
});

test('pair by number: a late confirmation delivered after a lost wall removal does not reappear after Refresh', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async () => {
    const wall = new SimWall(server.wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    const first = await openWaiting();

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const second = await openWaiting();

    let confirmStatus = 0;
    let markConfirmFetched: () => void = () => undefined;
    const confirmFetched = new Promise<void>((resolve) => {
      markConfirmFetched = resolve;
    });
    let releaseConfirm: () => void = () => undefined;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    let markConfirmDelivered: () => void = () => undefined;
    const confirmDelivered = new Promise<void>((resolve) => {
      markConfirmDelivered = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      confirmStatus = response.status();
      const headers = response.headers();
      const body = await response.body();
      markConfirmFetched();
      await confirmGate;
      await route.fulfill({ status: confirmStatus, headers, body });
      markConfirmDelivered();
    });

    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await confirmFetched;
    expect(confirmStatus).toBe(200);

    let removeStatus = 0;
    let markRemoveLost: () => void = () => undefined;
    const removeLost = new Promise<void>((resolve) => {
      markRemoveLost = resolve;
    });
    const removeRoute = `**/api/walls/${wallId}`;
    await page.route(removeRoute, async (route) => {
      if (route.request().method() === 'DELETE') {
        const response = await route.fetch();
        removeStatus = response.status();
        await route.abort('connectionreset');
        markRemoveLost();
        return;
      }
      await route.continue();
    });

    let markRecovery: () => void = () => undefined;
    const recoveryDone = new Promise<void>((resolve) => {
      markRecovery = resolve;
    });
    const listRoute = '**/api/walls';
    await page.route(listRoute, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Recovery failed.' }),
        });
        markRecovery();
        return;
      }
      await route.continue();
    });

    await row.getByRole('button', { name: 'Remove' }).click();
    await removeLost;
    expect(removeStatus).toBe(200);
    await recoveryDone;
    await signed.until(() => signed.ended);
    await expect(page.locator('[data-walls-unsure]')).toBeVisible();

    releaseConfirm();
    await confirmDelivered;
    await expect(page.locator('[data-walls-unsure]')).toBeVisible();

    await page.unroute(listRoute);
    await page.unroute(removeRoute);
    await page.unroute(pairRoute);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.locator('[data-walls-unsure]')).toHaveCount(0);
    await expect(page.getByText(/No walls yet\./)).toBeVisible();
    await expect(page.getByText(/already has an entry\. Pair it again\?/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Pair again' })).toHaveCount(0);
    await expect(page.locator(`[data-wall-id="${wallId}"]`)).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: restart after an unsigned first pairing with secrets.json deleted reports No key and never Paired', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-lost-secrets-'));
  let activeServer: SpawnedServer | null = null;
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async (wallPort: number) => {
    const wall = new SimWall(wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      keepDataDirOnClose: true,
    });
    const { apiPort, wallPort } = activeServer;
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const first = await openWaiting(wallPort);

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(activeServer.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    expect(first.feed.of('K')).toHaveLength(1);

    for (const wall of walls.splice(0)) wall.drop();
    await activeServer.close();
    activeServer = null;

    const secretsFile = join(dataDir, 'secrets.json');
    expect(existsSync(secretsFile)).toBe(true);
    rmSync(secretsFile);
    expect(existsSync(secretsFile)).toBe(false);

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      apiPort,
      wallPort,
      keepDataDirOnClose: true,
      expectSetupCode: false,
    });

    const refreshDone = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    const refreshBody = (await (await refreshDone).json()) as {
      readonly walls: readonly Record<string, unknown>[];
    };
    expect(refreshBody.walls).toMatchObject([
      { id: wallId, name: 'Office Wall', secured: false, pairing: null, connected: false },
    ]);

    const apiWalls = await page.context().request.get(`${baseUrl}/api/walls`);
    expect(apiWalls.status()).toBe(200);
    expect(await apiWalls.json()).toMatchObject({
      walls: [{ id: wallId, name: 'Office Wall', secured: false, pairing: null, connected: false }],
    });

    await expect(row.locator('[data-wall-pairing="no-key"]')).toHaveText('No key');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');
    await expect(page.locator('.view-wrap')).not.toContainText('Paired');
    await expect(page.locator('.view-wrap')).not.toContainText('Connected');
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await activeServer?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pair by number: a second pairing whose key landed without a folder sync and could not be read back returns 503 with zero K, agrees across restart, and retries cleanly', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const wallId = 'ab12cd';
  const caps = 'state,btn,hmac';
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-sync-read-data-'));
  const faultDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-sync-read-fault-'));
  const syncFlag = join(faultDir, 'fail-the-next-key-sync');
  const readFlag = join(faultDir, 'fail-the-next-key-read');
  let activeServer: SpawnedServer | null = null;
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async (wallPort: number) => {
    const wall = new SimWall(wallPort, wallId, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      keepDataDirOnClose: true,
      entry: keySyncFaultPath,
      env: {
        FLIGHTDECK_E2E_KEY_SYNC_FAULT: syncFlag,
        FLIGHTDECK_E2E_KEY_READ_FAULT: readFlag,
      },
    });
    const { apiPort, wallPort } = activeServer;
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const first = await openWaiting(wallPort);

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(activeServer.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const row = page.locator(`[data-wall-id="${wallId}"]`);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');

    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const firstSigned = await first.wall.open(caps);
    await firstSigned.until(() => firstSigned.heard.length >= 3);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const isPairAnswer = (response: { url(): string; request(): { method(): string } }) =>
      new URL(response.url()).pathname === '/api/walls/pair' && response.request().method() === 'POST';

    const second = await openWaiting(wallPort);
    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();

    writeFileSync(syncFlag, '');
    writeFileSync(readFlag, '');
    const firstFailedAnswer = page.waitForResponse(isPairAnswer);
    await page.getByRole('button', { name: 'Pair again' }).click();
    const firstFailed = await firstFailedAnswer;
    expect(firstFailed.status()).toBe(503);
    expect(existsSync(syncFlag)).toBe(false);
    expect(existsSync(readFlag)).toBe(false);
    expect(second.feed.of('K')).toEqual([]);
    await firstSigned.until(() => firstSigned.ended);

    const firstFailedBody = (await firstFailed.json()) as {
      readonly walls: readonly {
        readonly id: string;
        readonly pairing: string | null;
        readonly secured: boolean;
      }[];
    };
    const firstFailedWall = firstFailedBody.walls.find((entry) => entry.id === wallId);
    expect(firstFailedWall).toBeDefined();
    expect(firstFailedWall?.pairing).not.toBeNull();
    expect(firstFailedWall?.secured).toBe(false);

    const checkAfterFirstFault = await page.context().request.get(`${baseUrl}/api/walls`);
    expect(checkAfterFirstFault.status()).toBe(200);
    const checkAfterFirstFaultBody = (await checkAfterFirstFault.json()) as {
      readonly walls: readonly {
        readonly id: string;
        readonly pairing: string | null;
        readonly secured: boolean;
      }[];
    };
    const freshWall1 = checkAfterFirstFaultBody.walls.find((entry) => entry.id === wallId);
    expect(freshWall1?.pairing).not.toBeNull();
    expect(freshWall1?.secured).toBe(false);

    await expect(row.locator('[data-wall-pairing="stalled"]')).toHaveText('Did not finish');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');

    await page.getByLabel('Pairing number').fill(second.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();
    const sameNumberSent = page.waitForResponse(isPairAnswer);
    await page.getByRole('button', { name: 'Pair again' }).click();
    const sameNumberRes = await sameNumberSent;
    expect(sameNumberRes.status()).toBe(200);
    expect(await sameNumberRes.json()).toMatchObject({ state: 'sent', id: wallId });
    await second.feed.until(() => second.feed.ended);
    expect(second.feed.of('K')).toHaveLength(1);
    await expect(row.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');

    second.wall.key = second.feed.of('K')[0];
    const secondSigned = await second.wall.open(caps);
    await secondSigned.until(() => secondSigned.heard.length >= 3);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(row).toContainText('Connected');

    const third = await openWaiting(wallPort);
    await page.getByLabel('Pairing number').fill(third.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await expect(page.getByText('Office Wall already has an entry. Pair it again?')).toBeVisible();

    writeFileSync(syncFlag, '');
    writeFileSync(readFlag, '');
    const secondFailedAnswer = page.waitForResponse(isPairAnswer);
    await page.getByRole('button', { name: 'Pair again' }).click();
    const secondFailed = await secondFailedAnswer;
    expect(secondFailed.status()).toBe(503);
    expect(third.feed.of('K')).toEqual([]);
    await secondSigned.until(() => secondSigned.ended);

    const secondFailedBody = (await secondFailed.json()) as {
      readonly walls: readonly {
        readonly id: string;
        readonly pairing: string | null;
        readonly secured: boolean;
      }[];
    };
    const secondFailedWall = secondFailedBody.walls.find((entry) => entry.id === wallId);
    expect(secondFailedWall?.pairing).not.toBeNull();
    expect(secondFailedWall?.secured).toBe(false);

    await expect(row.locator('[data-wall-pairing="stalled"]')).toHaveText('Did not finish');
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');

    for (const wall of walls.splice(0)) wall.drop();
    await activeServer.close();
    activeServer = null;

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      apiPort,
      wallPort,
      keepDataDirOnClose: true,
      expectSetupCode: false,
      entry: keySyncFaultPath,
      env: {
        FLIGHTDECK_E2E_KEY_SYNC_FAULT: syncFlag,
        FLIGHTDECK_E2E_KEY_READ_FAULT: readFlag,
      },
    });

    await page.getByRole('button', { name: 'Refresh' }).click();
    const afterRestartRes = await page.context().request.get(`${baseUrl}/api/walls`);
    expect(afterRestartRes.status()).toBe(200);
    const afterRestartBody = (await afterRestartRes.json()) as {
      readonly walls: readonly {
        readonly id: string;
        readonly pairing: string | null;
        readonly secured: boolean;
      }[];
    };
    const restartedWall = afterRestartBody.walls.find((entry) => entry.id === wallId);
    expect(restartedWall?.pairing).not.toBeNull();
    expect(restartedWall?.secured).toBe(false);

    await expect(row.locator('[data-wall-pairing="stalled"]')).toHaveText('Did not finish');
    await expect(row.locator('[data-wall-pairing="paired"]')).toHaveCount(0);
    await expect(row).not.toContainText('Paired');
    await expect(row).not.toContainText('Connected');
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await activeServer?.close();
    rmSync(faultDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pair by number: shows a held wrong-number failure once when returning to Walls from Live', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  try {
    const waitingWall = new SimWall(server.wallPort, 'ab12cd', '0.6.0');
    waitingWall.host = wallHost;
    walls.push(waitingWall);
    const feed = await waitingWall.open('state,btn,hmac');
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    let markPairFetched: () => void = () => undefined;
    const pairFetched = new Promise<void>((resolve) => {
      markPairFetched = resolve;
    });
    let releasePair: () => void = () => undefined;
    const pairGate = new Promise<void>((resolve) => {
      releasePair = resolve;
    });
    let markPairDelivered: () => void = () => undefined;
    const pairDelivered = new Promise<void>((resolve) => {
      markPairDelivered = resolve;
    });
    let pairStatus = 0;
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      pairStatus = response.status();
      markPairFetched();
      await pairGate;
      await route.fulfill({ response });
      markPairDelivered();
    });

    const wrongNumber = number === '000000' ? '111111' : '000000';
    await page.getByLabel('Pairing number').fill(wrongNumber);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await pairFetched;
    expect(pairStatus).toBe(404);
    await expect(page.getByRole('button', { name: 'Pairing…' })).toBeDisabled();

    await nav.getByRole('button', { name: 'Live' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    const returnWallsDone = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await returnWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pairing…' })).toBeDisabled();

    releasePair();
    await pairDelivered;
    await page.unroute(pairRoute);

    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(page.getByRole('alert')).toContainText(
      'No waiting wall shows that number. Check the panel and try again.',
    );
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});

test('pair by number: a held 404 from before restarts without and with pairing by number leaves no stale banner or form error', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-pair-restart-404-'));
  let activeServer: SpawnedServer | null = null;
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      keepDataDirOnClose: true,
    });
    const { apiPort, wallPort } = activeServer;
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const waitingWall = new SimWall(wallPort, 'ab12cd', '0.6.0');
    waitingWall.host = wallHost;
    walls.push(waitingWall);
    const feed = await waitingWall.open('state,btn,hmac');
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(activeServer.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    let markFetched: () => void = () => undefined;
    const fetched404 = new Promise<void>((resolve) => {
      markFetched = resolve;
    });
    let release404: () => void = () => undefined;
    const gate404 = new Promise<void>((resolve) => {
      release404 = resolve;
    });
    let markDelivered: () => void = () => undefined;
    const delivered404 = new Promise<void>((resolve) => {
      markDelivered = resolve;
    });
    let heldStatus = 0;
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      heldStatus = response.status();
      const headers = response.headers();
      const body = await response.body();
      markFetched();
      await gate404;
      await route.fulfill({ status: heldStatus, headers, body });
      markDelivered();
    });

    const wrongNumber = number === '000000' ? '111111' : '000000';
    await page.getByLabel('Pairing number').fill(wrongNumber);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await fetched404;
    expect(heldStatus).toBe(404);

    for (const wall of walls.splice(0)) wall.drop();
    await activeServer.close();
    activeServer = null;

    activeServer = await startFlightdeck(['--allow-host', wallHost], {
      dataDir,
      apiPort,
      wallPort,
      keepDataDirOnClose: true,
      expectSetupCode: false,
    });

    const firstRefreshDone = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    await (await firstRefreshDone).finished();
    await expect(page.getByText('Pair a wall')).toHaveCount(0);

    release404();
    await delivered404;
    await page.unroute(pairRoute);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('No waiting wall shows that number');

    await activeServer.close();
    activeServer = null;

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      apiPort,
      wallPort,
      keepDataDirOnClose: true,
      expectSetupCode: false,
    });

    const secondRefreshDone = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET',
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    await (await secondRefreshDone).finished();
    await expect(page.getByText('Pair a wall')).toBeVisible();
    await expect(page.getByLabel('Pairing number')).toHaveValue('');
    await expect(page.getByLabel('Wall name')).toHaveValue('');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('No waiting wall shows that number');
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await activeServer?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pair by number: pairing sent right after a server restart before any GET or live message keeps 404, confirm, 503, and 409 feedback', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const recordedWallId = 'ab12cd';
  const freshWallId = 'cd34ef';
  const caps = 'state,btn,hmac';
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-restart-first-post-data-'));
  const faultDir = mkdtempSync(join(tmpdir(), 'flightdeck-e2e-restart-first-post-fault-'));
  const syncFlag = join(faultDir, 'fail-the-next-key-sync');
  let activeServer: SpawnedServer | null = null;
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];
  let wallsGetsSinceRestart = 0;

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/walls' && req.method() === 'GET') {
      wallsGetsSinceRestart += 1;
    }
  });

  const openWaiting = async (wallPort: number, id: string) => {
    const wall = new SimWall(wallPort, id, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    await page.routeWebSocket('**/api/live', (ws) => {
      void ws.close();
    });

    activeServer = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost], {
      dataDir,
      keepDataDirOnClose: true,
      entry: keySyncFaultPath,
      env: { FLIGHTDECK_E2E_KEY_SYNC_FAULT: syncFlag },
    });
    const { apiPort, wallPort } = activeServer;
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const first = await openWaiting(wallPort, recordedWallId);

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(activeServer.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const initialWallsDone = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/walls' && res.request().method() === 'GET',
    );
    await nav.getByRole('button', { name: 'Walls' }).click();
    await (await initialWallsDone).finished();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();

    await page.getByLabel('Pairing number').fill(first.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const recordedRow = page.locator(`[data-wall-id="${recordedWallId}"]`);
    await expect(recordedRow.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await first.feed.until(() => first.feed.ended);
    first.wall.key = first.feed.of('K')[0];
    expect(first.wall.key).toBeDefined();
    const signed = await first.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);

    const isPairResponse = (res: { url(): string; request(): { method(): string } }) =>
      new URL(res.url()).pathname === '/api/walls/pair' && res.request().method() === 'POST';

    const restartServer = async (pairByNumber: boolean) => {
      for (const wall of walls.splice(0)) wall.drop();
      await activeServer?.close();
      activeServer = null;
      wallsGetsSinceRestart = 0;
      activeServer = await startFlightdeck(
        pairByNumber ? ['--pair-by-number', '--allow-host', wallHost] : ['--allow-host', wallHost],
        {
          dataDir,
          apiPort,
          wallPort,
          keepDataDirOnClose: true,
          expectSetupCode: false,
          entry: keySyncFaultPath,
          env: { FLIGHTDECK_E2E_KEY_SYNC_FAULT: syncFlag },
        },
      );
    };

    await restartServer(true);
    expect(wallsGetsSinceRestart).toBe(0);
    await page.getByLabel('Pairing number').fill('000000');
    await page.getByLabel('Wall name').fill('Wrong Number Wall');
    const res404Promise = page.waitForResponse(isPairResponse);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const res404 = await res404Promise;
    expect(res404.status()).toBe(404);
    expect(wallsGetsSinceRestart).toBe(0);
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(page.getByRole('alert')).toContainText(
      'No waiting wall shows that number. Check the panel and try again.',
    );
    await expect(page.getByLabel('Pairing number')).toHaveValue('000000');
    await expect(page.getByLabel('Wall name')).toHaveValue('Wrong Number Wall');

    await restartServer(true);
    const confirmGuest = await openWaiting(wallPort, recordedWallId);
    expect(wallsGetsSinceRestart).toBe(0);
    await page.getByLabel('Pairing number').fill(confirmGuest.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    const resConfirmPromise = page.waitForResponse(isPairResponse);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const resConfirm = await resConfirmPromise;
    expect(resConfirm.status()).toBe(200);
    expect(await resConfirm.json()).toMatchObject({ state: 'confirm', id: recordedWallId });
    expect(wallsGetsSinceRestart).toBe(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.pair-confirm')).toContainText(
      'Office Wall already has an entry. Pair it again?',
    );
    await expect(page.getByRole('button', { name: 'Pair again' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(page.getByLabel('Pairing number')).toHaveValue(confirmGuest.number);
    await expect(page.getByLabel('Wall name')).toHaveValue('Office Wall');

    await restartServer(true);
    const faultGuest = await openWaiting(wallPort, freshWallId);
    writeFileSync(syncFlag, '');
    expect(wallsGetsSinceRestart).toBe(0);
    await page.getByLabel('Pairing number').fill(faultGuest.number);
    await page.getByLabel('Wall name').fill('Hall Wall');
    const res503Promise = page.waitForResponse(isPairResponse);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const res503 = await res503Promise;
    expect(res503.status()).toBe(503);
    expect(existsSync(syncFlag)).toBe(false);
    expect(wallsGetsSinceRestart).toBe(0);
    await expect(page.locator('.pair-confirm')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(page.getByRole('alert')).toContainText(
      'The pairing could not be saved. The number on the wall is still good—try again.',
    );
    await expect(page.getByLabel('Pairing number')).toHaveValue(faultGuest.number);
    await expect(page.getByLabel('Wall name')).toHaveValue('Hall Wall');

    await restartServer(false);
    expect(wallsGetsSinceRestart).toBe(0);
    await page.getByLabel('Pairing number').fill('123456');
    await page.getByLabel('Wall name').fill('Porch Wall');
    const res409Promise = page.waitForResponse(isPairResponse);
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const res409 = await res409Promise;
    expect(res409.status()).toBe(409);
    expect(wallsGetsSinceRestart).toBe(0);
    await expect(page.getByText('Pair a wall')).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(1);
    await expect(page.getByRole('alert')).toContainText('This server does not pair walls by number.');
    await expect(page.getByRole('button', { name: 'Reload latest' })).toBeVisible();
    await assertNoHorizontalOverflow(page);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await activeServer?.close();
    rmSync(faultDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pair by number: held confirmation across a live count sequence of 1, 0, 1 with a different guest never brings the old question back', async ({
  page,
}, testInfo) => {
  const wallHost = 'k7m2q9xw4d.example.com';
  const recordedWallId = 'ab12cd';
  const otherGuestId = 'cd34ef';
  const caps = 'state,btn,hmac';
  const server = await startFlightdeck(['--pair-by-number', '--allow-host', wallHost]);
  const walls: SimWall[] = [];
  const pageErrors: string[] = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });

  const openWaiting = async (id: string) => {
    const wall = new SimWall(server.wallPort, id, '0.6.0');
    wall.host = wallHost;
    walls.push(wall);
    const feed = await wall.open(caps);
    await feed.until(() => feed.of('F').length >= 1);
    const number = readWaitingNumber(pictureFromFrames(feed.of('F')));
    if (!number) throw new Error('Could not read the pairing number from the waiting picture.');
    return { wall, feed, number };
  };

  try {
    const baseUrl = `http://127.0.0.1:${server.apiPort}`;
    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );

    const initial = await openWaiting(recordedWallId);

    await page.goto(baseUrl);
    await page.getByLabel('Setup code').fill(server.setupCode);
    await page.getByLabel('New password').fill('flightdeck-test-pass-123');
    await page.getByLabel('Confirm password').fill('flightdeck-test-pass-123');
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    await page.getByLabel('Pairing number').fill(initial.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();

    const officeRow = page.locator(`[data-wall-id="${recordedWallId}"]`);
    await expect(officeRow.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await initial.feed.until(() => initial.feed.ended);
    initial.wall.key = initial.feed.of('K')[0];
    expect(initial.wall.key).toBeDefined();
    const signed = await initial.wall.open(caps);
    await signed.until(() => signed.heard.length >= 3);
    await expect(officeRow.locator('[data-wall-pairing="paired"]')).toHaveText('Paired');
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();

    const firstGuest = await openWaiting(recordedWallId);
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    let confirmStatus = 0;
    let markConfirmFetched: () => void = () => undefined;
    const confirmFetched = new Promise<void>((resolve) => {
      markConfirmFetched = resolve;
    });
    let releaseConfirm: () => void = () => undefined;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    let markConfirmDelivered: () => void = () => undefined;
    const confirmDelivered = new Promise<void>((resolve) => {
      markConfirmDelivered = resolve;
    });
    const pairRoute = '**/api/walls/pair';
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      confirmStatus = response.status();
      const headers = response.headers();
      const body = await response.body();
      markConfirmFetched();
      await confirmGate;
      await route.fulfill({ status: confirmStatus, headers, body });
      markConfirmDelivered();
    });

    await page.getByLabel('Pairing number').fill(firstGuest.number);
    await page.getByLabel('Wall name').fill('Office Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await confirmFetched;
    expect(confirmStatus).toBe(200);
    await expect(page.getByRole('button', { name: 'Pairing…' })).toBeDisabled();

    firstGuest.wall.drop();
    await expect(page.getByText('No walls waiting to pair.')).toBeVisible();

    const secondGuest = await openWaiting(otherGuestId);
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();

    releaseConfirm();
    await confirmDelivered;
    await page.unroute(pairRoute);

    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    await expect(page.locator('.pair-confirm')).toHaveCount(0);
    await expect(page.getByText(/already has an entry\. Pair it again\?/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Pair again' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.getByLabel('Pairing number').fill(secondGuest.number);
    await page.getByLabel('Wall name').fill('Hall Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    const hallRow = page.locator(`[data-wall-id="${otherGuestId}"]`);
    await expect(hallRow.locator('[data-wall-pairing="waiting"]')).toHaveText('Waiting for the wall');
    await expect(page.locator('.pair-confirm')).toHaveCount(0);
    await secondGuest.feed.until(() => secondGuest.feed.ended);

    await openWaiting('ef56ab');
    await expect(page.getByText('1 wall waiting to pair.')).toBeVisible();
    const hallRetryGuest = await openWaiting(otherGuestId);
    await expect(page.getByText('2 walls waiting to pair.')).toBeVisible();

    let confirmStatus2 = 0;
    let markConfirmFetched2: () => void = () => undefined;
    const confirmFetched2 = new Promise<void>((resolve) => {
      markConfirmFetched2 = resolve;
    });
    let releaseConfirm2: () => void = () => undefined;
    const confirmGate2 = new Promise<void>((resolve) => {
      releaseConfirm2 = resolve;
    });
    let markConfirmDelivered2: () => void = () => undefined;
    const confirmDelivered2 = new Promise<void>((resolve) => {
      markConfirmDelivered2 = resolve;
    });
    await page.route(pairRoute, async (route) => {
      const response = await route.fetch();
      confirmStatus2 = response.status();
      const headers = response.headers();
      const body = await response.body();
      markConfirmFetched2();
      await confirmGate2;
      await route.fulfill({ status: confirmStatus2, headers, body });
      markConfirmDelivered2();
    });

    await page.getByLabel('Pairing number').fill(hallRetryGuest.number);
    await page.getByLabel('Wall name').fill('Hall Wall');
    await page.getByRole('button', { name: 'Pair wall' }).click();
    await confirmFetched2;
    expect(confirmStatus2).toBe(200);

    const removeDone = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === `/api/walls/${otherGuestId}` && res.request().method() === 'DELETE',
    );
    await hallRow.getByRole('button', { name: 'Remove' }).click();
    expect((await removeDone).status()).toBe(200);
    await expect(hallRow).toHaveCount(0);
    await expect(page.getByText('2 walls waiting to pair.')).toBeVisible();

    await nav.getByRole('button', { name: 'Live' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    releaseConfirm2();
    await confirmDelivered2;
    await page.unroute(pairRoute);

    await nav.getByRole('button', { name: 'Walls' }).click();
    await expect(page.getByRole('heading', { name: 'Walls', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pair wall' })).toBeEnabled();
    await expect(page.locator('.pair-confirm')).toHaveCount(0);
    await expect(page.getByText(/already has an entry\. Pair it again\?/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Pair again' })).toHaveCount(0);
    await assertNoHorizontalOverflow(page);
    expect(pageErrors).toEqual([]);
  } finally {
    for (const wall of walls) wall.drop();
    await server.close();
  }
});
