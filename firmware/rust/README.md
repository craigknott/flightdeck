# FlightWall Mini firmware in Rust

The `rust-full` environment builds **0.6.1-rust.6** for the ESP32-S3 HD-WF2. The
[coverage checklist](COVERAGE.md) maps the 0.6.1 reference to the Rust modules
and tests. The normal production target remains `wall`. The original decoder
experiment remains available as `rust` and `rust-shared`.

## Build and test the application

Use Node 26, pnpm, a C++ compiler with ASan and UBSan, PlatformIO Core 6.2.0
and [Espressif's Xtensa Rust toolchain](https://docs.espressif.com/projects/rust/book/getting-started/toolchain.html)
with matching Rust sources. The comparison used esp-rs/rust-build v1.100.0.0.
For espup, load its export script and set `RUSTUP_TOOLCHAIN=esp`. The first cross-build
needs Cargo's standard library sources and dependencies and PlatformIO's packages.
Run the following from the repository root with Java 17 or newer on PATH for the
repository's formal checks.

```sh
pnpm install --frozen-lockfile
cargo test --locked --manifest-path firmware/rust/Cargo.toml --features full
FLIGHTDECK_WALL_BUILD=rust-full pnpm exec vitest run firmware/test
pnpm verify
```

For just the ESP32-S3 build, run

```sh
WALL_SERVER='' pio run -d firmware/wall -c "$PWD/firmware/rust/platformio.ini" -e rust-full
```

The staged exchange also needs OpenSSL 3 with its headers and libraries.
If it is outside the default compiler paths, set `OPENSSL_PREFIX` to its install
prefix. On macOS with Homebrew use `export OPENSSL_PREFIX="$(brew --prefix openssl@3)"`.
For the five matched images and a local signed OTA test, run

```sh
node firmware/test/ram.ts --full && node firmware/test/stage.ts && \
FLIGHTDECK_WALL_BUILD=rust-full FLIGHTDECK_OTA_TRIAL="$PWD/firmware/.work/rust-full-ota" \
  pnpm exec vitest run firmware/test/device.test.ts -t 'trials the staged Rust'
```

The comparison sets an empty fallback server for every build. Look under
`firmware/wall/.pio/build/rust-full/` for `firmware.bin`, `firmware.elf`,
`firmware.map`, `bootloader.bin` and `partitions.bin`. Keep the host Rust compiler on PATH for staging. The staging command rebuilds the
binding generator in a temporary folder and compares both of its outputs, fonts
and TLS roots with the Cargo output selected by the device build. The linker inputs and Rust
dependencies must also pass freshness checks against the local build times.
If the build was interrupted, clean the target with the same PlatformIO
command and `-t clean` before rebuilding. Run the
cross-build again after editing device code. Staging also checks the map,
generated binding object, embedded TLS roots, Xtensa symbols and disassembled
startup overrides. It checks the resolved HUB75 commit and compares the
bootloader and partition table against stock, checks the image header, size,
version, application digest and ELF digest, and reads back the manifest through
Flightdeck's FirmwareStore. It writes a SHA-256-named file and replaces the manifest
only in `firmware/.work/rust-full-ota/`. Keep [FULL_VERSION](FULL_VERSION) unique
for each new candidate. These commands do not install anything on a wall.

The OTA test uses a temporary server and signed requests for both downloads.
It transfers the actual images from stock to Rust and back. At each simulated boot,
the corresponding host executable runs against persisted NVS, OTA records and slot
digests. Each trial has to remain pending before five minutes and settle afterwards.
Both runs use loopback TCP. In the staged TLS run the host WiFiClientSecure
adapter uses OpenSSL with peer and host verification. The Node TLS listener checks
the name and the test asserts both signed firmware downloads used TLS sockets.
The bench creates a temporary self-signed certificate for `wall.test` and removes
it with the temporary build directory. The firmware's trust store stays unchanged.
The regular fault suite uses a simulated TLS handshake to inject connection
failures, inspect the hostname and roots, and enforce the single-connection rule.
Neither suite runs Xtensa instructions or exercises the chip's TLS allocator. The
independent device fault cases use Rust on both sides of the update. Run the unfiltered suite
without `FLIGHTDECK_OTA_TRIAL` so the initial device also runs Rust.

## What runs on the chip

The device application and driver behavior in this target are written in Rust.
This includes the Arduino startup hooks, timers, watchdog, Wi-Fi events and
socket ownership, setup request handling, flash and OTA operations and panel
writes. The build still contains native vendor code. It is **not a pure Rust
binary**. No translation unit from the stock C++ application is built.

[link.py](link.py) links the Rust static library for `xtensa-esp32s3-none-elf`
with `core` and `alloc`. Cargo reports the output directory of [build.rs](build.rs).
Only that directory's generated `abi/vendor.cpp` supplies PlatformIO project
objects. [bindings.rs](bindings.rs) describes the foreign types, direct SDK
signatures and individual C++ expressions. The generator emits the Rust declarations
and stateless C-linkage adapters together. One generic C++ allocation helper
converts a vendor constructor's `std::bad_alloc` to a null pointer. Rust checks
it, discards failed connections, and retains the TLS client only on success. The generator test compares the host and chip calls and the current Cargo outputs byte for byte. The expressions include constructor
calls, field access and inline methods unavailable as C functions. The compiler
checks direct SDK signatures, object storage capacity and alignment against
the target headers. No C++ string, IP address, request or client object passes
by value across the boundary. The Rust driver reserves aligned, stationary
storage for long-lived objects, which it initializes once before using them.
It destroys its single optional TLS client on close. Other allocation failures in vendor code can still abort the process.

| Rust owner | Retained dependency and role |
|---|---|
| [driver/mod.rs](src/full/driver/mod.rs) and [app.rs](src/full/app.rs) | PlatformIO espressif32 6.9.0, Arduino-ESP32 2.0.17 and ESP-IDF provide startup, USB serial, chip ID, heap readings, clock, GPIO, timer, task watchdog, reset and RNG. |
| [network.rs](src/full/driver/network.rs) | Arduino WiFi, WiFiUDP, WiFiClient and WiFiClientSecure with mbedTLS. Rust chooses the scan order and event handling, owns the three plain slots and single TLS slot, and sets timeouts. Firmware uses the unchanged PEM data in `wall/src/roots.h`. |
| [web.rs](src/full/driver/web.rs) | ESP HTTP server, request fields and response primitives. A C++ standard library mutex guards Rust portal state. |
| [storage.rs](src/full/driver/storage.rs) | Arduino Preferences and Update, ESP partition and OTA APIs, mbedTLS SHA-256. Rust handles the saved key lifecycle, OTA state lookup, hash lifecycle, slot decisions, trial, confirmation and rollback. |
| [display.rs](src/full/driver/display.rs) and [panel.rs](src/full/panel.rs) | MatrixPanel I2S DMA 3.0.14 at `f17fb7fe9d487e9643f919eb5aeedea8d9d1f8d7`. HD-WF2 pins, 128 × 64, HZ_16M, 90 Hz minimum refresh, blanking 4, phase false, double buffering and maximum brightness 128. The pixel loop is Rust. The final RGB888 write uses the generated adapter for the inline vendor method. |
| [canvas.rs](src/full/canvas.rs) | Direct bindings to the bundled Nayuki qrcodegen C library. [build.rs](build.rs) extracts font data from `fonts.h`. The setup page remains the same embedded `page.html` phone asset, including its browser script. |
| Runtime | Xtensa GCC 8.4.0, ESP-IDF bootloader and FreeRTOS, C allocator and abort, C++ runtime and mutex. The loop stack is 12,288 bytes and the HTTP server stack is 8,192 bytes. The stock 8 MB DIO layout uses `default_8MB.csv`. |

Only the Arduino loop owns the app, canvas, hash stream and 2,048-byte transfer
buffer. The signed film piece has separate storage across reads. The button timer
publishes atomic bits, with polling only if the timer failed to start. Wi-Fi events
publish atomic counters. The setup task takes the portal mutex for state changes
and releases it before sending a reply. During the foreground Wi-Fi scan,
status requests can still complete and a second scan cannot start. Uploads over 1,200 bytes get an immediate error and close. An accepted form upload must finish within 12 seconds
including partial reads. Shutdown drains handlers before dropping
state. TLS opens only after the portal stops. The driver has one secure socket slot.
Mapped film views borrow their shelf until rendering finishes. Erasing or writing
requires exclusive access to the shelf.

[bench/host.cpp](bench/host.cpp) and [bench.rs](src/full/bench.rs) are host-only.
Each test folder gets a separate Cargo target so concurrent builds cannot
replace another linker’s input. The device bench compiles the same generated bindings against stand-ins for
the vendor classes and headers. Its firmware version comes from each host
executable. The C++ stand-ins and reference use sanitizers. The Rust static library runs with
the bench feature and Rust's host runtime. The script harness supplies virtual
time, keys and wire fragments. The device suite runs actual setup and loop entry
points with the simulated peripherals. The reference-only C++ unit tools and the
frozen 0.1.7 reader stay separate.

## Matched ESP32-S3 builds

All quantities below are bytes except the absolute heap start addresses. These
are link-time measurements. A lower heap start leaves more address space.

| Build | Application | Static RAM | Heap start | Gain vs stock | OTA image |
|---|---|---:|---:|---:|---:|
| wall | C++ | 73,412 | `0x3fca61e8` | 0 | 1,007,712 |
| rust | C++ with Rust decoder | 73,404 | `0x3fca61e0` | 8 | 1,007,888 |
| shared | C++ with shared buffer | 68,716 | `0x3fca4f90` | 4,696 | 1,007,712 |
| rust-shared | C++ with Rust decoder and shared buffer | 68,708 | `0x3fca4f88` | 4,704 | 1,007,920 |
| rust-full | Rust with shared buffer | 68,020 | `0x3fca52e8` | 3,840 | 990,144 |

Of the 5,392 bytes less static RAM than stock, buffer reuse alone accounts for
4,696 bytes. The full port uses 696 fewer static bytes than the shared C++ control.
Its heap starts 856 bytes higher than that control because instruction RAM and
alignment also consume address space. The whole application changed layout and
allocation patterns, so this comparison cannot isolate a language effect.

### How much is Rust?

The previous 0.6.1-rust.2 device sources were about 94% Rust by nonblank
line count, excluding host branches, tests, assets, build tools and third-party
libraries. In 0.6.1-rust.6 the two handwritten C++ driver files are gone.
All handwritten device behavior lives in Rust. The binding specifications still contain handwritten C++ vendor expressions.
The single generated translation unit defines 157 native adapters before
link-time removal of unused sections. Generated bindings, vendor libraries,
the embedded phone page and test doubles are outside the application measure.

The staging command reports a second measure, the linker's executable sections
(`.flash.text`, `.iram0.text` and `.iram0.vectors`). In the matched build,
59,611 of 774,133 bytes (7.70%) came from the Rust archive, including compiler
support. The generated binding object contributed 4,141 bytes (0.53%), including
vendor inline methods. The remaining 710,381 bytes include SDKs, runtime,
drivers, other native libraries, literals and alignment. These counts exclude
the separate bootloader, non-executable data and image packaging. They measure
space, not time spent running in each language.

### Hardware status

On January 1, 2027 an approved HD-WF2 running stock 0.6.0 installed the
990,144-byte 0.6.1-rust.6 image by signed LAN OTA. The owner saw the normal
playlist. The server sent over 3,200 pictures and three cards before the wall
reopened its signed stream with the stored theme. At 315 seconds of uptime the
wall reported zero Wi-Fi rejoins, 92,356 bytes free, a 69,508-byte low and a
79,860-byte largest free block. These are samples from one wall.
The wall installed the saved stock 0.6.0 image by signed OTA. The network
dropped most probes for several minutes during startup. Stock reconnected
on channel 1 at −67 dBm. Rust had used channel 11 at −53 dBm. The wall
reported its stored theme again with 575 seconds of uptime on stock. Both
versions passed their five-minute trials. The original offer and wall selection
were restored. No pairing changes were needed. The different radio conditions
limit performance comparisons.

The December 31 trial of 0.6.1-rust.2 lost the connection during playback.
Packet loss continued on stock. The cause remains open.

The largest individual Rust stack frame identified from the Xtensa
`entry` instructions is 880 bytes in the panel drawing routine. Nested calls,
SDK functions and task scheduling also consume stack. The measurements in the
decoder section below apply only to that decoder. Task stack margins,
DMA timing, long-run Wi-Fi reliability, on-chip TLS and deliberate power cuts
or bootloader rollback still require a separately authorized hardware test.

## Original decoder experiment

This experiment keeps the ESP32-S3 board, panel driver, Wi-Fi, TLS, message authentication,
storage and OTA updater of the production wall. A Rust static library decodes the pixels of
raw and packed pictures (`F` and `R`). The normal `wall` build needs no Rust tools.

### Decoder and buffer changes

The C++ reader checks the row mask and the length. It lends Rust one input fragment,
the 128 × 64 RGB565 canvas, the dirty-row mask and a cursor for that picture. All four
must be distinct and valid for the call. The canvas is 64 rows of 256 bytes on this
little-endian board. Rust retains no pointers and allocates no heap memory. It can
reject a malformed body. As before, only the C++ reader can release a complete picture
after verifying its tag on a signed stream.

A separate experiment shares a 2,048-byte array between the main loop's network read,
discovery and update download. Discovery reads at most 600 bytes and runs outside the
active stream. Before an update the loop finishes processing the current read, stops
the stream and film transfer, calls the synchronous updater, then returns. The updater
now reads at most 2,048 bytes per call instead of 4,096. The pending film piece still
needs its own storage across reads. Revisit this sharing before moving any of these
operations to a different task.

### Reproduce the four controls

From the repository root, install the normal dependencies with `pnpm install --frozen-lockfile`.
Put PlatformIO Core 6.2.0 and the [Espressif Xtensa Rust toolchain](https://docs.espressif.com/projects/rust/book/getting-started/toolchain.html)
with matching Rust sources on PATH. With an espup installation, load its export script
and set `RUSTUP_TOOLCHAIN=esp` in the shell. The build uses Cargo's `-Zbuild-std=core`.
The measurements below used esp-rs/rust-build v1.100.0.0 and the wall's pinned PlatformIO platform.

```sh
cargo test --locked --manifest-path firmware/rust/Cargo.toml
node firmware/test/ram.ts
FLIGHTDECK_WALL_BUILD=rust-shared pnpm exec vitest run firmware/test
```

The comparison builds all four images with an empty fallback server address and checks
the decoder and shared buffer symbols in the link maps. The totals include initialized
data, zero-initialized data and `.noinit`. The heap boundary accounts for alignment and
shared instruction memory. Positive savings mean more space. All sizes are bytes.
These builds use 0.6.1 and 0.6.1-rust.1.

| Build | Decoder | Shared buffer | Static data | Lower heap start by | OTA image |
|---|---|---|---:|---:|---:|
| wall | C++ | No | 73,412 | 0 | 1,007,712 |
| rust | Rust | No | 73,404 | 8 | 1,007,888 |
| shared | C++ | Yes | 68,716 | 4,696 | 1,007,712 |
| rust-shared | Rust | Yes | 68,708 | 4,704 | 1,007,920 |

The 8-byte difference comes from decoder state layout. The other 4,696 bytes come
from removing two static arrays, which works with either decoder. These numbers
exclude runtime allocations such as the DMA buffers, task stacks and TLS heap.
They say nothing about replacing Arduino or changing the display driver.

### Historical decoder measurements on hardware

One FlightWall Mini took a signed update from 0.6.0 to 0.6.0-rust.1 and a signed
update back to the saved 0.6.0 image. Both passed the five-minute trial. These
are reports from the same wall and show over local HTTP after each boot, with
the stored theme active. The stock image here is the original server image,
which has a fallback server address. The build comparison above uses no fallback.

| Firmware | Uptime (seconds) | Free heap (bytes) | Lowest since boot (bytes) | Largest block (bytes) |
|---|---:|---:|---:|---:|
| 0.6.0 before the test | 573 | 88,620 | 51,656 | 75,764 |
| 0.6.0-rust.1 | 332 | 93,292 | 42,404 | 81,908 |
| 0.6.0 restored | 381 | 88,172 | 59,816 | 75,764 |

The prototype had 4,672 to 5,120 more bytes free and a lower minimum in this
run. A single sample cannot isolate the cost of an individual frame or reconnect.
Both versions had visible lag and stream interruptions. During each trial the
wall omits `film` and receives animated pictures over the network. The stored
theme returned on each version after the trial. Network delays continued on
stock even then. Repeat on a stable link with the same playlist before drawing
conclusions about latency or the minimum heap. TLS remains unmeasured on hardware.

### Test a signed decoder update

Use a verified backup as described in the [firmware guide](../README.md). Build the four
images first so the bench also has a stock image. Give each new OTA candidate a unique
version in [VERSION](VERSION). The decoder experiment uses its own OTA version.

```sh
./firmware/flash.sh --rust --build-only --stage-ota firmware/.work/ota
FLIGHTDECK_WALL_BUILD=rust-shared FLIGHTDECK_OTA_TRIAL="$PWD/firmware/.work/ota" \
  pnpm exec vitest run firmware/test/device.test.ts -t 'trials the staged Rust'
```

The bench serves the actual candidate and stock bytes over signed connections. After
each simulated reboot it runs the corresponding host build, once over plain HTTP and
once behind the TLS stand-in. It cannot exercise the chip's bootloader or panel.

Before a hardware trial, retain the current manifest and matching known-good image.
Keep USB recovery available. Record the signed wall's firmware version, Free heap,
Lowest heap and Largest block from **Walls** after a cold start and a steady stream.
Use the same server, connection type, theme, show and run length for each trial.
Lowest heap is the low since boot, which can include a handshake. It does not
identify the exact time of the low.

Stage the checked build in the server's firmware folder with the same command and
`--stage-ota ~/.flightdeck/firmware`. Approve it only for the intended wall in **Walls**.
Check that it reconnects signed, shows both full and packed updates and runs through
the five-minute trial. Compare heap reports after the same workload and reconnects.
If it cannot hear its server for six minutes on trial, the existing rollback rules
apply. After a successful trial, returning to stock needs another approved update
using the saved manifest and image, or USB recovery.
