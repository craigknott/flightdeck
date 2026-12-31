# Rust wall prototype

This experiment keeps the ESP32-S3 board, panel driver, Wi-Fi, TLS, message authentication,
storage and OTA updater of the production wall. A Rust static library decodes the pixels of
raw and packed pictures (`F` and `R`). The normal `wall` build needs no Rust tools.

## What changed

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

## Reproduce the comparison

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

## On the wall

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

## Test a signed update

Use a verified backup as described in the [firmware guide](../README.md). Build the four
images first so the bench also has a stock image. Give each new OTA candidate a unique
version in [VERSION](VERSION). Only the combined experiment has an OTA version.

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
