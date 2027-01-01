# FlightWall Mini with direct Blood bindings

The opt-in **0.6.1-blood.3** image starts in Blood at `app_main`. All
FlightWall application and board-specific executable code in this target is
Blood. That covers 100% of the FlightWall-owned device logic. The complete binary also
contains third-party code.

- The compiler builds the same application as [blood.2](../README.md). In an
  isolated package, `assemble.py` resolves calls on the old `Hw` interface to
  Blood functions named `hw_*`. Its replacements cover all 108 interface
  methods. The build compares call sites and signatures before compiling,
  then checks record sizes and alignments against the Xtensa IR. The linked
  result counts only functions reachable from the entry point and callbacks.
- Blood configures the HD-WF2 GPIO pins, LCD_CAM and GDMA, constructs the
  descriptor rings and bitplanes, samples the button and handles radio events,
  TCP, TLS, UDP, HTTP and DNS. It owns the NVS and flash bindings, checks
  update lengths and drives the SDK's OTA APIs. The existing Blood protocol,
  signed publication, key policy, trial and rollback decisions are unchanged.
- ESP-IDF 5.5.2 supplies startup, FreeRTOS, libc, drivers, hardware access,
  radio and PHY libraries, lwIP, the HTTP server, ESP-TLS, mbedTLS, NVS,
  partitions, flash and OTA primitives. The vendored Nayuki QR encoder remains
  a C library. Stock fonts, setup HTML, certificate roots and SDK default
  initializers are data. The Arduino core and the previous application and
  panel C++ bindings are absent from this image.
- The compiler patch permits void callbacks with at most four scalar arguments.
  The target pass lowers memory, address, register and atomic primitives to
  LLVM IR. It also emits aligned storage and immutable data. The compiler and
  probes are build tools. The generated C probes contain only data, use the
  target compiler's actual headers and flags, and are never linked. Their
  offsets, sizes and constants are specific to the little-endian ESP32-S3
  windowed ABI. The GDMA trigger occupies three argument registers.

## Reproduce locally

