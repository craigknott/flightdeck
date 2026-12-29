# Flightdeck Repository Guide

Flightdeck is a local-first plugin platform for the FlightWall Mini (ESP32-S3, 128×64 HUB75 LED panel). Node 26 runs
TypeScript directly across server, engine, and plugins; only `packages/dashboard` has a Vite build step.

## Layout

- `packages/canvas/` — Dependency-free RGBA drawing primitives, fonts (`fonts/`), icons, and RGB565 helpers.
- `packages/sdk/` — Public plugin API (`definePlugin`, `field`, `format`, dates, sun math, re-exported canvas helpers).
- `packages/engine/` — Headless plugin host (`worker_threads`), show scheduler, theme compositor, automations, SQLite store, network fetcher, and plugin auditor.
- `packages/server/` — Access/scrypt/tokens/sessions, vault (`secrets.json`), firmware offer store, HTTP/1.0 wall hub & server (`8770`), Hono v5 API + `/api/live` WebSocket + static dashboard (`8771`), and CLI (`src/cli.ts`).
- `packages/host/` — The host of a hosted Flightdeck, which runs one Flightdeck server for each home: the directory of accounts, homes, and invitations (`directory.ts`, `node:sqlite`, a file that only its owner can read) with the command line `flightdeck-host` (`cli.ts`). The interfaces that these parts share are in `types.ts`. A server at home does not use this package.
- `packages/dashboard/` — Vite + React 19 + TypeScript responsive dark LED-console UI (`dist/` is gitignored).
- `plugins/` — 29 built-in plugins plus `plugins/contract.test.ts`.
- `firmware/wall/` — MIT ESP32-S3 firmware 0.6.0, based on upstream v0.1.7 from `pbarcio/flightwall-mini` (changes listed in `firmware/wall/SOURCE.md`; arduino-esp32 2.0.17, so C++11 only).
- `firmware/test/` — Host C++ harness (ASan/UBSan) that checks `firmware/wall` against the server's wire, auth, and mDNS code; `legacy-0.1.7/` is the frozen upstream parser, `arduino/` holds stand-in headers for a C++11 syntax check of every source file; `device/` is a working stand-in for the chip (virtual clock, TCP to `127.0.0.1` only, NVS and OTA slots in a state file, watchdog) with which `device.test.ts` runs the unchanged `main.cpp` loop, one process per boot, against the real wall server and hub; `wall.cpp` runs the same loop in one process at any speed for `cards.test.ts`, `themes.test.ts`, and `weather.test.ts` (the real engine and weather plugin), with the stream and the clock taken from a script, and step by step for `together.test.ts` (the real engine and hub, with random events) and `handover.test.ts` (the change from one page to the next, against a small model of its rules); `films.cpp` draws stored themes and breaks their loads for `films.test.ts`; `page.test.ts` runs the setup page's script; `chip-headers.txt` lists the header names of arduino-esp32 2.0.17, which no file in `firmware/wall/src` may share in any letter case (`update.h` hid `Update.h` on macOS and Windows).
- `firmware/{backup,flash,restore}.sh` — Safe USB backup-first flashing and rollback scripts.
- `formal/` — Models that a checker runs through every order of events within small bounds: `tla/Pairing.tla` (TLA+) holds the rules for pairing by number from `docs/hosted.md`; `README.md` lists the confirmed properties, the bounds, the map from the model to the rules and the code, and the planted bugs that the checks caught; `checks` lists what `verify.sh` runs.
- `e2e/` — Playwright end-to-end tests against a real spawned Flightdeck server (`desktop` 1280×800 and `mobile` 390×844).
- `scripts/` — Plugin tooling (`check.ts`, `sheet.ts`, `try.ts`, `fonts.ts`) and the card measurement (`hybrid.ts`).
- `docs/` — [design.md](docs/design.md), [plugins.md](docs/plugins.md), and [hosted.md](docs/hosted.md) (a proposal: pairing over the internet and accounts for a hosted Flightdeck).

## Rules and invariants

