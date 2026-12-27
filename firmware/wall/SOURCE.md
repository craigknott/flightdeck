# Where this folder comes from

This started as the firmware of [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini), folder
`firmware/`, at commit `77c84918fee6963b0755daa3b843c3cb548d8776` (25 December 2026, version 0.1.7). It is under the MIT
License in [LICENSE](LICENSE), with the copyright of its author. `lib/qrcodegen` is the QR code generator of Project
Nayuki, also MIT.

Left out from upstream: `builder/`, `build.sh`, and `usb.sh`, because they need Linux and Docker. The scripts in
[`..`](..) replace them.

## What Flightdeck changed (version 0.2.0)

Unchanged: `panel.cpp`, `panel.h` (pinout and HUB75 timing), `canvas.*`, `font.h`, `trial.h`, `lib/`, `platformio.ini`,
and `version.py`.

| File | Change |
|---|---|
| `feed.*` | Packed pictures (`R`), clock style (`C`), server proof (`A`), key (`K`), sealed commands (`S`), a checked tag after every message of a signed stream (`M`); all state starts again with each connection |
| `sign.*`, `sha.cpp` | New. HMAC-SHA256 over mbedTLS's SHA-256, also piece by piece for the stream tags; request signing, connection keys, and the hash of a downloaded update, which fails as a whole when any step of it fails |
| `rules.h` | New. What the wall decides about keys, updates, found servers, and when to close a link or report on it, apart from the chip so that it can be tested |
| `discovery.*`, `net.*` | New. One mDNS question and its answer, and small HTTP requests next to the stream. Not named `mdns.h`, which the chip's own software already has |
| `button.h` | New. Short, double, and long presses, read from a timer every 5 ms so that a hold counts while the main loop waits for the network |
| `main.cpp` | Discovery, a link that ends when no whole message came for a minute, the note of its starts kept until a server knows the wall, the signed connection with the dialled address inside the signature at a server not yet saved, an offer before a key, button reports, more in `/alive`, clearer words for what is wrong, a hint to pair again when a new server answers |
| `store.*` | The wall's key in NVS |
| `ota.*` | Upstream's `update.*`, renamed because `update.h` hides Arduino's `Update.h` on disks that ignore case (macOS, Windows). The download host, port, and path are passed in, so that the request can be signed and reaches the wall port; the trial reports when it has passed; the chip's answer and its update record are both read, the record as the chip's boot code reads it (checksum, marks for bad firmware, the higher number of two), firmware marked new or pending is on trial, and a trial state that cannot be read blocks keys and updates; the download is hashed through `sign.*`; the mark that keeps a failed version away is cleared when the power comes back, where upstream kept it until another update had passed |
| `portal.*`, `page.html` | `Flightdeck-Setup`, server address optional, a found server to confirm, "Pair with the server again" |
| `screens.*`, `words.*` | Date and 24-hour clock, status lines, the reason for a Wi-Fi drop in words |
| `test/host.cpp` | Follows the new screen functions |

`../test/legacy-0.1.7/` holds the upstream `feed.*` and `words.*` unchanged. The tests build them to prove that a wall
with upstream 0.1.7 still understands everything the server sends it.

To take a newer upstream version: merge its changes into these files, update the copies in `../test/legacy-0.1.7/` only
if Flightdeck should then promise compatibility with that version instead, change the commit above, and run
`pnpm test`.
