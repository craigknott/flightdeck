# Contributing to Flightdeck

Thank you for helping improve Flightdeck! Contributions are welcome across plugins, the show engine, server protocol,
dashboard UI, documentation, and hardware feedback.

By participating in this project you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md). To report a security
vulnerability privately, see [SECURITY.md](SECURITY.md).

## Ways to contribute

- **Build or improve a plugin:** Add a new screen, theme, transition, or fix an edge case in `plugins/`. Start with
  [docs/plugins.md](docs/plugins.md).
- **Dashboard & UX:** Improve responsive desktop/mobile controls in `packages/dashboard/`.
- **Core engine & server:** Work in `packages/canvas`, `packages/sdk`, `packages/engine`, or `packages/server`.
- **Docs & hardware notes:** Clarify setup steps, board quirks, or troubleshooting in `docs/` and `firmware/README.md`.
- **Ideas & questions:** Open a thread in [GitHub Discussions](https://github.com/craigknott/flightdeck/discussions).

## Development setup

Requirements:

- **Node.js 26+** (see `.node-version`)
- **pnpm 12+** (`package.json` specifies `pnpm@12.23.0`)
- A C++ compiler (`g++` or `clang++`) for the firmware stream parser tests in `firmware/test/`
- Playwright Chromium (`pnpm exec playwright install chromium`) for E2E tests

```sh
git clone https://github.com/<your-username>/flightdeck.git
cd flightdeck
pnpm install
pnpm build:dashboard
node packages/server/src/cli.ts start --data ./data/dev
```

For hot-reloading dashboard development alongside the backend API:

```sh
pnpm --filter @flightdeck/dashboard dev
```

The Vite dev server proxies `/api` (including `/api/live` WebSocket) and `/hooks` to `http://127.0.0.1:8771`.

## Repository conventions

The linter and typechecker enforce these rules automatically:

- **Zero comments in code:** `local/no-comments` rejects all comments in `.ts`, `.tsx`, `.js`, and `.mjs` files
  (`noInlineConfig: true`). Executable shebangs (`#!/usr/bin/env node`) are allowed. Keep names and small functions
  self-explanatory.
- **TypeScript 6 strictness:** `erasableSyntaxOnly` (no `enum`, no constructor parameter properties),
  `verbatimModuleSyntax` (`import type`), `allowImportingTsExtensions` (`.ts` extensions), and `noUncheckedIndexedAccess`.
- **ESLint 10:** Always pass `{ cause }` when throwing a new `Error` inside a `catch (cause)` block
  (`preserve-caught-error`).
- **Wall protocol:** Keep `res.useChunkedEncodingByDefault = false` and `Connection: close` on `/wall`, `/healthz`,
  `/alive`, and `/firmware.bin`. Keep panel dimensions locked at `128×64` and firmware bounds aligned with
  `firmware/wall/src/words.cpp`.
- **Security & privacy:** Never commit secrets, personal coordinates, or local data directories (`data/`, `dist/`,
  `contact-sheets/`, `test-results/`, `playwright-report/`, `firmware/backups/`). `plugins/presence` must never store,
  log, render, or return coordinates.

## Adding or modifying a plugin

1. Read [docs/plugins.md](docs/plugins.md) for the full SDK reference and visual guidelines.
2. Remember the plugin ESLint rules (`eslint/plugin-rules.js`): non-test files under `plugins/*/**` cannot use
   `Date.now()`, `new Date()`, `performance.now()`, `Temporal.Now`, `Math.random()`, `fetch`, `setInterval`,
   `setTimeout`, `console`, `process`, parent imports (`../*`), or `@flightdeck/*` other than `@flightdeck/sdk`.
3. Keep `setup()` free of I/O, validate all external responses with Zod, declare every reachable host in `network`, and
   keep `render()` deterministic from its arguments.
4. Provide representative `samples` (including long names/worst cases) and unit tests in `index.test.ts` using mocked
   network responses (`hostPlugin` from `@flightdeck/engine/testing`).
5. Run the plugin checker and **visually inspect** the generated contact sheet under `contact-sheets/<id>.png`:

   ```sh
   pnpm check:plugin <id>
   ```

6. Optionally test live upstream responses without modifying code:

   ```sh
   pnpm try <id>
   ```

Note on plugin trust: plugins run inside the Flightdeck server worker process with the rights of the server. The
`network` list helps catch mistakes and informs users; it is not a sandbox.

## Submitting a pull request

1. Create a feature branch from an up-to-date `main`.
2. Keep changes focused and include tests for behavior changes.
3. Run the full verification suite before opening your PR:

   ```sh
   pnpm verify
   ```

   The last step, `pnpm verify:formal`, checks the models in `formal/` and needs Java 17 or newer on the `PATH`. The
   steps before it are `pnpm verify:code`.

   If you changed firmware shell scripts, also run:

   ```sh
   for s in firmware/backup.sh firmware/flash.sh firmware/restore.sh; do bash -n "$s" || exit 1; done
   ```

4. Include contact sheets or screenshots in your PR description for visual or UI changes.
5. Wait for the `verify` CI check and review approval. Pull requests are squash-merged into `main` with merged branches
   automatically deleted.
