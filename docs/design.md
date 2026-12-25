# Flightdeck design

Flightdeck turns a FlightWall Mini (a 128 by 64 LED panel with an ESP32-S3) into a display that you own. A server in
your house draws every picture. The wall only shows what it receives. Everything you see is a plugin.

## What it must do

- Show flights, games, calendar events, who is home, weather, music, holidays, and anything a plugin can draw.
- Let you change what shows, when, and how it looks from a phone, without editing code.
- Let someone write a new screen in one small TypeScript file, with no new firmware.
- Keep home data at home. Location, calendars, and presence never go to a service that does not need them.
- Always be reversible. The stock firmware is backed up first and can be put back.

It does not try to be a general home automation system, a multi-tenant service, or firmware for every LED panel.

## Ways to build it

| Approach | Good | Bad |
|---|---|---|
| Change the settings of the stock cloud service | No flashing | Only shows what the maker offers. No games, calendars, people, or themes. Can break at any time |
| New firmware that draws everything on the wall | No server needed | About 35 KB of free memory. Each new screen means new firmware. Secrets live on the wall |
| Fork an existing server mod | Fast start | The best one is a single Python program with fixed screens, not a plugin host |
| **A server draws, a thin wall shows** | New screens need no firmware. Plugins, live preview, and tests are easy | Needs a computer that stays on, and one flash of the wall |

The last one is what we build. The wall runs the thin firmware from
[pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) (MIT), which other owners already use. We keep its
network protocol exactly, so we do not need firmware of our own.

## Parts

```mermaid
flowchart LR
  subgraph server[Flightdeck server]
    plugins[Plugins] -->|screens, signals, themes, alerts| engine[Show engine]
    engine -->|128x64 frames| hub[Wall hub]
    engine <--> api[API and dashboard]
  end
  feeds[Public feeds, calendars, home devices] --> plugins
  phones[Phones and shortcuts] -->|hooks| api
  hub -->|rows that changed| wall[FlightWall]
```

| Package | Job |
|---|---|
| `packages/canvas` | Draws on a small RGBA canvas: fonts, icons, shapes, motion. No Node APIs, so it also runs in a browser |
| `packages/sdk` | What a plugin author imports: `definePlugin`, config fields, formatting, and all of `canvas` |
| `packages/engine` | Runs plugins, decides what is on, blends themes, and evaluates automations. No HTTP |
| `packages/server` | The wall protocol, the API, sign-in, and the command line |
| `packages/dashboard` | The web app for phones and computers |
| `plugins/` | One folder for each plugin that ships with Flightdeck |
| `firmware/` | The wall firmware and safe scripts to back up, flash, and restore |

One Node process runs everything. Node 26 runs TypeScript directly, so there is no build step for the server or for
plugins.

## Plugins

A plugin is a folder with an `index.ts` that exports `definePlugin({...})`. Plugins that ship with Flightdeck and
plugins that you add load through the same code. Yours go in `<data>/plugins/<id>/`.

`setup(wall)` registers what the plugin offers. It must return at once and do no I/O. The engine calls it again each time
the config changes, and once more, with jobs switched off, to list what a plugin offers before you turn it on.

| Call | Gives the wall |
|---|---|
| `wall.screen` | Something to show. `items()` says what there is right now, `render()` draws one item, `samples` feed previews and tests |
| `wall.job` | Work on a timer. One run at a time, with a time limit and a growing pause after errors |
| `wall.signal` | A fact other parts can react to, such as "someone is home" |
| `wall.action` | Something the wall can do. The dashboard, automations, and web hooks can all run it |
| `wall.theme` | Colours, a background, and dates when it applies |
| `wall.transition` | A way to move from one screen to the next |
| `wall.options` | A searchable list for the settings form, such as teams |
| `screen.alert` | News that interrupts the rotation |

Rules that keep plugins simple and safe to change:

- Every config field has a default, so a plugin always starts. `wall.needs('Pick a team')` says what is missing.
- `render()` depends only on its arguments. The same input gives the same picture, so tests can check every screen.
- Data from outside goes through a Zod schema. `wall.fetch.json` requires one.
- `network` lists the hosts a plugin may reach through `wall.fetch`, including after redirects. The dashboard shows the
  list. This catches mistakes and informs you. **It is not a sandbox:** a plugin is code that runs with the rights of
  the server, so add only plugins you trust. The dashboard cannot install plugins.

## The show

