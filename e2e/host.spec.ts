import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, expect, test } from '@playwright/test';
import { run, startHost } from '../packages/host/src/index.ts';
import { reserveFreePortRange } from '../packages/host/test/support/harness.ts';
import { startStandInIdp } from '../packages/host/test/support/idp.ts';

const domain = 'example.test';
const frontDoorOrigin = `https://app.${domain}`;
const hostedDomainPattern = /^https:\/\/[a-z0-9-]+\.example\.test(?:\/|$)/;

function forwardToRouter(
  routerPort: number,
  method: string,
  pathWithQuery: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolveForward, rejectForward) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: routerPort,
        method,
        path: pathWithQuery,
        headers: {
          ...headers,
          connection: 'close',
        },
        agent: false,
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

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function fulfillFromUpstream(
  route: Parameters<Parameters<BrowserContext['route']>[1]>[0],
  upstream: { status: number; headers: Record<string, string>; body: Buffer },
): Promise<void> {
  const location = upstream.headers['location'];
  if (upstream.status === 302 && location !== undefined) {
    const headers: Record<string, string> = {};
    if (upstream.headers['set-cookie'] !== undefined) {
      headers['set-cookie'] = upstream.headers['set-cookie'];
    }
    headers['cache-control'] = 'no-store';
    headers['content-type'] = 'text/html; charset=utf-8';
    const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtmlAttr(location)}">`;
    return route.fulfill({
      status: 200,
      headers,
      body: Buffer.from(html, 'utf8'),
    });
  }
  return route.fulfill({
    status: upstream.status,
    headers: upstream.headers,
    body: upstream.body,
  });
}

async function routeHostedDomains(
  context: BrowserContext,
  routerPort: number,
  idpIssuer: string,
): Promise<void> {
  const idpPort = Number(new URL(idpIssuer).port);
  await context.route(`${idpIssuer}/**`, async (route) => {
    const request = route.request();
    const parsed = new URL(request.url());
    const incoming = await request.allHeaders();
    const forwardedHeaders: Record<string, string> = {};
    for (const [key, val] of Object.entries(incoming)) {
      if (key.toLowerCase().startsWith(':')) continue;
      if (key.toLowerCase() === 'accept-encoding') continue;
      forwardedHeaders[key] = val;
    }
    forwardedHeaders['host'] = parsed.host;
    const upstream = await forwardToRouter(
      idpPort,
      request.method(),
      `${parsed.pathname}${parsed.search}`,
      forwardedHeaders,
      request.postDataBuffer() ?? undefined,
    );
    await fulfillFromUpstream(route, upstream);
  });

  await context.route(hostedDomainPattern, async (route) => {
    const request = route.request();
    const parsed = new URL(request.url());
    const incoming = await request.allHeaders();
    const forwardedHeaders: Record<string, string> = {};
    for (const [key, val] of Object.entries(incoming)) {
      if (key.toLowerCase().startsWith(':')) continue;
      if (key.toLowerCase() === 'accept-encoding') continue;
      forwardedHeaders[key] = val;
    }
    forwardedHeaders['host'] = parsed.hostname;
    const postBuf = request.postDataBuffer() ?? undefined;
    const upstream = await forwardToRouter(
      routerPort,
      request.method(),
      `${parsed.pathname}${parsed.search}`,
      forwardedHeaders,
      postBuf,
    );
    await fulfillFromUpstream(route, upstream);
  });
}

test('invited person signs in through the front door to their home dashboard while a second person cannot see the first home', async ({
  page,
  browser,
}, testInfo) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'flightdeck-host-e2e-'));
  const dataDir = join(rootDir, 'host-data');
  const idp = await startStandInIdp();
  const range = await reserveFreePortRange(6);
  const host = await startHost({
    dataDir,
    domain,
    ports: range,
    oidc: {
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
    },
    allowLoopbackHttp: true,
  });

  let secondContext: BrowserContext | undefined;

  try {
    run(['invite', 'alice@example.test', '--data', dataDir], {
      out: () => undefined,
      env: {},
      now: () => Date.now(),
    });
    run(['invite', 'bob@example.test', '--data', dataDir], {
      out: () => undefined,
      env: {},
      now: () => Date.now(),
    });

    await routeHostedDomains(page.context(), host.port, idp.issuer);
    idp.setAccount({ sub: 'e2e-alice', email: 'alice@example.test', emailVerified: true });

    await page.goto(`${frontDoorOrigin}/`);
    await expect(page.getByRole('heading', { name: 'Flightdeck' })).toBeVisible();
    await page.getByRole('link', { name: 'Sign in' }).click();

    await expect(page.getByRole('heading', { name: 'Sign in to Flightdeck' })).toBeVisible();
    const aliceOrigin = new URL(page.url()).origin;
    expect(aliceOrigin).not.toBe(frontDoorOrigin);
    expect(aliceOrigin.endsWith(`.${domain}`)).toBe(true);

    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Live console' })).toBeVisible();
    expect(new URL(page.url()).origin).toBe(aliceOrigin);

    const isMobile = testInfo.project.name === 'mobile';
    secondContext = await browser.newContext(
      isMobile
        ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
        : { viewport: { width: 1280, height: 800 } },
    );
    await routeHostedDomains(secondContext, host.port, idp.issuer);
    const secondPage = await secondContext.newPage();

    idp.setAccount({ sub: 'e2e-bob', email: 'bob@example.test', emailVerified: true });
    await secondPage.goto(`${aliceOrigin}/`);
    await expect(secondPage.getByRole('heading', { name: 'Sign in to Flightdeck' })).toBeVisible();
    await expect(secondPage.getByRole('heading', { name: 'Live console' })).toHaveCount(0);

    await secondPage.getByRole('button', { name: 'Sign in' }).click();
    await expect(secondPage.getByRole('heading', { name: 'Sign in to Flightdeck' })).toBeVisible();
    const bobOrigin = new URL(secondPage.url()).origin;
    expect(bobOrigin).not.toBe(aliceOrigin);
    expect(bobOrigin).not.toBe(frontDoorOrigin);

    await secondPage.getByRole('button', { name: 'Sign in' }).click();
    await expect(secondPage.getByRole('heading', { name: 'Live console' })).toBeVisible();
    expect(new URL(secondPage.url()).origin).toBe(bobOrigin);

    await secondPage.goto(`${aliceOrigin}/`);
    await expect(secondPage.getByRole('heading', { name: 'Sign in to Flightdeck' })).toBeVisible();
    await expect(secondPage.getByRole('heading', { name: 'Live console' })).toHaveCount(0);
  } finally {
    await secondContext?.close();
    await host.close();
    await idp.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});
