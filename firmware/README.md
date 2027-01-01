# FlightWall Mini Firmware Guide

This folder contains the thin ESP32-S3 display firmware (`firmware/wall`, version 0.6.1, MIT, based on
[pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) v0.1.7) and safe USB scripts for backing up,
flashing, and restoring your board. [wall/SOURCE.md](wall/SOURCE.md) lists what differs from upstream.

The [Rust application and decoder builds](rust/README.md) include five ESP32-S3 comparisons and a
signed update test on the bench. The [Blood port](blood/README.md) adds the native ESP32-S3 application, keeps the
earlier decoder builds for comparison and checks signed updates locally. Its private
verification script builds eight images and runs the Blood loop in offline QEMU.
The normal build and USB flashing still use the C++ firmware.

## What 0.6.1 changes

When several access points share a Wi-Fi name, the wall scans all channels and prefers the strongest matching
signal when it joins. Joining can take a little longer. The wall does no background scanning during playback.

## What 0.5.0 adds to 0.4.0

- **A server behind TLS.** The server address may start with `https://`. The wall then checks the server's certificate and does
  everything on one encrypted connection. See [A server behind TLS](../docs/design.md#a-server-behind-tls). Nothing changes for
  a wall whose server is on its network.

## What 0.4.0 adds to 0.3.0

- **Stored themes.** A wall with a key fetches the moving theme once, keeps it in its flash, and draws it behind every
  page by itself. The server then sends only the pages. See [Stored themes](../docs/design.md#stored-themes).

## What 0.3.0 adds to 0.2.0

- **Cards.** The wall draws the digital clock and the weather now by itself, from a few values that the server sends once.
  Such a page stays right while the server is away. See [Cards](../docs/design.md#cards).

## What 0.2.0 adds to 0.1.7

- **Finds the server by itself.** The server announces `_flightdeck._tcp` with its wall port. The wall asks for it
  during setup and shows what it found; one tap on **Use this server** saves it, so a custom `--wall-port` needs no
  typing. A wall with a key also asks again when the saved address stops answering, and checks the key before it
  saves the new address, so a new DHCP address needs no typing either. Setup never replaces an address you typed.
- **A key for each wall.** After you approve it, the wall gets a 32-byte key, signs its requests with HMAC-SHA256,
  shows pictures only from the server that holds the same key, and checks a tag on every message of the stream.
- **Button `S1` (GPIO 17).** Hold three seconds for setup, as before. One press skips to the next screen or ends an
  alert, two quick presses turn the display off, and any press turns it on again.
- **A clock when the server is away.** Time in 12 or 24 hours and the date, following the server's settings, with one
  line that says what is wrong: `Wi-Fi down`, `Server unreachable`, `Waiting for approval`, or `Not paired`.
- **Setup as `Flightdeck-Setup`**, with the server address optional.
- **More in each report:** Wi-Fi channel, rejoins, the reason for the last drop, largest free block, and uptime.
- **Packed pictures.** Rows are sent as runs when that is smaller, which it usually is for drawn screens.

Everything is negotiated. A wall on upstream 0.1.7 keeps getting the stream it always got.

Firmware before 0.5.0 cannot use an `https://` address. Before you go back to one, save an address without it on the
setup page.

## Hardware

- Board: Huidu HD-WF2 (ESP32-S3, 8 MB flash, `dio`, no PSRAM)
- Panel: 128×64 RGB HUB75 LED matrix
- Protocol: Plain HTTP/1.0 streaming on port `8770` or the port the server announces (no chunked encoding,
  `Connection: close`). [docs/design.md](../docs/design.md#the-wall-protocol) describes every message.
- Unchanged from upstream: the HD-WF2 pinout and the HUB75 timing (`HZ_16M`, `latch_blanking = 4`,
  `clkphase = false`, `double_buff = true`, brightness capped at 128).

## Prerequisites

Install `esptool` (for backup/restore) and PlatformIO CLI (for building/flashing):

```sh
python3 -m pip install --user esptool platformio
```

Put the board in USB bootloader mode if automatic reset does not work: hold `BOOT`, press and release `RESET`, then
release `BOOT`.

## 1. Back up stock firmware first (required)

Always capture a complete 8 MB flash dump before modifying the board. `flash.sh` refuses to run unless a verified
backup exists in `firmware/backups/` (or is passed with `--backup`).

```sh
./firmware/backup.sh
```

The script verifies:

- exact 8 MB size (`8,388,608` bytes),
- ESP32 image magic byte `0xE9` at offset `0x0`,
- non-uniform contents (catches blank/erased reads),
- SHA-256 digest saved alongside the image (`stock-esp32s3-<timestamp>.bin.sha256`).

Keep a copy of the `.bin` and `.sha256` files somewhere outside this repository as well. `firmware/backups/` is
gitignored.

## 2. Build and flash

```sh
./firmware/flash.sh
```

The wall finds the server on its network during setup. To build an address in, for a network where mDNS does not
work, pass the LAN IP and wall port of the machine running Flightdeck:

```sh
./firmware/flash.sh --server 192.168.1.5:8770
```

An address that starts with `https://` and a full name is for a server
[behind a TLS front end](../docs/install.md#a-wall-that-reaches-its-server-over-tls).

Useful flags:

- `--build-only` compiles `firmware/wall` without uploading over USB.
- `--port /dev/cu.usbmodem...` selects a specific serial port when multiple devices are attached.
- `--stage-ota ~/.flightdeck/firmware` copies `firmware.bin` and `manifest.json` (with version and SHA-256) so
  Flightdeck can offer updates to approved walls.
- `--yes` skips the interactive `FLASH` confirmation prompt.

After flashing, join the wall's `Flightdeck-Setup` network with your phone and pick your Wi-Fi. When the wall has no
server address that answers and finds Flightdeck on the network by itself, the setup page shows the address it found:
check that it is your server and tap **Use this server**, or type the right address. Then open the Flightdeck dashboard
**Walls** tab, verify the 6-digit pairing number shown on the LED panel, and click **Approve**. The wall then gets its
key and the dashboard shows **Signed**.

## 3. Over-the-air (OTA) updates

Flightdeck only offers firmware from `<data>/firmware/` when:

1. `manifest.json` (or `VERSION`) + `firmware.bin` are valid,
2. the image size is within the wall parser bounds (`100,001` to `3,342,335` bytes),
3. the version string is 1–23 characters,
4. byte 0 is `0xE9` and the SHA-256 matches,
5. you explicitly approve the update for that wall in the **Walls** tab.

### From upstream 0.1.7 over Wi-Fi

1. Build and stage: `./firmware/flash.sh --build-only --stage-ota ~/.flightdeck/firmware` (needs a verified backup and
   PlatformIO, but no USB cable).
2. In the **Walls** tab, click **Update to 0.6.1** for the wall. It downloads the image, checks its SHA-256, and
   restarts.
3. The new firmware is on trial for five minutes. If it cannot hear the server for six minutes, or crashes, the chip
   starts 0.1.7 again by itself and the wall does not take that version again.
4. When the trial has passed, the wall connects again, gets its key, and the dashboard shows **Signed**. The wall keeps
   its Wi-Fi and its server address through the update.

A wall with a key fetches later updates with a signed request, and takes offers only when they are sealed with its
key.

Upstream 0.1.7 downloads the update from the saved address exactly as typed. If that address has no port, as in
`192.168.1.5`, it asks port 80 and the update fails, although the pictures arrive. Hold the button three seconds and
save the address with its port, `192.168.1.5:8770`, before the first update. Firmware 0.2.0 uses the wall port for
both.

### When the wall says "Not paired"

The wall has a key that the server does not know, for example after the server's data folder was replaced. Hold the
button for three seconds, join `Flightdeck-Setup`, tick **Pair with the server again**, and approve the wall in the
dashboard. Removing a connected wall in the dashboard clears its key for you.

The wall says "New server: hold button" when its own server is silent and another Flightdeck server on the network
answers that has no key for it, for example a new installation on another computer. The steps are the same.

A wall that was on 0.2.0 before, went back to 0.1.7, and is updated again can still hold its old key. It keeps the new
firmware and says "Not paired"; pair it again as above.

## 4. Restore stock firmware

To roll back to your original stock firmware at any time:

```sh
./firmware/restore.sh --latest
```

Or specify a backup file directly:

```sh
./firmware/restore.sh --backup firmware/backups/stock-esp32s3-YYYYMMDDTHHMMSSZ.bin
```

Type `RESTORE` when prompted. A matching `.sha256` sidecar file is required for every restore path (`--latest` or
`--backup`). Never unplug USB or power while writing flash.

## Tests without the board

`pnpm test` compiles the parts of the firmware that do not need the chip (`feed`, `sign`, `discovery`, `rules.h`, `button.h`,
`words`, `screens`, `canvas`) for your computer with address and undefined-behaviour checks, and runs them against the
server's own code. A frozen copy of the 0.1.7 parser in `test/legacy-0.1.7/` proves that old walls still understand
the stream. Every source file is also compiled as C++11 against small stand-ins for the Arduino headers in
`test/arduino/`, which catches mistakes in the code but not a real difference in the Arduino API.

`pnpm test` does not build the ESP32-S3 image. Run `./firmware/flash.sh --build-only` with PlatformIO installed before
you flash or stage a change, and check that `firmware.bin` stays under 3,342,335 bytes.
