#pragma once
#include <stdint.h>

enum Boot { SETTLED, TRYING, UNSURE };
enum Lookup { ANSWERED, NO_ENTRY, NOT_OTA, FAILED };
enum Link { LINK_STAYS, LINK_SILENT, LINK_UNPROVEN };
enum Step { USE_ADDRESS, PROVE_LATER, ASK_OWNER, NO_SERVER_FOUND };
enum Trouble { FINE, UNREACHABLE, TOO_BUSY, REFUSED, UNPAIRED };

constexpr uint32_t RECORD_BYTES = 32, RECORD_BLANK = 0xFFFFFFFFu, IMAGE_NEW = 0, IMAGE_PENDING = 1, IMAGE_INVALID = 3, IMAGE_ABORTED = 4, IMAGE_UNSET = 0xFFFFFFFFu;
constexpr int MISSES_TO_SEEK = 6, MISSES_MOST = 1000;
constexpr uint32_t HANDOVER = 2, HELD_MOST = 5000, DIAL_MOST = 13, SAFE_DIAL_MOST = 42, SAFE_ASK_MOST = 14000, SEEK_MOST = 52;

inline uint32_t recordWord(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

inline bool imagePending(uint32_t state) { return state == IMAGE_NEW || state == IMAGE_PENDING; }

inline bool imageKnown(uint32_t state) { return state <= IMAGE_ABORTED || state == IMAGE_UNSET; }

inline uint32_t recordSum(const uint8_t* p) {
  uint32_t sum = 0;
  for (int i = 0; i < 4; i++) {
    sum ^= p[i];
    for (int bit = 0; bit < 8; bit++) sum = sum & 1 ? sum >> 1 ^ 0xEDB88320u : sum >> 1;
  }
  return ~sum;
}

inline bool recordLive(const uint8_t* p) {
  uint32_t state = recordWord(p + 24);
  return recordWord(p) != RECORD_BLANK && state != IMAGE_INVALID && state != IMAGE_ABORTED && recordWord(p + 28) == recordSum(p);
}

inline Boot bootFromRecord(bool read, const uint8_t* first, const uint8_t* second, uint32_t slot, uint32_t slots) {
  if (!read || !slots || slot >= slots) return UNSURE;
  bool one = recordLive(first), two = recordLive(second);
  if (!one && !two) return SETTLED;
  const uint8_t* chosen = one && two ? (recordWord(second) > recordWord(first) ? second : first) : one ? first : second;
  uint32_t state = recordWord(chosen + 24);
  if ((recordWord(chosen) - 1) % slots != slot) return SETTLED;
  if (imagePending(state)) return TRYING;
  return imageKnown(state) ? SETTLED : UNSURE;
}

inline Boot bootState(Lookup lookup, uint32_t state, Boot record) {
  if (lookup == ANSWERED) {
    if (imagePending(state) || record == TRYING) return TRYING;
    return imageKnown(state) && record == SETTLED ? SETTLED : UNSURE;
  }
  if (lookup == NOT_OTA) return SETTLED;
  if (lookup == NO_ENTRY) return record;
  return UNSURE;
}

inline bool mayStore(bool keyed, Boot boot, bool shelves) { return keyed && boot == SETTLED && shelves; }

inline const char* capsFor(bool keyed, Boot boot, bool shelves) {
  if (mayStore(keyed, boot, shelves)) return "rle,state,btn,hmac,card,film,fade";
  return keyed || boot == SETTLED ? "rle,state,btn,hmac,card,fade" : "rle,state,card,fade";
}

constexpr int VEIL_OPEN = 256;
constexpr uint32_t VEIL_HALF_MOST = 500, VEIL_DARK_MOST = 2000, VEIL_EVERY = 16, VEIL_REST = 1000;

struct Veil {
  enum Stage { CLEAR, OUT, DARK, IN };
  Stage stage = CLEAR;
  uint32_t since = 0, half = 0;
  bool ended = false;

  bool start(uint32_t now, uint8_t hundredths) {
    if (!hundredths || stage != CLEAR || (ended && now - since < VEIL_REST)) return false;
    uint32_t ms = hundredths * 5u;
    half = ms > VEIL_HALF_MOST ? VEIL_HALF_MOST : ms;
    stage = OUT;
    since = now;
    return true;
  }
  void end(uint32_t now) {
    if (stage == CLEAR) return;
    stage = CLEAR;
    since = now;
    ended = true;
  }
  void shown(uint32_t now) {
    if (stage == IN) since = now;
  }
  bool step(uint32_t now, bool whole) {
    if (stage == OUT && now - since >= half) { stage = DARK; since = now; }
    if (stage == DARK && (whole || now - since >= VEIL_DARK_MOST)) { stage = IN; since = now; return whole; }
    if (stage == IN && now - since >= half) end(now);
    return false;
  }
  int level(uint32_t now) const {
    if (stage == CLEAR) return VEIL_OPEN;
    if (stage == DARK) return 0;
    uint32_t spent = now - since;
    if (spent >= half) return stage == OUT ? 0 : VEIL_OPEN;
    int part = (spent - spent % VEIL_EVERY) * VEIL_OPEN / half;
    return stage == OUT ? VEIL_OPEN - part : part;
  }
};

inline int panelGlow(int percent, int veil, int brightest) {
  int full = percent <= 0 ? 0 : percent * brightest / 100;
  if (percent > 0 && full < 2) full = 2;
  return full * (veil < 0 ? 0 : veil > VEIL_OPEN ? VEIL_OPEN : veil) / VEIL_OPEN;
}

struct Allowance {
  static constexpr uint32_t EVERY = 3600000, MOST = 4;
  uint32_t left = 3, since = 0;

  void pass(uint32_t now) {
    while (now - since >= EVERY) {
      since += EVERY;
      if (left < MOST) left++;
    }
  }
  bool take() {
    if (!left) return false;
    left--;
    return true;
  }
};

inline bool mayEnrol(bool keyed, Boot boot, bool atSaved) { return !keyed && boot == SETTLED && atSaved; }

inline bool mayUpdate(Boot boot, int tries, bool atSaved) { return boot == SETTLED && tries < 3 && atSaved; }

enum Mark { MARK_STAYS, MARK_SET, MARK_CLEARED };

inline Mark badMark(bool tried, bool runsIt, bool powerOn) { return powerOn ? MARK_CLEARED : tried && !runsIt ? MARK_SET : MARK_STAYS; }

inline bool mayLook(bool keyed, bool safe) { return keyed && !safe; }

inline int missesAfter(int misses, Trouble opened, bool keyed) {
  if (opened == FINE) return keyed ? misses : 0;
  return misses < MISSES_MOST ? misses + 1 : misses;
}

inline int missesUnproven(int misses, bool signedIn, bool proven) {
  return signedIn && !proven && misses < MISSES_MOST ? misses + 1 : misses;
}

inline int callTime(uint32_t cardLeft, uint32_t held) { return cardLeft > 1 ? 1000 : cardLeft && held > HELD_MOST ? 500 : 0; }

inline bool mayDial(uint32_t cardLeft, bool safe) { return cardLeft > (safe ? SAFE_DIAL_MOST : DIAL_MOST); }

inline bool mayDialOn(uint32_t spent, bool safe) { return !safe || spent <= SAFE_ASK_MOST; }

inline uint32_t dialGap(int misses, bool safe) { return !safe ? 3000 : misses < 3 ? 10000 : 30000; }

inline bool shouldSeek(bool keyed, bool safe, int misses, bool hasAddress, bool rested, uint32_t cardLeft) {
  return mayLook(keyed, safe) && rested && cardLeft > SEEK_MOST && (misses >= MISSES_TO_SEEK || !hasAddress);
}

inline Trouble troubleFor(int code, bool safe) {
  if (code == (safe ? 101 : 200)) return FINE;
  if (code <= 0) return UNREACHABLE;
  return code == 503 ? TOO_BUSY : code == 401 ? UNPAIRED : REFUSED;
}

inline bool shouldAskAgain(bool keyed, bool askedForKey, Boot boot) { return !keyed && !askedForKey && boot == SETTLED; }

inline bool shouldOfferShelves(bool signedIn, bool proven, bool offered, Boot boot, bool shelves) {
  return signedIn && proven && !offered && mayStore(signedIn, boot, shelves);
}

inline bool shouldSearch(bool hasAddress, bool sameAsSaved, bool answers) { return !answers && (!hasAddress || sameAsSaved); }

inline Step setupStep(bool answers, bool found, bool keyed) {
  if (answers) return USE_ADDRESS;
  if (!found) return NO_SERVER_FOUND;
  return keyed ? PROVE_LATER : ASK_OWNER;
}

inline bool triesUnchecked(bool proven, bool safe) { return safe && !proven; }

inline uint32_t setupPause(bool asked, bool unchecked) { return asked || unchecked ? 300000 : 60000; }

inline bool mayForget(bool fresh, Step step) { return fresh && step == USE_ADDRESS; }

inline bool holdsNoKey(Trouble opened, bool noKeyThere) { return opened == UNPAIRED && noKeyThere; }

inline bool trialHears(Trouble opened, bool noKeyThere, bool atSaved) { return holdsNoKey(opened, noKeyThere) && atSaved; }

inline bool namesAddress(bool keyed, bool atSaved) { return keyed && !atSaved; }

inline bool pairHint(Trouble trouble, bool strangerFound) { return trouble == UNPAIRED || (strangerFound && trouble == UNREACHABLE); }

inline bool pairAgain(Trouble trouble, bool disowned, bool strangerFound) { return (trouble == UNPAIRED && disowned) || (strangerFound && trouble == UNREACHABLE); }

inline bool mayKeepPage(Trouble trouble, bool strangerFound) { return trouble != REFUSED && trouble != TOO_BUSY && !pairHint(trouble, strangerFound); }

inline bool heardWell(bool signedIn, bool proven, bool word) { return word && (!signedIn || proven); }

enum Command { NO_COMMAND, FORGET_KEY, TAKE_UPDATE, TAKE_KEY };

inline Command nextCommand(bool gotKey, bool forget, bool gotOffer) {
  if (gotKey && forget) return FORGET_KEY;
  if (gotOffer) return TAKE_UPDATE;
  return gotKey ? TAKE_KEY : NO_COMMAND;
}

inline bool serverKnowsUs(bool signedIn, bool proven, bool styled, bool pending, bool pictured, bool atSaved) {
  if (signedIn) return proven;
  if (!atSaved) return false;
  return styled ? !pending : pictured;
}

constexpr uint32_t QUIET_MOST = 15000, PROOF_MOST = 6000, WORD_MOST = 60000;

inline Link linkStep(bool signedIn, bool proven, uint32_t quiet, uint32_t open, uint32_t wordless) {
  if (quiet > QUIET_MOST || wordless > WORD_MOST) return LINK_SILENT;
  if (signedIn && !proven && open > PROOF_MOST) return LINK_UNPROVEN;
  return LINK_STAYS;
}

inline bool mayReport(Link link, bool signedIn, bool proven, bool idle, bool due, bool safe) {
  return link == LINK_STAYS && idle && due && (signedIn ? proven : !safe);
}
