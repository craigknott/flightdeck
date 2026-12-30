# Flightdeck

[![CI](https://github.com/craigknott/flightdeck/actions/workflows/ci.yml/badge.svg)](https://github.com/craigknott/flightdeck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-f5a623.svg)](LICENSE)
[![Node 26+](https://img.shields.io/badge/node-26%2B-38d97c.svg)](.node-version)

Flightdeck is a local-first, extensible plugin platform for the **FlightWall Mini** (a 128×64 RGB HUB75 LED panel driven
by an ESP32-S3). A single Node 26 server decides what is on, renders the pages, blends seasonal and holiday themes,
evaluates automations, and streams only changed rows to the wall while keeping home data on your own network. A wall with
the firmware from this repository draws the digital clock and the weather now itself.

![Animated showcase of Flightdeck plugins on a 128x64 LED matrix](docs/assets/demo.gif)

- **Install & deploy (source, Docker, systemd, launchd, Tailscale):** [docs/install.md](docs/install.md)
- **Run a hosted Flightdeck (accounts, invitations, router):** [docs/host.md](docs/host.md)
- **Architecture & protocol:** [docs/design.md](docs/design.md)
- **Write a plugin:** [docs/plugins.md](docs/plugins.md)
- **Firmware backup, flash, OTA & restore:** [firmware/README.md](firmware/README.md)
- **Contribute:** [CONTRIBUTING.md](CONTRIBUTING.md) · **Security:** [SECURITY.md](SECURITY.md)

## Dashboard

Control your wall from any desktop or phone with live RGB565 WebSocket previews, auto-generated plugin forms, `$secret`
isolation, playlists, automations, pairing approvals, and scoped webhook tokens.

| Live console (desktop) | Plugins & previews (desktop) | Mobile |
| :---: | :---: | :---: |
| ![Flightdeck live console on desktop](docs/assets/dashboard-live.png) | ![Flightdeck plugin inspector showing Presence](docs/assets/dashboard-plugins.png) | <img src="docs/assets/dashboard-mobile.png" alt="Flightdeck live console on mobile" width="210" /> |

## Quick start

### Local (Node 26+)

```sh
git clone https://github.com/craigknott/flightdeck.git
cd flightdeck
pnpm install
pnpm build:dashboard
node packages/server/src/cli.ts start
```

On first start, Flightdeck prints a **one-time setup code** in the terminal. Open `http://localhost:8771`, enter the
code, and set your password (10+ characters). Data lives in `~/.flightdeck` unless `FLIGHTDECK_DATA` or `--data <dir>`
is set.

### Docker

```sh
docker build -t flightdeck .
docker run -d --name flightdeck \
  --restart unless-stopped \
  -p 8770:8770 \
  -p 8771:8771 \
  -v flightdeck-data:/data \
  flightdeck
docker logs flightdeck
```

For `docker-compose.yml`, `systemd`, `launchd`, Tailscale, password resets, and troubleshooting, see
[docs/install.md](docs/install.md).

## Built-in plugins (29)

![Gallery of 12 Flightdeck plugins rendered on 128x64 LEDs](docs/assets/plugins-gallery.png)

| Plugin | Category | Network | Summary |
|---|---|---|---|
| `agents` | tools | Local only | Live active AI coding agents, waiting approvals, and completed runs from hooks or scripts. |
| `alerts` | tools | Local only | Universal alert inbox for Prometheus Alertmanager, Grafana Alerting, Splunk Enterprise webhooks, and scripts. |
| `calendar` | home | `*` | Today, up next, and a week overview from your private ICS calendar links. |
| `clock` | time | Local only | The time and date in several styles, and the time in other cities. |
| `countdown` | time | Local only | Days remaining until trips, birthdays, and upcoming events. |
| `crib` | home | `integrations.cradlewise.com` | Whether the baby in a Cradlewise crib is asleep, and for how long. Minutes behind; never raises an alert. |
| `datadog` | tools | `api.datadoghq.com`, `api.us3.datadoghq.com`, `api.us5.datadoghq.com`, `api.datadoghq.eu`, `api.ap1.datadoghq.com`, `api.ap2.datadoghq.com`, `api.uk1.datadoghq.com`, `api.ddog-gov.com`, `api.us2.ddog-gov.com` | Datadog monitor health bar, alerting monitors, and wall interrupts on new alerts. |
| `flights` | sky | `opendata.adsb.fi`, `api.adsb.lol`, `api.adsbdb.com`, `vrs-standing-data.adsb.lol` | The aircraft in the sky around your home, with a radar and the records of the day. |
| `focus` | time | Local only | Pomodoro countdown, deep work sessions, and an on-air desk sign controlled from the dashboard or hooks. |
| `github` | news | `api.github.com`, `github.com` | Pull requests waiting for your review, notifications, failing checks, stars, and your contribution calendar. |
| `github-projects` | tools | `api.github.com` | Active items, status columns, and board progress from GitHub Projects v2. |
| `guest-wifi` | home | Local only | A code that guests scan with their phone camera to join your guest network or open a link. |
| `holidays` | looks | Local only | Festive themes, seasonal looks, and household celebration greetings throughout the year. |
| `jira` | tools | `*` | Tickets in progress, project queues, and active sprint progress from Jira. |
| `jsm-ops` | tools | `api.atlassian.com`, `api.opsgenie.com`, `api.eu.opsgenie.com` | Open P1-P5 alerts, on-call schedules, and incident interrupts from JSM Operations or Opsgenie. |
| `launches` | sky | `fdo.rocketlaunch.live` | The next rocket launches with a countdown, and a warning shortly before liftoff. |
| `linear` | tools | `api.linear.app` | Issues in progress, your assigned queue, and active cycle progress from Linear. |
| `markets` | news | `query1.finance.yahoo.com`, `api.exchange.coinbase.com`, `api.frankfurter.dev` | Stocks, funds, indexes, currencies, and coins with the change of the day and a small chart. |
| `messages` | home | Local only | Pinned notes and quick announcements sent from phones or scripts. |
| `on-this-day` | news | `en.wikipedia.org` | Cheerful events, round birthdays, and holidays of today, from Wikipedia. |
| `pagerduty` | tools | `api.pagerduty.com`, `api.eu.pagerduty.com` | Triggered and acknowledged incidents, high-urgency page alerts, and current on-call schedules. |
| `presence` | home | Local only | Who is home right now, updated privately from phone shortcuts. |
| `signalfx` | tools | `*.signalfx.com` | Active Splunk Observability Cloud (SignalFx) detector incidents, severities, and critical alerts. |
| `sonos` | media | `home`, `*` | The song that plays on your Sonos speakers, with its cover, the room, and how far along it is. |
| `sports` | sports | `site.api.espn.com`, `a.espncdn.com` | Live scores, upcoming schedules, close-game alerts, and standings across 17 leagues. |
| `status` | tools | `*`, `home` | Health of developer and AI status pages plus custom uptime checks, with outage alerts. |
| `tiles` | tools | `*`, `home` | Your own numbers and texts from any web address or script, without writing a plugin. |
| `weather` | weather | `api.open-meteo.com`, `api.weather.gov` | The weather now, the next hours and days, rain on the way, and severe weather warnings. |
| `word-clock` | time | Local only | The time in words: a grid of letters, a sentence in large type, or a playful guess. |

## Hardware

- **Display:** FlightWall Mini / Huidu HD-WF2 (`esp32-s3-devkitc-1`, 8 MB flash, `dio`, no PSRAM, 128×64 HUB75 panel)
- **Wall firmware:** Thin MIT firmware 0.6.0 in `firmware/wall`, based on
  [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) v0.1.7. It adds zero-config discovery, a
  signing key for each wall, button presses, packed pictures, an offline clock, and
  [cards](docs/design.md#cards), pages that the wall draws itself, and
  [stored themes](docs/design.md#stored-themes), and it can reach a server
  [over TLS](docs/design.md#a-server-behind-tls). Walls on the unmodified upstream firmware keep working and can
  update over Wi-Fi.
- **Ports:**
  - `8770` — Plain HTTP/1.0 raw binary wall stream (`/healthz`, `/alive`, `/wall`, `/film`, `/firmware.bin`,
    `/challenge`, `/button`; private LAN IPs only, no proxy/tunnel headers, no chunked encoding, `Connection: close`), announced on
    the LAN as `_flightdeck._tcp`
  - `8771` — Authenticated dashboard UI, REST API, live RGB565 WebSocket (`/api/live`), and token-gated webhooks
    (`/hooks/:plugin/:action`)

## Set a wall’s location

Open **Walls** and choose **Set location** on an approved wall, even if it is offline. Use your device’s current
location, choose a spot on the map, or enter latitude and longitude directly. Select **Save location** to store the
pin for that wall. The map loads tiles from OpenStreetMap. Current location requires browser permission and works
on HTTPS or localhost. On a plain HTTP LAN address, use the map or enter coordinates.

The shared show uses the wall’s pin automatically when exactly one approved wall has a saved location. With no pins
or several pins, Automatic uses the manual coordinates in **Settings → General → Shared place**. Choose a specific
wall or **Manual coordinates** under **Location source** to set the location for Weather, Flights, and location-based
automations. A wall can supply its pin while it is offline.

## iOS Shortcuts setup for Presence

Presence calculates whether a phone is inside your home geofence **once in memory and immediately discards the
coordinates**. Neither `flightdeck.db` nor `settings.json` ever stores submitted latitude, longitude, or distance.

1. Open **Settings → General → Shared place** in the Flightdeck dashboard. Under **Location source**, choose a wall
   with a saved pin at home, or choose **Manual coordinates** and enter your home coordinates. Click **Save place**.
2. Open **Plugins → Presence**, toggle **Enabled** on, add each household member (for example `Key: alex`,
   `Name: Alex`), adjust **Home radius** if desired (default `150 m`), and click **Save**.
3. Under **Actions and hooks → Update presence**, click **Create hook token**.
4. Name the token (for example `Alex Phone`), keep the scope as `hook:presence/update`, and verify **Pinned JSON
   input** contains only:
   ```json
   { "person": "alex" }
   ```
   Pinned input always overrides the caller's request body, so this token can only update `alex`.
5. Click **Create token** and copy the one-time secret. Repeat steps 3–5 for each additional person.
6. In the iOS **Shortcuts** app, create two Personal Automations (**When I Arrive** and **When I Leave** at your home
   address), choosing **Run Immediately**:
   - **Arrive action:** `Get Contents of URL`
     - URL: `http://<your-flightdeck-host-or-tailnet>:8771/hooks/presence/update`
     - Method: `POST`
     - Headers: `Authorization: Bearer <token>` and `Content-Type: application/json`
     - Request Body (JSON): `{ "state": "home" }` (or send `{ "latitude": <lat>, "longitude": <lon> }` from **Get
       Current Location** to let Flightdeck evaluate the radius in memory without storing coordinates).
   - **Leave action:** same request with `{ "state": "away" }` (or current coordinates).
7. Optional: create automations in Flightdeck using the `presence/anyone-home`, `presence/everyone-home`,
   `presence/home-count`, or `presence/person-<key>` signals (for example, turn off or dim the wall when nobody is
   home).

## Hosting options

| Option | Works today | Trade-offs |
|---|---|---|
| **Local computer at home (recommended)** | Yes | Fastest, lowest latency, keeps presence/calendars/LAN traffic inside your house, reaches Sonos and local devices directly. |
| **Local + Tailscale** | Yes | Adds encrypted remote dashboard access and iOS Shortcuts webhooks away from home with zero open router ports (`*.ts.net` is allowed by default). |
| **One home behind a TLS front end** | Yes (`--pair-by-number`) | Runs in a container behind TLS for a name such as `k7m2q9xw4d.example.com`; home-LAN devices (such as Sonos) are out of reach, and calendars and presence live on that server. |
| **Multi-tenant hosted service** | One customer only ([docs/host.md](docs/host.md)) | `flightdeck-host` runs one home process per invited account behind a router and an OpenID Connect front door. Isolation between customers and a cloud set-up are not built. |

### One home behind a TLS front end

Run Flightdeck in a container with `FLIGHTDECK_PAIR_BY_NUMBER=1` and `FLIGHTDECK_ALLOW_HOSTS=k7m2q9xw4d.example.com` (or
`--pair-by-number` and `--allow-host k7m2q9xw4d.example.com` outside Docker). Put a front end that ends TLS and passes
the bytes on unchanged (TCP, not an HTTP proxy) in front of wall port `8770`: it must end TLS for
`k7m2q9xw4d.example.com`, pass every byte of each wall connection without buffering, chunking, or changing `Host`, pass
the `101` reply of `Upgrade: flightdeck-wall`, add no proxy or CORS headers (the wall server refuses them), and reach
the server from a private address. In this mode the wall server answers only to the names you configured; an address is
not a name.

To pair, enter `https://k7m2q9xw4d.example.com` under **More** on the wall's setup page. If the wall was paired before,
also tick **Pair with the server again** under **More**. The panel shows a 6-digit number for that connection; type the
number and a name in the dashboard. Pairing a wall that already has a record asks you to confirm
first. Nothing is trusted by network address, and the key goes only to the connection that showed the typed number. The
rules cannot prove you typed your own panel's number: a mistyped digit meets at most eight live numbers in a million
(or up to 600 in a million right after a server restart), in which case your wall stays on its number and you remove the
entry and type again. Without `--pair-by-number`, a server at home is unchanged. See
[docs/install.md](docs/install.md#one-home-behind-a-tls-front-end) and
[docs/design.md](docs/design.md#one-home-behind-a-tls-front-end).

## Firmware safety

Always back up your board's original 8 MB flash **before** flashing anything:

```sh
./firmware/backup.sh
./firmware/flash.sh
```

`firmware/flash.sh` refuses to run unless a verified 8 MB image (`0xE9` magic byte + matching `.sha256` file) exists.
To roll back to stock at any time:

```sh
./firmware/restore.sh --latest
```

`firmware/restore.sh` also requires a matching `.sha256` sidecar on every restore path. See
[firmware/README.md](firmware/README.md) for full instructions, bootloader tips, and OTA staging.

## Contributing

Contributions, new plugins, and hardware notes are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, coding
rules, plugin checks (`pnpm check:plugin <id>`), and `pnpm verify`, and ask questions or share wall photos in
[GitHub Discussions](https://github.com/craigknott/flightdeck/discussions).

## License

MIT — see [LICENSE](LICENSE).

Upstream credits:

- `firmware/wall/` — [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) (MIT License, see
  [firmware/wall/LICENSE](firmware/wall/LICENSE))
- `firmware/wall/lib/qrcodegen` — Project Nayuki QR Code generator (MIT License)
