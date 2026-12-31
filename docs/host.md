# Running a hosted Flightdeck

The host (`flightdeck-host`) runs one Flightdeck server for each home behind one router and one front door. The router
listens on one TCP port, reads the `Host` line and the path of each connection, sends `app.example.com` to the front
door and `<name>.example.com` to that home's wall or dashboard port, and passes every byte on unchanged. The front door
signs invited people in through an OpenID Connect sign-in service, keeps accounts and homes in the SQLite directory, and
sends each browser to its home (with a signed one-time ticket when the sign-in started at the home, or by a plain
redirect to the home without a ticket when the sign-in started at the front door). The supervisor starts each home on `127.0.0.1` (or on Unix domain sockets with `--socket-dir` and `--max-homes`) with
its own data folder, sends it nothing before its wall port or socket answers `/healthz`, and starts a home again when its
process exits. Today the
supervisor runs every home under one machine user for one customer only, this guide describes no cloud set-up, and
sign-in was tested only against a stand-in for the sign-in service.

## What you need

- **Node.js 26 or newer** and a built dashboard (`pnpm install` and `pnpm build:dashboard` in this repository).
- **A domain**, such as `example.com`, with DNS records for `app.example.com` (the front door) and `*.example.com`
  (each home gets a ten-character name such as `k7m2q9xw4d.example.com`).
