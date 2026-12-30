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

**Model and code.** The model was written against commit `4f73c3a`, before the code. The wall hub got the rules in the
pull request after it, and the last column of the map below names the code as that pull request left it. A change to
that code changes the model in the same pull request when the code needs another order of steps.

### Properties

Confirmed by the owner on 2026-12-28. L2 got one more condition with the owner's agreement on 2026-12-29 (see below).
Change one only when the owner agrees.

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
| L2 | in the end | When you type the number of a wall that stays, no write fails, the wall keeps the key, and nobody pairs the same wall again under another number before it signed, the wall is paired | `GetsPaired`, `KeptKeyPairs` |

How the model states some of them:

- **S7** has three parts: an entry in the key file has a key exactly when it is marked _waiting_ or _in use_; a wall
  with a record has a key, unless its record had none at the start and no pairing has saved one since; and the record
  of a wall is written once when the wall is new and never when it is paired again.
- **L2** starts when a wall's number is accepted, before any write. From there the wall must become paired (it holds
  the key in the file, and that key is _in use_), unless one of these happened: a write of the key or the record
  failed in that pairing, the server stopped in the middle of it, the wall did not keep the key, the wall lost the key
  later, or a later pairing of another connection under the same id put its own key in the place of the wall's. That
  last excuse counts only from the write that replaces the key: a later pairing that fails or stops before that write
  changed nothing, and the wall must still become paired. `KeptKeyPairs` is the second half alone: a wall that holds
  the waiting key of its record becomes paired.
- **What changed in L2 on 2026-12-29.** The text that the owner confirmed first had three conditions: the wall stays,
  no write fails, and the wall keeps the key. The checker found a case that they do not cover: the wall has its key,
  and before it signed, somebody types the number of another connection under the same id and confirms "pair again".
  Rule 10 then puts a new key in the place of the wall's, as it must, because that is also how a wall that lost its
  key is recovered. The owner agreed to the fourth condition in the table, and to the smaller bounds of L1 and L2
  below. A stop of the server in the middle of the pairing is no condition of its own: every connection is gone at a
  stop, so the wall did not stay.
- **L2 also needs that a good number is never refused.** A server that silently drops a right number would keep L2
  without pairing anybody, so `ShownNumberWorks` says: whenever the server is free and the bound on typed numbers is
  not used up, typing any number that a connection shows starts its pairing.

Five checks support these and are not properties of their own:

- `TypeOK`: every variable keeps its shape, at most two connections wait, and no counter passes its bound. It has two
  halves. `StateOK` covers every variable that a step reads; `HistoryOK` covers the three that only record history
  (`sent`, `kTo`, `excuse`). `Pairing.cfg` checks `StateOK` only, because it leaves those three out when it compares
  states (see the bounds). The two "in the end" configs check all of `TypeOK`.
- `OldestFirst`: a number never goes to a connection while an older one still waits for a number.
- `NumberOnlyIfCanTake` (rule 9): a connection that cannot take a key never has a number.
- `ShownNumberWorks`: see L2 above.
- `FaultStopsPairing`: after a write of the key or the record that reports a failure, the pairing ends or the key is
  taken out again. It never goes on to `K`.

### What the model assumes

- Connections open and close at any moment, under any wall id, with or without a key.
- An intruder cannot sign without the key and cannot read or change what TLS carries.
- Owners type any number (right, wrong, or old), from two browsers at once; the server handles one at a time.
- The server can stop between any two file writes. Files stay; numbers, connections, and offers are gone.
- A file write is all or nothing, and can fail. A write of the key or of a new wall's record can also report a failure
  after it reached the disk; the server then sends no `K`.
- A wall can fail to keep its key.
- Time is abstract: the ten-minute rule and the ration are steps that happen at some point, not measured minutes.
- At the start there is nothing, or one paired wall, or one wall whose record has lost its key.

### Bounds

The owner confirmed: 2 wall ids, 3 live connections, 2 waiting places, 3 numbers, 2 typed numbers, 1 offer, 1 failed
write, 1 stop of the server. Results hold only inside the bounds of the config that gave them.

