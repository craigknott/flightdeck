# Installing and running Flightdeck

Flightdeck runs as a single Node 26 process (locally, in Docker, or as a background service) serving both your wall
stream (`8770`) and web dashboard (`8771`).

## Requirements

- **Option A — Source:** Node.js **26+** (see `.node-version`) and **pnpm 12+** (`pnpm@12.23.0`)
- **Option B — Container:** Docker (with Compose optional)
- **For USB firmware flashing only:** Python 3 with `esptool` and `platformio` (see
  [firmware/README.md](../firmware/README.md))
- **Hardware:** A FlightWall Mini / Huidu HD-WF2 board (ESP32-S3, 8 MB flash, 128×64 HUB75 panel) on the same private
  LAN as the server

## Install from source

```sh
git clone https://github.com/craigknott/flightdeck.git
cd flightdeck
pnpm install
pnpm build:dashboard
node packages/server/src/cli.ts start
```

On first start, Flightdeck prints a **one-time setup code** in the terminal. Open `http://localhost:8771` (or
`http://<server-lan-ip>:8771`), enter the setup code, and choose a password of at least 10 characters.

### CLI flags and environment variables

| Flag | Env var | Default |
|---|---|---|
| `--data <dir>` | `FLIGHTDECK_DATA` | `~/.flightdeck` |
| `--port <num>` | `FLIGHTDECK_PORT` | `8771` |
| `--host <addr>` | `FLIGHTDECK_HOST` | `0.0.0.0` |
| `--wall-port <num>` | `FLIGHTDECK_WALL_PORT` | `8770` |
| `--wall-host <addr>` | `FLIGHTDECK_WALL_HOST` | `0.0.0.0` |
| `--no-mdns` | `FLIGHTDECK_MDNS=0` | Discovery on: the wall port is announced as `_flightdeck._tcp` |
| `--allow-host <name>` | `FLIGHTDECK_ALLOW_HOSTS` | IP, local names, `*.ts.net` |
| `--dashboard <dir>` | `FLIGHTDECK_DASHBOARD` | `packages/dashboard/dist` |
| `--plugins <dir>` | `FLIGHTDECK_PLUGINS` | `plugins/` |
| `--stream-only` | `FLIGHTDECK_STREAM_ONLY=1` | off: walls that can draw simple pages do so |

## Install with Docker

### `docker run`

```sh
docker build -t flightdeck .
docker run -d --name flightdeck \
  --restart unless-stopped \
  -p 8770:8770 \
  -p 8771:8771 \
  -v flightdeck-data:/data \
  -e TZ=America/Chicago \
  flightdeck
docker logs flightdeck
```

Check `docker logs flightdeck` for the one-time setup code on first boot.

### `docker-compose.yml`

```yaml
services:
  flightdeck:
    build: .
    container_name: flightdeck
    restart: unless-stopped
    ports:
      - '8770:8770'
      - '8771:8771'
    volumes:
      - flightdeck-data:/data
    environment:
      TZ: America/Chicago
      FLIGHTDECK_DATA: /data
      FLIGHTDECK_PORT: '8771'
      FLIGHTDECK_WALL_PORT: '8770'

volumes:
  flightdeck-data:
```

> **Networking note:** Port `8770` only answers private LAN IP addresses and refuses requests with proxy or tunnel
> headers. Use standard bridge port mapping on your home network (or `network_mode: host` on Linux if you use local
> multicast/Sonos discovery).

## Run on boot

### Linux (`systemd`)

Create `/etc/systemd/system/flightdeck.service` (adjust `User`, paths, and `WorkingDirectory`):

```ini
[Unit]
Description=Flightdeck LED wall platform
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=flightdeck
WorkingDirectory=/opt/flightdeck
Environment=FLIGHTDECK_DATA=/var/lib/flightdeck
Environment=NODE_ENV=production
ExecStart=/usr/bin/env node packages/server/src/cli.ts start
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Enable and start it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now flightdeck
journalctl -u flightdeck -f
```

### macOS (`launchd`)

