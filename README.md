# Flightdeck

Flightdeck is a local-first, extensible plugin platform for the **FlightWall Mini** (a 128×64 RGB HUB75 LED panel driven
by an ESP32-S3). A single Node 26 server renders every frame, blends seasonal and holiday themes, evaluates
automations, and streams changed rows to the wall while keeping home data on your own machine.

- Architecture & protocol: [docs/design.md](docs/design.md)
- Writing custom plugins: [docs/plugins.md](docs/plugins.md)
- Firmware backup, flash, OTA, and restore: [firmware/README.md](firmware/README.md)

## Hardware

- **Display:** FlightWall Mini / Huidu HD-WF2 (`esp32-s3-devkitc-1`, 8 MB flash, `dio`, no PSRAM, 128×64 HUB75 panel)
- **Wall firmware:** Thin MIT firmware in `firmware/wall` (upstream
  [pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) v0.1.7)
- **Ports:**
  - `8770` — Plain HTTP/1.0 raw binary wall stream (`/healthz`, `/alive`, `/wall`, `/firmware.bin`; private LAN IPs only,
    no proxy/tunnel headers, no chunked encoding, `Connection: close`)
  - `8771` — Authenticated dashboard UI, REST API, live RGB565 WebSocket (`/api/live`), and token-gated webhooks
    (`/hooks/:plugin/:action`)

## Quick start

### Local (Node 26+)

```sh
pnpm install
pnpm build:dashboard
node packages/server/src/cli.ts start
```

On the first start, Flightdeck prints a **one-time setup code** in the terminal. Open `http://localhost:8771`, enter the
code, and set your password (at least 10 characters). Data is stored in `~/.flightdeck` unless `FLIGHTDECK_DATA` or
`--data <dir>` is set.

Common flags and environment variables:

| Flag | Env var | Default |
|---|---|---|
| `--data <dir>` | `FLIGHTDECK_DATA` | `~/.flightdeck` |
| `--port <num>` | `FLIGHTDECK_PORT` | `8771` |
| `--host <addr>` | `FLIGHTDECK_HOST` | `0.0.0.0` |
| `--wall-port <num>` | `FLIGHTDECK_WALL_PORT` | `8770` |
| `--wall-host <addr>` | `FLIGHTDECK_WALL_HOST` | `0.0.0.0` |
| `--allow-host <name>` | `FLIGHTDECK_ALLOW_HOSTS` | IP, local names, `*.ts.net` |
| `--dashboard <dir>` | `FLIGHTDECK_DASHBOARD` | `packages/dashboard/dist` |
| `--plugins <dir>` | `FLIGHTDECK_PLUGINS` | `plugins/` |

To clear a forgotten password and invalidate existing sessions:

```sh
node packages/server/src/cli.ts reset-password
```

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

Check container logs for the one-time setup code on first boot. Note that the wall port (`8770`) only accepts private
network addresses and refuses proxy headers.

## Built-in plugins (18)

| Plugin | Category | Network | Summary |
|---|---|---|---|
| `calendar` | home | `*` | Today, up next, and a week overview from your private ICS calendar links. |
| `clock` | time | Local only | The time and date in several styles, and the time in other cities. |
| `countdown` | time | Local only | Days remaining until trips, birthdays, and upcoming events. |
| `crib` | home | `integrations.cradlewise.com` | Whether the baby in a Cradlewise crib is asleep, and for how long. Minutes behind; never raises an alert. |
| `flights` | sky | `opendata.adsb.fi`, `api.adsb.lol`, `api.adsbdb.com`, `vrs-standing-data.adsb.lol` | The aircraft in the sky around your home, with a radar and the records of the day. |
| `github` | news | `api.github.com`, `github.com` | Pull requests waiting for your review, notifications, failing checks, stars, and your contribution calendar. |
| `guest-wifi` | home | Local only | A code that guests scan with their phone camera to join your guest network or open a link. |
| `holidays` | looks | Local only | Festive themes, seasonal looks, and household celebration greetings throughout the year. |
| `launches` | sky | `fdo.rocketlaunch.live` | The next rocket launches with a countdown, and a warning shortly before liftoff. |
| `markets` | news | `query1.finance.yahoo.com`, `api.exchange.coinbase.com`, `api.frankfurter.dev` | Stocks, funds, indexes, currencies, and coins with the change of the day and a small chart. |
| `messages` | home | Local only | Pinned notes and quick announcements sent from phones or scripts. |
| `on-this-day` | news | `en.wikipedia.org` | Cheerful events, round birthdays, and holidays of today, from Wikipedia. |
| `presence` | home | Local only | Who is home right now, updated privately from phone shortcuts. |
| `sonos` | media | `home`, `*` | The song that plays on your Sonos speakers, with its cover, the room, and how far along it is. |
| `sports` | sports | `site.api.espn.com`, `a.espncdn.com` | Live scores, upcoming schedules, close-game alerts, and standings across 17 leagues. |
| `tiles` | tools | `*`, `home` | Your own numbers and texts from any web address or script, without writing a plugin. |
| `weather` | weather | `api.open-meteo.com`, `api.weather.gov` | The weather now, the next hours and days, rain on the way, and severe weather warnings. |
| `word-clock` | time | Local only | The time in words: a grid of letters, a sentence in large type, or a playful guess. |

## iOS Shortcuts setup for Presence

Presence calculates whether a phone is inside your home geofence **once in memory and immediately discards the
coordinates**. Neither `flightdeck.db` nor `settings.json` ever stores submitted latitude, longitude, or distance.

1. Open **Settings → General → Place** in the Flightdeck dashboard, enter your home **Latitude** and **Longitude**,
   and click **Save place**.
2. Open **Plugins → Presence**, toggle **Enabled** on, add each household member (for example `Key: alex`,
   `Name: Alex`), adjust **Home radius** if desired (default `150 m`), and click **Save**.
3. Under **Actions and hooks → Update presence**, click **Create hook token**.
4. Name the token (for example `Alex Phone`), keep the scope as `hook:presence/update`, and set **Pinned JSON input** to:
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
| **Cloud server + home relay** | Server runs in Docker; relay is future work | Wall firmware speaks plain HTTP and requires private LAN access, so a relay at home would be needed; calendars and presence leave the house. |
| **Multi-tenant hosted service** | No | Out of scope; plugins share one Node process and are trusted local code. |

## Firmware safety

Always back up your board's original 8 MB flash **before** flashing anything:

```sh
./firmware/backup.sh
./firmware/flash.sh --server 192.168.1.5:8770
```

`firmware/flash.sh` refuses to run unless a verified 8 MB image (`0xE9` magic byte + matching `.sha256` file) exists.
To roll back to stock at any time:

```sh
./firmware/restore.sh --latest
```

See [firmware/README.md](firmware/README.md) for full instructions, bootloader tips, and OTA staging.