`Pairing.cfg` (S1 to S7) uses these bounds, and more connections than confirmed:

- **Connections:** 2 wait at a time, and a place is used again as often as connections come and go, also after a
  stop of the server. Besides them, each of the 2 wall ids has at most one signed connection. So up to 4 connections
  live at once, and there is no bound on how many come and go.
- **Numbers:** 3, with a ration of 1 number between two refills.
- **Typed numbers:** 2 that name a waiting connection. A wrong or old number changes nothing, so any number of them
  may come between two other steps.
- **Keys:** 3 (the one of the wall that is paired at the start, and one for each typed number).
- **Failed writes:** 1, of any kind: the key, the record, taking the key out again, or marking a key _in use_. A write
  that reports a failure after it reached the disk is one of them. Taking
  the key out again fails only as a second failure, so that case is outside this bound. One run of `Pairing.cfg` with 2
  failed writes found no violation in 17,109,790 states (2 minutes); it is not part of `formal/checks`. The witness
  `PairingNeverUndoFailed.cfg` runs with 2.
- **Offers:** 1. **Stops of the server:** 1.

The model keeps the work small in these ways. Each is a choice of the model, not a rule of the server:

- **A connection that cannot take a key has no id that matters.** It never gets a number, so the model gives all of
  them the same id, and only the intruder opens them. A wall on trial firmware is such a connection.
- **The three numbers are alike** (`SYMMETRY` in `Pairing.cfg` only). The checker then visits one of each group of
  states that differ only in which number is which.
- **Three variables that only record history are left out when `Pairing.cfg` compares states** (`VIEW SafetyView`):
  `sent`, `kTo`, and `excuse`. No step reads them, and no check of that config names them (it checks `StateOK`, not
  all of `TypeOK`), so two states that differ only there behave the same. The witness and "in the end" configs do not
  use the view.
- **L1 and L2 run within smaller bounds**, because such a check costs much more, and without the two reductions above,
  because the checker gives wrong answers for "in the end" properties with them. `PairingNumber.cfg` (L1 and
  `OldestFirst`): 2 wall ids, 2 numbers, 1 typed number, no offer. `PairingPaired.cfg` (L2): 1 wall id, 2 numbers,
  2 typed numbers, 1 offer. Both keep the 2 waiting places, the stop of the server, and the failed write. One more
  run of L2 with 2 wall ids, 1 typed number, and no offer found no violation in 397,240 states; it is not part of
  `formal/checks`.

### From the model to the rules and the code

One step of the model is one thing that the server does without a pause, or one thing that happens to it. `room` is
the list of waiting connections, oldest first.

