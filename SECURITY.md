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
- **Wall feed protocol (`8770` — hardware limitation):** The upstream ESP32-S3 firmware communicates over plain HTTP/1.0
  with only a 6-hex-char device ID. To limit exposure, Flightdeck restricts wall endpoints to private LAN IP addresses,
  rejects proxy/tunnel and CORS headers, binds approved walls to their IP address, and displays only a pairing number
  to unapproved walls. Someone on the same LAN who spoofs an approved wall's ID and IP could still observe its frames;
  this is an inherent limit of the thin ESP32-S3 firmware protocol.
- **Plugin trust model:** Plugins execute inside a dedicated `worker_threads` host with server privileges. The
  `network` manifest list prevents accidental egress and informs users, but **is not a sandbox**. Only install custom
  plugins you wrote or trust.
- **Firmware safety:** `firmware/flash.sh` requires a verified 8 MB stock backup (`0xE9` magic byte + matching
  `.sha256` sidecar) before building or flashing, and `firmware/restore.sh` requires a matching `.sha256` sidecar on
  every restore path.
