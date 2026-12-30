# Hosted Flightdeck: pairing and accounts

**Status: parts 1 and 2 are built; part 3 is not started.** Parts 1 and 2 follow this document, with the differences
listed in [What differs from the first design](#what-differs-from-the-first-design). Part 1 pairs a wall over the
internet. Part 2 adds accounts, sign-in, and the host. The machines, names, certificates, and per-home users of the
host itself (part 3) come later, and this document only says what it assumes about them.

`example.com` stands for a domain that is not chosen yet.

## Why

Today a Flightdeck server runs in one home and serves the walls of that home. A hosted Flightdeck is a service that
people point their walls at without running a server. [The design](design.md#should-there-be-a-hosted-version) names
what is missing: pairing over the internet, accounts, and a way to keep the homes apart.

The transport is done. A wall with firmware 0.5.0 reaches a server over TLS, checks its certificate, and does everything
on one connection.

## What is unsafe today

At home, a new wall has no key. The server knows it by its id and the address it connects from. You approve it in the
dashboard, and the server sends the key (`K`) to the connection that has that id at that address.

Behind a front end that ends TLS, every wall arrives from the address of the front end. Then this goes wrong:

- **The id is not a secret.** It is three bytes of the wall's network address. Anybody who can reach the front end can
  connect under any id.
- **A newer connection replaces an older one with the same id,** and the pairing number belongs to the id, not to the
  connection. So an intruder who connects under the id of the wall that you are pairing sees the same number, and the
  key goes to whoever holds the connection when you approve.
- **An approved wall without a key is trusted by its address.** Until the wall signs for the first time, anybody behind
  the same front end gets its pages, and gets a new key on asking.
- **Reports and firmware downloads of a wall without a key** are also matched by address.

Somebody who gets the key of your wall sees your pages (calendar, who is home), and your real wall is locked out.

## Decided already

- The host is Google Cloud.
- The server stays as it is: one process that holds the connections of its walls. A wall must come back by itself when
  that process moves or restarts.
- A load balancer stands in front of the connections.
- Accounts and sign-in go to an outside service if possible.
- A server at home keeps the pairing that it has today, unchanged.

## What this assumes about the host

These are assumptions, not decisions. Part 3 can change them, and the design says where that would matter.

1. **One server process for each home.** A _home_ is what one Flightdeck server serves today: one data folder, one
   playlist, its walls. The process, the data folder, and the engine stay as they are. A new process in front, the
   _host_, starts the homes and passes connections on to them.
2. **Each home has its own name,** such as `k7m2q9xw4d.example.com`, for its walls and for its dashboard. The load
   balancer ends TLS with a certificate for `*.example.com`. It passes the bytes of each connection on unchanged, as one
   connection of its own, and adds at most one line in front that says where the connection came from. The host reads
   the name from the first lines of the request, which travelled inside TLS, and picks the home by it.
3. **One machine to start with.** Nothing a wall or a browser needs to come back lives only in memory, so a home can
   stop on one machine and start on another when its data folder moves with it. More than one machine needs a shared
   list of homes; that is not in this design.
4. **Each home runs as its own user of the machine before the service takes a second customer.** See
   [How the homes are kept apart](#how-the-homes-are-kept-apart).

## Part 1: pairing a wall over the internet

### The question

Two things must be proved, each in one direction:

- **Which home does this wall belong to?** The wall cannot type, and it has no camera. But it has a setup page on its
  own Wi-Fi, which only a person next to the wall can open, because the password for that Wi-Fi is on the panel.
- **Which connection is the wall in my hand?** The server cannot see the wall. But it can show a number on a panel that
  only the owner can see, because TLS protects what the server sends.

### Ways to do it

| Way | How | Good | Bad |
|---|---|---|---|
| **A. The address names the home, and you type the wall's number (proposed)** | You type the address of your home on the wall's setup page. The wall connects and shows a number. You type that number in your dashboard. The key goes down the connection that showed it | No new firmware. Every wall with 0.5.0 or newer can do it. Both directions are proved | You paste a long address on the setup page |
| B. A code from the dashboard, typed on the wall | The dashboard gives a one-time code. You type it on the wall's setup page next to a short, fixed address. The wall sends the code, and the server looks up the home | A short address. One step fewer | New firmware (a field on the setup page, a new part of the request), with a new version and a trial on a real wall. The firmware would need the name of the service, which does not exist yet. A code that leaks pairs a stranger's device into your home, so it still needs the number on the panel as a second check |
| C. Keep the list with **Approve** | As today, but each waiting connection has its own number | Least work | You compare instead of type. A tap on the wrong row gives an intruder your pages |

**A** is proposed. It closes every hole in the list above with changes on the server only. **B** can follow later as a
comfort, on top of the same rules, once the service has a name.

### How it works

```mermaid
sequenceDiagram
  participant O as Owner
  participant W as Wall
  participant H as Home server
  O->>H: Signed in: Add a wall. Copies the address of the home
  O->>W: Setup page on the wall's own Wi-Fi: Wi-Fi and address
  W->>H: TLS, GET /wall without a signature
  H-->>W: A page with the number 483 291, for this connection only
  O->>H: Types 483 291 and a name
  Note over H: Saves the key, then the wall's record
  H-->>W: K, on the same connection
  W->>H: New connection, signed with the key
  H-->>W: A, then pages
```

The server gets a switch, `--pair-by-number`. A hosted home always runs with it. Somebody who runs one home in a
container behind a TLS front end can use it too. Without the switch, nothing changes.

With the switch on, these rules hold:

1. **No trust by address.** A connection with a wrong signature gets `401` at once. An unsigned connection gets only
   the time (`T`), a fixed brightness of 40 (`L`), its clock style with the waiting mark (`C`, when it asks for
   `state`), and one page (`F` or `R`) that the server draws for waiting walls. It never gets a page of the show, a
   card, a theme, an offer of firmware, or firmware. Its reports and button presses are refused or dropped.
2. **A number belongs to one connection.** The server draws six random digits for each waiting connection that can take
   a key (if 32 random draws all meet numbers that are shown or held back, it counts up from the last draw until it
   finds a free one). A number names nothing once its connection ended or once it was used, and the server gives it to
   no other connection for ten minutes after that.
3. **A waiting connection is never replaced.** Two connections under one id wait side by side, each with its own number.
   At most eight wait at once, and the ninth gets `503`. A connection that waited for 15 minutes is closed; the wall
   comes back by itself and gets a new number.
4. **Numbers are rationed.** A home gives out at most 600 numbers in ten minutes. A connection that arrives after that
   gets the waiting page without a number, and the server gives it one, oldest first, as soon as the ration allows. It
   needs no touch of the wall.
5. **Only a typed number pairs.** The dashboard has no list of waiting walls and no **Approve**. It says how many walls
   wait, and takes a number and a name. A wrong number counts against the same brake as a wrong password.
6. **The key goes down that connection and no other.** The server handles one typed number at a time. It saves the new
   key as _waiting_, makes the wall's record when there is none, retires the number and queues `K` in that same
   synchronous call once those writes and their folder sync succeeded, and closes that connection once `K` has left, so
   that the wall connects again by itself, within seconds, whether it could keep the key or not.
   The key and its state are one entry in one file, written in one step. When that write fails before reaching the
   file, the saved key and its state have not changed; a write of the key or record that reached the file without a folder sync keeps what
   landed and still ends the pairing without `K`. When the record of a new wall fails to write, the server reads
   `access.json` and takes the waiting key out again only when `access.json` can be read and holds no record of that
   wall; there was no older key to lose. When a write fails, the server says so, sends nothing, and the number stays
   good. A server that stops between the two writes leaves a waiting key without a record, which opens nothing and goes
   with the next pairing.
7. **Paired means that the wall signed.** After `K` the dashboard says "waiting for the wall". When a connection signed
   with the waiting key arrives, the server marks the key as _in use_, and only then does the dashboard say "paired".
   That state is in the file, so a restart does not turn "waiting" into "paired". A wall that got `K` and could not
   keep it (the connection broke, or its flash refused the write) still has no key: it waits again under a new number,
   and you type that one. A key that still waits after two minutes—or at once after a server restart, because the time
   `K` was sent lives only in memory—shows as "did not finish" with what to do.
8. **From `K` on, the wall is known by its signature only.** Nothing waits for "the first signed request".
9. **A wall that cannot take a key gets no number.** A wall without a key says `hmac` only when its firmware is settled.
   One that does not say it gets a page that asks you to wait, and connects again by itself when its trial is over. The
   unchanged upstream firmware cannot use TLS and never arrives here.
10. **Pairing again is the same step, and you confirm it.** When the id of the waiting connection already has a record
    (its flash was erased, or the server lost the key), the dashboard names that wall and asks whether to pair it again.
    Then the server closes the connection that was signed with the old key and takes back an offer of firmware that it
    made there. After that it puts the new, waiting key in the place of the old one, in the one step of rule 6, and
    sends `K`. The record is not written, so the name, the place, and the version you asked for stay, and no failure can
    leave a record with half a change. The old key is worth nothing from that step on. The server offers the version
    again after the wall signed with the new key.
11. **The wall server accepts only its own name** in the `Host` line (`--allow-host`), not every private address or
    local name as at home; with `--hosted`, the dashboard accepts only the home's own name too.

**What these rules promise, and what they do not.** The key reaches exactly the connection whose number was typed, and
nobody else. They cannot promise that you typed the number of your own panel. A number that is one digit off meets one
of at most eight other live numbers in a million. Then a stranger's connection holds a key, your own wall still shows
its number, and the dashboard waits for a wall that you can see is not paired: you remove the entry and type again.
Until you do, that stranger gets your pages. A second step would close this (the wall shows "Paired", and no page of the
show goes out before you confirm it in the dashboard). It is left out, because it costs a tap at every pairing against a
chance this small; it can be added later without new firmware.

The server forgets its used and ended numbers when it restarts. A number that you read before a restart could then name
another connection, with a chance of at most 600 in a million. The panel can still show the old number for a moment
after a restart, because a wall keeps its last picture until it has connected again.

The rule "no `K` while an update that the server offered is waiting" still holds. With the switch on, the server offers
nothing on a connection without a signature, and rule 10 takes an older offer back before the new key goes out. So a
wall is paired first, and updated after it signed. Firmware that signs wrongly never passes its trial, because a refused
signature does not count as hearing the server.

### What an intruder can do

| Who | Tries | Result |
|---|---|---|
| Anybody on the internet who does not know the name of the home | To reach the home | Cannot. The name is ten random characters. It is not a secret that the design leans on, because it shows in the wall's name lookups |
| Somebody who knows the name | Connects under the id of your wall while you pair it | Gets a number of their own that nobody types. Your wall keeps its connection and its number |
| The same | Connects and hopes that you type their number | You type what your panel shows. A typing mistake meets one of at most eight live numbers in a million; see above for what happens then |
| The same | Makes your wall's connection drop, then tries to be given its number | Nobody gets that number for ten minutes. They get another one |
| The same | Fills all eight places, or uses up the ration of numbers | Your wall gets `503`, or waits without a number, and tries again every 10 to 30 seconds. Pairing is held up for as long as they keep it up. No key and no page leaks. A limit for each address at the load balancer belongs to part 3 |
| The same | Connects under the id of a wall that has a key | Waits with a number. The wall with the key is not disturbed |
| Somebody on the wall's network path | Reads or changes the traffic | Cannot: TLS, and the wall checks the name. They can cut the connection |
| Another customer of the service | Reaches your wall | Their home has another name. Your wall goes only to the address on its own setup page |
| Somebody with the wall in their hands | Pairs it with their own home | Can, as with every device that has a reset button. Your home then only sees the wall go away. They never get your key or your pages |

### Moving a wall

- **To another home, or back to a server at home:** hold the button, change the address on the setup page, and tick
  **Pair with the server again**. The wall forgets its key once the new server has answered. This exists today.
- **Out of a home:** **Remove wall** in the dashboard tells the wall to forget its key. This exists today.
- **A wall that was sold or given away:** the new owner sets its address. The old home keeps a record without a wall
  until somebody removes it.

### What changes, and what does not

- **Changes:** the wall hub (waiting connections, numbers, the steps of a pairing), the entry of a wall's key (_waiting_ or _in use_), the
  wall server (reports and firmware by signature only, the `Host` check), the API routes for walls, the **Walls** page,
  the documents. The controls for a wall that is paired (name, place, update, remove) stay.
- **Does not change:** the firmware, the messages on the wire, the order in which a wall acts on what it hears, the
  5-minute trial, and everything a server does without the switch.

## Part 2: accounts and sign-in

### The sign-in service

The server needs one thing from outside: proof of who is at the browser. It keeps its own session after that.

| Service | Good | Bad |
|---|---|---|
| **Google directly (proposed)**: "Sign in with Google" as plain OpenID Connect | Standard: a redirect, a code, and a signed token that the server checks itself. No service in between, no code of theirs in our page, no user list at a third party, no cost. Least to undo later | Google accounts only |
| Auth0, free plan | The same standard, and it adds e-mail codes, passkeys, and Apple. Free up to 25,000 users a month | One more company holds the list of users. The free plan has no second factor. Moving away later means that every user signs in anew |
| Firebase Authentication / Identity Platform | Billed through Google Cloud, so credits can pay for it. Adds e-mail links, passwords, and Apple | It has no sign-in page of its own to send people to: the page must load Firebase's script, or the server must do the Google redirect itself and then trade the result for a Firebase token, which adds nothing over the first row. Its data stays in the United States. Without billing it sends five sign-in e-mails a day |

All three cost nothing at this size, so credits do not decide it. **Google directly** is proposed. The server speaks
plain OpenID Connect to an issuer that is a setting, and stores each account under the pair _issuer and subject_, never
under an e-mail address. So a second service, such as Auth0, can be added later as a setting. An account that then
signs in through the new service is a new pair, and joining the two is a step that somebody has to write then.

Not chosen: Clerk, Supabase, and Stytch need their own script in the page or have no sign-in page of their own; Cognito
means a second cloud; WorkOS charges 99 dollars a month for a sign-in page under our own name.

### Parts

```mermaid
flowchart LR
  walls[Walls] -->|TLS| lb[Load balancer, ends TLS]
  browsers[Browsers] -->|TLS| lb
  lb --> router
  subgraph host[Host process]
    router[Router: picks the home by its name]
    door[Front door: sign-in]
    dir[(Directory: accounts, homes, invitations)]
    sup[Supervisor: starts and restarts homes]
  end
  router --> a[Home A: a Flightdeck server]
  router --> b[Home B: a Flightdeck server]
  door <-->|OpenID Connect| idp[Sign-in service]
  door -.->|ticket, through the browser| a
  sup --> a
  sup --> b
```

The **host** is a new package and a new command. It has four jobs:

- **Router.** It listens on one port. For each connection it reads the head of the first request and picks the home by
  the `Host` line: lower case, without a port and without a dot at the end, and exactly one name of a home. It then
  picks the port of that home by the path. `/wall`, `/challenge`, `/healthz`, `/alive`, `/button`, `/film`, and
  `/firmware.bin` go to the home's wall port, and everything else to its dashboard port. From there it passes every byte
  on in both directions, unchanged and with nothing added, until one side closes. So the home itself answers the wall's
  first question (`/healthz`, `200` and `ok`), its challenge, its stream, and a firmware download.
  - The name of the front door goes to the front door.
  - A home that is starting or stopped: `503`. A wall says "Server busy", or "Server refused" when it has a key and was
    asking for its challenge, and tries again by itself.
  - A name that no home has, or the name of a deleted home: `404`. A wall that still holds a key for a deleted home then
    says "Not paired" (or "Not paired: hold button" once it knows the time) and its setup page offers to pair it again.
  - A complete head that is not valid HTTP/1.0 or HTTP/1.1 or lacks a single `Host` line: `400`.
  - A head that is not whole after five seconds or 4 KB: the connection is closed.
  - On top of its total limit of 4,096 connections, the router gives at most 1,024 connections to the front door, 256 to
    each home, and an optional limit to connections that have not yet named their target. Over a limit, it closes the
    connection.
- **Front door.** A small site at `app.example.com` with sign-in (`/`), "You have no invitation" (`403`), "Delete my
  home" (`/delete`), and wait, retry, or full pages when an attempt failed (`400`), sign-in is busy (`503`), a home is
  still starting (`503`), or the host has no room for a new home (`503`). Nobody stays signed in at the front door: a
  sign-in in progress or a five-minute delete permit lives in a sealed cookie in the browser, and the front door keeps
  only in-flight and used state ids, used permit ids, and wrong-name counts per permit in memory.
- **Directory.** One SQLite file: accounts (issuer, subject, e-mail address, dates), homes (name, date), who belongs to
  which home, invitations, and the names of deleted homes, which are never given out again.
- **Supervisor.** Starts one Flightdeck server for each home, on ports that only this machine can reach, with its own
  data folder. It passes `--stop-with-stdin` and holds a standard-input pipe to each home so that when the host stops
  or dies, each home notices that standard input closed and shuts down shortly afterward (which is why offline
  `remove-home` checks the home's `lock.db`), gives a home nothing of the host's own secrets, starts a running home
  again when its process exits, and leaves any home beyond the `--port-count` pairs (`Math.floor(count / 2)`) parked as
  `stopped`. The router sends a home nothing before its wall port answers `/healthz`.

A **home** is the server of today with `--hosted` (`FLIGHTDECK_HOSTED=1`), which requires `--origin`
(`FLIGHTDECK_ORIGIN`), `--front-door` (`FLIGHTDECK_FRONT_DOOR`), and `--ticket-key` (`FLIGHTDECK_TICKET_KEY`), and
accepts `--stop-with-stdin` on `start`. It turns on `--pair-by-number` and this:

- **Sign-in by ticket only.** No setup code, no password, and no route that takes one.
- **A session cookie that belongs to this one name** (`__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no
  `Domain`), so that no other name under the same domain can set it. The home is told its own `https://` origin and
  compares against that.
- **Only its own name** in the `Host` line of the dashboard. Every dashboard answer, including the `101` of the
  `/api/live` WebSocket, carries `Strict-Transport-Security`. In a container with `FLIGHTDECK_HOSTED=1`, the health
  check (`scripts/healthcheck.ts`) reads the home's `Host` name from `FLIGHTDECK_ORIGIN` for `/healthz`.
- **Plugins reach public addresses only,** whatever a plugin declares. At home, a plugin may name the home network or
  one address in it (Sonos, tiles, status). In a hosted home that would be the machine itself and its neighbours, so
  the fetcher holds every request to public addresses at the name lookup and after each redirect, and plugin workers
  refuse all outgoing UDP datagrams and connections.
- **Only the plugins that ship with Flightdeck.** The folder for your own plugins is not read.
- **No announcement on the network.**

### Signing in

```mermaid
sequenceDiagram
  participant B as Browser
  participant H as Home (k7m2q9xw4d.example.com)
  participant D as Front door (app.example.com)
  participant G as Sign-in service
  B->>H: Opens the dashboard, has no session
  H-->>B: Sign in: go to the front door
  B->>D: /sign-in?home=k7m2q9xw4d
  D-->>B: Redirect, with state, nonce, and PKCE
  B->>G: Signs in
  G-->>B: Redirect back with a code
  B->>D: The code
  D->>G: Trades the code for a signed token
  Note over D: Checks signature, issuer, audience, time, nonce, verified e-mail.<br/>Finds the account, and whether it belongs to this home
  D-->>B: Redirect to the home with a ticket
  B->>H: The ticket
  Note over H: Checks signature, its own name, 60 seconds, first use
  H-->>B: Session cookie, then the dashboard
```

- **A sign-in in progress** belongs to one browser. The front door sets a sealed cookie (`__Host-fd-door`, ten minutes,
  AES-256-GCM with a key that the front door makes in memory at its start). The cookie holds the state, the nonce, the
  PKCE secret, the optional home and binding hash, the optional purpose (sign in, or delete), and the start time. In
  memory the front door keeps only the states currently in flight and the list of states whose answer it already took
  for ten minutes (up to 10,000, so that an answer counts once), together with used delete-permit ids and per-permit
  wrong-name counts (five minutes). At most sixteen code exchanges run at once. When all
  sixteen (or the state list) are busy, the front door leaves the cookie valid and answers `503` with a page that tries
  again by itself after five seconds. A front door that restarts cannot open old cookies, and the person starts again.
- **A sign-in starts at the home.** The home sets a cookie of its own (`__Host-fd-signin`, ten minutes) with a random
  value and sends the browser to the front door with the SHA-256 hash of that value. The front door seals that hash into
  its cookie. After admission, it waits up to 20 seconds for a starting home to answer `/healthz`, and answers `503`
  with a retry page when the home does not come up. Once the home is ready, the front door stamps the ticket's time and
  writes the hash into the ticket.
- **The ticket** names one home and one account, carries that hash, a random id, and the time it was made, lives 60
  seconds, and works once. The front door signs it with a private key (Ed25519). Each home has only the public key, so
  a home that was broken into cannot make a ticket for another home. The home saves the ids of the tickets it took in
  `tickets.json` in its data folder, together with a lower bound for the time of a ticket and a monotonic clock within
  the process. It refuses any ticket at or under that bound or older than the home's start, so a ticket stays used
  across a restart and a clock that went back.
- **The hand-over** is one request, `GET /auth/ticket?t=...` at the home. The home takes the ticket only from the
  browser that holds the cookie with the matching value, and clears that cookie. So a ticket that somebody sends to
  another person does nothing in that person's browser, and nobody is signed in to a home that they did not ask for.
  The home then sets the session cookie and sends the browser on to `/`, so the ticket does not stay in the address
  bar. The answer is not stored and names no referrer.
- **Somebody who starts at the front door** is sent to their home after the sign-in, without a ticket. The home starts
  the sign-in from there, and the sign-in service may answer at once the second time or ask the person again.
- **A first sign-in** makes the account and its home when the verified e-mail address has an invitation. After that the
  e-mail address is only for display; the account is the subject that the sign-in service names.
- **One home for each account** to start with. The directory can hold several people for one home, and no page offers
  that yet.

### What is kept, and where

| Where | What |
|---|---|
| Sign-in service | The password, a second factor, the e-mail address, and how to get back into an account |
| Directory of the host | For each account: issuer, subject, the verified e-mail address, when it was made and last used. For each home: its name and its members. Invitations: e-mail addresses. No password |
| Data folder of a home | What a server at home keeps: settings, the tokens and links of plugins, sessions and tokens as hashes, used ticket ids and their time bound (`tickets.json`), and for each wall its id, its name, when it was paired, the update you asked for, an optional place, and its key |

The person who runs the service can read every data folder. That is the price of a server that draws your calendar, and
the documents for users must say so.

### What a signed-in person may reach

- **In their home:** everything the owner of a server at home can do in the dashboard.
- **Anywhere else:** nothing. A session is a cookie for one name, and each home checks it against its own file.
- **At the front door:** sign in, and delete their own home after signing in anew.
- **The person who runs the service:** invitations, the list of homes, and removal, from the command line on the machine.
  There is no page for it.

### How the homes are kept apart

| Between | Kept apart by |
|---|---|
| Two homes' data | One process and one data folder each. The router picks by a name that travelled inside TLS |
| Two homes' browsers | One origin each. A request with a session cookie that changes something must come from the same origin, and so must the WebSocket; the API checks both today. A request with a token for phones and scripts needs that home's token |
| A home and the host | A home gets a public key and its own settings, nothing else. Its ports answer only on the machine |
| A plugin and the machine | Public addresses only, checked when the name is looked up, also after a redirect |
| Two homes on one machine | Each home is its own user of the machine, and the host is another. A home cannot read the folder of another home, the directory, or the key that signs tickets |

**The last row is now built for Linux via `flightdeck-home-ctl` (and stays optional for single-customer development).**
Without `--home-ctl-config`, the supervisor runs homes as plain child processes of one user, which is right only for
tests and single-customer setups. With `--home-ctl-config`, `--socket-dir`, and `--max-homes`, each home receives a
persistent UID in `directory.sqlite` (schema v2), runs inside its own OS user (`systemd-run` sandbox when available or
permanent `setgroups`/`setgid`/`setuid` drop), cannot list or read sibling home folders, sockets, `directory.sqlite`,
`host.lock`, or host secrets, and is tested by the automated Linux multi-UID isolation suite in CI
(`packages/host/test/linux-isolation.test.ts`). See [Isolating homes on Linux](host.md#isolating-homes-on-linux).

### Who may sign up

By invitation: the person who runs the service adds an e-mail address, and only then does a first sign-in make a home.
Each home costs 120 to 155 MB of memory (an estimate that this work did not measure), so open sign-up would let anybody
fill the machine. `--port-count` bounds how many homes run at once and how many homes new invited sign-ins can create
(`Math.floor(count / 2)`): when the directory already has at least that many homes, a new invited person gets `503`
("This Flightdeck service has no room for a new home right now. Your invitation is kept. Try again later.") while
keeping the invitation, and an existing home owner is still admitted. An existing directory can hold more than
`Math.floor(count / 2)` homes (with the excess parked as `stopped`), so deleting a home frees a place for a new person
only once fewer than `Math.floor(count / 2)` homes remain (deleting one parked home need not free a place).

### Leaving

`/delete` at the front door explains what deletion removes and links to `/delete/sign-in`, which starts a new sign-in
with purpose `delete` and `prompt=select_account`. When the sign-in service returns, the front door checks that the
account exists and owns a home without creating anything (answering `403` "There is no home for this account" if it
does not). It sets a sealed five-minute delete permit in the door cookie (with a random `csrf` value and a one-use
`id`) and redirects (`303`) to `/delete/confirm`. There the person types the name of the home (or
`<name>.example.com`). Up to five wrong tries leave the permit good, and the sixth uses it up.

Once the form passes its same-origin (`Origin` and `Sec-Fetch-Site`), form-encoding, `csrf`, time, first-use, and
ownership checks, the front door marks the permit's `id` used first and calls the host. The host marks the home as
being deleted and runs these steps in order:

1. If the home is `running`, the host signs a 60-second one-use leave word (`sealLeave`) with the private ticket key
   and tries to notify the home via `POST /auth/leave` (`text/plain`) on `127.0.0.1` at the home's dashboard port
   (10-second deadline, enforced across any `sendLeave` transport). When the home receives it, `TicketGate` verifies
   the word (`acceptLeave`, 60 seconds), records its id in `tickets.json`, removes every wall so each connected wall is
   sent the sealed word to forget its key, waits up to 15 seconds (`lastWordMs`, after which the wall server destroys
   an upgraded socket even if the wall keeps its sending half open; the host's own 10-second wait can time out earlier)
   for those words to leave, and ends every session. If the leave request fails or times out, the host logs only a
   fixed sentence plus any HTTP status or error `code` (never exception text or the leave word) and removal goes on. A
   parked, stopped, or starting home skips the leave word.
2. The host stops the home in the supervisor and waits until its process exits and its ports are free.
3. The host removes the home, its memberships, and any account without another home from `directory.sqlite`, and
   records the home's name in `retired_homes` so the directory never gives it out again. If this step fails, deletion
   fails (`503` at the front door) and the home's record and folder stay.
4. The host tries to delete `<data>/homes/<name>` after checking with `realpath` that neither `<data>/homes` nor
   `<data>/homes/<name>` is a link, that the resolved folder sits directly inside `<data>/homes`, and that
   `<data>/homes/<name>/lock.db` (when present; `lock.db-journal` exists while held) is a plain writable lock file that
   is not held (`home still runs`). If deleting the folder fails, the host logs the failure, logs one completion line
   naming the home and whether its folder was removed, and still counts the home as deleted.
5. At every start of the host, it refuses to start when `<data>/homes` exists and is a link or not a folder, and before
   it starts any home, it tries again to delete any folder in `<data>/homes` whose name the directory marks as retired,
   with the same `realpath`, non-link, and writable `lock.db` checks (and can fail again if the obstacle remains).

If the host closes (`close()`) while a deletion is already running, it closes the router, stops the front door, and
carries that deletion to its end before stopping the remaining homes, closing `directory.sqlite`, and releasing
`host.lock`.

The person who runs the service can also run `flightdeck-host remove-home <name>` while the host is stopped (guarded by
mode `0600` `host.lock`, with `host.lock-journal` while held; a zero-byte `host.lock` is initialized into the lock
database, and any unwritable lock file is refused; refused command lines write errors to standard error with exit status
`1` and nothing on standard output, though looking up an unknown valid name in a new data folder creates `host.lock` and
`directory.sqlite`). Before changing `directory.sqlite`, `remove-home` proceeds only when the home's folder is absent
for certain (`ENOENT` on `<data>/homes` or `<data>/homes/<name>`) or is a plain folder whose `lock.db` was taken (or
that has no `lock.db`): any unreadable path, non-plain or unwritable `lock.db`, held `lock.db`, or link/non-folder home
path is refused with exit `1` leaving `directory.sqlite` untouched. When allowed, it runs steps 3 and 4 on the data
folder, releasing `lock.db` before trying to delete `<data>/homes/<name>`.

From step 3 on, no key of that home is worth anything, whether a wall heard the word or not. A wall that was switched
off still holds its old key. When it comes back, the router answers its challenge with `404`, and the wall says "Not
paired" (or "Not paired: hold button" once it knows the time). Its setup page then offers to pair it again, with any
server.

## What this is not

- No home network: Sonos, TVs, and anything else that only your network reaches stay with a server at home.
- No plugins of your own in a hosted home.
- No page for the person who runs the service, no billing, no teams.
- No second machine yet.
- No change for a server at home.

It would be a failure, even if everything works, when a server at home pairs differently than before, when a wall needs
new firmware for this, when a password or a wall's key shows in a log or an answer, or when the service takes a second
customer while one home can read anything of another.

## How we will know it works

- **The pairing rules as a model** (TLA+, in `formal/`, with its results in `formal/README.md`): connections that come and go under any id, two browsers that type right,
  wrong, and stale numbers at once, a wall that cannot keep its key, an offer of firmware that is out, and a server that
  stops between any two steps or restarts. It must hold that a key reaches only the connection whose number was typed,
  that a number typed within ten minutes of being shown names the connection that showed it or none (while the server
  runs), that a connection without a signature never gets a page of the show, that no `K` goes out while an offer is
  out, that a wall never counts as paired before it signed, and that a wall that waits and can take a key gets a number
  in the end.
- **Tests of the hub** for each rule above, on a clock that the test moves: every step of a pairing broken off, a
  write that fails, the ration used up and filled again. Without the switch every test of today passes unchanged.
- **The bench**, where the wall's unchanged main loop runs against the real server behind the stand-in for TLS: a wall
  pairs by number while an intruder under the same id connects, drops, and fills the places.
- **Two homes behind the host**, each with a wall and a browser (`firmware/test/hosted.test.ts`,
  `packages/host/test/host.test.ts`, `packages/host/test/router.test.ts`). The wall's unchanged main loop pairs and
  runs through the router (`/healthz`, `/challenge`, and the upgraded `/wall` stream; `/firmware.bin` streaming is
  checked in `router.test.ts`, and full OTA download with `--pair-by-number` runs in `firmware/test/device.test.ts`).
  The bytes arrive unchanged, the session of one home is refused by the other, a ticket works once and only at its
  home, a crashed home comes back with its saved session and walls, and a deleted home leaves one connected wall
  without a key and one switched-off wall that says "Not paired" when it returns.
- **Sign-in against a stand-in for the sign-in service** that signs real tokens. Refused: a wrong signature, issuer,
  audience, nonce, or state, an old token, an answer in another browser or a second time, and an e-mail address that is
  not verified. Also run: two sign-ins at once, and a front door or a home that restarts in the middle.
- **Browser tests** (`e2e/hosted.spec.ts`, `e2e/host.spec.ts`, `e2e/dashboard.spec.ts`): ticket sign-in and hidden
  password settings on a hosted home, front-door sign-in into two isolated homes and `/delete`, and pairing a wall by
  its number (plus sign-out on a local server).
- Each change is reviewed by a model of another family before it merges.

**What this cannot show before part 3:** a real sign-in at Google (the client id needs a Google Cloud project), a real
wall behind the real load balancer, whether the wall accepts a certificate for `*.example.com` (its TLS library
documents that it does; the bench does not prove it), and that one home cannot read another's files on the real
machine. No container image exists for the host (`Dockerfile` packages the single-home server only). The supervisor
runs the homes as plain child processes of one user, so the host serves one customer only.

## What differs from the first design

- **Sealed front-door cookie.** The front door keeps no sign-in state in memory under a random cookie id. The
  `__Host-fd-door` cookie holds the state, nonce, PKCE secret, optional home, binding hash, purpose, and time (or, for
  a five-minute delete permit, the subject, home, time, `csrf`, and permit `id`, for a subject of at most 255 UTF-16
  code units, sized up to 255 six-byte JSON-escaped control characters), sealed with AES-256-GCM under a key that the
  front door makes new in memory at each start. The delete permit carries no `issuer`: a front door has one configured
  `issuer` and makes its cookie key new at each start, so a permit cannot move between two configurations, and a caller
  of `createFrontDoor` that supplies its own `cookieKey` must not share it between two issuers. Memory holds only
  in-flight and used state ids (ten minutes, up to 10,000) together with used delete-permit ids and per-permit
  wrong-name counts (five minutes).
- **Busy front door.** At most sixteen code exchanges run at once. When all sixteen (or the state list) are full,
  `/callback` keeps the cookie valid and answers `503` with `Retry-After: 5` and `Refresh: 5`, so the browser tries
  again by itself.
- **Home readiness and ticket time.** The front door waits up to 20 seconds for a starting home to answer `/healthz`,
  and answers `503` with a retry page when it does not come up. It stamps the ticket's time after the home is ready,
  not when the directory admitted the person.
- **Saved ticket ids and time bound.** A hosted home saves used ticket ids and a timestamp lower bound (`floor`) in
  `tickets.json` and keeps a monotonic clock within the process. It saves an eligible ticket id before checking the
  browser-binding cookie, so a ticket stays used across a restart and a clock that went back.
- **Router connection shares and `400`.** On top of its total limit of 4,096 connections, the router caps the front
  door at 1,024 connections, each home at 256, and undecided connections at an optional limit. It answers `400` to a
  malformed HTTP request head.
- **Hosted settings, HSTS, UDP guard, and container health check.** `--hosted` (`FLIGHTDECK_HOSTED=1`) requires
  `--origin` (`FLIGHTDECK_ORIGIN`), `--front-door` (`FLIGHTDECK_FRONT_DOOR`), and `--ticket-key`
  (`FLIGHTDECK_TICKET_KEY`). Every hosted dashboard answer, including the `101` of `/api/live`, carries
  `Strict-Transport-Security`. Hosted plugin workers refuse all outgoing UDP datagrams and connections as well as
  non-public name lookups. `scripts/healthcheck.ts` reads `FLIGHTDECK_HOSTED` and `FLIGHTDECK_ORIGIN` so `/healthz`
  sends the home's `Host` name.
- **Port bound, issuer URL, and secret file mode.** `--port-count` bounds how many homes run at once and how many homes
  new invited sign-ins can create (`Math.floor(count / 2)`): `Directory.admit` answers `'full'` and the front door
  answers `503` without consuming the invitation while still admitting existing homes; an existing directory can hold
  more than `Math.floor(count / 2)` homes (with excess homes parked as `stopped`, `503` at the router), so deleting one
  parked home need not free a place. `--oidc-issuer` must be an `https://` URL without query, fragment, or credentials
  (`isAllowedOidcUrl`), and `--oidc-client-secret-file` requires exact mode `0600` under `0o7777` (set-user-id,
  set-group-id, and sticky bits are refused).
- **Home lifetime, startup signals, stderr CLI errors, and closing order.** The launcher passes `--stop-with-stdin`
  (accepted only on `start` with `--hosted`) and holds a standard-input pipe to each home so homes notice that standard
  input closed and stop and unlock their data folders (`lock.db`, with `lock.db-journal` while held) shortly after the
  host dies. `host.lock` (mode `0600`, with `host.lock-journal` while held) is an SQLite `lockFolder` database lock
  kept on disk (initializing a zero-byte `host.lock` and refusing any unwritable lock file) and released by closing the
  handle (or by the OS when the process ends). `flightdeck-host start` installs `SIGTERM` and `SIGINT` handlers before
  `startHost` (`signal`), exiting `0` without `Flightdeck host is running.` if interrupted during start (`1` with an
  error line when the cleanup of that start fails); refused
  `flightdeck-host` commands (and `start` failures before running) write errors to standard error with exit status `1`
  and nothing on standard output (after `start` has already announced running, any stop failure writes its error line to
  standard error after the lines already printed). `close()` closes the router, stops the front door (aborting sign-in
  fetches, ending readiness waits and in-flight delete form reads, and answering `503`), finishes any running home
  removal, then stops the homes, closes `directory.sqlite`, and releases `host.lock`. Every wait in these steps ends
  within a fixed time (the writes to disk are synchronous and have no time limit of their own); the time that a
  running removal takes is not counted against the two seconds for closing the connections; a removal that ended with
  an error, such as a home that did not report its end, makes `close()` fail with that error; and a step that failed,
  the release of `host.lock` included, never hides the failure of another step.
- **Leaving order and offline removal.** `/delete` issues a five-minute sealed delete permit after a `delete` sign-in;
  `/delete/confirm` relaxes `Content-Security-Policy` from `form-action 'none'` to `form-action 'self'`, sets
  `Referrer-Policy: same-origin` (because Chromium sends `Origin: null` for the form's `POST` under `no-referrer`),
  allows up to five wrong typed names, and marks the permit id used first. If the home is `running`, the host tries to
  send a 60-second signed leave word (`POST /auth/leave`, `sealLeave`/`acceptLeave`, bounded to 10 seconds across any
  `sendLeave` transport) so the home removes its walls, waits up to 15 seconds (`lastWordMs`, after which upgraded wall
  sockets are destroyed even if half-open) for the forget-key word to leave on each signed stream, and ends its
  sessions (if the leave request fails or times out after 10 seconds, the host logs only a fixed sentence plus HTTP
  status or error `code` and goes on); a parked, stopped, or starting home skips the leave word. The host then stops
  the home, removes and retires the home in `directory.sqlite` _before_ trying to delete `<data>/homes/<name>` (checking
  `realpath`, refusing links and held or unwritable `lock.db`, and logging one completion line), refuses `<data>/homes`
  if it is a link or not a folder, and tries again to clean up retired folders at each later host start.
  `flightdeck-host remove-home <name>` removes a home while the host is stopped (`host.lock`), refusing before changing
  `directory.sqlite` unless the home's folder is absent (`ENOENT`) or is a plain folder whose `lock.db` was taken (or
  absent).

## Order of the work

Each line is one pull request.

1. Hub: waiting connections, numbers, the steps of a pairing, signature only. With the model. _High risk._ — Model: #21;
   hub: #26 (follow-up: #35).
2. API and **Walls** page for pairing by number. _Medium._ — #29 (follow-up: #35).
3. Bench test with an intruder, and the documents for one home behind a front end. _Medium._ — #30.
4. Home: `--hosted` (ticket, cookie, own name, public addresses, shipped plugins only). _High._ — #31.
5. Host: directory and command line. _Medium._ — #22.
6. Host: supervisor and router. _High._ — #23 (hardening: #32).
7. Host: front door with OpenID Connect, invitations, the first home. _High._ — Front door: #25 (hardening: #32);
   `startHost` and `flightdeck-host start`: #36 (shutdown test fix: #39).
8. Delete my home, offline `remove-home`, host lock, and the documents. _High risk._ — #38.

## Choices for the owner

1. **Sign-in service:** Google directly (proposed), Auth0, or Firebase.
2. **Who may sign up:** by invitation (proposed), or anybody.
3. **Pairing:** way A with no new firmware (proposed), or way B with firmware 0.7.0.
4. **One customer until part 3:** the service takes no second customer before each home has its own user of the machine
   (proposed). The other way is to build that into part 2, which needs a host process with the rights of the machine's
   administrator and a Linux machine to test on.