| In the model | Rule | What it stands for | Code that carries it |
|---|---|---|---|
| `OpenUnsigned` | 1, 3, 9 | A connection without a signature arrives and takes a waiting place; it says whether it can take a key | `Hub.connect`, `Hub.wait`; the ninth gets `undefined`, which the wall server answers with `503` |
| `Allocate` | 2, 4 | The oldest waiting connection that can take a key gets a number that no connection shows and that is not held back | `Hub.allot`, `NumberBook.issue` |
| `Refill` | 4 | The ration allows numbers again | `NumberBook.hasRation`; `Hub.tend` calls `Hub.allot` every second |
| `Close` | 2, 3 | A waiting connection ends (the wall left, 15 minutes passed, or the hub stopped); its number is held back | `Hub.gone`, `Hub.leave`, `Hub.tend`, `Hub.stop`, `NumberBook.retire` |
| `Expire` | 2 | Ten minutes passed since a number's connection ended or the number was used | `NumberBook.issue` gives no number that was retired in the last ten minutes |
| `ServeUnsigned`, `TrustsUnsigned` | 1 | The server decides what a connection without a signature gets: nothing of the show | `Hub.connect` keeps such a connection out of the walls it knows, so `/alive`, `/button`, `/film`, and `/firmware.bin` find no wall |
| `Submit` | 5, 6, 10 | An owner types a number; for a wall that has a record, the owner confirmed "pair again" | `Deck.pairWall`, `Hub.pair` |
| `Revoke` | 10 | The server closes the connection signed with the old key, forgets its session, and takes back its offer | `Hub.revoke` |
| `SaveKeyOk`, `SaveKeyLanded`, `SaveKeyFail` | 6, 10 | One write puts the new key, marked _waiting_, in the place of any older key; or the key is in the file but the write reports a failure, and the pairing ends without `K`; or the write fails and nothing changed | `keys.hold` in `Hub.pair`, which is `Vault.setWallKey` with `waiting` set |
| `SaveRecOk`, `SaveRecLanded`, `SaveRecFail` | 6 | The record of a new wall is written; or the record is in the file but the write reports a failure, and the pairing ends without `K`; or it fails | `Hub.record`, `Access.recordWall`, which answers `saved`, `landed`, `absent`, or `unknown` |
| `UndoKeyOk`, `UndoKeyFail` | 6 | After a failed record write the waiting key is taken out again; that write can fail too | `keys.set` in `Hub.record`, only after `Access.recordWall` answered `absent` |
| `SendK` | 6, 8 | `K` goes down the connection whose number was typed, that connection is closed, and the number is used up; the wall keeps the key or not | the end of `Hub.pair` |
| `WallSigns`, `IntruderSigns` | 7, 8 | A connection signs with the key in the file; a _waiting_ key becomes _in use_ in the same step | `Hub.challenge`, `Hub.enter`, `Hub.keyOf`, `Access.secureWall`, `Hub.settle` |
| `SignRefused` | 7 | The write that marks a key _in use_ fails, and the connection is refused | `Hub.settle` answers `false` and `Hub.connect` gives no link |
| `MakeOffer` | 1 | The server offers firmware on a signed connection | `Hub.offer` |
| `CloseSigned` | | A signed connection ends; its session stays for later requests | `Hub.release` |
| `ForgetKey` | | The wall loses its key (its flash was erased, or the owner made it forget) | firmware |
| `Crash` | 6, 7 | The server stops at any point; files stay, everything else is gone | the process |

`Hub` is `WallHub` in `packages/server/src/hub.ts`. `NumberBook`, `Deck`, `Vault`, and `Access` are in `numbers.ts`,
`deck.ts`, `vault.ts`, and `access.ts` next to it, and the four paths are answered in `wall-server.ts`. The map names
parts of the code and no line numbers, because lines move with every change; `scripts/model-map.test.ts` fails when
a part that the map names is no longer in its file.

The variables that only record history, for the properties: `hot` and `reused` (S2), `spent` and `wrongK` (S1), `badK`
(S4), `signed` (S5), `lost`, `hadRec`, `hadKey`, and `recWrites` (S7), `leak` (S3), `excuse` (L2), `sent` and `kTo`
(witnesses).

**What the model asks of the code.** These hold in the model, and the code must keep them for the result to carry over:

- The steps for one typed number (`Revoke`, the writes, `SendK`) run without a pause in which the server handles
  anything else. Only a stop of the process comes between them. `Hub.pair` is one synchronous call, and the file writes
  in it are synchronous. `K` and the close of its connection are decided in that same call, also when the bytes leave
  the socket later.
- A signature is checked against the key that is in the file at that moment.
- With pairing by number, the list of walls names a wall that is not connected as secured only while the key file
  holds a key in use for it (`holdsKey` in `WallHub.list`); a record alone, or a waiting key, never reads as paired.
- The key and its state (_waiting_ or _in use_) are one entry, written in one step.
- `K` goes out only after writes that last: the key, and for a new wall the record, were written and their folder was
  synced in this pairing (`Vault.setWallKey` with `waiting` set throws otherwise; `Access.recordWall` answers `saved`
  only then). Both files are in one folder, so the sync after a later write also covers an earlier one.