Create `~/Library/LaunchAgents/local.flightdeck.server.plist` (replace `<PATH_TO_REPO>` and `<NODE_PATH>` from
`which node`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>local.flightdeck.server</string>
    <key>WorkingDirectory</key>
    <string>/PATH_TO_REPO</string>
    <key>ProgramArguments</key>
    <array>
      <string>/NODE_PATH</string>
      <string>packages/server/src/cli.ts</string>
      <string>start</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/flightdeck.out.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/flightdeck.err.log</string>
  </dict>
</plist>
```

Load it with:

```sh
launchctl load -w ~/Library/LaunchAgents/local.flightdeck.server.plist
```

## Pairing your FlightWall Mini

1. Back up and flash the thin firmware as described in [firmware/README.md](../firmware/README.md). A wall that already
   runs the upstream 0.1.7 firmware can instead update over Wi-Fi from the **Walls** tab.
2. Power the wall. It opens the Wi-Fi network `Flightdeck-Setup`; join it with your phone and pick your 2.4 GHz
   network. The wall looks for the Flightdeck server and shows the address it found; tap **Use this server** if it is
   yours. If it finds none, or not yours (see below), type `<lan-ip>:<wall-port>` under **More**; setup never
   replaces an address you typed.
3. Open the Flightdeck dashboard **Walls** tab. The unapproved wall displays a 6-digit pairing number on both the LED
   panel and the dashboard.
4. Enter a friendly name (for example `Living Room`) and click **Approve**. The approval binds the wall ID to its LAN IP
   address, and a wall with firmware 0.2.0 or newer then gets its own key and shows **Signed**.

Discovery uses mDNS, which stays inside one network segment. It does not reach a server in a Docker container with
bridge networking, on another VLAN, or behind a firewall that blocks UDP 5353; type the address in those cases, or run
the container with host networking. With more than one Flightdeck server on a network, check the address the wall
shows before you confirm it, because it offers the first one that answers. A server that starts before its network is up begins to announce within
15 seconds of the network appearing. On macOS, the system service `sharingd` may hold port `8770`; start Flightdeck with another
`--wall-port` and walls with firmware 0.2.0 find it there.

If a wall shows **Not paired**, its server no longer has its key (for example after `secrets.json` was lost). Hold the
wall's button for three seconds, join `Flightdeck-Setup`, tick **Pair with the server again**, and approve the wall once
more. A wall that shows **New server: hold button** found a Flightdeck server at another address that has no key for
it; the steps are the same.

## Presence from Google Home

Google Home can report whole-home occupancy through Home Assistant. Set up [Google Home in Home Assistant](https://www.home-assistant.io/integrations/google_assistant/)
and turn on [Google Home presence sensing](https://support.google.com/googlehome/answer/10000312). In Flightdeck,
open **Plugins → Presence**, enable **Track household occupancy**, save, and open **Google Home setup**. The
dashboard generates a Home Assistant package and a scoped webhook credential. Use a Flightdeck address that
Home Assistant can reach, then follow the instructions to expose the switch and set up the two Google Home
automations. Set the switch to the current household state after setup.

Use the **Household occupancy** screen on the wall or the `presence/household-home` signal in automations. It
reports when the first person arrives or the last person leaves. Configure individual phone updates if you want
names or a count on the **Who is home** board.

## Remote access with Tailscale

Flightdeck allows `*.ts.net` `Host` headers out of the box so you can open the dashboard and trigger iOS Shortcuts
Presence webhooks away from home without exposing ports on your router:

1. Install Tailscale on the machine running Flightdeck and on your phone.
2. Point your iOS Shortcuts automation at `http://<machine>.<tailnet>.ts.net:8771/hooks/presence/update` (or use
   `tailscale serve` for HTTPS on port `8771`).
3. Keep wall port **`8770` strictly LAN-only** — it refuses proxy headers and non-private IPs by design.

## A wall that reaches its server over TLS

A wall with firmware 0.5.0 or newer can use a server that is not on its network, at an address like
`https://wall.example.com`. You need a name with a certificate from Let's Encrypt or Google Trust Services, and a front end that
ends TLS and passes the bytes on to the wall port unchanged, such as the `tls` handler of Fly.io, `stunnel`, or an nginx
`stream` block. A web proxy adds headers or answers by itself, and the wall port refuses that.

1. Pair the wall at home first, so that it has its key. The server that the wall uses later must have the same data folder.
   **Do not leave such a front end open to the internet while you pair a wall:** a wall without a key is only recognized by
   its address, and every wall behind the front end has the same one.
2. Allow the name: `--allow-host wall.example.com` or `FLIGHTDECK_ALLOW_HOSTS=wall.example.com`.
3. Hold the wall's button for three seconds, join `Flightdeck-Setup`, and type `https://wall.example.com` under **More**.
   Without a port the wall uses 443. The page closes, and the wall shows the server's page. When it cannot reach the
   server, it opens `Flightdeck-Setup` again.

An older firmware cannot use such an address. Change the wall back to its address at home before you put one on. The
[design notes](design.md#a-server-behind-tls) say what the wall checks.

## Data folder, backups, and upgrades

All mutable state lives in `FLIGHTDECK_DATA` (`~/.flightdeck` by default, `/data` in Docker):

- `settings.json` — place, display, playlist, automations, and non-secret plugin config
- `secrets.json` — mode `0600` secret values referenced by ID from `settings.json`
- `access.json` — mode `0600` scrypt password hash, hashed sessions/tokens, and approved walls
- `flightdeck.db` — SQLite plugin storage and HTTP cache
- `lock.db` — keeps a second server off the folder and counts the starts of the server; the server must be able to write it (`lock.db-journal` is next to it while a server runs). A backup does not need it
- `media/`, `plugins/`, `firmware/` — uploaded pictures, custom user plugins, and staged OTA firmware

Back up the entire data directory periodically (keeping `secrets.json` and `access.json` private).

To reset a forgotten password and invalidate all active sessions:

```sh
node packages/server/src/cli.ts reset-password
```

To upgrade from source:

```sh
git pull
pnpm install --frozen-lockfile
pnpm build:dashboard
```

Then restart the process or service.

## Troubleshooting

- **Wall stays offline / cannot reach port `8770`:** Verify `curl http://<server-lan-ip>:8770/healthz` returns `ok` from
  another machine on the same LAN, confirm your firewall allows TCP `8770`, and confirm no reverse proxy sits in front
  of `8770`.
- **Dashboard returns `This host name is not allowed.`:** Add your hostname with `--allow-host mywall.internal` or
  `FLIGHTDECK_ALLOW_HOSTS=mywall.internal`. IP addresses, local names, and `*.ts.net` are already allowed.
- **Lost setup code:** Run `node packages/server/src/cli.ts reset-password` and restart Flightdeck to print a fresh
  code.
- **Docker `node:26` image permissions:** Ensure mounted host directories are writable by UID `1000` (`node`). Named
  volumes (`-v flightdeck-data:/data`) handle ownership automatically.
