---- MODULE Pairing ----
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Ids, Seed, Nums, NoNum, MaxOpens, MaxWaiting, Ration, MaxKeys, MaxSubmits, MaxCrashes, MaxFails,
          MaxOffers

VARIABLES vault, rec, wkey, ikeys, st, wid, own, elig, num, retired, issued, sess, stream, pc, cur, typed,
          nextInst, nextKey, submits, crashes, fails, offers, hot, reused, kSent, wrongK, badK, signed, lostInit,
          hadRec, recWrites, leak

vars == <<vault, rec, wkey, ikeys, st, wid, own, elig, num, retired, issued, sess, stream, pc, cur, typed,
          nextInst, nextKey, submits, crashes, fails, offers, hot, reused, kSent, wrongK, badK, signed, lostInit,
          hadRec, recWrites, leak>>

files == <<vault, rec>>
device == <<wkey, ikeys>>
rooms == <<st, wid, own, elig, num, nextInst>>
counts == <<submits, crashes, fails, offers>>
ghosts == <<reused, kSent, wrongK, badK, signed, lostInit, hadRec, recWrites, leak>>

Insts == 1..MaxOpens
Keys == 1..MaxKeys
NoKey == 0
NoVault == [s |-> "none", k |-> NoKey]
NoSess == [k |-> NoKey, o |-> FALSE]

Waiting == {i \in Insts : st[i] = "waiting"}
Queued == {i \in Waiting : elig[i] /\ num[i] = NoNum}
Shown == {num[i] : i \in Waiting} \ {NoNum}
Oldest(S) == CHOOSE i \in S : \A j \in S : i <= j
Target == cur
TargetId == wid[cur]
Blank(f, i, v) == [f EXCEPT ![i] = v]
Perms == Permutations(Nums)
TrustsUnsigned(i) == FALSE

TypeOK ==
  /\ vault \in [Ids -> [s : {"none", "waiting", "inuse"}, k : Keys \cup {NoKey}]]
  /\ rec \in [Ids -> BOOLEAN]
  /\ wkey \in [Ids -> Keys \cup {NoKey}]
  /\ ikeys \subseteq Keys
  /\ st \in [Insts -> {"unused", "waiting", "closed"}]
  /\ wid \in [Insts -> Ids]
  /\ own \in [Insts -> {"wall", "intruder"}]
  /\ elig \in [Insts -> BOOLEAN]
  /\ num \in [Insts -> Nums \cup {NoNum}]
  /\ retired \subseteq Nums
  /\ issued \in 0..Ration
  /\ sess \in [Ids -> [k : Keys \cup {NoKey}, o : BOOLEAN]]
  /\ stream \in [Ids -> {"none", "wall", "intruder"}]
  /\ pc \in {"idle", "revoke", "saveKey", "saveRec", "undoKey", "sendK"}
  /\ cur \in Insts
  /\ typed \in Nums \cup {NoNum}
  /\ nextInst \in 1..(MaxOpens + 1)
  /\ nextKey \in 2..(MaxKeys + 1)
  /\ hot \subseteq Nums
  /\ kSent \subseteq (Insts \X Keys \X {"wall", "intruder"})
  /\ signed \in [Ids -> BOOLEAN]