- The **playlist** is an ordered list of screens. Each entry has its turn, shows a few of its items (the ones that waited
  longest first), and then the next entry follows. An entry can have conditions, such as "only on weekday mornings" or
  "only when someone is home".
- An **alert** interrupts. Afterwards the interrupted screen comes back for the time it had left. An alert that waited
  too long is dropped. An urgent alert, such as a tornado warning, also lights up a wall that is off.
- A **theme** sits behind the content. The engine dims it, clears a dark edge around letters, and never lets a theme
  cover content, so no theme can make a screen unreadable. `auto` picks the theme with the shortest date range that
  includes today.
- An **automation** is "while these conditions hold, do this": change brightness, turn the wall off, pick a theme, or run
  an action. Later automations win over earlier ones.
- A screen that throws is skipped, and it rests for a while when it keeps failing. One bad plugin does not stop the show.

The engine draws up to 12 pictures a second, the rate the firmware was tested with, and sends only the rows that
changed. When a wall is slow it gets the newest picture next, not every picture late.

## Data

Everything lives in one data folder, `~/.flightdeck` unless `FLIGHTDECK_DATA` says otherwise. It is never in the
repository.

| File | Holds |
|---|---|
| `settings.json` | Place, playlist, automations, and plugin settings. Safe to read and edit |
| `secrets.json` | Tokens and private links. Mode 0600. Settings refer to them by a random id |
| `access.json` | The password hash, hashed tokens, and approved walls. Mode 0600 |
| `flightdeck.db` | SQLite: saved plugin data and a cache of web answers |
| `media/`, `plugins/`, `firmware/` | Your pictures, your plugins, and wall firmware to offer |

Files are written to a temporary name and then renamed. When a settings file cannot be read, the server stops and says
why. It never replaces your settings with defaults.

The API never returns a secret. It returns the random id, and a form that sends the same id back keeps the value.

## Access

The dashboard can show where people are, so it is locked by default.

- The first start prints a one-time code in the terminal. You need it to set the password.
- Passwords are hashed with scrypt. A session is a random value in an `HttpOnly`, `SameSite=Strict` cookie. The server
  stores only its hash. Wrong passwords slow down further tries.
- A **token** is for phones and scripts. Its scope is one hook, all hooks, control, or read. The server stores only its
  hash.
- A request that changes something must come from the same origin or carry a token. The `Host` header must be an IP
  address, a local name, a Tailscale name, or a name you allowed, which stops DNS rebinding.
- The wall cannot sign in: its firmware sends only an id over plain HTTP. So the wall endpoints answer only to private
  addresses, never to a request that came through a proxy or a tunnel, and a wall that you have not approved sees only
  its pairing number. Someone on your own network who copies the id of an approved wall could still watch its
  pictures. That is the limit of this firmware.

## Privacy

- Weather and similar feeds get your position rounded to about 1 km. The flight feed is asked about the area around the
  nearest airport, not around your house.
- Presence keeps "home" or "away" and the time of the change. A phone's coordinates are used once to work that out and
  are not stored.
- Requests use the name `Flightdeck` and nothing about you.

## Should there be a hosted version?

| Option | Works now | Trade-off |
|---|---|---|
| **A. On a computer at home (recommended)** | Yes | Fast, private, free, and reaches Sonos, TVs, and phones on the network |
| **B. A, plus Tailscale** | Yes | Adds the dashboard and phone hooks away from home, with nothing public |
| C. In the cloud, with a relay at home | The server runs in a container today. The relay is future work | The wall speaks plain HTTP, so something at home must pass the pictures on. Presence and calendars leave the house |
| D. A service for many homes | No | Needs accounts, isolation for plugins from strangers, TLS on the wall, and support |

Use A, and add B when you want hooks from outside. The design keeps C open: one process, one data folder, all settings
through the environment, and no assumption that the wall is local except in the wall hub. D would be a product, and the
largest change is that plugins could no longer share one process.

## How we know it works

One command, `pnpm verify`, runs everything that CI runs:

- lint (which also rejects comments), typecheck, and unit tests;
- a contract test over every plugin: valid manifest, config that parses from nothing, a settings form, and every sample
  drawn at several moments without errors, inside a time budget, and the same way twice;
- a protocol test that feeds our stream to the wall firmware's own C++ parser and compares the picture it ends up with;
- a browser test of the dashboard against a real server.

What tests here cannot prove: how colours look on the real panel, and flashing on your exact board.
