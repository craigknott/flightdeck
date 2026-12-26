import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

function resolveChromiumExecutable(): string | undefined {
  try {
    const defaultPath = chromium.executablePath();
    if (existsSync(defaultPath)) return undefined;
  } catch {
    void 0;
  }
  const cacheRoot =
    process.env['PLAYWRIGHT_BROWSERS_PATH'] ?? join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!existsSync(cacheRoot)) return undefined;
  const revisionNumber = (name: string): number => {
    const match = /^chromium-(\d+)$/.exec(name);
    return match ? Number(match[1]) : -1;
  };
  const candidates = readdirSync(cacheRoot)
    .filter((entry) => revisionNumber(entry) >= 0)
    .toSorted((left, right) => revisionNumber(right) - revisionNumber(left));
  const relativePaths = [
    join(
      'chrome-mac-arm64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ),
    join('chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    join('chrome-linux', 'chrome'),
  ];
  for (const dir of candidates) {
    for (const rel of relativePaths) {
      const full = join(cacheRoot, dir, rel);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

const executablePath = resolveChromiumExecutable();

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env['CI'] ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1',
    trace: 'retain-on-failure',
    launchOptions: executablePath ? { executablePath } : undefined,
  },
  projects: [
    {
      name: 'desktop',
      use: {
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: 'mobile',
      use: {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
});
