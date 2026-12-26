# Flightdeck Repository Guide

Flightdeck is a local-first plugin platform for the FlightWall Mini (ESP32-S3, 128×64 HUB75 LED panel). Node 26 runs
TypeScript directly across server, engine, and plugins; only `packages/dashboard` has a Vite build step.

## Layout

- `packages/canvas/` — Dependency-free RGBA drawing primitives, fonts (`fonts/`), icons, and RGB565 helpers.
- `packages/sdk/` — Public plugin API (`definePlugin`, `field`, `format`, dates, sun math, re-exported canvas helpers).
- `packages/engine/` — Headless plugin host (`worker_threads`), show scheduler, theme compositor, automations, SQLite store, network fetcher, and plugin auditor.
- `packages/server/` — Access/scrypt/tokens/sessions, vault (`secrets.json`), firmware offer store, HTTP/1.0 wall hub & server (`8770`), Hono v5 API + `/api/live` WebSocket + static dashboard (`8771`), and CLI (`src/cli.ts`).
- `packages/dashboard/` — Vite + React 19 + TypeScript responsive dark LED-console UI (`dist/` is gitignored).
- `plugins/` — 18 built-in plugins plus `plugins/contract.test.ts`.
- `firmware/wall/` — Unmodified MIT upstream ESP32-S3 firmware (v0.1.7 from `pbarcio/flightwall-mini`).
- `firmware/test/` — C++ stream parser test harness compiling `firmware/wall` to verify protocol output.
- `firmware/{backup,flash,restore}.sh` — Safe USB backup-first flashing and rollback scripts.
- `e2e/` — Playwright end-to-end tests against a real spawned Flightdeck server (`desktop` 1280×800 and `mobile` 390×844).
- `scripts/` — Plugin tooling (`check.ts`, `sheet.ts`, `try.ts`, `fonts.ts`).
- `docs/` — [design.md](docs/design.md) and [plugins.md](docs/plugins.md).

## Rules and invariants

- **Zero comments:** `local/no-comments` is an error with `noInlineConfig: true` for all `.ts`, `.tsx`, `.js`, and `.mjs` files. Executable shebangs (`#!/usr/bin/env node`) are allowed.
- **TypeScript 6:** `erasableSyntaxOnly` (no `enum`, no constructor parameter properties), `verbatimModuleSyntax` (`import type`), `allowImportingTsExtensions` (`.ts` extensions), `noUncheckedIndexedAccess`.
- **ESLint 10:** Pass `{ cause }` when throwing a new `Error` inside a `catch (cause)` block (`preserve-caught-error`).
- **Plugin rules (`eslint/plugin-rules.js`):** Non-test files under `plugins/*/**` cannot use `Date.now()`, `new Date()`, `performance.now()`, `Temporal.Now`, `Math.random()`, `fetch`, `setInterval`, `setTimeout`, `console`, `process`, parent imports (`../*`), or `@flightdeck/*` other than `@flightdeck/sdk`. `setup()` must do no I/O; `render()` must be deterministic.
- **Wall protocol:** The ESP32-S3 firmware reads raw HTTP/1.0 bytes without chunk decoding. Always keep `res.useChunkedEncodingByDefault = false` and `Connection: close` on `/wall`, `/healthz`, `/alive`, and `/firmware.bin`. Keep panel dimensions locked at `128×64` and firmware offer checks aligned with `firmware/wall/src/words.cpp` (`100,001..3,342,335` bytes, 1–23 char version, `0xE9` magic byte).
- **Security & privacy:** Secrets live only in `secrets.json` and appear in API responses as `{ $secret: "<id>" }`. Pinned hook token `input` always overrides caller body fields. Cookie-authenticated mutating routes require same-origin checks and allowed `Host` headers. Wall endpoints reject non-private IPs, proxy headers, and CORS headers. `plugins/presence` must never store, log, render, or return coordinates.
- **Untracked artifacts:** Never commit `data/`, `dist/`, `contact-sheets/`, `test-results/`, `playwright-report/`, or `firmware/backups/`.

## Verify

Run the full repository verification suite (matches `.github/workflows/ci.yml`):

```sh
pnpm verify
```

`pnpm verify` executes:

1. `pnpm format:check` — Prettier check (`--ignore-unknown`).
2. `pnpm lint` — ESLint 10 type-checked rules, plugin restrictions, and zero-comments enforcement.
3. `pnpm typecheck` — Root `tsc -p tsconfig.json` (packages, server, plugins, scripts, firmware test, e2e, playwright config).
4. `pnpm typecheck:dashboard` — `packages/dashboard` TypeScript check.
5. `pnpm build:dashboard` — Vite production bundle to `packages/dashboard/dist`.
6. `pnpm test` — Vitest suite (canvas, sdk, engine, server, all 18 plugins + contract tests, docs test, C++ firmware parser tests).
7. `pnpm test:e2e` — Playwright E2E suite across desktop (`1280×800`) and mobile (`390×844`) viewports.

Additional targeted checks:

- Firmware shell syntax: `for s in firmware/backup.sh firmware/flash.sh firmware/restore.sh; do bash -n "$s"; done`
- Single plugin check + contact sheet: `pnpm check:plugin <id>`