Use the [private toolchain setup](../README.md#build-and-test) on Apple
Silicon. Keep the previous stock, Rust and Blood builds available by running
the earlier verification first. From the repository root with the same
environment, run the following commands.

```sh
./firmware/blood/direct/prepare.sh
./firmware/blood/direct/verify.sh
pnpm verify
```

Preparation fetches the missing pinned Wi-Fi, PHY, coexistence and lwIP
submodules into a separate SDK under the private support folder. The build and
emulation steps use no physical board. Use `./firmware/blood/direct/build.sh device`
to build the release alone. The direct build always clears the default server.
The result is `firmware/.work/blood/direct/device/build/flightwall.bin`.
Only the release image is staged, under `firmware/.work/blood-direct-ota/`.
The regular build, earlier trial directories and any live offer remain separate.

## Evidence and limits

The device check inspects the ELF, application descriptor, image and ELF digests, link
map, archive members, SDK inputs, partition table, firmware version, callbacks,
shared buffer, production roots and Xtensa call paths. The test descriptor
starts with `offline-`. The staging check validates the release descriptor,
ELF digest and image checksum. The suite pairs the real offline image with
the release map to verify rejection.

On a single emulated flash, stock boots first, the release image boots on
trial in slot 1 and reaches PHY calibration, and an unconfirmed restart
returns to stock. The quick-start counter in NVS advances from 1 to 2 to 0.
This checks persistent state across the two SDKs. Real credentials are never
used.
QEMU has no physical Wi-Fi or panel. A separate test entry point runs against
the real SDK using emulated flash, an offline loopback interface and ephemeral
test certificates. It exercises the application loop, a GPIO sample from
the timer task, storage, SHA, font access, QR, Wi-Fi configuration, synthetic
events posted through the SDK event queue, all four setup HTTP handlers,
captive DNS, UDP, verified TLS, buffered reads and rejection of a wrong name
or issuer. The test image contains destructive flash fixtures and must stay
in the emulator.

Station disconnects queue a reconnect for the current join attempt. Only the
application task may reconnect. The driver tests deliver a disconnect before a
new join and before a stop, then check that neither stale request survives.
They exercise both orders of the TLS and setup exclusion rule.

The stock-loader tests seed a full NVS and an unsupported NVS version. On
trial, both errors trigger explicit rollback and the NVS bytes stay intact.
Only a settled image on a power-on reset may follow the Arduino recovery
path for those two errors. **Recovery erases unreadable NVS, including any
stored credentials, and initializes it again.** A software reset or uncertain
trial state cannot authorize erasure. Other initialization errors leave the
radio off and report a storage failure on the console.

The panel oracle runs the installed 3.0.14 driver against host stand-ins and
compares its buffers with the Blood checks on Xtensa. These cover both buffers,
RGB planes, address bits, brightness, blanking and descriptor flips. The
stock-loader checks inspect the OTA records after rejection, unconfirmed
reboot, acceptance and return to the exact stock application. Single-threaded
QEMU translation avoids an observed host emulator crash. The target remains
dual-core. Emulator watchdog suppression means these runs do not certify
hardware watchdog behavior.

The host bench uses the same application sources and host stand-ins for the
board. It exercises fragmented and malformed signed streams, strongest-AP
selection during setup and reboot, and signed upgrade, return and failed trial
over HTTP and TLS. It transfers the actual release bytes. Host results alone
do not exercise IDF drivers.

### Measured images

All builds use the same empty default server, 8 MB partition layout and
128 × 64 panel. The direct build uses ESP-IDF 5.5.2. The other rows use
Arduino with ESP-IDF 4.4.7. Static RAM is the sum of `.dram0.data`,
`.dram0.bss` and `.noinit`. It excludes runtime allocations including the DMA
buffers. Heap start is a linker address. Neither measures live free heap.

| Build | Static RAM, bytes | Heap start | Flash image, bytes |
| --- | ---: | ---: | ---: |
| Stock | 73,412 | 0x3fca61e8 | 1,007,872 |
| Stock shared | 68,716 | 0x3fca4f90 | 1,007,872 |
| Rust | 73,404 | 0x3fca61e0 | 1,008,048 |
| Rust shared | 68,708 | 0x3fca4f88 | 1,008,080 |
| Blood .2 | 73,716 | 0x3fca6318 | 1,054,688 |
| Blood .2 shared | 69,020 | 0x3fca50c0 | 1,054,704 |
| Blood .3 direct shared | 60,472 | 0x3fca7740 | 1,017,472 |

Sharing the transfer buffer saves 4,696 static bytes in each paired build.
Compared with Blood .2 shared, the direct build uses 8,548 fewer static bytes
and its heap starts 9,856 bytes higher. SDK, configuration, driver and linker
changes all contribute. The sample ELF has 206 reachable Blood functions
occupying 145,027 bytes, excluding ABI wrappers, literals, assets and SDK code.

The ELF audit rejects recursion in Blood and checks cumulative stack use.
The longest application path uses 7,328 bytes of Blood frames. Before
entering ESP-TLS, connection setup uses 3,968 bytes, reads use 4,032 bytes
and writes use 4,064 bytes. The HTTP join handler uses 2,784 bytes.
The event and timer callbacks use 96 bytes each. These calculations exclude
SDK frames and interrupt overhead. The audit treats function addresses loaded
in indirect callers as potential targets even when the compiler moves the
address between registers. Registered callbacks have separate task budgets.

In a separate emulated run with the panel buffers allocated and the Wi-Fi
driver initialized, the test image reported 100,968 free internal bytes before
loopback TLS. After the TLS cases, 100,316 bytes were free and the minimum
observed was 66,876 bytes. These figures include running the test server on
the same chip. RF was off. They do not predict free memory on a physical wall.

Physical RF selection, panel output and timing, live heap under TLS and DMA
load, power interruption and a physical update are unverified. This is a
bench build. No hardware trial is authorized by these instructions.
