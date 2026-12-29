# Formal checks

A model here is a small, exact description of a set of rules. A checker runs it through every order of events that the
model allows, within bounds that are kept small, and reports the first order that breaks a property.

Run all checks with `sh formal/verify.sh` (or `pnpm verify:formal`). It needs Java 17 or newer on the `PATH`. It reads
`formal/checks`, fetches the TLA+ tools once (version 1.7.4, by checksum) into `~/.cache/formal-verification`, and
prints one line for each check.

A result here is never "proved". It is "no violation within the bounds".

## Pairing by number (`tla/Pairing.tla`)

**What it models:** rules 1 to 10 for pairing a wall by a typed number, as
[the proposal for a hosted Flightdeck](../docs/hosted.md#how-it-works) states them.

**Tool:** TLA+ with the TLC checker, because the questions are about the order of events, stops of the server, and
writes that fail.

**The server does not have these rules yet.** The model was written against commit `4f73c3a`, before the code. The pull
request that adds the rules to the wall hub must make the last column of the map below exact, and change the model in
the same pull request when the code needs another order of steps.

### Properties

Confirmed by the owner on 2026-12-28. Change one only when the owner agrees.

| | Kind | In plain words | In the model |
|---|---|---|---|
| S1 | never | A key goes down any connection other than the one whose number was typed, or one typed number sends two keys | `KeyOnlyToTyped` |
| S2 | never | While the server runs, a number typed within ten minutes of being shown names another connection than the one that showed it | `NumberNamesOne` |
| S3 | never | A connection without a right signature gets a page of the show, a card, a theme, an offer, or firmware | `NoShowUnsigned` |
| S4 | never | A key is sent for a wall while an offer of firmware to that wall is out | `NoKeyWhileOffer` |
| S5 | never | The dashboard says "paired" before a connection signed with the new key | `PairedOnlyAfterSigned` |
| S6 | never | After pairing again, a signature with the old key is accepted | `OldKeyDead` |
| S7 | never | A stop of the server leaves a wall's record without its key because a change was half done | `NoHalfChange` |
| L1 | in the end | A wall that waits, can take a key, and stays connected gets a number | `GetsNumber` |
| L2 | in the end | When you type the number of a wall that stays, no write fails, and the wall keeps the key, the wall is paired | `GetsPaired` |

Two checks support these and are not properties of their own: `TypeOK` (every variable keeps its shape) and
`OldestFirst` (a number never goes to a connection while an older one still waits for a number). `OldestFirst` is
there because L1 cannot tell "oldest first" from "newest first" when the model allows only three connections.

### What the model assumes

- Connections open and close at any moment, under any wall id, with or without a key.
- An intruder cannot sign without the key and cannot read or change what TLS carries.
- Owners type any number (right, wrong, or old), from two browsers at once; the server handles one at a time.
- The server can stop between any two file writes. Files stay; numbers, connections, and offers are gone.
- A file write is all or nothing, and can fail. The write of a wall's record can also fail after it reached the disk.
- A wall can fail to keep its key.
- Time is abstract: the ten-minute rule and the ration are steps that happen at some point, not measured minutes.

### Bounds

The owner confirmed: 2 wall ids, 3 connections without a signature, 2 waiting places, 3 numbers, 2 typed numbers,
1 offer, 1 failed write, 1 stop of the server. `Pairing.cfg` uses exactly these, with 3 keys and a ration of 1 number
between two refills. Results hold only inside the bounds.

The model keeps the bounds small in these ways. Each is a choice of the model, not a rule of the server:

- **A typed number counts against the bound only when it names a waiting connection.** A wrong or old number changes
  nothing, so any number of them may come between two other steps.
- **A wall on trial firmware is not a case of its own.** For the server it is a connection that cannot take a key, and
  the intruder opens those too.
- **The three numbers are alike** (`SYMMETRY` in `Pairing.cfg` and the witness configs). The checker then visits one
  of each group of states that differ only in which number is which. The two configs for L1 and L2 do not use it,
  because the checker gives wrong answers for "in the end" properties with it.
- **L1 and L2 run within smaller bounds**, because such a check costs much more. `PairingNumber.cfg` (L1 and
  `OldestFirst`): 3 connections, 2 numbers, no typed number. `PairingPaired.cfg` (L2): 2 connections, 2 numbers, 2 typed
  numbers, no offer. Both keep the stop of the server and the failed write. One wider run of both properties together
  (3 connections, 2 numbers, 2 typed numbers, 3 keys, 1 stop, 1 failed write, no offer) found no violation in 3,748,609
  states; it took eight minutes and is not part of `formal/checks`.

### From the model to the rules and the code

One step of the model is one thing that the server does without a pause, or one thing that happens to it.

| In the model | Rule | What it stands for | Code that carries it today |
|---|---|---|---|
| `OpenUnsigned` | 1, 3, 9 | A connection without a signature arrives and takes a waiting place; it says whether it can take a key | `Hub.connect`, `Hub.admits` (`packages/server/src/hub.ts:238`, `:733`) |
| `Allocate` | 2, 4 | The oldest waiting connection that can take a key gets a number that no connection shows and that is not held back | `Hub.numberOf` (`hub.ts:744`), today one number for each id |
| `Refill` | 4 | The ration allows numbers again | none yet |
| `Close` | 2, 3 | A waiting connection ends (the wall left, or 15 minutes passed); its number is held back | the close handler in `Hub.connect` |
| `Expire` | 2 | Ten minutes passed since a number's connection ended or the number was used | none yet |
| `ServeUnsigned`, `TrustsUnsigned` | 1 | The server decides what a connection without a signature gets: nothing of the show | `Hub.trusts`, `Hub.expectedFirmware` (`hub.ts:623`, `:454`); `/alive` and `/firmware.bin` in `packages/server/src/wall-server.ts:425`, `:468` |
| `Submit` | 5, 6, 10 | An owner types a number; for a wall that has a record, the owner confirmed "pair again" | `Deck.approveWall` (`packages/server/src/deck.ts:614`), today by id |
| `Revoke` | 10 | The server closes the connection signed with the old key, forgets its session, and takes back its offer | sessions and offers in `Hub` (`hub.ts:467`, `:479`) |
| `SaveKeyOk`, `SaveKeyFail` | 6, 10 | One write puts the new key, marked _waiting_, in the place of any older key; or the write fails and nothing changed | `Vault.setWallKey` (`packages/server/src/vault.ts:198`) |
| `SaveRecOk`, `SaveRecLanded`, `SaveRecFail` | 6 | The record of a new wall is written; or the write reports a failure after it reached the disk; or it fails | `Access.approveWall`, `Access.write` (`packages/server/src/access.ts:260`, `:373`) |
| `UndoKeyOk`, `UndoKeyFail` | 6 | After a failed record write the waiting key is taken out again; that write can fail too | `Vault.setWallKey(id, undefined)` |
| `SendK` | 6, 8 | `K` goes down the connection whose number was typed, that connection is closed, and the number is used up; the wall keeps the key or not | `Hub.enrol` (`hub.ts:698`), today by address |
| `WallSigns`, `IntruderSigns` | 7, 8 | A connection signs with the key in the file; a _waiting_ key becomes _in use_ in the same step | `Hub.challenge`, `Hub.enter`, `Hub.connect`, `Access.secureWall` (`hub.ts:200`, `:205`; `access.ts:287`) |
| `SignRefused` | 7 | The write that marks a key _in use_ fails, and the connection is refused | none yet |
| `MakeOffer` | 1 | The server offers firmware on a signed connection | `Hub.signedFirmware` (`hub.ts:467`) |
| `CloseSigned` | | A signed connection ends; its session stays for later requests | the close handler in `Hub.connect` |
| `ForgetKey` | | The wall loses its key (its flash was erased, or the owner made it forget) | firmware |
| `Crash` | 6, 7 | The server stops at any point; files stay, everything else is gone | the process |

**What the model asks of the code.** These hold in the model, and the code must keep them for the result to carry over:

- The steps for one typed number (`Revoke`, the writes, `SendK`) run without a pause in which the server handles
  anything else. Only a stop of the process comes between them. The file writes are synchronous today.
- A signature is checked against the key that is in the file at that moment.
- The key and its state (_waiting_ or _in use_) are one entry, written in one step.
- A record write that fails is looked at again before the key is taken out: when the record is on the disk, the pairing
  goes on.

### Results

Run on 2026-12-28 with TLC 2.19 (tla2tools 1.7.4) on Java 21, twelve cores.

| Check | Result | States | Time |
|---|---|---|---|
| `Pairing.cfg`: `TypeOK` and S1 to S7 | no violation | 7,010,715 | 42 s |
| `PairingNumber.cfg`: L1 and `OldestFirst` | no violation | 20,866 | 1 s |
| `PairingPaired.cfg`: L2 | no violation | 317,368 | 10 s |

The checker stores a fingerprint of each state, not the state. Its own estimate of the chance that it missed a state
because two fingerprints were equal is 1.6 in 100,000 for the largest run.

### Witnesses

A property that holds says little when the model cannot reach the states that it is about. Each witness is a config
whose only invariant says that a goal is never reached; the checker must find a violation. All fourteen do.

| Config | The model reaches a state where | For |
|---|---|---|
| `PairingNeverKeyToWall.cfg` | a wall got a key | S1, L2 |
| `PairingNeverKeyToIntruder.cfg` | the owner typed an intruder's number, and the intruder got a key | S1, S3 |
| `PairingNeverTwoKeys.cfg` | two keys went out | S1 |
| `PairingNeverNumberAgain.cfg` | with one number only: it was used, and a later connection shows it again | S2 |
| `PairingNeverSignedWaits.cfg` | a connection waits with a number while another is signed in under the same id | S3 |
| `PairingNeverIneligible.cfg` | a connection that cannot take a key waits | S3, L1 |
| `PairingNeverRevokedOffer.cfg` | a wall is paired again while an offer to it is out | S4 |
| `PairingNeverPaired.cfg` | a new key is _in use_ | S5, L2 |
| `PairingNeverReplaced.cfg` | the key of a paired wall was replaced, and the new one is _in use_ | S6 |
| `PairingNeverIntruderSigned.cfg` | an intruder holds a signed connection | S6 |
| `PairingNeverOrphan.cfg` | a waiting key has no record | S7 |
| `PairingNeverUndone.cfg` | a write failed and the waiting key was taken out again | S7 |
| `PairingNeverRecoveredLost.cfg` | a wall whose record had lost its key is paired again | S7 |
| `PairingNeverStarved.cfg` | two connections wait for a number and the ration is used up | L1 |

### Planted bugs

A check counts only after it failed on a bug. Each bug below was planted in a temporary copy of the model on 2026-12-28
and run against one property. The copies are not kept.

| Planted bug | Property | Result |
|---|---|---|
| The key goes to the oldest connection under the typed number's id, not to the connection with the number | S1 | violated |
| After `K` the connection stays open and the number stays good | S1 | violated |
| A number is not held back when its connection ends | S2 | violated |
| A number that a connection shows can go to a second connection | S2 | violated |
| A connection without a signature is trusted when its id has a record | S3 | violated |
| Pairing again leaves the session, and so the offer, in place | S4 | violated |
| The new key is saved as _in use_ | S5 | violated |
| Pairing again takes back the offer but keeps the session and its connection | S6 | violated |
| The record of a new wall is written before its key | S7 | violated |
| The waiting key is taken out although the record reached the disk | S7 | violated |
| Pairing again writes the record | S7 | violated |
| The ration is never filled again | L1 | violated |
| The newest waiting connection gets the next number | `OldestFirst` | violated (L1 held) |
| A signed connection does not mark the key _in use_ | L2 | violated |
| A wall with the key may stay away for ever | L2 | violated |

### What stays unverified

- **The code.** The model shows that the rules fit together. Whether the server follows them is a matter for its
  tests, which replay the orders that matter here (a stop at each write, a failed write, pairing again with an offer
  out) against the real hub and the real files.
- **S3 is thin in the model.** The model states the rule "a connection without a signature gets nothing of the show"
  and shows that trust by record breaks it. That every path of the server keeps the rule (the stream, `/alive`,
  `/firmware.bin`, `/film`, reports, the button) is a matter for the tests.
- **Measured time.** Ten minutes, fifteen minutes, and the ration of 600 are steps without a length here.
- **More than the bounds:** more than three connections, two typed numbers, one stop, or one failed write in one run.
- **Outside the model:** the cryptography, the dashboard and what it shows (also "did not finish" after two minutes),
  the brake on wrong numbers (rule 5), the `Host` name (rule 11), the wall's firmware beyond "takes the key and may
  fail to keep it", a server without the switch, and sign-in.