- A write that is in the file but whose folder could not be synced ends the pairing without `K` (`SaveKeyLanded`,
  `SaveRecLanded`). The memory of the server then holds what the file holds: the new waiting key, or the new record.
  For the key this does not depend on reading the file again: once the rename was done, the file holds the new entry
  (`replaceFile` tells `Vault` that the rename was done). That holds for every write of the key file but one: a key
  in use that no waiting key came before, which is the key that a server without the switch gives a wall. When the
  folder sync of that write failed, the file is read again, as before pull request 29, so such a server sends no key
  that it could not read back.
  The owner types the number again; for a record that is there, that is "pair again", and it writes a new key.
- A record write that fails is looked at again before the key is taken out (`Access.recordWall`, used by the pairing
  only; every other write of `access.json` reports a failure as before). The key is taken out only when the file was
  read and holds no record of that wall (`SaveRecFail`). When the file cannot be read, or holds another record of
  that wall, the key stays and the pairing has failed; that needs two things to go wrong, which is outside the bound
  of one failed write. The disk says that a file is not there only when the system reports exactly that
  (`realDisk.read`); any other failure of the lookup is a failed read.
- The model has no step that removes a wall. The code writes the removal of the record first and takes the key out
  after it (`Access.removeWall` tells its listeners whether the write was saved, and the hub deletes the key only
  then), so a stop between the two leaves a key without a record, never a record without its key. A key that such a
  removal left behind is replaced by the next pairing, and at home it is deleted before the wall is approved afresh.
