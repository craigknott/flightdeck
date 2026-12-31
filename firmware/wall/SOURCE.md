# Where this folder comes from

This started as the firmware of [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini), folder
`firmware/`, at commit `77c84918fee6963b0755daa3b843c3cb548d8776` (25 December 2026, version 0.1.7). It is under the MIT
License in [LICENSE](LICENSE), with the copyright of its author. `lib/qrcodegen` is the QR code generator of Project
Nayuki, also MIT.

Left out from upstream: `builder/`, `build.sh`, and `usb.sh`, because they need Linux and Docker. The scripts in
[`..`](..) replace them.

## What Flightdeck changed (version 0.6.1)

Since 0.6.1, `main.cpp` asks the Wi-Fi driver to scan all channels when joining and prefer the strongest matching signal.

Unchanged: the pinout and HUB75 timing in `panel.cpp`, `canvas.*`, `font.h`, `trial.h`, `lib/`, `platformio.ini`,
and `version.py`.

| File | Change |
|---|---|
| `feed.*` | Packed pictures (`R`), clock style (`C`), server proof (`A`), key (`K`), sealed commands (`S`), a checked tag after every message of a signed stream (`M`), cards (`P`), pieces of a theme (`G`), the word to fade to the next picture (`V`); a card gives way to a whole picture, and comes back when the link breaks before the picture is whole; all state starts again with each connection |
| `card.*` | New. Reads a card and draws it |
| `player.*` | New. Keeps the time, also when the chip's timer starts over, and decides whether a card, a picture, or the wall's own clock is on |
| `film.*` | New. Checks a stored theme, and lays one picture of it behind and around a page, row by row |
| `shelf.*` | New. Two places of 768 KB for themes in the flash partition `spiffs`, which nothing else uses. A theme counts only once all of it is there and its hash and form are right. All of them count as gone when the wall cannot write down which one it wears |
| `panel.*` | Draws a page with or without a theme around it; a veil that dims the whole panel for a fade, on top of the brightness that the server set |
| `sign.*`, `sha.cpp` | New. HMAC-SHA256 over mbedTLS's SHA-256, also piece by piece for the stream tags; request signing, connection keys, and the hash of a downloaded update, which fails as a whole when any step of it fails |
| `rules.h` | New. What the wall decides about keys, updates, found servers, when a try to connect may start, how long a report, a button request, or the start of a theme download may take, and when to close a link or report on it, apart from the chip so that it can be tested; how the wall fades from one page to the next (`Veil`) |
| `roots.h` | New. The certificates that the wall trusts, see below |
| `discovery.*`, `net.*` | New. One mDNS question and its answer, small HTTP requests next to the stream, and `Cable`, a connection with or without TLS. Not named `mdns.h`, which the chip's own software already has |
| `button.h` | New. Short, double, and long presses, read from a timer every 5 ms so that a hold counts while the main loop waits for the network |
| `main.cpp` | Discovery, a link that ends when no whole message came for a minute, the note of its starts kept until a server knows the wall, the signed connection with the dialled address inside the signature at a server not yet saved, an offer before a key, button reports, more in `/alive`, clearer words for what is wrong, a hint to pair again when a new server answers, `Player` to choose what to show, and at an `https://` address one connection for everything, with a setup page that closes before the wall tries it; the fade between two pages, which ends at once when the link goes, a card comes, or the wall draws a screen of its own |
| `store.*` | The wall's key in NVS |
| `ota.*` | Upstream's `update.*`, renamed because `update.h` hides Arduino's `Update.h` on disks that ignore case (macOS, Windows). The download host, port, and path are passed in, so that the request can be signed and reaches the wall port; the trial reports when it has passed; the chip's answer and its update record are both read, the record as the chip's boot code reads it (checksum, marks for bad firmware, the higher number of two), firmware marked new or pending is on trial, and a trial state that cannot be read blocks keys and updates; the download is hashed through `sign.*`; the update screen is up before the download opens; the mark that keeps a failed version away is cleared when the power comes back, where upstream kept it until another update had passed |
| `portal.*`, `page.html` | `Flightdeck-Setup`, server address optional, a found server to confirm, "Pair with the server again" |
| `screens.*`, `words.*` | Date and 24-hour clock, status lines, the reason for a Wi-Fi drop in words |
| `test/host.cpp` | Follows the new screen functions |

