# Where this folder comes from

This started as the firmware of [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini), folder
`firmware/`, at commit `77c84918fee6963b0755daa3b843c3cb548d8776` (25 December 2026, version 0.1.7). It is under the MIT
License in [LICENSE](LICENSE), with the copyright of its author. `lib/qrcodegen` is the QR code generator of Project
Nayuki, also MIT.

Left out from upstream: `builder/`, `build.sh`, and `usb.sh`, because they need Linux and Docker. The scripts in
[`..`](..) replace them.

## What Flightdeck changed (version 0.3.0)

Unchanged: `panel.cpp`, `panel.h` (pinout and HUB75 timing), `canvas.*`, `font.h`, `trial.h`, `lib/`, `platformio.ini`,
and `version.py`.

| File | Change |
|---|---|
| `feed.*` | Packed pictures (`R`), clock style (`C`), server proof (`A`), key (`K`), sealed commands (`S`), a checked tag after every message of a signed stream (`M`), cards (`P`); a card gives way to a whole picture, and comes back when the link breaks before the picture is whole; all state starts again with each connection |
| `card.*` | New. Reads a card and draws it |
| `player.*` | New. Keeps the time, also when the chip's timer starts over, and decides whether a card, a picture, or the wall's own clock is on |
| `sign.*`, `sha.cpp` | New. HMAC-SHA256 over mbedTLS's SHA-256, also piece by piece for the stream tags; request signing, connection keys, and the hash of a downloaded update, which fails as a whole when any step of it fails |
| `rules.h` | New. What the wall decides about keys, updates, found servers, when a try to connect may start, how long a report or a button request may take, and when to close a link or report on it, apart from the chip so that it can be tested |
| `discovery.*`, `net.*` | New. One mDNS question and its answer, and small HTTP requests next to the stream. Not named `mdns.h`, which the chip's own software already has |
| `button.h` | New. Short, double, and long presses, read from a timer every 5 ms so that a hold counts while the main loop waits for the network |
| `main.cpp` | Discovery, a link that ends when no whole message came for a minute, the note of its starts kept until a server knows the wall, the signed connection with the dialled address inside the signature at a server not yet saved, an offer before a key, button reports, more in `/alive`, clearer words for what is wrong, a hint to pair again when a new server answers, and `Player` to choose what to show |
| `store.*` | The wall's key in NVS |
| `ota.*` | Upstream's `update.*`, renamed because `update.h` hides Arduino's `Update.h` on disks that ignore case (macOS, Windows). The download host, port, and path are passed in, so that the request can be signed and reaches the wall port; the trial reports when it has passed; the chip's answer and its update record are both read, the record as the chip's boot code reads it (checksum, marks for bad firmware, the higher number of two), firmware marked new or pending is on trial, and a trial state that cannot be read blocks keys and updates; the download is hashed through `sign.*`; the update screen is up before the download opens; the mark that keeps a failed version away is cleared when the power comes back, where upstream kept it until another update had passed |
| `portal.*`, `page.html` | `Flightdeck-Setup`, server address optional, a found server to confirm, "Pair with the server again" |
| `screens.*`, `words.*` | Date and 24-hour clock, status lines, the reason for a Wi-Fi drop in words |
| `test/host.cpp` | Follows the new screen functions |

## The message `P`

It uses the same frame as the other messages: the letter, a length of 2 bytes, and the body. Numbers are little endian.

| Bytes | Meaning |
|---|---|
| 0 | Version, `1` |
| 1 | `1` clock, `2` weather |
| 2 to 5 | When the card expires, in seconds since 1970 |
| 6 to 13 | Four RGB565 colours: text, accent, second, soft |
| 14 | Clock: bit 0 for 12 hours, bit 1 for the line of seconds. Weather: the icon, by its place in `weatherLooks` |
| 15 | Weather only: bit 0 when "feels like" is known, bit 1 when the high and low are |
| 16 to 23 | Weather only: temperature, feels like, high, and low, each a signed 16-bit number |
| the rest | Two texts of at most 24 printable ASCII characters, each ending in a zero: weekday and date, or words and wind |

The wall ignores a card that breaks any of these rules. A server sends `P` only to a wall with
`card` in its `caps`.

## Upstream

`../test/legacy-0.1.7/` holds the upstream `feed.*` and `words.*` unchanged. The tests build them to prove that a wall
with upstream 0.1.7 still understands everything the server sends it.

To take a newer upstream version: merge its changes into these files, update the copies in `../test/legacy-0.1.7/` only
if Flightdeck should then promise compatibility with that version instead, change the commit above, and run
`pnpm test`.