- **Zero comments:** `local/no-comments` is an error with `noInlineConfig: true` for all `.ts`, `.tsx`, `.js`, and `.mjs` files. Executable shebangs (`#!/usr/bin/env node`) are allowed.
- **TypeScript 6:** `erasableSyntaxOnly` (no `enum`, no constructor parameter properties), `verbatimModuleSyntax` (`import type`), `allowImportingTsExtensions` (`.ts` extensions), `noUncheckedIndexedAccess`.
- **ESLint 10:** Pass `{ cause }` when throwing a new `Error` inside a `catch (cause)` block (`preserve-caught-error`).
- **Plugin rules (`eslint/plugin-rules.js`):** Non-test files under `plugins/*/**` cannot use `Date.now()`, `new Date()`, `performance.now()`, `Temporal.Now`, `Math.random()`, `fetch`, `setInterval`, `setTimeout`, `console`, `process`, parent imports (`../*`), or `@flightdeck/*` other than `@flightdeck/sdk`. `setup()` must do no I/O; `render()` must be deterministic.
- **Wall protocol:** The ESP32-S3 firmware reads raw HTTP/1.0 bytes without chunk decoding. Always keep `res.useChunkedEncodingByDefault = false` and `Connection: close` on `/wall`, `/healthz`, `/alive`, `/film`, `/firmware.bin`, `/challenge`, and `/button`. The one exception is the `101` that a wall gets when it asks for `Upgrade: flightdeck-wall`; what follows it is the same raw stream.
- **Old walls:** A wall that sends no `caps` and no signature must get the 0.1.7 stream byte for byte (`F`, `T`, `L`, `U` only). New messages (`R`, `C`, `K`, `A`, `S`, `M`, `P`, `N`, `D`, `G`, `V`) go only to walls that asked; `docs/design.md` describes them. Never change `firmware/test/legacy-0.1.7/`.
- **Wall keys:** Raw keys live only under `@walls` in `secrets.json` (`Vault.wallKey`/`setWallKey`) and in the wall's NVS. Never log them, return them, or store them in `access.json`. A wall whose record is `secured` is trusted only by signature. Preserve the 5-minute OTA trial and `esp_ota_mark_app_invalid_rollback_and_reboot`; firmware on trial, or whose trial state is unknown, must not enrol for a key. A wall that rolled back refuses that version until its power was off and on (`badMark`); no restart the wall makes itself may clear that mark. Every message after `A` on a signed stream is followed by its `M` tag, and the wall must not act on a message before its tag verified. Keep the decisions in `firmware/wall/src/rules.h` (host-tested); the saved server address changes only when the owner submits one on the setup page or when a server proved the wall's key, so a found mDNS address is never saved on its own word. A wall with a key names an address it has not saved inside its signed `/wall` request (`&at=`), and the server answers `401` unless the request arrived at that address. The server sends no `K` while an update it offered to that wall is waiting, and the wall acts on the word to forget its key first, then on an offer, then on a new key.
- **TLS on the wall:** At an `https://` address the wall never connects without TLS, never looks for another server, and never has two TLS connections or its setup page next to one, because the chip has memory for one only. Every connection goes through `Cable` (`net.*`), which checks the host name and the roots in `roots.h`; `device.test.ts` runs its whole suite both ways and its stand-in for TLS fails the test when any of this is broken.
- **Stored themes:** The wall writes a film (`shelf.cpp`) only when `mayStore` holds, a server proved the key, and `Allowance` has a load left. It never writes one on trial firmware or without a key. The label of a shelf is written last, after the hash and `Film::read` passed, and the film worn last keeps its shelf, also over a restart (note `worn`, saved before the film is worn; a wall that cannot save it wears no film until its next start). `D`, `N`, and `G` count only on a signed stream, and `D` takes effect with the page after it. A change to the format of a film needs a new version byte, because walls keep films across updates.
- **The wall's own fade:** For `V` the wall only dims its whole panel (`panelVeil`) around the next picture; it draws nothing differently. A picture reaches the panel only in full dark or without a veil, never while it is still on its way, and no card, update, or screen of the wall's own is drawn under a veil: the veil is lifted first, then the screen is drawn. The veil ends at once when the link goes. The wall starts no fade in the second after one (`VEIL_REST`), because it asks the server for nothing while it fades. The decisions are `Veil` in `firmware/wall/src/rules.h`; the server hands over only the plain fade, and only when every connected wall sent `fade` and nobody watches the dashboard.
- **Firmware hardware constants:** Never change the HD-WF2 pinout or HUB75 timing in `firmware/wall/src/panel.cpp` (`HZ_16M`, `latch_blanking = 4`, `clkphase = false`, `double_buff = true`, `BRIGHTEST = 128`). Keep panel dimensions locked at `128×64` and firmware offer checks aligned with `firmware/wall/src/words.cpp` (`100,001..3,342,335` bytes, 1–23 char version, `0xE9` magic byte).
- **Security & privacy:** Secrets live only in `secrets.json` and appear in API responses as `{ $secret: "<id>" }`. Pinned hook token `input` always overrides caller body fields. Cookie-authenticated mutating routes require same-origin checks and allowed `Host` headers. Wall endpoints reject non-private IPs, proxy headers, and CORS headers. `plugins/presence` must never store, log, render, or return coordinates.
- **Pairing by number:** With `--pair-by-number` (`HubOptions.pairByNumber`) a connection without a right signature only waits (`Hub.wait`): it gets the time, the brightness, its style, and the waiting picture, and it never joins the walls that the hub knows, so no route serves it a page, a card, a film, an offer, or firmware. A key goes only down the connection whose number was typed. It is saved as _waiting_ (`Vault.setWallKey(id, key, true)`) before `K` leaves, and the wall counts as paired only after a connection signed with that key (`Hub.settle`). `Hub.pair` stays one synchronous call whose steps keep the order of `formal/tla/Pairing.tla`. The wall server then accepts only the server's own name in `Host` (`isNamedHost`; an address is not a name), so the server does not start without a name in `--allow-host`. `K` leaves only after the key and, for a new wall, the record were written and their folder was synced; a write that is in the file but not synced ends the pairing without `K`. A wall's record is removed from `access.json` before its key is deleted, and a failed record write takes the waiting key out only when the file holds no record of that wall (`Access.recordWall`). Without the switch nothing changes.
- **Models:** The properties in `formal/README.md` were confirmed by the owner; change one only when the owner agrees. A change to a rule or to code that `formal/README.md` maps to a model changes the model in the same pull request. Models carry no comments, and a planted bug (a changed copy of a model) is never committed.
- **Untracked artifacts:** Never commit `data/`, `dist/`, `contact-sheets/`, `test-results/`, `playwright-report/`, or `firmware/backups/`.