## The certificates in `roots.h`

The roots of two authorities whose certificates most hosting services use. They were downloaded over HTTPS from the authorities
themselves on 27 December 2026. Four of them are also in the list that Node.js ships. Root YE and Root YR are too new for
that; ISRG Root X2 and ISRG Root X1 have signed the same public keys. `../test/wall.test.ts` holds the SHA-256 fingerprints
of all six.

| Certificate | From |
|---|---|
| ISRG Root X1, ISRG Root X2, Root YE, Root YR | <https://letsencrypt.org/certificates/> |
| GTS Root R1, GTS Root R4 | <https://pki.goog/repository/> |

A wall trusts only these. When an authority retires one of them, a wall needs new firmware before its server changes to a
certificate from another root.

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

## The messages `N` and `D`

A **film** is a theme that the wall keeps: a loop of pictures, made by the server. Its id is the first 4 bytes of its
SHA-256. A server sends both messages only to a wall with `film` in its `caps`, and the wall takes them only on a
signed stream.

| Message | Bytes | Meaning |
|---|---|---|
| `N` | 0 to 31 | SHA-256 of the film that the wall should fetch from `/film` |
| | 32 to 35 | Its size |
| `D` | 0 to 3 | The film around the next page, or zeros for none |
| | 4 | Bit 0: leave its background out, for a dim display |

The wall drops an `N` when `/film` answers `404`, or when it has the right film and cannot read it. It does not ask again
until the server names a film again. An `N` for the film that is already on its way changes nothing.

`D` takes effect together with the next `F`, `R`, or `P`, so a page never shows with the wrong theme.

## The message `G`

A piece of a film, for a wall that has one connection for everything. The wall asks for it with a signed line,
`/film?id=&f=<film>&from=<byte>&c=&sig=`, on the connection of its stream.

| Bytes | Meaning |
|---|---|
| 0 to 3 | The film: the first 4 bytes of its SHA-256 |
| 4 to 7 | Where the piece starts |
| 8 to the end | At most 2048 bytes of the film. None when the server does not have that film |

The wall takes a piece only when it is the one it asked for last. It skips one that is shorter than 8 bytes or longer than
2056.

## A film

| Part | Bytes | Meaning |
|---|---|---|
| Head | 4 | Version `1`, pictures a second (1 to 30), number of pictures (2 bytes, 1 to 1000) |
| Still | 16,384 | The background that most pictures share, RGB565, row by row |
| Table | 4 for each picture, and 4 more | Where each picture starts after the table, and where the last one ends |
| Pictures | | Rows from top to bottom. Each has its number, the lengths of three lists (4 bytes together), and then the lists: background dots that differ from the still, decoration dots, and the dots that need another colour when the background is left out. A dot is its column and colour (3 bytes), from left to right |

The wall draws dots of the background dimmed next to the page and hides them under it. It leaves out a decoration dot on
the page or next to it.

A page that wears a theme reads some colours differently. `0` means "nothing here". `1` means black. The lowest bit of
green says that the dot belongs to the theme, such as snow on a letter: the wall draws it, but dims and leaves out nothing
next to it. In a page that the wall draws itself, every dot belongs to the page.

## Upstream

`../test/legacy-0.1.7/` holds the upstream `feed.*` and `words.*` unchanged. The tests build them to prove that a wall
with upstream 0.1.7 still understands everything the server sends it.

To take a newer upstream version: merge its changes into these files, update the copies in `../test/legacy-0.1.7/` only
if Flightdeck should then promise compatibility with that version instead, change the commit above, and run
`pnpm test`.
