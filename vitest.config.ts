import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/*/test/**/*.test.ts',
      'plugins/**/*.test.ts',
      'scripts/**/*.test.ts',
      'firmware/test/*.test.ts',
    ],
    restoreMocks: true,
    unstubGlobals: true,
    server: { deps: { external: [/\/flightdeck-[^/]+\/.*\/index\.ts$/] } },
  },
});
