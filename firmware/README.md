# FlightWall Mini Firmware Guide

This folder contains the thin ESP32-S3 display firmware (`firmware/wall`, MIT upstream from
[pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) v0.1.7) and safe USB scripts for backing up,
flashing, and restoring your board.

## Hardware

- Board: Huidu HD-WF2 (ESP32-S3, 8 MB flash, `dio`, no PSRAM)
- Panel: 128×64 RGB HUB75 LED matrix
- Protocol: Plain HTTP/1.0 streaming on port `8770` (no chunked encoding, `Connection: close`)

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

Point `WALL_SERVER` at the LAN IP and wall port (`8770`) of the machine running Flightdeck:

```sh
./firmware/flash.sh --server 192.168.1.5:8770
```

Useful flags:

- `--build-only` compiles `firmware/wall` without uploading over USB.
- `--port /dev/cu.usbmodem...` selects a specific serial port when multiple devices are attached.
- `--stage-ota ~/.flightdeck/firmware` copies `firmware.bin` and `manifest.json` (with version and SHA-256) so
  Flightdeck can offer updates to approved walls.
- `--yes` skips the interactive `FLASH` confirmation prompt.

After flashing, power the wall on your local Wi-Fi, open the Flightdeck dashboard **Walls** tab, verify the 6-digit
pairing number shown on the LED panel, and click **Approve**.

## 3. Over-the-air (OTA) updates

Flightdeck only offers firmware from `<data>/firmware/` when:

1. `manifest.json` (or `VERSION`) + `firmware.bin` are valid,
2. the image size is within the wall parser bounds (`100,001` to `3,342,335` bytes),
3. the version string is 1–23 characters,
4. byte 0 is `0xE9` and the SHA-256 matches,
5. you explicitly approve the update for that wall in the **Walls** tab.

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