## Verify

Run the full repository verification suite (CI runs the same steps: 1–7 in the `verify` job as `pnpm verify:code`, 8 in the `formal` job):

```sh
pnpm verify
```

`pnpm verify` executes:

1. `pnpm format:check` — Prettier check (`--ignore-unknown`).
2. `pnpm lint` — ESLint 10 type-checked rules, plugin restrictions, and zero-comments enforcement.
3. `pnpm typecheck` — Root `tsc -p tsconfig.json` (packages, server, plugins, scripts, firmware test, e2e, playwright config).
4. `pnpm typecheck:dashboard` — `packages/dashboard` TypeScript check.
5. `pnpm build:dashboard` — Vite production bundle to `packages/dashboard/dist`.
6. `pnpm test` — Vitest suite (canvas, sdk, engine, server, host, all 29 plugins + contract tests, docs test, C++ firmware parser tests).
7. `pnpm test:e2e` — Playwright E2E suite across desktop (`1280×800`) and mobile (`390×844`) viewports.
8. `pnpm verify:formal` — `sh formal/verify.sh`: every line of `formal/checks`, about two minutes on a laptop with twelve cores. It needs Java 17 or newer on the `PATH` (on macOS with Homebrew: `PATH="$(brew --prefix openjdk)/bin:$PATH"`) and fetches the TLA+ tools once, by checksum, into `~/.cache/formal-verification`.

Additional targeted checks:

- ESP32-S3 cross-compile (not part of `pnpm verify`, needs PlatformIO): `./firmware/flash.sh --build-only`. CI runs it as the separate `firmware` job (`pio run -d firmware/wall -e wall`) and checks the image size and magic byte.
- Firmware shell syntax: `for s in firmware/backup.sh firmware/flash.sh firmware/restore.sh; do bash -n "$s"; done`
- Single plugin check + contact sheet: `pnpm check:plugin <id>`
