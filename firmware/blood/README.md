# FlightWall Mini in Blood

`blood-shared` builds the complete Arduino ESP32-S3 application as **0.6.1-blood.1**.
It runs native Blood code for picture decoding, parts of stored themes, and the color
conversion on the way to the HUB75 panel. The rest of the firmware is shared C++.
The ordinary wall and Rust builds need no Blood tools.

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

[verify.sh](verify.sh) runs these checks in order. The builds use an empty fallback
server address. Run the six builds together because PlatformIO can clean environments
absent from a later project configuration.

1. `node firmware/test/ram.ts --blood` builds all six environments, checks S3 image
   limits, decoder and transfer-buffer symbols, and prints the memory comparison.
2. `make -C firmware/blood qemu CHECK_FLAGS=--wall` runs the host comparison and
   ESP-IDF test firmware, checks the two Arduino ELFs and their application digests,
   and boots the shared image offline. The script compares the rebuilt Xtensa object
   with the one produced for PlatformIO byte for byte. For a quick host-only run use
   `make -C firmware/blood compare`.
3. `node firmware/test/ram.ts --stage-blood` checks the version, map, image and copy
   and writes a local offer under `firmware/.work/blood-ota/`. Only the shared build
   has a separate trial version. The unshared build is for measurement only.
4. `FLIGHTDECK_WALL_BUILD=blood-shared pnpm exec vitest run firmware/test` runs the
   real loop on the host. The script then sets `FLIGHTDECK_OTA_TRIAL` to the local
   offer directory and runs both staged Blood trials in `device.test.ts`.
   Rebuild the host archive with `make -C firmware/blood host` before running
   Vitest separately after Blood source changes.

This workflow needs no serial port, server data folder or wall. It leaves the USB
backup and flashing scripts alone. Keep this offer on the bench. Any hardware trial
requires separate approval.

## Code boundaries

- [picture.blood](wall/picture.blood) checks the row mask, length and first-picture
  coverage. It decodes raw `F` and packed `R` bodies, including skip, literal and
  repeat runs. It writes pixels, marks completed rows, advances across sparse masks
  and checks the end of the body. Partial pixels and runs survive fragment boundaries.
- [display.blood](wall/display.blood) validates each film frame and its ordered dot
  groups, builds the solid-pixel mask, composites page pixels and shaded backgrounds,
  and expands RGB565 for each pixel sent to the panel.
- [feed.cpp](../wall/src/feed.cpp) lends Blood three distinct byte ranges for the
  duration of a call. They contain the input fragment, the 16,384-byte canvas and
  24 bytes of state. The state consists of two little-endian 64-bit masks followed
  by row, byte offset, run length, operation, low byte, packed, covered and last.
  The caller supplies valid storage. No pointer escapes and no allocator is linked.
  C++ still owns the envelope, signature checks and release of a complete picture.
  A rejected stream can dirty the working canvas. It cannot publish an unverified frame.
- C++ also owns the main loop, text, cards, film storage and remaining layers,
  fade decisions, HD-WF2 pinout and HUB75 DMA timings, Wi-Fi, TLS, pairing, signing,
  OTA, five-minute trial and rollback. The shared buffer is the existing Rust
  experiment's `FD_SHARED_TRANSFER` option. The updater and its read size match
  the corresponding stock and Rust configurations.

### From Blood to Xtensa

The published target uses Blood 0.0.28 and accepts at most three `u32` arguments.
[slices.patch](slices.patch) applies on top of that target in a temporary source copy.
It permits read-only and mutable byte slices, which lower to pointer and length pairs.
It retains the three-argument limit, `u32` return type and trap-free leaf requirement.
The generated S3 entry points return zero on invalid slice ranges or forbidden overlap.
They require no hosted runtime. The small [std subset](std/num.blood) uses three
intrinsic cast declarations from Blood under its [MIT license](LICENSE).
The rebuilt compiler cannot use the release compiler's sealed standard library.

The release compiler emits the host archive and C header. The separate `blood-flight`
compiler emits ESP32-S3 static library IR. The [Makefile](Makefile) sends the function
shard unchanged to Espressif Clang 19.1.2 with `-mcpu=esp32s3` and archives the resulting
windowed-ABI object. PlatformIO and the ESP-IDF 5.5.2 test app link this archive.
The extra compiler patch also disables the Xtensa frame pointer. Without that fix the
first target build overwrote argument six in register `a7` and failed the first raw
body byte in QEMU, even though the host comparison passed.

## Evidence and limits

The baseline was Flightdeck `7ff4f433`. The stock S3 build succeeded and 978 firmware
tests passed with 39 skipped. The original bench rejected the Blood build name
and the published target rejected the slice interface. The new checks reject
non-byte slices, unchecked indexing, trapping addition and four source arguments.
[check.py](check.py) checks Xtensa ELF format, windowed entry and return and the
`a7` regression. In each Arduino ELF it requires direct `call8` instructions from
`Feed::take` to both decoder functions, from `Film::read`, `Dress::solid` and
`Dress::row` to the three theme functions, and from `panelShow` to the RGB converter.
The archive must have no undefined symbols. The normal wall ELF contains none of
those exports.

