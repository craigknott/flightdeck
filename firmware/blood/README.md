# FlightWall Mini in Blood

The [direct ESP-IDF build](direct/README.md) runs **0.6.1-blood.3** with the
FlightWall board bindings and entry point in Blood. It has its own build,
offline verification and staging directory.

The opt-in **0.6.1-blood.2** application runs natively on ESP32-S3. Use
`blood-app-shared` for the bench. Both application variants run Blood from boot
through the main loop, including the setup and input callbacks. Arduino starts the
tasks and supplies the hardware and SDK interfaces. The regular wall and Rust
builds need no Blood tools.

The earlier **0.6.1-blood.1** experiment remains available as `blood-shared`.
It calls six native functions from a C++ application. Its decoder and theme
routines are also part of the new Blood application. In the application build
they are internal Blood calls. The two experiments have separate compilers,
versions and local staging directories.

## Build and test

The tested host was an Apple Silicon Mac. Use Node 26, pnpm, PlatformIO Core 6.2.0,
the [Rust prototype's Espressif toolchain and sources](../rust/README.md)
(esp-rs/rust-build v1.100.0.0), Java 17 or newer, and the
[Blood ESP32-S3 prerequisites](https://github.com/craigknott/blood-esp32s3/tree/ec5666585e97b290aadba6685a77e40e0b5ac9ab#verify).
These include Xcode command line tools, Git, Make, curl, jq, tar, shasum, zstd,
uv and the QEMU libraries libgcrypt, glib, pixman, sdl2 and libslirp. Use absolute
paths without spaces. Allow at least 15 GB for the support tools alone.

From the Flightdeck root, use a fresh private checkout outside the worktree.
The support setup downloads pinned tools and builds its compiler inside that checkout.
Keep the same shell for the commands below.

```sh
export scratch="$(mktemp -d /tmp/flight-blood.XXXXXX)"
export BLOOD_S3="$scratch/support" PLATFORMIO_CORE_DIR="$scratch/pio"
export FORMAL_TOOLS_DIR="$scratch/formal"
git clone https://github.com/craigknott/blood-esp32s3.git "$BLOOD_S3"
git -C "$BLOOD_S3" checkout --detach ec5666585e97b290aadba6685a77e40e0b5ac9ab
make -C "$BLOOD_S3" setup
pnpm install --frozen-lockfile
cargo test --locked --manifest-path firmware/rust/Cargo.toml
./firmware/blood/verify.sh
pnpm verify
```

[verify.sh](verify.sh) runs the following checks from this worktree. Allow
PlatformIO to build all eight configurations in one invocation. Other project
configurations can clean environments they do not contain.

1. `node firmware/test/ram.ts --app` builds all eight with an empty fallback server,
   checks the target, OTA limits, native exports, buffer symbols and map sections,
   and prints the comparison below. No upload command is used.
2. `make -C firmware/blood qemu CHECK_FLAGS=--wall` checks the earlier six native
   calls, including the compiler's negative tests. The script compares the rebuilt
   object with the PlatformIO input byte for byte.
3. `make -C firmware/blood audit loop abi feed graphics services scripted` checks the
   two application ELFs, boots the shared Arduino image, runs the same application
   archive in an ESP-IDF test and runs the separate module comparisons. The last
   target builds the clock-controlled playback fixture for the host.
4. `node firmware/test/ram.ts --stage-app` verifies the version, map, staged copy and
   image. It writes a digest-named file and a manifest in
   `firmware/.work/blood-app-ota/`. This does not change the earlier experiment's
   `firmware/.work/blood-ota/` or any running server's offer.
5. `FLIGHTDECK_WALL_BUILD=blood-app-shared pnpm exec vitest run firmware/test`
   runs the firmware tests. The script then adds `FLIGHTDECK_OTA_TRIAL` pointing
   to the private app staging directory for signed round trips and failed trials
   over HTTP and TLS. It also checks the unshared device loop, including updates
   and strongest-AP selection. Run `pnpm verify` separately
   without either variable for the normal repository checks.

For a shorter rebuild use the following after initial setup. The host tests
consume generated archives, so rebuild them whenever their Blood sources change.

```sh
make -C firmware/blood app-library scripted
make -C firmware/blood/tests/panel host
make -C firmware/blood loop
FLIGHTDECK_WALL_BUILD=blood-app-shared pnpm exec vitest run firmware/test/device.test.ts
```

Keep the image on the bench. A physical trial needs separate coordinated approval.
This work leaves the USB backup and normal flashing paths on stock firmware.

## Which code runs

[application.py](application.py) selects only [bindings](bindings) as the
PlatformIO source directory. The compiler reads [app](app) and the two shared
[decoder sources](wall). [application.mk](application.mk) assembles that package,
removing only the old six export annotations, and combines the SDK declarations
into one service. The toolchain emits a C header for layouts and call signatures.
No application code is generated in C or C++.

| Blood source | Responsibility |
| --- | --- |
| [main](app/main.blood), [state](app/state.blood), [input](app/input.blood) | Boot, persistent application record, watchdog, button debounce, press classification and loop scheduling |
| [setup](app/setup.blood), [portal](app/portal.blood), [form](app/form.blood) | Joining and retrying, strongest-AP selection request, setup mode, network list, captive DNS, setup forms, address approval and key reset |
| [connection](app/connection.blood), [net](app/net.blood), [discovery](app/discovery.blood) | Address validation, TLS policy, HTTP/1.0, upgraded streams, mDNS, challenges, capabilities, reconnect and telemetry |
| [sign](app/sign.blood), [feed](app/feed.blood), [live](app/live.blood) | HMAC and session derivation over SHA primitives, framing, verification, signed commands, enrollment and update priority |
| [canvas](app/canvas.blood), [screens](app/screens.blood), [card](app/card.blood), [player](app/player.blood) | Pixels, glyph layout and drawing, text, QR placement, screens, card parsing, clock and playback |
| [picture](wall/picture.blood), [display](wall/display.blood), [panel](app/panel.blood), [playback](app/playback.blood) | Raw and packed frames, row masks, color conversion, double-buffer tracking, brightness, theme timing and fades |
| [film](app/film.blood), [shelf](app/shelf.blood), [load](app/load.blood) | Film validation, compositing, signed downloads, write budget, worn shelf protection, hashing and final label |
| [store](app/store.blood), [ota](app/ota.blood) | NVS names and readback, rapid starts, image and slot decisions, update stream, trial, acceptance and rollback |

The [board adapter](bindings/board.cpp) owns zero-initialized storage, the
Arduino setup and loop trampolines, hardware timers, event counters, radio status,
USB logging, heap and reset queries. The radio adapter ignores deliberate
association-leave reasons and configures all-channel, strongest-signal joins at
Blood's request. The setup server adapter owns HTTPD registration, response
storage, synchronization, access point, scan and UDP handles. The socket adapter
owns DNS and client handles and passes the requested host and existing roots to
the TLS implementation. Remaining wrappers expose NVS, OTA, mapped flash,
SHA-256, the QR library, static font data and DMA. The C++ SHA wrapper includes
the same [mbedTLS bridge](../wall/src/sha.cpp) as stock. Font tables, certificates,
the setup HTML and its browser script, the QR encoder, bootloader, RTOS, drivers
and SDK remain outside Blood.

The HD-WF2 adapter uses the stock pins, 128×64 geometry, double buffering,
16 MHz, 90 Hz minimum refresh, four latch-blanking clocks and the clock phase
setting `clkphase = false`. Blood caps brightness at 128. The working canvas
can change while a frame arrives. A torn frame is ineligible for display.
Publication waits for the final valid tag, including through a fade or lost link.
An unknown or trial boot cannot enroll or store films. A trial requires five
minutes of working service before acceptance. The rollback mark survives software
restarts. Setup rejects embedded NUL bytes in fields and the HTTP body reader
rejects embedded NULs. The offer parser rejects negative or overflowing byte
counts before conversion. These malformed inputs can be truncated or wrapped
by the corresponding stock string and integer routines.

## Compiler and ABI

The private compiler starts from Blood 0.0.28 in the pinned support repository.
[slices.patch](slices.patch) adds checked byte slices to the original three-argument,
trap-free target. It also disables the Xtensa frame pointer that clobbered the
sixth argument in register `a7`. [std](std) supplies the small intrinsic cast
subset under its [MIT license](LICENSE). The original release compiler emits
the host archive and layout header. Espressif Clang 19.1.2 compiles the Blood
LLVM shards using the ESP32-S3 windowed ABI.

The separate `make -C firmware/blood abi` check builds a second compiler in the
private tools folder with [application.patch](application.patch) after the slice
patch. The original decoder compiler and its refusal tests remain unchanged.
The application compiler accepts non-null C records by reference and calls
between Blood functions and out to SDK functions. Use fixed storage only.
The C caller owns zero-initialized records, gives each event producer its own
record, and lends exclusive writable regions for the duration of each call.
Entry checks return zero for missing required pointers or mutable overlap. Internal assertion,
bounds and arithmetic traps abort instead of continuing with partial state.
[cross.py](cross.py) compiles Blood function, data and metadata shards and rejects
unexpected imports, including dependencies on the hosted allocator and runtime.

The host and offline ESP32-S3 run the same [ABI exercise](tests/abi/main/abi.cpp).
512 calls check state persistence, register six in an outbound call, return values,
a 64-bit mask, and rejected record and slice aliases. Changing the sixth argument
check by one stopped the test on its first call.

## Evidence and limits

The original decoder comparison ran 1,347 streams, 67,695 fragments and 65,536
colors on the host and in offline ESP32-S3 QEMU. The application adds the
following focused comparisons. Each target runs on the host and in offline
QEMU. C++ test adapters use ASan and UBSan where configured.

| Check | Cases |
| --- | --- |
| [Feed](tests/feed) | 1,448 streams, 74,705 fragments, including partial, malformed and incorrectly signed messages |
| [Rendering](tests/render) | 127,920 cards and mutations, 1,640 frames compared with stock |
| [Panel](tests/panel) | 15 flips and 1,717 brightness settings |
| [Network](tests/net) | 62,528 transport cases |
| [Setup](tests/portal) | 5,693 HTTP and DNS cases |
| [Updater](tests/update) | 58,884 boot decisions and 480 offers |

The host update fixture also exercises NVS compatibility, eight installation
faults, both transfer sizes, five-minute acceptance, failed boots, restart
refusal, power cycles and timer wrap. The host film fixture runs the existing
49 shelf tests, including power cuts. The device bench uses the full application
with real loopback sockets and simulated TLS, Wi-Fi, NVS, boot slots and panel.
The scripted playback fixture replaces storage, network and time. Standalone
C++ oracle tests in the firmware suite still exercise stock.

The [full loop fixture](tests/loop) links the application archive into an ESP-IDF
image with simulated hardware and deterministic signed packets. It checks two
connections, time, a fragmented picture held until the final tag byte, rejection
of a damaged tag, retry delay and long-press setup. Five panel checksums match
stock. Removing the intentional tag damage makes the rejection check fail.
Other fault injections caught a displaced glyph, tag bypass, wrong brightness
limit, reversed AP comparison, shortened hostname limit and premature trial
acceptance. The QEMU loop task reported 8,032 unused bytes on a 12,288-byte
stack for this workload. This is specific to the simulated workload.

[audit.py](audit.py) checks image and ELF digests, Xtensa entry and return,
the expected application object set and actual `call8` instructions from Arduino
setup, loop, timer sampling and portal dispatch into the four Blood exports.
It follows direct calls and literal references in functions with indirect calls.
This is a static reachability estimate. It checks paths to the SDK boundaries
and reports Blood frame sums, excluding SDK callees and interrupt overhead.
The shared build has 110 reachable, separately emitted Blood functions with
111,740 function bytes excluding the four ABI wrappers. The source call graph
finds 241 reachable definitions covering 3,116 nonblank lines, including helpers
inlined in the ELF. It excludes records, external declarations, tools, tests
and data. The map assigns 116,500 bytes of linked `.flash.text` to the Blood
archive and 7,297 to the nine binding objects, including their literals and
inline SDK code. Blood accounts for **94.1%** of that combined size. This is
a measure of application and binding machine code, excluding the linked platform
libraries, unrelated firmware data and assets. It is not a runtime coverage score.

The shared Arduino binary booted in QEMU with a fresh emulated flash and no
network adapter through the reset-history read following the startup screen.
The signed HTTP and TLS trials transfer the actual Xtensa bytes and match each
boot by hash to a separately compiled host executable. Both accepted the trial
and downloaded stock 0.6.1 again. Two further staged trials cut the connection
after the signed upgrade. Both rolled back after six minutes, refused the failed
version on a software reboot and retried it only after a simulated power cycle. Physical LED timing, RF, certificate
negotiation on the chip, real flash rollback, worst-case stack and live free
heap remain unmeasured.

## Eight builds from one checkout

All sizes are bytes. Static RAM is `.dram0.data` plus `.dram0.bss` and
`.noinit` (zero here). Heap start is the linker boundary. Flash is the OTA
application file, excluding bootloader and partition table.

| Build | Data | BSS | Static RAM | Heap start | OTA image |
| --- | ---: | ---: | ---: | ---: | ---: |
| wall | 22,132 | 51,280 | 73,412 | `0x3fca61e8` | 1,007,872 |
| rust | 22,132 | 51,272 | 73,404 | `0x3fca61e0` | 1,008,048 |
| blood | 22,132 | 51,272 | 73,404 | `0x3fca61e0` | 1,009,392 |
| blood-app | 22,100 | 51,616 | 73,716 | `0x3fca6318` | 1,054,688 |
| shared | 22,132 | 46,584 | 68,716 | `0x3fca4f90` | 1,007,872 |
| rust-shared | 22,132 | 46,576 | 68,708 | `0x3fca4f88` | 1,008,080 |
| blood-shared | 22,132 | 46,576 | 68,708 | `0x3fca4f88` | 1,009,424 |
| blood-app-shared | 22,100 | 46,920 | 69,020 | `0x3fca50c0` | 1,054,704 |

Sharing a 2,048-byte buffer across the stream, discovery and update phases
saves 4,696 bytes in every pair. The separate build reserves 2,048, 600 and
4,096 bytes respectively. For either buffer configuration the application
uses 304 more static bytes than the matching C++ firmware and 312 more than
the Rust decoder experiment. The shared application image is 46,832 bytes
larger than shared C++ and 46,624 larger than shared Rust. The measurements
include differences in state layout, SDK bindings, functionality and version
strings. They do not isolate language overhead or measure live free heap.

Find the binaries, ELFs and maps under `firmware/wall/.pio/build/<environment>/`.
The headers, archives, generated IR, import lists and UART output are under
`firmware/.work/blood/`. The shared Arduino boot log is `app/boot.log` there,
and the full ESP-IDF trace is `loop/uart.log`. The manifest in the private
staging folder records the exact image digest. This run produced
`63e5125ec76b734f63aac4ff2503cdd0a810b12c90d2e9ff07052f865d21d589`.
The earlier decoder image remains
`1d86441800572ebc528047e7c00d522b1dff27a141c6eda1df99ac5ac6ead335`.
Rebuilds can change digests.
