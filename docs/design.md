# Flightdeck design

Flightdeck turns a FlightWall Mini (a 128 by 64 LED panel with an ESP32-S3) into a display that you own. A server in
your house decides what is on and draws the pictures. The wall shows what it receives, and can draw a few simple pages
itself. Everything you see is a plugin.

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

The last one is what we build. The wall runs thin firmware that started as
[pbarcio/flightwall-mini](https://github.com/pbarcio/flightwall-mini) 0.1.7 (MIT), which other owners already use. Our
version in `firmware/wall` adds discovery, a key for each wall, button presses, packed pictures, a better clock for
when the server is away, [cards](#cards), pages that the wall draws itself, and [stored themes](#stored-themes). The server still speaks the original protocol to a wall that asks for nothing more, so a wall
with the unchanged upstream firmware works exactly as before. See [The wall protocol](#the-wall-protocol).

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

Most pages do not move between two seconds. A page that says `still` is drawn when the second of the clock changes and when the second of the page does, so once or
twice a second, and at once when its plugin gives it a new item, and not in between. 39 of the 70 pages that ship with Flightdeck say so. For one of them the engine
then needs about a quarter of the time that drawing it 12 times a second took. A page with a theme around it still costs a
picture for every viewer that cannot keep the theme, because the theme moves.

The change from one page to the next is a fade through black. The engine draws it, 12 pictures a second, for a wall that
cannot fade itself and for the dashboard. When every wall that is connected sent `fade` and nobody watches the
dashboard, the engine sends the next page as it is, marked with the length of the fade, and each wall gets `V` directly
before that picture. A change of page then costs one picture. This holds for the plain fade only: a transition that a
plugin brings, such as a slide, is always drawn by the engine, because a wall cannot draw it. The engine chooses once
for every change of page, with the first picture of the new page; whoever joins or leaves after that does not change it.
The first picture of a connection, a picture after a card, and a picture that is the same as the one before, also under
another theme, come without `V`. One change of page gives a connection at most one `V`: a wall that already got a
picture of the new page, with or without its theme, gets none for that page any more. Every page has a number for this,
and each start of the plugins counts in a range of its own, so that a page from before a restart is never taken for one
after it.

A wall with firmware 0.6.0 says `fade`. For `V` it dims its whole panel to dark in the first half of the time, shows the
new picture in the dark, and brings the panel back in the second half. It changes only the brightness and draws nothing
differently, so a theme that the wall keeps dims with the page and stands still for the whole fade. The panel gets a
picture only in full dark or with no veil on it: a picture that arrives while the panel dims waits for the dark, and
one that arrives while the panel comes back waits until it is bright. In the dark the wall shows the newest whole
picture, and it waits up to two seconds for one that is on its way; after that it comes back with the page it had. The
fade ends at once when the link goes, a card comes, or an update, the wall's own clock, or the setup page takes the
panel: the wall first makes the panel bright. When the link went, it then shows the whole picture it has, or keeps its
page when a picture was cut short. Before an update it shows no picture that still waited, so that no page flashes in
front of the update screen. The second half of a fade counts from the moment the new picture is on the panel, so the
panel is still dark then, however long the drawing took. While it fades the wall asks the server for nothing, because a report, a press of the button, or a
request for a theme waits for the network: the wall allows each up to a second, and a connection of its own that opens
slowly can take about twice that. So that these get their turn, the wall starts no fade in the second after one; a page
that changes in that second changes at once. A `V` of another length than one byte takes back the `V`
before it.

## The wall protocol

The wall opens one plain HTTP/1.0 request, `GET /wall?id=<6 hex>&v=<version>&rssi=&heap=&starts=`, and the server
answers with an endless stream of messages. Each message is one letter, a length of two bytes (low byte first), and
that many bytes. A wall skips letters it does not know, and ends the connection at a message whose letter is a zero
byte. It also ends a connection on which no byte arrives for 15 seconds, or no whole message for a minute; the server
sends the time every five seconds. A new request from a wall replaces the stream that wall had.
A request whose sender has already closed the connection is dropped instead: on a poor network it can arrive after the
wall gave up on it and opened the stream it now uses.

| Letter | Meaning | Who gets it |
|---|---|---|
| `F` | Picture: 8 bytes that say which rows changed, then 256 bytes for each of those rows | Every wall |
| `T` | Time: seconds since 1970 and the offset of the time zone | Every wall |
| `L` | Brightness, 0 to 100 | Every wall |
| `U` | Offer of new firmware: version, SHA-256, size | Every wall without a key |
| `R` | Picture, packed: the same 8 bytes, then runs for each row (keep, literal dots, or one dot repeated) | Walls that sent `rle` |
| `C` | How to write the clock (24 hours, day before month) and whether the wall still waits for approval | Walls that sent `state` |
| `K` | A key of 32 bytes for a wall that has none | Walls that sent `hmac`, once approved at their address, or on the connection whose number was typed |
| `A` | The server's proof that it holds the wall's key. Always the first message | Walls that signed their request |
| `S` | A sealed command: 32 bytes of HMAC, then a letter and its bytes. Carries `U`, or `K` with no bytes for "forget your key" | Walls that signed their request |
| `P` | A [card](#cards): a page that the wall draws itself | Walls that sent `card` |
| `N` | The [stored theme](#stored-themes) that the wall should fetch: SHA-256 and size | Walls that sent `film` in a signed request |
| `D` | Which stored theme the next page wears | The same walls |
| `G` | A piece of a theme: the first four bytes of its SHA-256, where the piece starts (four bytes, low byte first), then up to 2048 bytes. With none of those, the server does not have that theme any more, or the start is at or past its end. When that theme comes back, a new `N` for it follows this answer, never the other way round | Walls that asked for it on [one connection](#one-connection) |
| `V` | Fade to the picture that follows: the whole length in hundredths of a second, 1 to 100 | Walls that sent `fade` |
| `M` | A tag of 16 bytes for the message before it | Walls that signed their request, after every message that follows `A` |

What the wall can do it says in `&caps=rle,state,btn,hmac,card,film,fade`. A wall that sends no `caps` and no signature gets exactly the
stream of 0.1.7, byte for byte; a request that is signed always gets `A` and the tags. The server sends `R` only when it is smaller than `F` for that picture. Until a picture
with every row has arrived on the connection, as `F` or as `R`, the wall refuses an `R` with kept dots, with some rows,
or with no rows. The same holds after a `P`, because the wall has drawn over the picture.

**Finding the server.** The server announces `_flightdeck._tcp` with its wall port over mDNS (`--no-mdns` turns that
off), and looks every 15 seconds for a network that appeared after it started. During setup the wall asks for it, so
nobody has to type an address, and the port can be any port. The wall listens only to answers from its own subnet. An
answer is not proof of who answered, so the wall holds a found address to these rules:

- The saved address changes in two ways only: you submit one on the setup page, or a server proves the wall's key.
  Setup never writes a found address over the one you typed.
- A wall without a key looks only during setup, and only asks: the setup page shows the address it found, and the
  wall saves it when you tap **Use this server**. It never looks again by itself, because it could not tell its server
  from another one. With two Flightdeck servers on one network, check the address before you confirm it.
- A wall with a key looks again by itself when its saved address stops answering for about 20 seconds, which survives
  a new address from DHCP. It saves a found address only after that server proved the key.
- At an address that it has not saved, the wall writes that address into the request it signs (`&at=<address>`). The
  server answers `401` unless that is the address the request arrived at. So a machine that only passes the wall's
  requests on to the real server cannot get its own address saved. A server behind a port forward is reached at an
  address that is not its own; there the wall does not follow it by itself, and you type the new address on the setup
  page.
- When the saved address is silent and another server answers that holds no key for this wall, the wall says "New
  server: hold button" on its clock screen. It still saves nothing by itself: you pair it again on the setup page.
- A key and new firmware are taken only from the saved server.

**The key.** Each wall gets its own random key of 32 bytes. The server keeps it in `secrets.json`, the wall in its
flash. Neither side ever logs it, and the API never returns it.

1. The wall asks `GET /challenge?id=` and gets 32 hex digits that are good once, for half a minute.
2. It adds them and a random number of its own to its request and signs the whole request with HMAC-SHA256:
   `/wall?...&n=<challenge>&wn=<its number>&sig=<hmac>`. A wrong signature gets `401`.
3. The server answers with `A`: an HMAC over both numbers. The wall shows nothing until that is right, so nobody
   else can feed it pictures. Both sides derive a key for this connection from the same two numbers.
4. After every message that follows, the server sends `M`: the first 16 bytes of an HMAC, made with the key of the
   connection, over the number of the message (four bytes, counted from 0) and the whole message. The wall acts on a
   message, and shows a picture, only when its tag is right, and ends the connection otherwise. So nobody can change,
   add, repeat, or reorder what the server sends.
5. `/alive`, `/button`, `/film`, and `/firmware.bin` carry a counter and a signature made with the key of the connection. The
   counter must grow, so a copied request is worth nothing. Offers of firmware come sealed with that key.

A wall gets its key with the message `K` when the owner has approved it at the address it connects from, and no update
that the owner asked for is waiting for it. An update goes first: the server holds the key back until the wall runs
that firmware or the owner takes the update back, and a wall that hears an offer and a key together acts on the offer. Only the word to forget its key comes before
an offer. Approving a wall again keeps the update you asked for.
So firmware that cannot use its key can be replaced: ask for the update, pair the wall again, and approve it. Each time
the server sends `K` it is a new key, and the one before is worth nothing. The key itself crosses the network unprotected
that one time (trust on first use); a key exchange that hides it would need public-key code that this firmware does
not carry. From
its first signed request on, the server trusts that wall only by its signature. A wall that then connects without one,
for example after its flash was erased, is a stranger again and shows a pairing number; approving it again makes a new
key. A wall whose server lost the key shows "Not paired": hold its button for three seconds, and choose **Pair with the
server again** on the setup page. The page ticks that box by itself only when the server said that it holds no key for
the wall, or when its server is silent and another one said so. After a refused signature or a proof that did not come, you
tick it yourself, so that a passing fault cannot cost a key that still works. The wall forgets its key only once the
server you gave it has answered. Removing a wall in the dashboard tells it to forget its key. A connection that
waits for approval has two buttons when it came under the ID of a wall you approved before: **Dismiss** only ends
that connection, so the wall's record and key stay and the real wall signs in again; **Remove wall** deletes the record
and the key. They are two requests (`POST /api/walls/<id>/dismiss` and `DELETE /api/walls/<id>`), so a connection
without a signature can neither cost a wall its key nor keep you from removing it.

A Flightdeck server from before this version does not know these keys. Started once on the same data folder, it
deletes them from `secrets.json` and drops the mark that a wall has signed. Each wall with a key then shows "Not
paired" and has to be paired again. Keep a copy of the data folder before you go back to an older server.

Firmware on trial does not ask for a key. The trial starts with an update. The new firmware stays once the wall has heard
the server for five minutes; if it does not hear the server for six minutes, or crashes, the chip starts the old
firmware again. Only when the new firmware stays does it connect again and enrol, so a
wall that rolls back to 0.1.7 never holds a key that firmware cannot use. A wall can hold a key from an earlier time
on this firmware that its server has since deleted. When its saved server answers that it holds no key for the wall,
the wall counts that as hearing the server: the firmware stays and the wall shows "Not paired", where a roll back would
leave it on 0.1.7 refusing this version. A refused signature does not count, so firmware that signs wrongly still goes
back. The wall asks the chip for the state of the
running firmware and also reads both copies of the chip's update record itself. Of those two it goes by the one the
chip's boot code would use: a copy counts only when its checksum is right and its firmware was not marked bad, and of
two such copies the one with the higher number. A copy that was never written, or holds only zeros, says nothing. The
wall is on trial when the chip's answer or that copy says the running firmware is new or waiting to be confirmed.
When the chip finds no entry for the running firmware, the record alone
decides; a fresh install over USB has one entry whose state was never set, and counts as settled. When the state cannot
be read at all, the wall takes no key and no update, asks again every ten seconds, and connects again to ask for its key
once the state is settled.

A wall that went back to the old firmware does not take the failed version again, so an update that fails cannot
repeat by itself. It forgets that when its power was off and on again, and then tries the version once more; a
restart that the wall makes itself, or a crash, does not count. This is the way out when a good update failed only
because the wall could not reach the server during its trial.

The image itself is checked against the SHA-256 in the offer, and the offer is sealed, but the image is not signed by
its builder: whoever holds the server can give the wall any firmware. Signed images are future work.

**The button.** A hold of three seconds opens setup, as before. The wall reads the button from a timer every 5 ms, so
a hold counts in full while the wall waits for a server that does not answer; setup then opens as soon as that wait
ends, at most a few seconds later. A wall with a key also reports one press and two quick
presses. When the display is off, any press turns it on. Otherwise one press skips to the next screen, which also ends
an alert, and two presses turn the display off. An automation that keeps the display dark wins over the button. With
the display switched on in the settings, a press then changes nothing and the log says so. With it switched off there,
the press switches it on, and the wall lights up when the automation ends. The server ignores presses from a wall without a key, because without
a signature anybody on the network could send them.

**What the wall reports.** Every five minutes: signal strength, free memory, the least free memory since start, the
largest free block, the Wi-Fi channel, how often it rejoined the Wi-Fi, why it last lost it, and how long it has run.

### One connection

A wall has memory for one encrypted connection, not for two. So a wall can do everything that belongs to its stream on the
connection of the stream itself. It asks with `GET /wall?... HTTP/1.1`, `Connection: Upgrade`, and
`Upgrade: flightdeck-wall`. The server answers `101 Switching Protocols` with the same two headers and then sends the
stream that it would have sent after a `200`, byte for byte. A refusal is an ordinary answer that ends the connection: `400`, `401`,
`403`, `404`, `405`, or `503`.

From then on the wall may send lines on that connection. A line is what would have been the path of a request, signed in
the same way with the same counter, and ends in a line feed:

| Line | Meaning |
|---|---|
| `/alive?id=&...&c=&sig=` | The report. No answer |
| `/button?id=&e=&c=&sig=` | A press. No answer |
| `/film?id=&f=<film>&from=<byte>&c=&sig=` | Asks for the piece of a theme that starts there. The answer is a `G`, among the other messages and with its tag. A wall asks for one piece at a time: when the network is slow and it asks again before the answer has left, it gets only the newest answer |

The server closes the connection at a line without a right signature, with a counter that did not grow, with anything
else in it, or with more than 512 bytes. A wall without a key therefore cannot send any. The challenge comes before the
stream and the firmware ends it, so both keep their own requests.

### A server behind TLS

A wall with firmware 0.5.0 also takes a server address that starts with `https://`, such as `https://k7m2q9xw4d.example.com`. You
type it on the setup page or build it in; the wall never finds one by itself. The rules for it:

- **It checks who answers.** The certificate must be for that name and must lead to one of six roots of Let's Encrypt and Google
  Trust Services, which are in the firmware. The wall speaks TLS 1.2. It does not check the dates of a certificate, because it
  has no clock that it could trust before it talks to its server.
- **It never falls back.** At such an address the wall sends nothing without TLS, and it does not look for another server
  on its own network, however long that server is away. To go back to a server at home, clear or change the address on
  the setup page.
- **It holds one encrypted connection.** Everything goes over the [one connection](#one-connection) of its stream. The
  challenge before it and a firmware download each have their own, one after the other, never two at once.
- **It has no memory for its setup page and TLS together.** So the page closes before the wall tries such an address. When
  the address does not work, the wall opens the page again, with a new code. It keeps an address that it could not check,
  and tries it again by itself every five minutes.
- **It takes its time.** Looking up the name, connecting, and the handshake have a limit each. A wall whose server is away
  tries every 10 seconds, and every 30 seconds after three misses, because each try costs the server a handshake.
- **A wall without a key sends no reports** there, because a line on that connection must be signed.
- **It costs every wall 6 KB,** also one with its server at home: 4 KB for a larger stack, which a handshake needs, and 2 KB
  for the piece of a theme that is on its way. Both are fixed when the firmware is built, before the wall knows its address.

Measured on one HD-WF2 with the certificates of test sites on the internet: connecting took between 0.6 and 2.4 seconds.
About 88 KB are free without a connection, about 45 KB while it streams, and for a moment during a handshake 15 KB.

The server does not end TLS itself; a front end in front of the wall port does, and passes the bytes on unchanged. It must not
add headers or answer by itself, so a web proxy does not work, and the name must be on the server's list of
[allowed hosts](install.md#a-wall-that-reaches-its-server-over-tls). All walls
then arrive from the address of that front end. A wall that signs is as safe as at home, while approving a wall by its
address says nothing there: anybody who can reach the front end arrives from the same address. Open such a front end to
the internet only with `--pair-by-number`.

### One home behind a TLS front end

Start Flightdeck in its container with `FLIGHTDECK_PAIR_BY_NUMBER=1` and `FLIGHTDECK_ALLOW_HOSTS=k7m2q9xw4d.example.com`.
In a container use these two variables, not the flags: the health check of the image reads them, and it cannot see the
flags of the server. Outside Docker, `--pair-by-number` and `--allow-host k7m2q9xw4d.example.com` do the same. Without a
name the server does not start. Put a front end that ends TLS and passes the bytes on unchanged (TCP, not an HTTP proxy) in front of
the wall port: it ends TLS for that name, reaches the wall port from a private address, passes each wall connection
without buffering, chunking, or changing `Host`, passes the `101` of `Upgrade: flightdeck-wall`, and adds no proxy or
CORS header. The wall server refuses those headers, and in this mode the wall server answers only to the names you
configured; an address is not a name.

With `--pair-by-number`, nothing is trusted by address. An unsigned connection gets only the time, a dim light, its
clock style with the word that it waits to be paired, and one waiting page; it never gets a page of the show, a card, a theme, or firmware, and its reports and button presses are
dropped. Up to eight unsigned connections wait side by side without replacing one another (the ninth gets `503` and the
wall retries by itself). Each connection that can take a key gets its own 6-digit number (at most 600 in ten minutes; a
wall on trial firmware waits until its trial settles and then reconnects for a number). You type the number from the
panel, and `K` goes down that connection and closes it. The wall saves the key, reconnects within seconds, and counts as
paired only once it has signed. Pairing a wall that already has a record asks you to confirm first, closes any
connection on the old key, takes back any pending update offer there, and offers a requested update only after the wall
signs with the new key.

These rules deliver the key only to the connection whose number was typed, and hold a used or ended number back for ten
minutes while the server runs. They cannot prove that you typed your own panel's number: a mistyped digit meets at most
eight live numbers in a million (or at most 600 in a million right after a server restart, when a panel can still show
its previous number for a moment). If that happens, your wall stays on its waiting page and the entry does not pair your
wall; remove the entry and type again. Without `--pair-by-number`, a server at home behaves exactly as before. See
[the proposal for a hosted Flightdeck](hosted.md#part-1-pairing-a-wall-over-the-internet) and
[docs/install.md](install.md#one-home-behind-a-tls-front-end).

## Cards

A **card** is a page that the wall draws itself. The server sends the values once, in under 80 bytes, instead of up to 12
pictures a second. Two pages have one: the digital clock and the weather now. All other pages stream as before.

- **The server still decides** what plays, when, and in which colours. The wall knows no playlist.
- **Who gets one.** A wall says `card` in its `caps` when it connects. Other walls, and the dashboard, get pictures of the same page.
  The server draws nothing while every viewer can use the card.
- **Themes give a card their colours,** so a seasonal theme does not make it stream. A wall that
  [keeps the theme](#stored-themes) draws it around the card as well. On other walls a card has no background or
  decoration. Streamed pages, the dashboard, and walls that do not know cards still get the whole theme.
- **When a page streams anyway:** the card holds text the wall's fonts do not have, and the log says so once.
- **Changes are hard cuts.** A wall shows a card as soon as it arrives, also when the server fades into the same page for
  others. The first picture after a card is always a whole one, so nothing of the card stays behind. When somebody else
  needs pictures at that moment, that first picture may be part of the usual fade.
- **The wall's own seconds** follow the time that the server sends, but a late message says an older time, and the clock
  must not run backwards for that. The wall stays up to one second ahead for good. It believes a time that is up to a
  minute older only after 30 seconds on one connection in which no message said otherwise, and an even older one at
  once.
- **Every card expires.** The clock lasts until just after midnight, because it carries the date, or until the clocks
  change. The weather lasts as long as its forecast is fresh, and no longer than the day of its high and low. Until then
  a wall that lost the server keeps the card up. After that it shows its own clock, and the card never comes back.
- **The server replaces a card in the second that it runs out**, not before, because a picture would not tell the wall
  when to take it down. A wall with a connection therefore gives the next page two seconds before it shows its own clock.
  When a picture is still on its way after that, the wall gives it up and connects again. The server ends the turn of such
  a page as soon as its plugin has nothing to show on it any more, also when somebody asked for the page.
- **A card that arrives too late is never drawn.** The wall throws it away at once, so it does not come back when the
  wall's clock is set back later. But it says that the page on the panel is old, so the next page has two full seconds from
  the moment that the first such card came, and then the wall shows its own clock. When the page on the panel is a card
  that ends sooner, its own two seconds count. A wall that already shows its own clock keeps it and waits for the next
  page as long as that takes. The server does not send a card that ran out to a wall that connects.
- **The wall looks at its panel after every page and every time that arrives**, and once before it reads, so that it
  does the same however the network cuts or joins the messages.
- **A wall starts nothing that could outlast its card.** One try to connect can keep the wall busy for up to 13 seconds,
  or 42 at an `https://` address, and a search for another server for up to 52. When the card ends sooner than that, the
  wall first takes it down and then tries. A wall that lost the server right before the end of a card can therefore come
  back that much later.
  A report, a button press, or a request for a theme that comes up in the last second of a card or during the hand-over
  goes out once the next page is there, also when what ended is a card that came too late. When nothing but pages of one
  second came for five seconds, it goes out anyway, and waits half as long for its answer. On an encrypted connection
  there is no answer to wait for, so the same time limits the sending: a wall gives up a connection that takes none of
  its bytes for that long. An update takes the page down before its download starts.
- **A new wall waits for the first page that was drawn for it.** The engine says from which moment on it draws for walls
  that know cards. Until then such a wall gets no picture, because the same page may follow as a card.
- **A card gives way to news.** When the server refuses the wall, says that it is busy, or no longer holds its key, or
  when another server answers in its place, the wall takes the card down after 12 seconds and says so. A wall that lost
  the Wi-Fi goes to its setup screen after two minutes, card or not, because that is where you give it a new password.
- **A card that fails** does not cost the page its turn. The page streams for ten minutes, and the log says why.
- `--stream-only` turns cards off for every wall. `node scripts/hybrid.ts` compares both ways on one playlist.

The wall-drawn pages are plainer: other fonts, no shaded digits, still weather icons, no moon phase, and nothing that a
theme puts on letters, such as settled snow.

## Stored themes

A theme moves all the time, so a page that stands still would cost pictures only because of the snow behind it. A wall
with a key can keep the theme instead. The server draws it once as a **film**: a loop of 30 seconds at 12 pictures a
second, 25 to 352 KB for the themes that ship with Flightdeck. The wall keeps the film in flash and lays it behind and
around every page. The server then sends a page only when the page itself changes.

- **Who gets one.** Walls that sent `film` in a signed request. A wall says so only when it has a key, its firmware is
  not on trial, and it found the place for films in its flash. Everybody else gets finished pictures, as before.
- **How it gets there.** The server names the film with `N`. The wall fetches it with a signed `GET /film?id=&f=<film>`,
  next to its stream, so pages keep coming. It checks the SHA-256 and every offset before it uses a byte, and reports
  with `/alive` which films it holds. Until then it gets finished pictures. On [one connection](#one-connection) it
  fetches the film in pieces.
- **When it changes.** The server makes the film again when the theme, its settings, its strength, or the place changes,
  and every hour, for themes that follow the time of day. A film that comes out the same keeps its id and is not sent
  again. While the wall does not have the new one, it gets pictures. The server gives up the old film before it draws
  the first page in a new theme, so a page never comes in the colours of one theme and with the snow of another. A wall
  that connects in between waits for that page. After a full hour, pages keep what the theme put on them until the new
  film is ready.
- **The wall keeps two films** and makes room by dropping the one that it did not wear last. It remembers which one that
  was when its power is off, and writes that down only when it changes, before it wears the film. When it cannot write
  that down, it wears no film until its next start, and gets pictures. While it makes room, the server takes it for a
  wall without films, and streams until the wall says what it has. A film counts only once its label is written, which
  is the last step, so a power cut leaves the old film or none, never half of one.
- **Flash wears out,** so a wall writes at most three films after a start, then one for each hour, and saves up at most
  four. The count starts again with the wall. When it runs out, pages stream.
- **Same picture.** Without a page, the dots are exactly those that the server would draw, on a dim display as well.
  Around a page, 199 of 200 are, within one step of colour. The rest are dots of the page that are lit to a tenth or
  less: the wall leaves them out. That is a few dots at the edge of a letter, or a whole page for one or two pictures in
  the middle of a fade. Pictures instead would make the snow jump twice at every change of page. What a theme puts on
  letters or right beside them, such as settled snow, comes with the page.
- **While a picture is on its way, the page and its theme stand still.** The wall unpacks a picture over the page in its
  memory, so once it starts, it draws nothing until the picture is whole. On a fast link that is too short to see. On a
  slow one it can also happen in the two seconds that a page may stay past its end. A copy of the old page would keep
  the snow moving, but it needs 16 KB of memory that a wall should keep free for its connections.
- **The loop starts over every 30 seconds,** and its last second is not the picture that the server would draw. In that
  second every dot changes once, from the picture of that moment to the one of 30 seconds earlier. So the snow goes on
  without a jump where the loop starts again.
- **Some themes cannot be stored:** one that follows the minutes or seconds of the clock, that would look different
  around the letters of a page, or whose film is over 764 KB. The server compares 60 times of day from one hour, each
  with another minute and second, bright and dim. It also works out what the wall would draw around 26 test pages,
  bright and dim too, at 13 moments of the loop, and compares that with its own pictures. No dot may be off by more than
  one step of red or blue, or two of green. One page has large letters. The others have single dots that together put a
  letter at each of the 24 places around every place on the panel. Light that moves behind a page of faint letters may
  change at most 40 dots to a degree that can be seen. A theme is code, so one that is different only at other moments
  or around other shapes can still get through. The log names the theme, and the server streams it. A theme rests for
  ten minutes, on every wall, when it fails in three pictures in a row. A picture counts once, no matter how many ways
  it is drawn for different walls, and one without a failure starts the count again.
- **While the server is away,** the theme keeps moving for as long as the page stays up. The wall's own clock and its
  setup screens have no theme.
- The **Walls** page says whether the theme is kept on the wall, and the longest time that one picture took to draw since
  the last report.

## Data

Everything lives in one data folder, `~/.flightdeck` unless `FLIGHTDECK_DATA` says otherwise. It is never in the
repository.

| File | Holds |
|---|---|
| `settings.json` | Place, playlist, automations, and plugin settings. Safe to read and edit |
| `secrets.json` | Tokens and private links, which settings refer to by a random id, and the key of each wall under `@walls`. Mode 0600 |
| `access.json` | The password hash, hashed tokens, and approved walls with their optional location pins (never their keys). Mode 0600 |
| `flightdeck.db` | SQLite: saved plugin data and a cache of web answers |
| `lock.db` | SQLite: keeps a second server off the folder and holds the number of the last start, by which the dashboard tells a newer list of walls from an older one. The server must be able to write it; `lock.db-journal` is next to it while a server runs |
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
- The wall endpoints answer only to private addresses, never to a request with the headers that a proxy or a tunnel
  adds, and a wall that you have not approved sees only its pairing number. A front end that passes bytes on without
  a word cannot be noticed, see [One connection](#one-connection).
- A wall with our firmware signs its requests with its own key, and shows pictures only from a server that proved the
  same key. See [The wall protocol](#the-wall-protocol). At home the pictures themselves travel as plain HTTP: someone
  who can read the traffic of your network can see them, but cannot pose as the wall or as the server, and cannot
  change what the server sends. [Behind TLS](#a-server-behind-tls) nobody on the way can read them.
- A wall with the unchanged upstream firmware sends only an id. It is trusted by its address, so someone on your own
  network who copies the id and the address of such a wall could still watch its pictures. The **Walls** page shows
  which walls are signed.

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
| C. In the cloud, for one home | Yes, with `--pair-by-number` ([One home behind a TLS front end](#one-home-behind-a-tls-front-end)) | Things on your home network, such as Sonos and TVs, are out of reach. Presence and calendars leave the house |
| D. A service for many homes | No | Needs accounts, isolation for plugins from strangers, pairing over the internet, and support |

Use A, and add B when you want hooks from outside. The design keeps C open: one process, one data folder, all settings
through the environment, and no assumption that the wall is local except in the wall hub. D would be a product, and the
largest change is that plugins could no longer share one process.

## How we know it works

One command, `pnpm verify`, runs everything that CI runs (its last step needs Java):

- lint (which also rejects comments), typecheck, and unit tests;
- a contract test over every plugin: valid manifest, config that parses from nothing, a settings form, and every sample
  drawn at several moments without errors, inside a time budget, and the same way twice;
- protocol tests that feed our stream to the wall firmware's own C++ code, built with address and undefined-behaviour
  checks: the parser of the current firmware and a frozen copy of the 0.1.7 parser both show the same pictures; packed
  pictures, damaged streams, signatures, mDNS packets, the button, and the clock are checked against the server's code;
- a test that walks one wall from 0.1.7 through an update, its trial, its key, a signed update, and a roll back;
- a bench test that builds the wall's own main loop, network, update, and storage code against a stand-in for the chip
  and runs every start of the wall as a process against the real wall server: pairing, the key, signed reports, an
  update with its trial and its roll back, finding the server, a hold of the button while no server answers, a stream
  that stalls, a card with and without its server, a theme that is fetched, replaced, cut off, or damaged, and the
  watchdog, on a clock that the test moves. All of it runs twice, on the home network and behind a stand-in for TLS that
  fails the test at a second connection, at a connection without TLS, and at one next to the setup page;
- a test that plays scripted streams to the same main loop in one process, with and without a key: cards and pictures
  that alternate, themes that change with their pages, a link that breaks in the middle of a message, and weeks without a
  server;
- a test that puts every kind of page on that wall, then sends every kind of next card and picture early, on time, late,
  or never, and compares what is on the panel with the rule for the change between two pages;
- a test that draws every theme that ships with Flightdeck with the wall's code and compares it with the server's
  pictures, around the example pages of all plugins, on a bright and on a dim display, and through fades, and that breaks
  its loads into the flash at every step;
- a test that connects walls of four kinds and a dashboard to the engine, lets themes, pages, reports, restarts, and
  messages come in random order, and then checks what everybody sees;
- a test that runs the real engine, the real wall server's hub, and the wall's main loop together, one tenth of a second
  at a time, while links break, servers fall silent, messages come late, other walls and viewers come and go, and people
  ask for pages. No wall may show a card past its end or a picture of a page that it draws itself, and a wall with a
  connection must show the current page;
- a test that runs the script of the wall's setup page against a stand-in page, network, and clock;
- a browser test of the dashboard against a real server;
- a model check (`formal/`, TLA+) of the rules for pairing a wall by a typed number, as [the proposal for a hosted
  Flightdeck](hosted.md) states them: every order of connections, typed numbers, failed writes, and stops of the server
  within small bounds, plus a bench test that runs the wall's unchanged main loop through them behind the stand-in for
  TLS while an intruder connects, drops, and fills the waiting places.

What tests here cannot prove: how colours look on the real panel, flashing on your exact board, and anything that only
the chip does, such as Wi-Fi and flash storage. The bench copies what the chip's documentation says about its boot
loader, storage, and watchdog; it does not show that the chip does the same. `pnpm verify` does not build the firmware
for the ESP32-S3; `./firmware/flash.sh --build-only` does, and needs PlatformIO. CI builds it in a separate `firmware`
job and checks the size and first byte of the image.