Init ==
  \E mode \in {"new", "paired", "lost"} :
    /\ vault = [i \in Ids |-> IF i = Seed /\ mode = "paired" THEN [s |-> "inuse", k |-> 1] ELSE NoVault]
    /\ rec = [i \in Ids |-> i = Seed /\ mode # "new"]
    /\ wkey = [i \in Ids |-> IF i = Seed /\ mode = "paired" THEN 1 ELSE NoKey]
    /\ signed = [i \in Ids |-> i = Seed /\ mode = "paired"]
    /\ lostInit = [i \in Ids |-> i = Seed /\ mode = "lost"]
    /\ hadRec = [i \in Ids |-> i = Seed /\ mode # "new"]
    /\ ikeys = {}
    /\ st = [i \in Insts |-> "unused"]
    /\ wid = [i \in Insts |-> Seed]
    /\ own = [i \in Insts |-> "wall"]
    /\ elig = [i \in Insts |-> FALSE]
    /\ num = [i \in Insts |-> NoNum]
    /\ retired = {}
    /\ issued = 0
    /\ sess = [i \in Ids |-> NoSess]
    /\ stream = [i \in Ids |-> "none"]
    /\ pc = "idle"
    /\ cur = 1
    /\ typed = NoNum
    /\ nextInst = 1
    /\ nextKey = 2
    /\ submits = 0
    /\ crashes = 0
    /\ fails = 0
    /\ offers = 0
    /\ hot = {}
    /\ reused = FALSE
    /\ kSent = {}
    /\ wrongK = FALSE
    /\ recWrites = [i \in Ids |-> 0]
    /\ badK = FALSE
    /\ leak = FALSE

OpenUnsigned(o, id, e) ==
  /\ pc = "idle"
  /\ nextInst <= MaxOpens
  /\ Cardinality(Waiting) < MaxWaiting
  /\ o = "wall" => /\ e
                   /\ wkey[id] = NoKey
                   /\ \A i \in Waiting : ~(own[i] = "wall" /\ wid[i] = id)
  /\ st' = [st EXCEPT ![nextInst] = "waiting"]
  /\ wid' = [wid EXCEPT ![nextInst] = id]
  /\ own' = [own EXCEPT ![nextInst] = o]
  /\ elig' = [elig EXCEPT ![nextInst] = e]
  /\ nextInst' = nextInst + 1
  /\ UNCHANGED <<files, device, num, retired, issued, sess, stream, pc, cur, typed, nextKey, counts, hot,
                 ghosts>>

Allocate ==
  /\ pc = "idle"
  /\ Queued # {}
  /\ issued < Ration
  /\ \E n \in Nums \ (retired \cup Shown) :
       /\ num' = [num EXCEPT ![Oldest(Queued)] = n]
       /\ reused' = (reused \/ n \in hot)
       /\ hot' = hot \cup {n}
  /\ issued' = issued + 1
  /\ UNCHANGED <<files, device, st, wid, own, elig, nextInst, retired, sess, stream, pc, cur, typed, nextKey,
                 counts, kSent, wrongK, badK, signed, lostInit, hadRec, recWrites, leak>>

Close(i) ==
  /\ pc = "idle"
  /\ st[i] = "waiting"
  /\ st' = [st EXCEPT ![i] = "closed"]
  /\ wid' = Blank(wid, i, Seed)
  /\ own' = Blank(own, i, "wall")
  /\ elig' = Blank(elig, i, FALSE)
  /\ num' = Blank(num, i, NoNum)
  /\ retired' = IF num[i] = NoNum THEN retired ELSE retired \cup {num[i]}
  /\ UNCHANGED <<files, device, nextInst, issued, sess, stream, pc, cur, typed, nextKey, counts, hot, ghosts>>

ServeUnsigned(i) ==
  /\ pc = "idle"
  /\ st[i] = "waiting"
  /\ leak' = (leak \/ TrustsUnsigned(i))
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, pc, cur, typed, nextKey, counts, hot,
                 reused, kSent, wrongK, badK, signed, lostInit, hadRec, recWrites>>

Refill ==
  /\ issued > 0
  /\ issued' = 0
  /\ UNCHANGED <<files, device, rooms, retired, sess, stream, pc, cur, typed, nextKey, counts, hot, ghosts>>

Expire(n) ==
  /\ n \in hot
  /\ n \notin Shown
  /\ retired' = retired \ {n}
  /\ hot' = hot \ {n}
  /\ UNCHANGED <<files, device, rooms, issued, sess, stream, pc, cur, typed, nextKey, counts, ghosts>>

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
  /\ UNCHANGED <<rec, device, rooms, retired, issued, pc, cur, typed, nextKey, counts, hot, reused, kSent,
                 wrongK, badK, lostInit, hadRec, recWrites, leak>>

SignedRefused(id, k) ==
  /\ pc = "idle"
  /\ Accepts(id, k)
  /\ vault[id].s = "waiting"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, pc, cur, typed, nextKey, submits, crashes,
                 offers, hot, ghosts>>

WallSigns(id) == SignedOk(id, "wall", wkey[id])

IntruderSigns(id) == \E k \in ikeys : SignedOk(id, "intruder", k)

SignRefused(id) == SignedRefused(id, wkey[id]) \/ \E k \in ikeys : SignedRefused(id, k)

CloseSigned(id) ==
  /\ pc = "idle"
  /\ stream[id] # "none"
  /\ stream' = [stream EXCEPT ![id] = "none"]
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, pc, cur, typed, nextKey, counts, hot, ghosts>>

MakeOffer(id) ==
  /\ pc = "idle"
  /\ stream[id] # "none"
  /\ sess[id].k # NoKey
  /\ ~sess[id].o
  /\ offers < MaxOffers
  /\ sess' = [sess EXCEPT ![id].o = TRUE]
  /\ offers' = offers + 1
  /\ UNCHANGED <<files, device, rooms, retired, issued, stream, pc, cur, typed, nextKey, submits, crashes, fails,
                 hot, ghosts>>

ForgetKey(id) ==
  /\ wkey[id] # NoKey
  /\ wkey' = [wkey EXCEPT ![id] = NoKey]
  /\ UNCHANGED <<files, ikeys, rooms, retired, issued, sess, stream, pc, cur, typed, nextKey, counts, hot,
                 ghosts>>

Submit(n, again) ==
  /\ pc = "idle"
  /\ submits < MaxSubmits
  /\ LET hit == {i \in Waiting : num[i] = n}
     IN IF hit = {} \/ (\E i \in hit : rec[wid[i]] /\ ~again)
        THEN UNCHANGED <<pc, cur, typed, submits>>
        ELSE /\ cur' = Oldest(hit)
             /\ typed' = n
             /\ submits' = submits + 1
             /\ pc' = IF rec[wid[Oldest(hit)]] THEN "revoke" ELSE "saveKey"
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, nextKey, crashes, fails, offers, hot,
                 ghosts>>

Revoke ==
  /\ pc = "revoke"
  /\ sess' = [sess EXCEPT ![TargetId] = NoSess]
  /\ stream' = [stream EXCEPT ![TargetId] = "none"]
  /\ pc' = "saveKey"
  /\ UNCHANGED <<files, device, rooms, retired, issued, cur, typed, nextKey, counts, hot, ghosts>>

SaveKeyOk ==
  /\ pc = "saveKey"
  /\ nextKey <= MaxKeys
  /\ vault' = [vault EXCEPT ![TargetId] = [s |-> "waiting", k |-> nextKey]]
  /\ signed' = [signed EXCEPT ![TargetId] = FALSE]
  /\ nextKey' = nextKey + 1
  /\ pc' = IF rec[TargetId] THEN "sendK" ELSE "saveRec"
  /\ UNCHANGED <<rec, device, rooms, retired, issued, sess, stream, cur, typed, counts, hot, reused, kSent,
                 wrongK, badK, lostInit, hadRec, recWrites, leak>>

SaveKeyFail ==
  /\ pc = "saveKey"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ pc' = "idle"
  /\ cur' = 1
  /\ typed' = NoNum
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, nextKey, submits, crashes,
                 offers, hot, ghosts>>

SaveRecOk ==
  /\ pc = "saveRec"
  /\ rec' = [rec EXCEPT ![TargetId] = TRUE]
  /\ recWrites' = [recWrites EXCEPT ![TargetId] = @ + 1]
  /\ pc' = "sendK"
  /\ UNCHANGED <<vault, device, rooms, retired, issued, sess, stream, cur, typed, nextKey, counts, hot, reused,
                 kSent, wrongK, badK, signed, lostInit, hadRec, leak>>

SaveRecLanded ==
  /\ pc = "saveRec"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ rec' = [rec EXCEPT ![TargetId] = TRUE]
  /\ recWrites' = [recWrites EXCEPT ![TargetId] = @ + 1]
  /\ pc' = "sendK"
  /\ UNCHANGED <<vault, device, rooms, retired, issued, sess, stream, cur, typed, nextKey, submits, crashes,
                 offers, hot, reused, kSent, wrongK, badK, signed, lostInit, hadRec, leak>>

SaveRecFail ==
  /\ pc = "saveRec"
  /\ fails < MaxFails
  /\ fails' = fails + 1
  /\ pc' = "undoKey"
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, cur, typed, nextKey, submits, crashes,
                 offers, hot, ghosts>>

UndoKeyOk ==
  /\ pc = "undoKey"
  /\ vault' = [vault EXCEPT ![TargetId] = NoVault]
  /\ pc' = "idle"
  /\ cur' = 1
  /\ typed' = NoNum
  /\ UNCHANGED <<rec, device, rooms, retired, issued, sess, stream, nextKey, counts, hot, ghosts>>

UndoKeyFail ==
  /\ pc = "undoKey"
  /\ pc' = "idle"
  /\ cur' = 1
  /\ typed' = NoNum
  /\ UNCHANGED <<files, device, rooms, retired, issued, sess, stream, nextKey, counts, hot, ghosts>>

SendK(keeps) ==
  /\ pc = "sendK"
  /\ kSent' = kSent \cup {<<Target, vault[TargetId].k, own[Target]>>}
  /\ wrongK' = (wrongK \/ st[Target] # "waiting" \/ num[Target] # typed \/ \E t \in kSent : t[1] = Target)
  /\ badK' = (badK \/ sess[TargetId].o)
  /\ st' = [st EXCEPT ![Target] = "closed"]
  /\ wid' = Blank(wid, Target, Seed)
  /\ own' = Blank(own, Target, "wall")
  /\ elig' = Blank(elig, Target, FALSE)
  /\ num' = Blank(num, Target, NoNum)
  /\ retired' = retired \cup {num[Target]}
  /\ IF own[Target] = "wall"
     THEN /\ wkey' = IF keeps THEN [wkey EXCEPT ![TargetId] = vault[TargetId].k] ELSE wkey
          /\ UNCHANGED ikeys
     ELSE /\ ikeys' = IF keeps THEN ikeys \cup {vault[TargetId].k} ELSE ikeys
          /\ UNCHANGED wkey
  /\ pc' = "idle"
  /\ cur' = 1
  /\ typed' = NoNum
  /\ UNCHANGED <<files, nextInst, issued, sess, stream, nextKey, counts, hot, reused, signed, lostInit, hadRec,
                 recWrites, leak>>

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ st' = [i \in Insts |-> IF st[i] = "waiting" THEN "closed" ELSE st[i]]
  /\ wid' = [i \in Insts |-> Seed]
  /\ own' = [i \in Insts |-> "wall"]
  /\ elig' = [i \in Insts |-> FALSE]
  /\ num' = [i \in Insts |-> NoNum]
  /\ retired' = {}
  /\ hot' = {}
  /\ issued' = 0
  /\ sess' = [i \in Ids |-> NoSess]
  /\ stream' = [i \in Ids |-> "none"]
  /\ pc' = "idle"
  /\ cur' = 1
  /\ typed' = NoNum
  /\ UNCHANGED <<files, device, nextInst, nextKey, submits, fails, offers, ghosts>>

PairStep ==
  \/ Revoke
  \/ SaveKeyOk
  \/ SaveRecOk
  \/ UndoKeyOk
  \/ \E keeps \in BOOLEAN : SendK(keeps)

PairFault == SaveKeyFail \/ SaveRecLanded \/ SaveRecFail \/ UndoKeyFail

Next ==
  \/ \E o \in {"wall", "intruder"}, id \in Ids, e \in BOOLEAN : OpenUnsigned(o, id, e)
  \/ Allocate
  \/ \E i \in Insts : Close(i) \/ ServeUnsigned(i)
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

KeyOnlyToTyped ==
  /\ ~wrongK
  /\ \A t, u \in kSent : (t[1] = u[1] \/ t[2] = u[2]) => t = u

NumberNamesOne ==
  /\ ~reused
  /\ \A i, j \in Waiting : (i # j /\ num[i] # NoNum) => num[i] # num[j]

NoShowUnsigned ==
  /\ ~leak
  /\ \A id \in Ids : stream[id] # "none" => sess[id].k # NoKey
  /\ \A id \in Ids : sess[id].o => sess[id].k # NoKey

NoKeyWhileOffer == ~badK

PairedOnlyAfterSigned == \A id \in Ids : vault[id].s = "inuse" => signed[id]

OldKeyDead == \A id \in Ids : sess[id].k # NoKey => (rec[id] /\ sess[id].k = vault[id].k)

NoHalfChange ==
  /\ \A id \in Ids : (rec[id] /\ vault[id].s = "none") => lostInit[id]
  /\ \A id \in Ids : recWrites[id] <= (IF hadRec[id] THEN 0 ELSE 1)

GetsNumber == \A i \in Insts : (i \in Queued) ~> (i \notin Queued)

OldestFirst ==
  [][\A i \in Insts : (num[i] = NoNum /\ num'[i] # NoNum) => \A j \in Queued : i <= j]_vars

GetsPaired ==
  \A id \in Ids :
    (rec[id] /\ vault[id].s = "waiting" /\ wkey[id] = vault[id].k)
      ~> (vault[id].s = "inuse" \/ wkey[id] # vault[id].k)

NeverKeyToWall == \A t \in kSent : t[3] # "wall"
NeverKeyToIntruder == \A t \in kSent : t[3] # "intruder"
NeverTwoKeys == Cardinality(kSent) < 2
NeverNumberAgain == ~((\E t \in kSent : t[1] = 1) /\ num[2] # NoNum)
NeverIneligible == \A i \in Waiting : elig[i]
NeverSignedWaits == \A i \in Waiting : stream[wid[i]] = "none" \/ num[i] = NoNum
NeverRevokedOffer == ~(pc = "revoke" /\ sess[TargetId].o)
NeverPaired == \A id \in Ids : ~(vault[id].s = "inuse" /\ vault[id].k # 1)
NeverReplaced == ~(vault[Seed].s = "inuse" /\ vault[Seed].k > 1 /\ hadRec[Seed] /\ ~lostInit[Seed])
NeverRecoveredLost == ~(lostInit[Seed] /\ vault[Seed].s = "inuse")
NeverOrphan == \A id \in Ids : ~(vault[id].s = "waiting" /\ ~rec[id] /\ pc = "idle")
NeverUndone == ~(fails > 0 /\ pc = "idle" /\ nextKey > 2 /\ \A id \in Ids : vault[id].k < 2)
NeverStarved == ~(Cardinality(Queued) = 2 /\ issued = Ration)
NeverIntruderSigned == \A id \in Ids : stream[id] # "intruder"
====