The [comparison](bench/main/compare.cpp) links a second copy of the stock reader as
the oracle. Host and S3 QEMU both passed **1,347 streams, 67,695 fragments and 65,536
colors**. It checks consumed lengths, errors, picture counts and dirty rows on each
fragment, and compares the canvas after each stream. Cases include 11 fragment sizes,
sparse updates, every command byte, every prefix of a packed picture and a mutation
at every byte of that picture. A deliberate high-byte error in a temporary copy
failed this comparison. The host C++ harness runs with ASan and UBSan.

The separate Arduino boot check uses a fresh emulated flash and no network adapter.
It reached the reset-history read after the startup screen. The full loop tests use
the host chip stand-in on loopback, including its TLS adapter. They cover strongest
matching AP selection, signed messages, films, fades and rollback. On both HTTP and
TLS the wall downloaded the staged S3 bytes by signed request, ran the corresponding
host build, passed the trial and took stock 0.6.1 back by signed request. The bench
matches image hashes to host executables across boots. Only QEMU runs Xtensa code.
Physical LEDs, refresh rate, RF selection, chip TLS memory, real flash rollback and
live free heap remain unmeasured.

The shared Blood run passed 979 firmware tests with 39 skipped, including one new
linkage test in the suite. Both staged round trips passed. The unshared Blood
build also passed all 319 picture tests. The Rust unit test and both staged
Rust round trips passed separately.

## Six builds from the same checkout

All sizes are bytes. Static RAM sums `.dram0.data` (22,132 in each build),
`.dram0.bss` and `.noinit` (zero). The boundary is the linker's `_heap_start`.
Flash is the complete OTA application file, excluding the bootloader and partition table.
The shared prototype versions are `0.6.1-rust.1` and `0.6.1-blood.1`. The other
four builds use `0.6.1`. The table uses new measurements for all six builds.

| Build | BSS | Static RAM | Heap start | OTA image |
| --- | ---: | ---: | ---: | ---: |
| wall | 51,280 | 73,412 | `0x3fca61e8` | 1,007,872 |
| rust | 51,272 | 73,404 | `0x3fca61e0` | 1,008,048 |
| blood | 51,272 | 73,404 | `0x3fca61e0` | 1,009,392 |
| shared | 46,584 | 68,716 | `0x3fca4f90` | 1,007,872 |
| rust-shared | 46,576 | 68,708 | `0x3fca4f88` | 1,008,080 |
| blood-shared | 46,576 | 68,708 | `0x3fca4f88` | 1,009,424 |

Sharing the network, discovery and update buffer saves **4,696 bytes** for each
decoder. The more compact decoder state saves another **8 bytes** for either Blood
or Rust. The shared Blood build starts the heap 4,704 bytes lower than stock.
Its image is 1,552 bytes larger than stock and 1,344 larger than shared Rust.
These build differences include the extra theme and panel code and version strings.
They do not predict DMA, stacks or TLS allocations at runtime.

The six sets of `firmware.elf`, `firmware.map` and `firmware.bin` are under
`firmware/wall/.pio/build/<environment>/`. The host result, QEMU UART and Arduino
boot log are `host.txt`, `uart.log` and `boot.log` under `firmware/.work/blood/`,
alongside the generated header, IR and archives. The test ELF and emulated flash
live under `$BLOOD_S3/build/flight/`. The local offer's `manifest.json` records the
SHA-256 of the exact staged image. Two runs here produced
`1d86441800572ebc528047e7c00d522b1dff27a141c6eda1df99ac5ac6ead335`.
A rebuild can change that digest.

## Application ABI

The separate `make -C firmware/blood abi` check builds a second compiler in the
private tools folder with [application.patch](application.patch) after the slice
patch. The original decoder compiler and its refusal tests remain unchanged.
The application compiler accepts non-null C records by reference and calls
between Blood functions and out to SDK functions. Use fixed storage only.
The C caller owns zero-initialized records, gives each event producer its own
record, and lends exclusive writable regions for the duration of each call.
Entry checks reject null or overlapping arguments with zero. Internal assertion,
bounds and arithmetic traps abort instead of continuing with partial state.
[cross.py](cross.py) compiles Blood function, data and metadata shards and rejects
unexpected imports, including dependencies on the hosted allocator and runtime.

The host and offline ESP32-S3 run the same [ABI exercise](tests/abi/main/abi.cpp).
512 calls check state persistence, register six in an outbound call, return values,
a 64-bit mask, and rejected record and slice aliases. Changing the sixth argument
check by one stopped the test on its first call.