- What the model cannot see is whether a write lasts through a power cut. `packages/server/test/hub-pairing.test.ts`
  ("a disk that fails once in each of two tries") covers that: it makes each disk step of a pairing fail, before or
  after the step, makes a second try fail the same way, loses what was not synced, and then requires that every record
  has a key and that a key that reached a wall is the waiting key in the file. A second test ("a long run of pairings
  and removals on a disk that fails now and then") draws pairings, removals, waits, and restarts from a fixed seed,
  with a fault at a drawn disk step, and requires the same after every one of them.
- One case stays as it was before this change. When the write of the key file fails and the file can then not be
  read either, the server cannot tell what the file holds. The pairing has failed and no `K` went out. If the new key
  did reach the file, the vault refuses every later write of that file (`ConflictError`) until the server starts
  again and reads it.

### Results

Run on 2026-12-28 and 2026-12-29 with TLC 2.19 (tla2tools 1.7.4) on Java 21, twelve cores.

| Check | Result | States | Time |
|---|---|---|---|
| `Pairing.cfg`: `StateOK` and S1 to S7 | no violation | 11,207,954 | 88 s |
| `PairingNumber.cfg`: `TypeOK`, L1, and `OldestFirst` | no violation | 397,240 | 20 s |
| `PairingPaired.cfg`: `TypeOK` and L2 | no violation | 632,836 | 21 s |

The checker stores a fingerprint of each state, not the state. Its own estimate of the chance that it missed a state
because two fingerprints were equal is below 1 in 1,000 for every run named here.

### Witnesses

A property that holds says little when the model cannot reach the states that it is about. Each witness is a config
whose only invariant says that a goal is never reached; the checker must find a violation. All seventeen do. They use
the bounds of `Pairing.cfg`, except where the table says otherwise.

| Config | The model reaches a state where | For |
|---|---|---|
| `PairingNeverKeyToWall.cfg` | a wall got a key | S1, L2 |
| `PairingNeverKeyToIntruder.cfg` | the owner typed an intruder's number, and the intruder got a key | S1, S3 |
| `PairingNeverTwoKeys.cfg` | two keys went out | S1 |
| `PairingNeverNumberAgain.cfg` | with one number and no stop of the server: it was used, and a later connection shows it again | S2 |
| `PairingNeverFourConnections.cfg` | two connections got a key and went, and two more wait | the bounds |
| `PairingNeverSignedWaits.cfg` | a connection waits with a number while another is signed in under the same id | S3 |
| `PairingNeverIneligible.cfg` | a connection that cannot take a key waits | S3, L1 |
| `PairingNeverRevokedOffer.cfg` | a wall is paired again while an offer to it is out | S4 |
| `PairingNeverPaired.cfg` | a new key is _in use_ | S5 |
| `PairingNeverFirstPairing.cfg` | a wall that had no record is paired after one typed number, with no failed write and no stop | L2 |
| `PairingNeverReplaced.cfg` | the key of a paired wall was replaced, and the new one is _in use_ | S6 |
| `PairingNeverIntruderSigned.cfg` | an intruder holds a signed connection | S6 |
| `PairingNeverOrphan.cfg` | a waiting key has no record | S7 |
| `PairingNeverUndone.cfg` | a write failed and the waiting key was taken out again | S7 |
| `PairingNeverUndoFailed.cfg` | with two failed writes and one typed number: the record was not written, and the key could not be taken out again | S7 |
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
| A key that is in the file after a write that reported a failure is saved as _in use_ | S5 | violated |
| Pairing again takes back the offer but keeps the session and its connection | S6 | violated |
| The record of a new wall is written before its key | S7 | violated |
| The waiting key is taken out although the record reached the disk | S7 | violated |
| Pairing again writes the record | S7 | violated |
| Pairing again clears the old key but leaves its entry marked _in use_ | S7 | violated |
| The ration is never filled again | L1 | violated |
| The newest waiting connection gets the next number | L1, and `OldestFirst` | both violated |
| A signed connection does not mark the key _in use_ | L2 (`GetsPaired`, and `KeptKeyPairs`) | both violated |
| A wall with the key may stay away for ever | L2 (`KeptKeyPairs`) | violated |
| After the key is written, the pairing ends without `K`, and no write is said to have failed | L2 (`GetsPaired`) | violated |
| After the record of a new wall is written, no `K` is sent | L2 (`GetsPaired`) | violated; `KeptKeyPairs` holds, and the witness `PairingNeverFirstPairing.cfg` no longer reaches its goal |
| Pairing again ends after it took back an offer, and nothing is written | L2 (`GetsPaired`) | violated |
| A later pairing that replaces the wall's key no longer excuses the first one | L2 (`GetsPaired`) | violated: L2 holds only with that exception |
| A right number is refused when a second connection waits under the same id | `ShownNumberWorks` | violated |
| The same refusal, counted as a typed number | `ShownNumberWorks` | violated |
| After a record write that reported a failure, `K` is sent | `FaultStopsPairing` | violated |
| After a key write that reported a failure, the pairing goes on | `FaultStopsPairing` | violated |
| The failed undo is taken out of the model | the witness `PairingNeverUndoFailed.cfg` | no longer reaches its goal |
| A connection that cannot take a key gets a number | `NumberOnlyIfCanTake` | violated |
| A variable that only records history leaves its range | `TypeOK` | violated in `PairingPaired.cfg`; `StateOK` in `Pairing.cfg` does not see it, as the bounds say |

### What stays unverified

- **The code.** The model shows that the rules fit together. Whether the server follows them is a matter for its
  tests. `packages/server/test/hub-pairing.test.ts` replays the orders that matter here (a stop at each disk step of a
  first pairing and of pairing again, a failed write of each kind, pairing again with an offer out) against the real
  hub and the real files, and `wall-pairing.test.ts` does a pairing through the wall server.
- **S3 is thin in the model.** The model states the rule "a connection without a signature gets nothing of the show"
  and shows that trust by record breaks it. That every path of the server keeps the rule (the stream, `/alive`,
  `/firmware.bin`, `/film`, reports, the button) is a matter for the tests.
- **Measured time.** Ten minutes, fifteen minutes, and the ration of 600 are steps without a length here.
- **More than the bounds:** more than two waiting connections, two typed numbers, one stop, or one failed write in one
  run, and L1 and L2 beyond their smaller bounds.
- **Outside the model:** the cryptography, the dashboard and what it shows (also "did not finish" after two minutes),
  the brake on wrong numbers (rule 5), the `Host` name (rule 11), the wall's firmware beyond "takes the key and may
  fail to keep it", a server without the switch, and sign-in.
