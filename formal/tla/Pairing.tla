---- MODULE Pairing ----
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS Ids, Seed, Nums, NoNum, MaxWaiting, Ration, MaxKeys, MaxSubmits, MaxCrashes, MaxFails, MaxOffers

ASSUME MaxKeys >= MaxSubmits + 1

VARIABLES vault, rec, wkey, ikeys, room, retired, issued, sess, stream, pc, cur, typed, nextKey, submits,
          crashes, fails, offers, hot, reused, spent, wrongK, sent, kTo, badK, signed, lost, hadRec, hadKey,
          recWrites, leak, excuse

vars == <<vault, rec, wkey, ikeys, room, retired, issued, sess, stream, pc, cur, typed, nextKey, submits,
          crashes, fails, offers, hot, reused, spent, wrongK, sent, kTo, badK, signed, lost, hadRec, hadKey,
          recWrites, leak, excuse>>

files == <<vault, rec>>
device == <<wkey, ikeys>>
numbers == <<retired, issued, hot, reused, spent>>
links == <<sess, stream>>
step == <<pc, cur, typed>>
counts == <<submits, crashes, fails, offers>>
start == <<hadRec, hadKey>>
sending == <<wrongK, sent, kTo, badK>>

Owners == {"wall", "intruder"}
Keys == 1..MaxKeys
NoKey == 0
NoVault == [s |-> "none", k |-> NoKey]
NoSess == [k |-> NoKey, o |-> FALSE]
Place == [id : Ids, own : Owners, elig : BOOLEAN, num : Nums \cup {NoNum}]

Places == DOMAIN room
Queued == {i \in Places : room[i].elig /\ room[i].num = NoNum}
Shown == {room[i].num : i \in Places} \ {NoNum}
First(S) == CHOOSE i \in S : \A j \in S : i <= j
Without(i) == SubSeq(room, 1, i - 1) \o SubSeq(room, i + 1, Len(room))
TargetId == room[cur].id
TrustsUnsigned(i) == FALSE
Excused == IF room[cur].own = "wall" THEN [excuse EXCEPT ![TargetId] = TRUE] ELSE excuse
Perms == Permutations(Nums)
SafetyView == <<vault, rec, wkey, ikeys, room, retired, issued, sess, stream, pc, cur, typed, nextKey, submits,
                crashes, fails, offers, hot, reused, spent, wrongK, badK, signed, lost, hadRec, hadKey, recWrites,
                leak>>

StateOK ==
  /\ vault \in [Ids -> [s : {"none", "waiting", "inuse"}, k : Keys \cup {NoKey}]]
  /\ rec \in [Ids -> BOOLEAN]
  /\ wkey \in [Ids -> Keys \cup {NoKey}]
  /\ ikeys \subseteq Keys
  /\ room \in Seq(Place)
  /\ Len(room) <= MaxWaiting
  /\ retired \subseteq Nums
  /\ issued \in 0..Ration
  /\ sess \in [Ids -> [k : Keys \cup {NoKey}, o : BOOLEAN]]
  /\ stream \in [Ids -> {"none", "wall", "intruder"}]
  /\ pc \in {"idle", "revoke", "saveKey", "saveRec", "undoKey", "sendK"}
  /\ cur \in 0..MaxWaiting
  /\ (pc = "idle") = (cur = 0)
  /\ cur # 0 => cur \in Places
  /\ typed \in Nums \cup {NoNum}
  /\ nextKey \in 2..(MaxKeys + 1)
  /\ submits \in 0..MaxSubmits
  /\ crashes \in 0..MaxCrashes
  /\ fails \in 0..MaxFails
  /\ offers \in 0..MaxOffers
  /\ hot \subseteq Nums
  /\ spent \subseteq Nums
  /\ {reused, wrongK, badK, leak} \subseteq BOOLEAN
  /\ {signed, lost, hadRec, hadKey} \subseteq [Ids -> BOOLEAN]
  /\ recWrites \in [Ids -> 0..MaxSubmits]

HistoryOK ==
  /\ sent \in 0..MaxSubmits
  /\ kTo \subseteq Owners
  /\ excuse \in [Ids -> BOOLEAN]

TypeOK == StateOK /\ HistoryOK

