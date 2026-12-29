import { type ChildProcess, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { sealTicket, ticketKeyText } from '../packages/server/src/ticket.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const cliPath = join(repoRoot, 'packages', 'server', 'src', 'cli.ts');
const pluginsDir = join(repoRoot, 'plugins');
const dashboardDir = join(repoRoot, 'packages', 'dashboard', 'dist');
const homeHost = 'k7m2q9xw4d.example.com';
const homeOrigin = `https://${homeHost}`;
const frontDoorOrigin = 'https://app.example.com';
const htmlType = 'text/html; charset=utf-8';

function movePage(target: string): string {
  const escaped = target
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escaped}">`;
}

function forwardToHome(
  apiPort: number,
  method: string,
  pathWithQuery: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolveForward, rejectForward) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: apiPort,
        method,
        path: pathWithQuery,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const outHeaders: Record<string, string> = {};
          for (const [key, val] of Object.entries(res.headers)) {
            if (val === undefined) continue;
            if (key.toLowerCase() === 'set-cookie') {
              outHeaders['set-cookie'] = Array.isArray(val) ? val.join('\n') : val;
            } else {
              outHeaders[key] = Array.isArray(val) ? val.join(', ') : val;
            }
          }
          resolveForward({
            status: res.statusCode ?? 500,
            headers: outHeaders,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', rejectForward);
    if (body && body.byteLength > 0) req.write(body);
    req.end();
  });
}

test('hosted dashboard shows single Sign in button, completes ticket sign-in, and hides password settings', async ({
  page,
}, testInfo) => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const dataDir = mkdtempSync(join(tmpdir(), 'flightdeck-hosted-e2e-'));
  const child: ChildProcess = spawn(
    process.execPath,
    [
      cliPath,
      'start',
      '--data',
      dataDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--wall-host',
      '127.0.0.1',
      '--wall-port',
      '0',
      '--hosted',
      `--origin=${homeOrigin}`,
      `--front-door=${frontDoorOrigin}`,
      `--ticket-key=${ticketKeyText(publicKey)}`,
      '--dashboard',
      dashboardDir,
      '--plugins',
      pluginsDir,
    ],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  const apiPort = await new Promise<number>((resolveStart, rejectStart) => {
    const timer = setTimeout(() => {
      rejectStart(new Error(`Timed out starting hosted Flightdeck.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = /Dashboard:\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
      if (match?.[1] && stdout.includes('Data dir:')) {
        clearTimeout(timer);
        resolveStart(Number(match[1]));
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      rejectStart(new Error(`Hosted Flightdeck exited early (${code ?? signal}).\nstderr:\n${stderr}`));
    });
  });

  const closeServer = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
        child.kill('SIGTERM');
      });
    }
    rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    await page.route(`${homeOrigin}/**`, async (route) => {
      const request = route.request();
      const parsed = new URL(request.url());
      const incoming = await request.allHeaders();
      const forwardedHeaders: Record<string, string> = {};
      for (const [key, val] of Object.entries(incoming)) {
        if (key.toLowerCase().startsWith(':')) continue;
        if (key.toLowerCase() === 'accept-encoding') continue;
        forwardedHeaders[key] = val;
      }
      forwardedHeaders['host'] = homeHost;
      const postBuf = request.postDataBuffer() ?? undefined;
      const upstream = await forwardToHome(
        apiPort,
        request.method(),
        `${parsed.pathname}${parsed.search}`,
        forwardedHeaders,
        postBuf,
      );
      const location = upstream.headers['location'];
      if (upstream.status === 302 && location !== undefined) {
        const headers: Record<string, string> = { 'cache-control': 'no-store' };
        if (upstream.headers['set-cookie'] !== undefined) {
          headers['set-cookie'] = upstream.headers['set-cookie'];
        }
        await route.fulfill({ status: 200, headers, contentType: htmlType, body: movePage(location) });
        return;
      }
      await route.fulfill({
        status: upstream.status,
        headers: upstream.headers,
        body: upstream.body,
      });
    });

    await page.route(`${frontDoorOrigin}/sign-in*`, async (route) => {
      const parsed = new URL(route.request().url());
      expect(parsed.searchParams.get('home')).toBe('k7m2q9xw4d');
      const bind = parsed.searchParams.get('bind') ?? '';
      expect(bind.length).toBeGreaterThan(20);
      const ticket = sealTicket(
        {
          v: 1,
          home: homeHost,
          iss: 'https://accounts.google.com',
          sub: 'e2e-user-1',
          email: 'someone@example.com',
          bind,
          id: randomBytes(16).toString('base64url'),
          at: Date.now(),
        },
        privateKey,
      );
      await route.fulfill({
        status: 200,
        headers: { 'cache-control': 'no-store' },
        contentType: htmlType,
        body: movePage(`${homeOrigin}/auth/ticket?t=${encodeURIComponent(ticket)}`),
      });
    });

    await page.goto(`${homeOrigin}/`);
    await expect(page.getByRole('heading', { name: 'Sign in to Flightdeck' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await expect(page.locator('input')).toHaveCount(0);

    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();

    const isMobile = testInfo.project.name === 'mobile';
    const nav = page.locator(
      isMobile ? 'nav[aria-label="Mobile navigation"]' : 'aside[aria-label="Main navigation"]',
    );
    await nav.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await page.getByRole('tab', { name: 'Security' }).click();
    await expect(page.getByText('Active sessions')).toBeVisible();
    await expect(page.getByText('Change password')).toHaveCount(0);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
  } finally {
    await closeServer();
  }
});
