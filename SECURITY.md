# Security Policy

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately using GitHub Security Advisories:

- <https://github.com/craigknott/flightdeck/security/advisories/new>

Include a clear description of the issue, reproduction steps or proof of concept, affected component/version, and any
potential impact. We aim to acknowledge reports within 7 days and coordinate a fix before public disclosure.

## Supported versions

| Version | Supported |
|---|---|
| `main` / `0.1.x` | Yes |

## Security model and known boundaries

Flightdeck is designed to run on a trusted home network (optionally reached away from home over Tailscale):

- **Dashboard & API (`8771`):** Protected by a one-time first-run setup code, `scrypt` password hashing, random session
  cookies (`HttpOnly`, `SameSite=Strict`, hashed at rest), login throttling, same-origin checks on cookie-authenticated
  mutations, and strict `Host` header allowlists (IPs, local names, `*.ts.net`, and `--allow-host`) to block DNS
  rebinding.
- **Secrets isolation:** Plugin API keys, passwords, and private calendar links live only in `secrets.json` (mode
  `0600`) and are returned to the API/dashboard only as `{ "$secret": "<id>" }` references. Private network requests
  never persist responses to SQLite cache.
- **Scoped webhook tokens:** Tokens are stored only as hashes. Pinned `input` configured on a token always overrides
  caller-supplied request body fields.
- **Privacy (Presence):** `plugins/presence` evaluates geofence membership once in memory and discards latitude,
  longitude, and computed distance. Coordinates are never persisted, logged, rendered, or returned.
- **Wall feed protocol (`8770`):** Wall endpoints answer only private LAN IP addresses, reject proxy/tunnel and CORS
  headers, and show only a pairing number to unapproved walls. The stream is plain HTTP/1.0 and is not encrypted.
  - **Walls with Flightdeck firmware 0.2.0 or newer** hold a per-wall 32-byte key (stored only in `secrets.json` and
    the wall's flash, never logged or returned by the API). The wall signs `/wall`, `/alive`, `/button`, and
    `/firmware.bin` with HMAC-SHA256 over a one-time server challenge or a growing counter, and shows nothing until
    the server has proved the same key. Firmware offers arrive sealed with the key of the connection. The key is
    issued once, on first approval, over the unencrypted LAN connection (trust on first use): someone who can read
    your network traffic at that moment could copy it. Once a wall has signed, the server no longer trusts its ID or
    address without a signature.
  - **Walls with the unmodified upstream firmware** send only a 6-hex-char device ID and are bound to their IP address.
    Someone on the same LAN who spoofs such a wall's ID and IP could still observe its frames.
  - Signing gives authenticity, not secrecy: a LAN observer can still read frames in transit.
- **Network discovery:** The server announces `_flightdeck._tcp` and its wall port by mDNS on private interfaces only,
  and answers direct queries only from its own subnets. Turn it off with `--no-mdns` or `FLIGHTDECK_MDNS=0`.
- **Plugin trust model:** Plugins execute inside a dedicated `worker_threads` host with server privileges. The
  `network` manifest list prevents accidental egress and informs users, but **is not a sandbox**. Only install custom
  plugins you wrote or trust.
- **Firmware safety:** `firmware/flash.sh` requires a verified 8 MB stock backup (`0xE9` magic byte + matching
  `.sha256` sidecar) before building or flashing, and `firmware/restore.sh` requires a matching `.sha256` sidecar on
  every restore path.
