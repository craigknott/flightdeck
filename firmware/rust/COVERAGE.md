# Rust application coverage

Reference at 7ff4f433, firmware/wall/src. The full image compiles none of its C++ translation units. The [driver inventory](README.md#what-runs-on-the-chip) separates the handwritten Rust implementation from the generated native bindings and SDKs. The rows below pair each owner with its acceptance check under firmware/test or Cargo. Run the Rust checks with the full target selected as described in README.md.

| Reference (.cpp and matching .h unless specified) | Rust owner | Acceptance check |
|---|---|---|
| main.cpp, button.h | app.rs, button.rs | device.test.ts boot reasons, quick starts, stuck dials, timer fallback, held and double presses, watchdog registration, reconnects |
| rules.h | app.rs, ota.rs, player.rs, panel.rs | device.test.ts enrolment, recovery, shelf ration and trial, handover.test.ts and fade.test.ts model traces |
| portal, page.html and generated page.h | portal.rs, app.rs and the original embedded phone asset | Cargo form, network and DNS cases, wall.test.ts threaded callback, fragmented slow form over clock rollover and shutdown, page.test.ts phone script, device.test.ts provisioning, wrong host, re-pair and mesh |
| store | store.rs | device.test.ts simulated NVS, failed writes, cold boots and stock exchange |
| discovery | discovery.rs | device.test.ts real responder, relayed and unknown servers, Cargo malformed DNS |
| net, roots.h | net.rs and unchanged PEM data | device.test.ts HTTP/1.0 and TLS stand-in with host, trust, upgrade, deadlines and resource checks, hosted.test.ts real router |
| words | net.rs, discovery.rs, portal.rs, ota.rs, canvas.rs | Cargo address, header, form, DNS and offer tests, device.test.ts and scripted clock screens |
| sign, sha.cpp | auth.rs | pictures.test.ts SHA faults, replay, bad proof, seals and tags, device.test.ts signed requests and counters |
| feed | feed.rs, lib.rs cursor | pictures.test.ts malformed, split and legacy streams and F R T L C V P A M K U S D N G, device.test.ts signed commands and film pieces, differential.test.ts signed and legacy fragment traces |
| canvas, fonts.h, screens | canvas.rs and build.rs font data | wall.test.ts 14 exact RGB565 screen comparisons including QR, cards.test.ts, weather.test.ts, device.test.ts hashes and scripted panels |
| card | card.rs | cards.test.ts and weather.test.ts pixel comparisons, handover.test.ts stale and interrupted cards |
| player | player.rs | handover.test.ts, together.test.ts and cards.test.ts loss, clock drift, deadlines and rollover |
| film | film.rs | films.test.ts invalid tables and RGB565 output, themes.test.ts compositor and frame timing |
| shelf | shelf.rs, app.rs | films.test.ts simulated sector failures, device.test.ts signed loads, cuts, last worn retention, ration and trial refusal |
| panel | panel.rs | scripted and device benches capture double-buffer output and brightness, fade.test.ts levels and timing, chip build checks driver integration |
| ota, trial.h | ota.rs, app.rs | Cargo records, offer limits and wrapping deadlines, device.test.ts failed lookups and record reads, interrupted downloads, short writes, SHA, five-minute confirmation, six-minute rollback, bootloader errors, bad version and signed staged exchange |

## Acceptance checklist

- [x] Leave the frozen legacy reader, C++ application, default build and hybrid decoder intact. Build five matched images and check Rust object ownership, stack, deferred trial confirmation, chip, digests and partition parity with `ram.ts --full` and `stage.ts`.
- [x] Compare identical virtual-clock runs against the C++ loop. Check panel bytes, frame and brightness events, request paths, state and reconnects. Check signed raw and packed fragments with an active theme, delayed tags, a bad tag, legacy pictures, malformed headers, card expiry and disconnected clocks.
- [x] Exercise the Rust loop with the real wall server and hosted router. Use ephemeral loopback listeners, a chip stand-in and test keys. Verify authentication, strongest matching Wi-Fi, the setup page, trust and timing, failed writes, pairing and reconnects.
- [x] Suspend enrolment and film capabilities while OTA state is unknown. Refuse updates until lookup and record reads recover. Inject interrupted writes, power loss, wrong content length, bad magic, altered bytes, failed confirmation and failed rollback. Exercise the five-minute trial and refused-version mark.
- [x] Round-trip stock to Rust to stock using the actual staged bytes, signed HTTP requests over plain TCP and verified OpenSSL to Node TLS on loopback. Confirm each trial in simulated time and keep the same saved key.
- [x] On an approved physical HD-WF2, install 0.6.1-rust.6 by signed LAN OTA, check playlist playback and the stored theme after confirmation, then reinstall the original 0.6.0 image and verify its confirmation and the original offer.

### Edge cases

Rust yields immediately after a verified sealed forget instruction. It applies any preceding verified brightness change and clears the key before capability refresh or any later frame. The reference can lose the instruction when a malformed header follows it in the same read or when the trial ends in that read. The Rust-only authenticated removal tests cover both cases and the split-read control. A bad tag still authorizes nothing. The Rust offer parser also requires exactly three fields, a server-valid version and a decimal size. It rejects malformed strings that the older formatted scanner could accept. Setup rejects embedded NULs and invalid UTF-8. To keep setup shutdown inside the watchdog budget, Rust aborts a form that has taken 12 seconds at the next receive return. The SDK default timeout on each individual receive is five seconds. The threaded bench stops the portal during an upload with one byte every four seconds, starting just before clock rollover. It also drains a pending reply.

The automated suite uses no physical wall. The hardware observations below cover one LAN and one panel. Physical power cuts, TLS memory, forced watchdog resets, bootloader rollback, panel timing and brightness still need bench measurements.

## Driver checks for 0.6.1-rust.6

- [x] Compile the Rust driver with the generated vendor calls on the host and Xtensa. Regenerate the bindings, compare the host and device calls, and assert SDK signatures, alignment, storage bounds, trivial destruction for temporary configurations, HUB75 pin offsets and bus frequency. Retain 12,288 and 8,192 byte stacks for the loop and setup portal.
- [x] Reject the previous driver objects, an extra application archive, native objects hidden inside the Rust archive, a missing or foreign Rust owner, mutable binding state, a truncated TLS root set and a mismatched ELF or application digest. Run `pnpm exec vitest run firmware/test/ram.test.ts` and `node firmware/test/stage.ts` after the matched builds.
- [x] Exercise the real Rust callback and HTTP routing, body reads, slow shutdown, pin mapping, RGB output, fade levels, failed key writes and removals, lost commit acknowledgement, restart counter writes and reloads against the device stand-ins.
- [x] Exchange the staged image and stock bytes through signed loopback downloads over HTTP and TLS. The test executes host binaries, never the Xtensa image.
- [ ] On a separately authorized bench, measure physical scanout, stack margins and full-frame time with up to 8,192 pixel calls per frame. Test long-run Wi-Fi stability, on-chip TLS and forced bootloader rollback.

### Verification record for 0.6.1-rust.6

| Check | Result |
|---|---|
| Rust | 11 unit tests and one binding generation test passed for each of `full` and `--all-features`. |
| Firmware bench | 1,023 passed and 39 skipped with `rust-full`. This includes the reference tools, signed stream and pixel comparisons, the real server and hosted router on loopback, and independent fault simulations. |
| Hybrid controls | Both original hybrid builds passed all 319 picture cases. The shared decoder run also passed the ten build and staging tests. |
| Staged exchanges | Four signed host tests passed. HTTP and OpenSSL TLS each exercised both stock → Rust → stock and an offline rollback with refusal until a power cycle. |
| Cross-build | Five matched builds passed. The ESP32-S3 image is 990,144 bytes. The ESP image tool reported chip ID 9, 8 MB DIO at 80 MHz, valid checksum and appended hash. The image matched the ELF and the stock bootloader and partition files matched byte for byte. |
| Repository | `pnpm verify` passed with 3,208 tests, 52 skipped, 54 Playwright passes and 20 formal pairing checks. This suite runs the stock wall. |
| Shared bench | After integration with the Blood targets, 168 Blood application device tests and 500 scripted picture, film and card tests passed. The shared Blood decoder passed 536 device, picture and film tests. These runs used host builds. |
| Physical LAN | On January 1, 2027 the HD-WF2 played the normal playlist on Rust and reopened its signed stream with a stored theme at 315 seconds uptime. Stock 0.6.0 reconnected after several minutes of packet loss and reported its stored theme at 575 seconds. [Hardware observations](README.md#hardware-status) |
| Staged SHA-256 | `71470f49d7a2320a09222cc36912e68588072c0aab565e13ebab4da28f360dc0` for this local build. Compiler paths and build metadata can change it. |

### Review regressions

Opus and Neon Extra reviewed the scope and implementation. Opus rechecked the first set of fixes. Neon Extra rechecked the TLS, driver and setup changes. The final scan fix below was verified locally after those reviews.

- The TLS constructor can throw when allocating its internal SDK context. Generated native code catches allocation failure before it crosses into Rust. Rust deletes a client whose handshake failed. The bench tries each failure twice without an intervening close and checks the live object count.
- The portal rejects oversized forms without reading the body. It queues a requested network refresh during a foreground scan. When that refresh starts, the automatic join yields so the radio can finish the scan. This last change passed a failing-then-passing bench case after independent review, with no further reviewer pass. The bench checks the changed list, a concurrent status response, access point options, station states and HTTP content types.
- The panel refresh field is eight bits on the chip and on the bench. Build-time assertions check SDK constants for reset, OTA and Wi-Fi, and the exact QR buffer size. Empty or oversized native strings never become partial settings. The Rust copy test includes empty capacity and null pointers.
- Staging rejects a Rust source or generated adapter newer than its build product, or a new archive or binding object linked only in a failed build. `ram.test.ts` exercises each ordering.
- The first parallel rerun failed when a test linker could not find a shared Cargo archive. Host tests now build under their own temporary directories. Stage independently regenerates the bindings and rejects the old generated translation unit. It checks the HUB75 revision against the stock and full dependency checkouts.
- On both HTTP and TLS, the activation fault originally lost the SDK diagnostic because a second abort reset the error. Abort is now limited to an incomplete or invalid download. Activation failures keep the diagnostic, leave the running slot selected, and permit a clean retry.
- A foreground Wi-Fi scan used to hold the setup mutex. A concurrent status request reproduced the stall. Rust now reserves the scan, releases the mutex, and tells a second scan request that results are pending. The stand-ins check an open SSID, a 32-byte secured SSID and a DNS reply to the phone on UDP port 49217.
- The QR functions now go through the same compiler signature checks as the other direct C calls. Temporary SDK configuration objects must have trivial destructors. The ABI generator tests compare every generated call on the simulated and device paths.
- In the OTA simulator a power cut exits the process. The film flash double instead saves a partial write or erase and returns an error to Rust. It never unwinds a C++ exception through Rust. Neither exercises real flash under a power cut.

The previous physical 0.6.1-rust.2 trial reached signed playback and returned to stock during network problems. It did not test the driver port.

## Historical verification record for 0.6.1-rust.2

See [the build guide](README.md) for the commands, retained libraries and matched image measurements. All device boots in these results ran as host processes. Only the image and link checks used the Xtensa build.

| Check | Evidence |
|---|---|
| Cargo and formatting | `cargo fmt --check` passed. The full and all-feature suites each passed 10 tests, the original decoder passed one. |
| Firmware tests | 1,014 passed with the full application selected and 1,004 with stock. The totals include shared reference tests. Target and transport filters account for skips. A selected hybrid regression run passed 227 tests. |
| Signed staged exchange | Both transports passed with the production Flightdeck wall server. The encrypted run required the host OpenSSL adapter, name verification and a TLS socket for each download. The original simulated handshake failed against the TLS listener. |
| Cross-build and staging | All five builds succeeded. ESP32-S3 chip ID 9, magic `0xe9`, DIO 80 MHz, 8 MB, valid image checksum and appended digest. Stock bootloader and partition bytes matched. The manifest identifies the exact local image by its SHA-256. |
| Repository | `pnpm verify` passed with 3,164 tests, 54 browser tests and all 20 existing pairing model checks. These models cover server pairing rules. They do not verify the Rust implementation. The stock and Rust firmware suites, formatting, type checking and lint also ran separately after the bench changes. |

Independent review led to the following fixes. Tests reproduced the key removal, brightness and slow form failures before the fixes and passed afterwards.

- A verified request to remove the key now wins over malformed trailing data and a trial-ending reconnect. A verified brightness change preceding it takes effect. The bench checks both together and across reads on both transports.
- Added missing fault coverage for unknown OTA state, including a failed lookup and unreadable records on paired and unpaired walls. Key acquisition, film storage and updates stay blocked until recovery.
- The slow setup form test and deadline cover shutdown while receiving. The SDK still controls the duration of a single blocked receive.
- The recorded binary size was corrected against the built and staged files. Startup checks inspect the strong rollback and stack overrides and the values they return.