Init ==
  \E mode \in {"new", "paired", "lost"} :
    /\ vault = [i \in Ids |-> IF i = Seed /\ mode = "paired" THEN [s |-> "inuse", k |-> 1] ELSE NoVault]
    /\ rec = [i \in Ids |-> i = Seed /\ mode # "new"]
    /\ wkey = [i \in Ids |-> IF i = Seed /\ mode = "paired" THEN 1 ELSE NoKey]
    /\ signed = [i \in Ids |-> i = Seed /\ mode = "paired"]
    /\ lost = [i \in Ids |-> i = Seed /\ mode = "lost"]
    /\ hadRec = [i \in Ids |-> i = Seed /\ mode # "new"]
    /\ hadKey = [i \in Ids |-> i = Seed /\ mode = "paired"]
    /\ ikeys = {}
    /\ room = <<>>
    /\ retired = {}
    /\ issued = 0
    /\ sess = [i \in Ids |-> NoSess]
    /\ stream = [i \in Ids |-> "none"]
    /\ pc = "idle"
    /\ cur = 0
    /\ typed = NoNum
    /\ nextKey = 2
    /\ submits = 0
    /\ crashes = 0
    /\ fails = 0
    /\ offers = 0
    /\ hot = {}
    /\ reused = FALSE
    /\ spent = {}
    /\ wrongK = FALSE
    /\ sent = 0
    /\ kTo = {}
    /\ badK = FALSE
    /\ recWrites = [i \in Ids |-> 0]
    /\ leak = FALSE
    /\ excuse = [i \in Ids |-> FALSE]

OpenUnsigned(o, id, e) ==
  /\ pc = "idle"
  /\ Len(room) < MaxWaiting
  /\ e \/ (o = "intruder" /\ id = Seed)
  /\ o = "wall" => /\ wkey[id] = NoKey
                   /\ \A i \in Places : ~(room[i].own = "wall" /\ room[i].id = id)
  /\ room' = Append(room, [id |-> id, own |-> o, elig |-> e, num |-> NoNum])
  /\ UNCHANGED <<files, device, numbers, links, step, nextKey, counts, sending, signed, lost, start, recWrites,
                 leak, excuse>>

Allocate ==
  /\ pc = "idle"
  /\ Queued # {}
  /\ issued < Ration
  /\ \E n \in Nums \ (retired \cup Shown) :
       /\ room' = [room EXCEPT ![First(Queued)].num = n]
       /\ reused' = (reused \/ n \in hot)
       /\ hot' = hot \cup {n}
       /\ spent' = spent \ {n}
  /\ issued' = issued + 1
  /\ UNCHANGED <<files, device, retired, links, step, nextKey, counts, sending, signed, lost, start, recWrites,
                 leak, excuse>>

Close(i) ==
  /\ pc = "idle"
  /\ i \in Places
  /\ room' = Without(i)
  /\ retired' = IF room[i].num = NoNum THEN retired ELSE retired \cup {room[i].num}
  /\ UNCHANGED <<files, device, issued, hot, reused, spent, links, step, nextKey, counts, sending, signed, lost,
                 start, recWrites, leak, excuse>>

ServeUnsigned(i) ==
  /\ pc = "idle"
  /\ i \in Places
  /\ leak' = (leak \/ TrustsUnsigned(i))
  /\ UNCHANGED <<files, device, room, numbers, links, step, nextKey, counts, sending, signed, lost, start,
                 recWrites, excuse>>

Refill ==
  /\ issued > 0
  /\ issued' = 0
  /\ UNCHANGED <<files, device, room, retired, hot, reused, spent, links, step, nextKey, counts, sending, signed,
                 lost, start, recWrites, leak, excuse>>

Expire(n) ==
  /\ n \in hot
  /\ n \notin Shown
  /\ retired' = retired \ {n}
  /\ hot' = hot \ {n}
  /\ spent' = spent \ {n}
  /\ UNCHANGED <<files, device, room, issued, reused, links, step, nextKey, counts, sending, signed, lost,
                 start, recWrites, leak, excuse>>

Accepts(id, k) ==
  /\ k # NoKey
  /\ rec[id]
  /\ vault[id].k = k
  /\ vault[id].s \in {"waiting", "inuse"}

SignedOk(id, o, k) ==
  /\ pc = "idle"
  /\ Accepts(id, k)
  /\ vault' = [vault EXCEPT ![id].s = "inuse"]
  /\ sess' = [sess EXCEPT ![id] = [k |-> k, o |-> FALSE]]
  /\ stream' = [stream EXCEPT ![id] = o]
  /\ signed' = [signed EXCEPT ![id] = TRUE]
  /\ UNCHANGED <<rec, device, room, numbers, step, nextKey, counts, sending, lost, start, recWrites, leak,
                 excuse>>

SignedRefused(id, k) ==
  /\ pc = "idle"
  /\ Accepts(id, k)
  /\ vault[id].s = "waiting"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ UNCHANGED <<files, device, room, numbers, links, step, nextKey, submits, crashes, offers, sending, signed,
                 lost, start, recWrites, leak, excuse>>

WallSigns(id) == SignedOk(id, "wall", wkey[id])

IntruderSigns(id) == \E k \in ikeys : SignedOk(id, "intruder", k)

SignRefused(id) == SignedRefused(id, wkey[id]) \/ \E k \in ikeys : SignedRefused(id, k)

CloseSigned(id) ==
  /\ pc = "idle"
  /\ stream[id] # "none"
  /\ stream' = [stream EXCEPT ![id] = "none"]
  /\ UNCHANGED <<files, device, room, numbers, sess, step, nextKey, counts, sending, signed, lost, start,
                 recWrites, leak, excuse>>

MakeOffer(id) ==
  /\ pc = "idle"
  /\ stream[id] # "none"
  /\ sess[id].k # NoKey
  /\ ~sess[id].o
  /\ offers < MaxOffers
  /\ sess' = [sess EXCEPT ![id].o = TRUE]
  /\ offers' = offers + 1
  /\ UNCHANGED <<files, device, room, numbers, stream, step, nextKey, submits, crashes, fails, sending, signed,
                 lost, start, recWrites, leak, excuse>>

ForgetKey(id) ==
  /\ wkey[id] # NoKey
  /\ wkey' = [wkey EXCEPT ![id] = NoKey]
  /\ excuse' = [excuse EXCEPT ![id] = TRUE]
  /\ UNCHANGED <<files, ikeys, room, numbers, links, step, nextKey, counts, sending, signed, lost, start,
                 recWrites, leak>>

Submit(n, again) ==
  /\ pc = "idle"
  /\ submits < MaxSubmits
  /\ LET hit == {i \in Places : room[i].num = n}
     IN IF hit = {} \/ (\E i \in hit : rec[room[i].id] /\ ~again)
        THEN UNCHANGED <<step, submits, excuse>>
        ELSE /\ cur' = First(hit)
             /\ typed' = n
             /\ submits' = submits + 1
             /\ pc' = IF rec[room[First(hit)].id] THEN "revoke" ELSE "saveKey"
             /\ excuse' = IF room[First(hit)].own = "wall"
                          THEN [excuse EXCEPT ![room[First(hit)].id] = FALSE]
                          ELSE excuse
  /\ UNCHANGED <<files, device, room, numbers, links, nextKey, crashes, fails, offers, sending, signed, lost,
                 start, recWrites, leak>>

Revoke ==
  /\ pc = "revoke"
  /\ sess' = [sess EXCEPT ![TargetId] = NoSess]
  /\ stream' = [stream EXCEPT ![TargetId] = "none"]
  /\ pc' = "saveKey"
  /\ UNCHANGED <<files, device, room, numbers, cur, typed, nextKey, counts, sending, signed, lost, start,
                 recWrites, leak, excuse>>

SaveKeyOk ==
  /\ pc = "saveKey"
  /\ nextKey <= MaxKeys
  /\ vault' = [vault EXCEPT ![TargetId] = [s |-> "waiting", k |-> nextKey]]
  /\ signed' = [signed EXCEPT ![TargetId] = FALSE]
  /\ lost' = [lost EXCEPT ![TargetId] = FALSE]
  /\ nextKey' = nextKey + 1
  /\ pc' = IF rec[TargetId] THEN "sendK" ELSE "saveRec"
  /\ excuse' = IF room[cur].own = "wall" THEN excuse ELSE [excuse EXCEPT ![TargetId] = TRUE]
  /\ UNCHANGED <<rec, device, room, numbers, links, cur, typed, counts, sending, start, recWrites, leak>>

Stop ==
  /\ pc' = "idle"
  /\ cur' = 0
  /\ typed' = NoNum

SaveKeyFail ==
  /\ pc = "saveKey"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ excuse' = Excused
  /\ Stop
  /\ UNCHANGED <<files, device, room, numbers, links, nextKey, submits, crashes, offers, sending, signed, lost,
                 start, recWrites, leak>>

SaveKeyLanded ==
  /\ pc = "saveKey"
  /\ nextKey <= MaxKeys
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ vault' = [vault EXCEPT ![TargetId] = [s |-> "waiting", k |-> nextKey]]
  /\ signed' = [signed EXCEPT ![TargetId] = FALSE]
  /\ lost' = [lost EXCEPT ![TargetId] = FALSE]
  /\ nextKey' = nextKey + 1
  /\ excuse' = [excuse EXCEPT ![TargetId] = TRUE]
  /\ Stop
  /\ UNCHANGED <<rec, device, room, numbers, links, submits, crashes, offers, sending, start, recWrites, leak>>

SaveRecOk ==
  /\ pc = "saveRec"
  /\ rec' = [rec EXCEPT ![TargetId] = TRUE]
  /\ recWrites' = [recWrites EXCEPT ![TargetId] = @ + 1]
  /\ pc' = "sendK"
  /\ UNCHANGED <<vault, device, room, numbers, links, cur, typed, nextKey, counts, sending, signed, lost, start,
                 leak, excuse>>

SaveRecLanded ==
  /\ pc = "saveRec"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ rec' = [rec EXCEPT ![TargetId] = TRUE]
  /\ recWrites' = [recWrites EXCEPT ![TargetId] = @ + 1]
  /\ excuse' = Excused
  /\ Stop
  /\ UNCHANGED <<vault, device, room, numbers, links, nextKey, submits, crashes, offers, sending, signed, lost,
                 start, leak>>

SaveRecFail ==
  /\ pc = "saveRec"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ excuse' = Excused
  /\ pc' = "undoKey"
  /\ UNCHANGED <<files, device, room, numbers, links, cur, typed, nextKey, submits, crashes, offers, sending,
                 signed, lost, start, recWrites, leak>>

UndoKeyOk ==
  /\ pc = "undoKey"
  /\ vault' = [vault EXCEPT ![TargetId] = NoVault]
  /\ Stop
  /\ UNCHANGED <<rec, device, room, numbers, links, nextKey, counts, sending, signed, lost, start, recWrites,
                 leak, excuse>>

UndoKeyFail ==
  /\ pc = "undoKey"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ Stop
  /\ UNCHANGED <<files, device, room, numbers, links, nextKey, submits, crashes, offers, sending, signed, lost,
                 start, recWrites, leak, excuse>>

SendK(keeps) ==
  /\ pc = "sendK"
  /\ wrongK' = (wrongK \/ room[cur].num # typed \/ typed \in spent)
  /\ spent' = spent \cup {typed}
  /\ sent' = sent + 1
  /\ kTo' = kTo \cup {room[cur].own}
  /\ badK' = (badK \/ sess[TargetId].o)
  /\ room' = Without(cur)
  /\ retired' = retired \cup {room[cur].num}
  /\ IF room[cur].own = "wall"
     THEN /\ wkey' = IF keeps THEN [wkey EXCEPT ![TargetId] = vault[TargetId].k] ELSE wkey
          /\ UNCHANGED ikeys
     ELSE /\ ikeys' = IF keeps THEN ikeys \cup {vault[TargetId].k} ELSE ikeys
          /\ UNCHANGED wkey
  /\ excuse' = IF keeps THEN excuse ELSE Excused
  /\ Stop
  /\ UNCHANGED <<files, issued, hot, reused, links, nextKey, counts, signed, lost, start, recWrites, leak>>

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ room' = <<>>
  /\ retired' = {}
  /\ hot' = {}
  /\ spent' = {}
  /\ issued' = 0
  /\ sess' = [i \in Ids |-> NoSess]
  /\ stream' = [i \in Ids |-> "none"]
  /\ excuse' = IF pc = "idle" THEN excuse ELSE Excused
  /\ Stop
  /\ UNCHANGED <<files, device, reused, nextKey, submits, fails, offers, sending, signed, lost, start, recWrites,
                 leak>>

PairStep ==
  \/ Revoke
  \/ SaveKeyOk
  \/ SaveRecOk
  \/ UndoKeyOk
  \/ \E keeps \in BOOLEAN : SendK(keeps)

PairFault == SaveKeyFail \/ SaveKeyLanded \/ SaveRecLanded \/ SaveRecFail \/ UndoKeyFail

Next ==
  \/ \E o \in Owners, id \in Ids, e \in BOOLEAN : OpenUnsigned(o, id, e)
  \/ Allocate
  \/ \E i \in 1..MaxWaiting : Close(i) \/ ServeUnsigned(i)
  \/ Refill
  \/ \E n \in Nums : Expire(n) \/ \E again \in BOOLEAN : Submit(n, again)
  \/ \E id \in Ids :
       WallSigns(id) \/ IntruderSigns(id) \/ SignRefused(id) \/ CloseSigned(id) \/ MakeOffer(id) \/ ForgetKey(id)
  \/ PairStep
  \/ PairFault
  \/ Crash

Fairness ==
  /\ WF_vars(Allocate)
  /\ WF_vars(Refill)
  /\ \A n \in Nums : WF_vars(Expire(n))
  /\ WF_vars(PairStep)
  /\ \A id \in Ids : WF_vars(WallSigns(id))

Spec == Init /\ [][Next]_vars /\ Fairness

KeyOnlyToTyped == ~wrongK

NumberNamesOne ==
  /\ ~reused
  /\ \A i, j \in Places : (i # j /\ room[i].num # NoNum) => room[i].num # room[j].num

NoShowUnsigned ==
  /\ ~leak
  /\ \A id \in Ids : stream[id] # "none" => sess[id].k # NoKey
  /\ \A id \in Ids : sess[id].o => sess[id].k # NoKey

NoKeyWhileOffer == ~badK

PairedOnlyAfterSigned == \A id \in Ids : vault[id].s = "inuse" => signed[id]

OldKeyDead == \A id \in Ids : sess[id].k # NoKey => (rec[id] /\ sess[id].k = vault[id].k)

NoHalfChange ==
  /\ \A id \in Ids : (vault[id].s = "none") = (vault[id].k = NoKey)
  /\ \A id \in Ids : rec[id] => (vault[id].k # NoKey \/ lost[id])
  /\ \A id \in Ids : recWrites[id] <= (IF hadRec[id] THEN 0 ELSE 1)

NumberOnlyIfCanTake == \A i \in Places : room[i].num # NoNum => room[i].elig

ShownNumberWorks ==
  (pc = "idle" /\ submits < MaxSubmits) =>
    \A n \in Shown :
      ENABLED (Submit(n, TRUE)
               /\ pc' \in {"revoke", "saveKey"}
               /\ typed' = n
               /\ cur' \in Places
               /\ room[cur'].num = n)

FaultStopsPairing == ~ENABLED (PairFault /\ pc' \notin {"idle", "undoKey"})

WallQueued(id) == \E i \in Queued : room[i].own = "wall" /\ room[i].id = id

GetsNumber == \A id \in Ids : WallQueued(id) ~> ~WallQueued(id)

OldestFirst ==
  [][\A i \in Places :
       (Len(room') = Len(room) /\ room[i].num = NoNum /\ room'[i].num # NoNum)
         => \A j \in 1..(i - 1) : j \notin Queued]_vars

Typed(id) == pc # "idle" /\ room[cur].id = id /\ room[cur].own = "wall"

Paired(id) == wkey[id] # NoKey /\ vault[id].s = "inuse" /\ vault[id].k = wkey[id]

GetsPaired == \A id \in Ids : Typed(id) ~> (Paired(id) \/ excuse[id])

KeptKeyPairs ==
  \A id \in Ids :
    (rec[id] /\ vault[id].s = "waiting" /\ wkey[id] = vault[id].k)
      ~> (vault[id].s = "inuse" \/ wkey[id] # vault[id].k)

NeverKeyToWall == "wall" \notin kTo
NeverKeyToIntruder == "intruder" \notin kTo
NeverTwoKeys == sent < 2
NeverNumberAgain == ~(sent > 0 /\ Shown # {})
NeverFourConnections == ~(sent = 2 /\ Len(room) = MaxWaiting)
NeverIneligible == \A i \in Places : room[i].elig
NeverSignedWaits == \A i \in Places : stream[room[i].id] = "none" \/ room[i].num = NoNum
NeverRevokedOffer == ~(pc = "revoke" /\ sess[TargetId].o)
NeverPaired == \A id \in Ids : ~(vault[id].s = "inuse" /\ vault[id].k # 1)
NeverFirstPairing == \A id \in Ids : ~(~hadRec[id] /\ Paired(id) /\ fails = 0 /\ crashes = 0 /\ submits = 1)
NeverReplaced == ~(hadKey[Seed] /\ vault[Seed].s = "inuse" /\ vault[Seed].k > 1)
NeverRecoveredLost == ~(hadRec[Seed] /\ ~hadKey[Seed] /\ vault[Seed].s = "inuse")
NeverOrphan == \A id \in Ids : ~(vault[id].s = "waiting" /\ ~rec[id] /\ pc = "idle")
NeverUndone == ~(fails > 0 /\ pc = "idle" /\ nextKey > 2 /\ \A id \in Ids : vault[id].k < 2)
NeverUndoFailed == ~(fails = 2 /\ crashes = 0 /\ submits = 1 /\ pc = "idle" /\ \E id \in Ids : vault[id].s = "waiting" /\ ~rec[id])
NeverStarved == ~(Cardinality(Queued) = 2 /\ issued = Ration)
NeverIntruderSigned == \A id \in Ids : stream[id] # "intruder"
====