- **A certificate** for `*.example.com` and `app.example.com` from Let's Encrypt or Google Trust Services. A wall with
  firmware 0.5.0 or newer checks the server name against the six root certificates of Let's Encrypt and Google Trust
  Services in its firmware; see [docs/design.md](design.md#a-server-behind-tls).
- **A front end that ends TLS** on port `443` and passes the bytes of each connection on unchanged over TCP (not an HTTP
  proxy) to the router's port from a private network address. It must pass the `101 Switching Protocols` reply for
  `Upgrade: flightdeck-wall` and the raw stream after it, and it must add no proxy headers (`Forwarded`,
  `X-Forwarded-For`, `Via`) and no CORS or `Sec-Fetch-Site` headers; the wall server refuses requests with any of them
  (`403`). When the front end prepends HAProxy PROXY protocol v1 on the router port, pass `--proxy-protocol` so the
  router strips that line before forwarding raw HTTP bytes unchanged and uses the client address only for per-IP rate
  limits (never forwarding it to homes or walls), and pass `--health-listen` for plain HTTP `/healthz` probes without
  PROXY protocol. See [docs/install.md](install.md#one-home-behind-a-tls-front-end).
- **An OpenID Connect client** at the sign-in service with an `https://` issuer address (without query, fragment, or
  credentials) and the redirect address `https://app.example.com/callback`. The sign-in service must sign ID tokens
  with `RS256` or `ES256` and include a verified `email` claim (`email_verified: true`).

## Starting it

Build the dashboard once, store the OpenID Connect client secret in a mode `0600` file owned by the user that runs the
host, and run `flightdeck-host start`:

```sh
pnpm install
pnpm build:dashboard
node packages/host/src/cli.ts start \
  --domain example.com \
  --listen 8780 \
  --port-first 19000 \
  --port-count 40 \
  --oidc-issuer https://login.example.com \
  --oidc-client-id example-client \
  --oidc-client-secret-file /etc/flightdeck-host/oidc-secret
```

### Options and environment variables

| Option | Environment variable | Default and meaning |
|---|---|---|
| `--data <dir>` | `FLIGHTDECK_HOST_DATA` | `~/.flightdeck-host` — host data folder |
| `--domain <name>` | — | Required. Base domain (`<home>.<domain>` for homes, `app.<domain>` for the front door) |
| `--listen <port>` | — | Required. Router TCP port (must not fall inside the home port range) |
| `--listen-host <address>` | — | `127.0.0.1` — router bind address |
| `--proxy-protocol` | — | off — expect and strip a strict HAProxy PROXY protocol v1 line on the router port (never forwarded to homes or walls), and enable default per-IP connection, rate, and front-door OIDC exchange limits |
| `--health-listen <port>` | — | off — optional plain HTTP `GET`/`HEAD /healthz` listener port without PROXY protocol for load balancer health checks and graceful draining (must not fall inside the home port range or match `--listen`) |
| `--health-listen-host <address>` | — | `127.0.0.1` — health listener bind address (requires `--health-listen`) |
| `--drain-ms <ms>` | — | `0` — milliseconds (`0..60000`) to answer `503 draining` on `/healthz` before closing listeners and homes on stop (`> 0` requires `--health-listen`) |
| `--port-first <n>` | — | First localhost TCP port for supervised homes (use together with `--port-count`; mutually exclusive with `--socket-dir`/`--max-homes`) |
| `--port-count <n>` | — | Number of ports for supervised homes (at least `2`; each running home uses two ports, so at most `Math.floor(n / 2)` homes run at once and new invited people are admitted only while fewer than `Math.floor(n / 2)` homes exist in the directory) |
| `--socket-dir <dir>` | — | Unix domain socket directory for supervised homes (creates `<dir>/<name>/{wall,dashboard}.sock` with mode `0660`, path length capped at 103 bytes, must not overlap `--data`; use together with `--max-homes`, mutually exclusive with `--port-first`/`--port-count`) |
| `--max-homes <n>` | — | Maximum number of homes when using `--socket-dir` (`1..65535`; bounds both running homes and new invited admissions) |
| `--home-ctl-config <path>` | — | Root-owned `home-ctl` JSON configuration enabling per-home Linux OS user isolation (`start` and `remove-home`; `start` requires `--socket-dir` and `--max-homes`) |
| `--home-ctl <path>` | — | Path to the `flightdeck-home-ctl` helper executable or script (requires `--home-ctl-config`; `start` and `remove-home`) |
| `--home-ctl-sudo` | — | Invoke `flightdeck-home-ctl` through `sudo -n` (requires `--home-ctl-config`; `start` and `remove-home`) |
| `--oidc-issuer <https url>` | — | Required. OpenID Connect issuer URL (`https://`, without query, fragment, or credentials) |
| `--oidc-client-id <text>` | — | Required. OpenID Connect client ID |
| `--oidc-client-secret-file <path>` | `FLIGHTDECK_HOST_OIDC_CLIENT_SECRET` | Required (give one, not both). Non-empty plain file owned by this user with exact mode `0600` (set-user-id, set-group-id, and sticky bits are refused), or the environment variable |
| `-h`, `--help` | — | Print usage help and exit |

Give the OpenID Connect client secret either in `FLIGHTDECK_HOST_OIDC_CLIENT_SECRET` or in
`--oidc-client-secret-file <path>`, not both. The file must not be empty, must belong to the user that runs the host,
must have one link (no symbolic link), and must have mode `0600` exactly (set-user-id, set-group-id, and sticky bits
are refused). `flightdeck-host` refuses a client secret on the command line because other processes on the machine can
read command-line arguments. When any command of `flightdeck-host` (`start`, `invite`, `uninvite`, `invitations`,
`homes`, or `remove-home`) is refused or fails before `start` announces that it is running, it writes the error to
standard error and exits with status `1` with nothing on standard output (if `flightdeck-host start` fails to stop
cleanly after it already started, `Flightdeck host is running.` and any home log lines were already written to standard
output before the stop-failure line goes to standard error with exit status `1`).

### Data folder and in-memory keys

`--data <dir>` (`~/.flightdeck-host` by default, created with mode `0700`) holds:

- `directory.sqlite` (and SQLite's `-wal` and `-shm` files while open) — mode `0600` file owned by this user, holding
  accounts, homes, memberships, invitations, and retired home names. The data folder itself must belong to this user and
  allow no writes by group or others.
- `homes/<name>/` — one mode `0700` data folder for each home (`settings.json`, `secrets.json`, `access.json`,
  `tickets.json`, `flightdeck.db`, `lock.db` and `lock.db-journal` while the home holds its lock, `media/`, and
  `firmware/`). `<data>/homes` itself must be a plain folder (`flightdeck-host start` and `remove-home` refuse to run
  when `<data>/homes` exists and is a link or not a folder). A hosted home loads only the plugins that ship with
  Flightdeck, reaches public network addresses only, and announces nothing over mDNS.
- `host.lock` (and `host.lock-journal` while the lock is held) — a mode `0600` SQLite database lock (`lockFolder`) owned
  by this user and held in exclusive locking mode while the host or `flightdeck-host remove-home` runs, so two hosts
  cannot run on one data folder and offline removal cannot run while the host is live. Taking the lock writes a start
  number into the database, so a zero-byte `host.lock` is accepted and initialized into the lock database, while a
  `host.lock` that cannot be written (`LockFileError`), belongs to another user, is a link, is not a plain file, or
  holds non-SQLite bytes is refused with its contents kept (the mode of a file of this user can be tightened to
  owner-only before the refusal). The operating system releases the lock when the process ends, and
  `host.lock` stays on disk across stops and restarts.

The Ed25519 key that signs tickets (and leave words) lives only in memory. Every `flightdeck-host start` makes a new key
pair, starts the homes it has port pairs for with the new public key, and parks any remaining homes (`stopped`). The
front door also makes its AES-256-GCM cookie key in memory at every start, so a sign-in that was in progress when the
host restarted starts over.

## Isolating homes on Linux

Before admitting a second customer, run each home as its own unprivileged Linux user separate from the host user via
`flightdeck-home-ctl`, `--socket-dir`, `--max-homes`, and `--home-ctl-config <path>`.

### Permissions and directory layout

`flightdeck-home-ctl` prepares and enforces these owners and modes:

- `<dataDir>`: `hostUid:hostGid`, mode `0711` (traversable without listing, so no home can list host files).
- `<dataDir>/homes` and `<socketDir>`: `root:hostGid`, mode `0751` (writable only by root, readable/traversable by the
  host group, and traverse-only for home UIDs so no home can list sibling homes or socket directories and a compromised
  host user cannot swap either directory).
- `<dataDir>/homes/<name>`: `<uid>:<uid>`, mode `0700` (unreadable by other homes and by the host user).
- `<socketDir>/<name>`: `<uid>:<hostGid>`, mode `02750` (setgid so `wall.sock` and `dashboard.sock` created with mode
  `0660` are reachable only by the home and the host router).

### `home-ctl.json` configuration

Keep the configuration file owned by `root:root`, mode `0644`, inside a root-owned directory not writable by group or
others (no symlinks, hard links, or special bits):

```json
{
  "hostUid": 60000,
  "hostGid": 60000,
  "uidFirst": 61000,
  "uidCount": 100,
  "dataDir": "/var/lib/flightdeck-host",
  "socketDir": "/run/flightdeck-homes",
  "nodeBin": "/usr/local/bin/node",
  "serverCli": "/opt/flightdeck/packages/server/src/cli.ts",
  "domain": "example.com",
  "frontDoor": "https://app.example.com",
  "sandbox": "auto",
  "memoryMax": "512M",
  "tasksMax": 128,
  "denyPrivateNet": true,
  "allowDnsIps": []
}
```

- `sandbox`: `"auto"` uses `systemd-run` with `/usr/bin/setpriv` when `/run/systemd/system`, `systemd-run`, and
  `/usr/bin/setpriv` are available, otherwise permanent in-process `setgroups([])`/`setgid`/`setuid` dropping
  (`"systemd"` fails closed when systemd is unavailable; `"uid"` always uses direct UID/GID dropping). Under
  `systemd-run`, the launched Node process also verifies its exact numeric UID/GID, empty supplementary groups,
  `NoNewPrivileges`, and zero capabilities before loading the server.
- Under `systemd-run`, each home runs with `ProtectSystem=strict`, `PrivateTmp=yes`, `NoNewPrivileges=yes`,
  `ProtectProc=invisible`, `ProcSubset=pid`, `RestrictNamespaces=yes`, `RestrictSUIDSGID=yes`, `LockPersonality=yes`,
  `MemoryMax`, `TasksMax`, `ReadWritePaths` scoped to its own data and socket folders, `ProtectHome=yes` when paths live
  outside `/home` and `/root`, and `IPAddressDeny` rules blocking loopback, link-local, and RFC 1918 / ULA ranges
  (allowing only `allowDnsIps` when configured). Because `PrivateTmp=yes` isolates `/tmp` and `/var/tmp`, `dataDir` and
  `socketDir` must live outside `/tmp` and `/var/tmp` (such as `/var/lib/flightdeck-host` and `/run/flightdeck-homes`).
- `hostUid` and `hostGid` must stay outside `[uidFirst, uidFirst + uidCount - 1]`. Each home gets a unique persistent
  UID in `directory.sqlite` (schema v2). Retired UIDs remain locked (`uid_released = 0`) until `flightdeck-home-ctl remove`
  confirms both the home folder and socket directory are gone.
- Pin `/etc/sudoers.d/flightdeck-host` (mode `0440`) with `Defaults:<host-user> !use_pty` to allow the
  unprivileged host user to run only `node` with `flightdeck-home-ctl` and `--config /etc/flightdeck-host/home-ctl.json`
  via `sudo -n`, then pass `--home-ctl-sudo`.
- When removing an isolated home while the host is stopped, pass `--home-ctl-config <path>` (and `--home-ctl-sudo` when
  using `sudo`) to `remove-home <name>`; omitting it refuses before changing `directory.sqlite`.

### Sizing and certificate checks

Before choosing VM memory, `--max-homes` / `--port-count`, or launching behind a TLS load balancer:

- Check that the live TLS endpoint (or a PEM chain file) validates against the roots compiled into firmware `0.6.0`
  (`firmware/wall/src/roots.h`), with at least 14 days remaining:

  ```sh
  node scripts/check-tls-roots.ts --host app.example.com --min-days 14
  node scripts/check-tls-roots.ts --list-roots
  ```

- Measure real hosted-home RSS/PSS and startup time across workloads (`idle`, `active`, `burst`) using Unix sockets
  (or add `--tcp`):

  ```sh
  node scripts/measure-home.ts --homes 3 --workload active --settle-ms 2000 --json
  ```

  On Linux the script reads `/proc/<pid>/status` (`VmRSS`, `VmHWM`) and `/proc/<pid>/smaps_rollup` (`Rss`, `Pss`,
  `Private_Dirty`); on macOS it falls back to `ps -o rss=` and reports `null` for Linux-only fields.

## People

Manage invitations and inspect homes from the command line on the machine (add `--data <dir>` or set
`FLIGHTDECK_HOST_DATA` when you do not use `~/.flightdeck-host`):

```sh
node packages/host/src/cli.ts invite someone@example.com
node packages/host/src/cli.ts invitations
node packages/host/src/cli.ts uninvite someone@example.com
node packages/host/src/cli.ts homes
```

- `flightdeck-host invite <e-mail>` trims and lowercases the e-mail address and adds an invitation to the directory.
- `flightdeck-host uninvite <e-mail>` removes an unused invitation. It does not touch an account or home that already
  exists.
- `flightdeck-host invitations` prints pending invited e-mail addresses in alphabetical order.
- `flightdeck-host homes` prints each home's name, creation time (ISO 8601), and member e-mail addresses.

These four commands open `directory.sqlite` directly and can run while `flightdeck-host start` is running.

When an invited person signs in for the first time with a verified e-mail address, the directory deletes the invitation,
creates the account under the sign-in service's `(issuer, subject)` pair, picks a random ten-character home name such as
`k7m2q9xw4d`, and links the account to that home in one transaction. Without an invitation, the front door answers `403`
("You have no invitation") and makes no account and no home. `--port-count <n>` bounds both how many homes run at once
and how many homes new invited sign-ins can create (`Math.floor(n / 2)`): when the directory already has at least
`Math.floor(n / 2)` homes, `Directory.admit` answers `'full'`, the invitation is kept, and the front door answers `503`
("This Flightdeck service has no room for a new home right now. Your invitation is kept. Try again later."). An existing
directory (for example after restarting with a smaller `--port-count`) can hold more than `Math.floor(n / 2)` homes,
with the excess parked as `stopped`, so deleting a home frees a place for a new invited person only once fewer than
`Math.floor(n / 2)` homes remain in the directory (deleting one parked home need not free a place). On later sign-ins,
the directory finds an existing account by `(issuer, subject)`, updates the stored e-mail address for display only, and
admits that person even when the host has no room for new homes.

Each running home is its own Node 26 server and plugin worker (whose old-generation heap limit defaults to `768 MB`).
With `--port-first` and `--port-count`, each running home takes two localhost ports (bounding both running homes and
new invited admissions to `Math.floor(n / 2)`). With `--socket-dir` and `--max-homes`, each running home binds
`<socket-dir>/<name>/{wall,dashboard}.sock` instead (bounding both running homes and new invited admissions to
`--max-homes`; `--socket-dir` must not overlap `--data`). Size your invitations and capacity limit to fit the machine's
memory.

## Removing a home

There are two ways to remove a home:

1. **By the owner at the front door:** the owner opens `https://app.example.com/delete`, clicks **Sign in to continue**
   (`/delete/sign-in`, which redirects to the sign-in service with `prompt=select_account`; when the sign-in service
   returns to `/callback`, `/callback` answers `403` "There is no home for this account" if the account owns no home),
   receives a one-use sealed delete permit valid for five minutes (even for the longest 255-character control-character
   subject, the browser's `Cookie` header line stays under 2,500 bytes, leaving over 1,500 bytes of margin below the
   router's 4,096-byte request-head limit), and submits the home's name (`k7m2q9xw4d` or `k7m2q9xw4d.example.com`) at
   `/delete/confirm` (which relaxes `Content-Security-Policy` from `form-action 'none'` to `form-action 'self'` and sets
   `Referrer-Policy: same-origin` because Chromium sends `Origin: null` on a form `POST` under `no-referrer`). The form
   requires a same-origin `POST` with the permit's `csrf` value; up to five wrong names leave the permit good, and the
   sixth uses it up. Once the name matches, the front door marks the permit used first and asks the host to remove the
   home. If the home is running, the host signs a 60-second one-use leave word (`sealLeave`) and tries to notify the
   home via `POST /auth/leave` with a 10-second deadline: the home checks the word (`acceptLeave`), records its id in
   `tickets.json`, removes its walls, waits up to 15 seconds (`lastWordMs`, after which the wall server destroys an
   upgraded socket even if the wall keeps its sending half open; the host's own 10-second wait can time out earlier) for
   the forget-key word to leave on each signed stream, and ends its sessions. If the leave request fails or times out,
   the host logs only a fixed sentence plus any HTTP status or error `code` (never exception text or the word) and
   removal goes on; a parked, stopped, or starting home skips the leave word. The host then stops the home, removes the
   home, its memberships, and any account without another home from `directory.sqlite`, retires the name in
   `retired_homes` (if this directory write fails, the front door answers `503` and the home's record and folder stay),
   tries to delete `<data>/homes/<name>` after checking with `realpath` that neither `<data>/homes` nor
   `<data>/homes/<name>` is a link and that `<data>/homes/<name>/lock.db` (when present) can be written and is not held,
   and logs one line for the home naming it and whether its folder was removed.
2. **By the operator while the host is stopped:** stop `flightdeck-host start` first, then run:

   ```sh
   node packages/host/src/cli.ts remove-home k7m2q9xw4d
   ```

   `flightdeck-host remove-home <name>` creates `--data <dir>` if absent, takes `host.lock`, checks that `<data>/homes`
   (when present) is a plain folder, and opens `directory.sqlite` (so running `remove-home` with an unknown valid home
   name in a new data folder creates `host.lock` and `directory.sqlite` before exiting `1`; an invalid name creates
   `host.lock` before exiting `1`). Before changing `directory.sqlite`, it proceeds only when the home's folder is
   absent for certain (`ENOENT` on `<data>/homes` or `<data>/homes/<name>`) or is a plain folder whose `lock.db` was
   taken (or that has no `lock.db`): if a host is running on that data folder, `<data>/homes` or `<data>/homes/<name>`
   is a link or not a folder (for a link, remove the link by hand and run `remove-home` again), `<data>/homes`, the
   home's folder or its `lock.db` cannot be inspected, an existing `lock.db` cannot be written, `<name>` is unknown, or the home's `lock.db` is still held (for example while a home
   finishes stopping after a killed host), it writes the error to standard error and exits with status `1` with nothing
   on standard output, leaving `directory.sqlite` and the folder untouched. Otherwise it removes the home, its
   memberships, and any account without another home from `directory.sqlite`, retires the name, releases the home's
   `lock.db`, and tries to delete `<data>/homes/<name>`. A folder that it could inspect but cannot delete (for example a
   read-only folder without `lock.db`) does not stop the removal: the name is retired, the command reports that the
   folder was not deleted, and it exits with status `0`.

When the owner deletes a running home at `https://app.example.com/delete`, the host and home try to send the sealed word
to forget the key on each signed stream; a connected wall that receives that word forgets the key, tries to erase it from its flash,
and drops the connection. A wall that was switched off (or did not receive the forget-key word before the home stopped)
keeps its old key in flash when it comes back: the router answers its `/challenge` request with `404`, and a `404` does
not clear the wall's key. Instead, the wall shows `Not paired` (or `Not paired: hold button` if it already knew the
time) with `Hold the button 3 s` / `to pair it again`. To pair it with another server, hold the wall's button for three
seconds, join `Flightdeck-Setup`, open the setup page (where **More** is open and **Pair with the server again** is
already ticked), enter the new server address, and tap **Connect**; the wall clears its old key once the new server
answers `/healthz`.

The directory keeps every removed home's name in `retired_homes` and never gives that name out again. If deleting a
retired home's folder fails, each later `flightdeck-host start` tries again to delete it before starting any home (and
logs and leaves it if it fails again, for example while `lock.db` is held or cannot be written).

## What you can read, and what you must tell the people who use it

The user account on the machine that runs `flightdeck-host` owns every file in `--data <dir>` and can read all of them:

- In each home's folder (`<data>/homes/<name>/`): `settings.json` (place, display settings, playlist, automations, and
  plugin settings), `secrets.json` (the tokens and private links of plugins, and each paired wall's raw 32-byte key),
  `access.json` (wall ids, names, pairing dates, requested updates, saved wall locations, and hashes of browser sessions
  and hook tokens), `flightdeck.db` (plugin storage and non-secret HTTP cache), `media/` (uploaded pictures),
  `tickets.json` (recent ticket ids and their time bound), `lock.db` (and `lock.db-journal` while running), and
  `firmware/`. The Presence plugin checks phone coordinates in memory and never writes coordinates to disk.
- In `directory.sqlite`: for each account, the `issuer`, the `subject`, the verified `email` address, when the account
  was created (`created_at`), and when it was last used (`last_used_at`), plus home names, memberships, pending
  invitations, and retired home names.
- Neither the host nor any home keeps a password. The sign-in service checks passwords and second factors.

Give this notice to the people you invite (replace `example.com` with your domain):

> Your Flightdeck home runs on a server operated by the person who invited you. You sign in through the sign-in service,
> and Flightdeck never sees or stores your password. The host directory stores your account's issuer, subject id,
> verified e-mail address, creation date, and last sign-in date. Your home's folder on the server stores your display
> settings, saved wall locations, uploaded pictures, each wall's signing key, and any calendar links or tokens you enter
> into plugins so the server can draw your pages. The person who runs this server can read those files on the machine.
> The Presence plugin checks phone coordinates once in memory and never writes them to disk. You can delete your home
> and your account at `https://app.example.com/delete`. The host keeps your home's random name on a retired list so
> nobody else gets it.

## What stops and starts

At start, `flightdeck-host start` installs `SIGTERM` and `SIGINT` handlers before `startHost` runs (`startHost` accepts
`signal` in its options), takes `host.lock`, refuses to start if `<data>/homes` exists and is a link or not a folder,
tries to remove any leftover folder of a retired home whose `lock.db` is writable and not held (logging and retrying on
later starts if a folder cannot be removed), starts the homes in the directory that fit in the configured capacity (the `--port-count` port pairs or `--max-homes`
socket slots), opens the router port, and prints `Flightdeck host is running.`. If a home has no free capacity left,
the supervisor leaves it stopped (`park`), the host logs one `[<name>] no free ports` line (or
`[<name>] no free home slots` in `--socket-dir` mode) for it, the router answers `503` for it, and the start goes on.
If `SIGTERM` or `SIGINT` arrives during the start, the host stops what was already started, releases `host.lock`, and
exits with status `0` without printing `Flightdeck host is running.` (with status `1` and an error line when that
cleanup fails).

The supervisor waits up to 60 seconds for a started home to print `Flightdeck is running.` and answer `GET /healthz`
(`200` and `ok`) on its wall port or Unix socket. Until then, the supervisor reports that home as `starting`. When a running home exits
(or fails to come up within 60 seconds), the supervisor starts it again after 1 second, doubling the wait up to 30
seconds on repeated exits and resetting the wait to 1 second once the home has stayed up for 60 seconds. Settings,
sessions, hook tokens, and wall keys live in `<data>/homes/<name>/`, so browsers stay signed in and walls come back by
themselves.

The host launcher starts each home with `--stop-with-stdin` (which `packages/server/src/cli.ts` refuses without
`--hosted`) and holds a standard-input pipe to it. When the host stops or is killed hard, that pipe closes; each home
notices that its standard input closed and shuts down by itself shortly afterward, releasing its data folder lock
(`lock.db`). Because a home can still be finishing its shutdown right after a killed host, `flightdeck-host remove-home`
checks `<data>/homes/<name>/lock.db` before changing `directory.sqlite` or deleting the folder.

When `close()` runs on the host (or `SIGTERM` / `SIGINT` arrives after start), the host switches its `/healthz`
listener (when `--health-listen` is set) to `503 draining` and waits `--drain-ms` while keeping routed traffic served
(new removals are refused while draining, and any removal already running is tracked from the moment `close()` starts).
Once draining finishes, the host closes the router and its connections and the health listener, stops the front door
(`stop()` aborts running requests to the sign-in service, ends home-readiness waits and in-flight delete form reads, and
answers `503` to new work), carries any home removal already running to its end, then stops the homes, closes
`directory.sqlite`, and releases `host.lock`.

`flightdeck-host start` prints at most one plain line on standard error for a failure, and never a stack trace. A line
break inside a message is printed as a space, so the line stays one line. The steps of the stop have time limits: a home
gets 10 seconds after `SIGTERM`, is then killed, and gets 2 more seconds for its exit to be seen; the closes of the
listeners and of their connections share 2 seconds. When a step fails or runs out of time, the other steps still run,
and the command prints `Failed to stop Flightdeck host cleanly.` and exits with status `1`; before it exits, it kills
every home whose exit it did not see. It ends in the same way when every step reported success but the exit of a home
was not seen. A home whose exit was seen gets no signal any more. When the start itself fails, the command prints the
error of the start, also when a signal arrives while it cleans up. When something in the process throws an error that
no code handles, the command prints `Flightdeck host stopped after an unexpected error: <message>` (one line, at most
500 characters of the message), stops as for a signal, and exits with status `1`. When the stop has not ended after 41
seconds plus `--drain-ms` (`41000 ms` when `--drain-ms` is `0`, covering the drain wait, a running removal, the stop of
a home, the closes, and the last write of the output together), the command prints
`Flightdeck host did not stop within <limit> ms.`, kills every home whose exit it did not see, waits at most 2 seconds
until that line was handed to the system, and exits with status `1`; a home that still runs then ends by itself, because
its standard input closed. Of these lines only the first is printed.

These limits hold while the process can run its timers; a disk operation that blocks the process is not bounded by
them. In isolated mode (`--home-ctl-config`), `flightdeck-host start` also keeps `host.lock` held and delays process exit
past the watchdog limit while an isolated `stop` or `kill` helper (or unsettled isolated home run) is still alive, so a
replacement host cannot launch a home into an active control helper; a permanently stuck helper can therefore hold
shutdown open until terminated externally (for example by systemd's `TimeoutStopSec`). Before an exit the command waits
at most 2 seconds in all until its output was handed to the system, which does
not say that a reader has read it. Output that nobody reads any more (a closed pipe) does not change the status. A
second `SIGTERM` or `SIGINT` during the stop changes nothing.

The other commands also print one line for a failure. The one exception is `flightdeck-host` without a command, which
prints the usage text.

For requests to `<name>.example.com`, the router answers as follows when a home is not running:

| Home state | Router answer | What a wall with a key shows | What a wall without a key shows |
|---|---|---|---|
| Starting or stopped | `503` | `Server refused` when the challenge request gets 503 (or `Server busy` when the stream request gets 503), and tries again every 10 to 30 seconds | `Server busy` (or `Waiting for approval` / `Not approved` if it was already waiting), and tries again every 10 to 30 seconds |
| Unknown or deleted | `404` | `Not paired` (or `Not paired: hold button` once it knows the time); its setup page ticks **Pair with the server again** | `Server refused` (or `Waiting for approval` / `Not approved` if it was already waiting, or `No server` when tested from the setup page) |

## For the people who use it

You can point the people you invite to this section (with `example.com` and `k7m2q9xw4d` replaced by your domain and
their home's name).

### Sign in

1. On your first sign-in, open `https://app.example.com`, click **Sign in**, and sign in with the invited e-mail
   address. The host creates your home at an address such as `https://k7m2q9xw4d.example.com` and sends your browser
   there.
2. Bookmark your home's address (`https://k7m2q9xw4d.example.com`) and click **Sign in** on that page to open your
   dashboard. On later visits, start directly at your home's address.

### Pair a wall

Your wall must run Flightdeck firmware 0.5.0 or newer; see [docs/install.md](install.md#one-home-behind-a-tls-front-end).

1. Power the wall (or hold its button for three seconds) and join its Wi-Fi network `Flightdeck-Setup` using the
   password on the panel.
2. Pick your 2.4 GHz Wi-Fi network, open **More**, and enter `https://k7m2q9xw4d.example.com` in **Server address**. If
   the wall was paired before, also tick **Pair with the server again** under **More**, then tap **Connect**.
3. The setup page closes while the wall connects over TLS, and the panel shows a six-digit number (if an update is still
   finishing its five-minute trial, the panel asks you to wait first and shows a number when the trial ends).
4. In your home's dashboard, open **Walls**, type that six-digit **Pairing number** and a **Wall name**, and click
   **Pair wall** (if that wall already has an entry in your home, click **Pair again** to confirm). Once the wall
   receives and saves its key and reconnects with a signed stream, its entry on the **Walls** page shows the **Paired**
   badge.

### Sign out

Click **Sign out** in the dashboard navigation bar (or the sign-out button in the top bar on a phone). To end sessions
on other browsers, open **Settings → Security** and click **Sign out other devices**.

### Delete your home

Open `https://app.example.com/delete`, click **Sign in to continue**, sign in with the account that owns your home, type
your home's name (`k7m2q9xw4d`), and click **Delete my home for good**. The host removes your home and your account from
its directory (retiring `k7m2q9xw4d.example.com` so nobody else gets it), tries to tell connected walls to forget their
keys, and tries to delete your home's folder on the server (retrying on later starts of the host if deleting the folder
failed). Any wall that was switched off (or did not hear the forget-key word) keeps its old key in flash and shows
`Not paired` (or `Not paired: hold button`) when powered on again: hold its button for three seconds, open its setup
page (where **Pair with the server again** is ticked under **More**), and enter a new server address to pair it again.
