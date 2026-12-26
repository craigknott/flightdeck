#pragma once
#include <stdint.h>

enum Boot { SETTLED, TRYING, UNSURE };
enum Lookup { ANSWERED, NO_ENTRY, NOT_OTA, FAILED };
enum Found { NEEDS_PROOF, NEEDS_CONSENT };
enum Link { LINK_STAYS, LINK_SILENT, LINK_UNPROVEN };
enum Step { USE_ADDRESS, PROVE_LATER, ASK_OWNER, NO_SERVER_FOUND };

constexpr uint32_t RECORD_BYTES = 32, RECORD_BLANK = 0xFFFFFFFFu, IMAGE_NEW = 0, IMAGE_PENDING = 1;

inline uint32_t recordWord(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

inline bool imagePending(uint32_t state) { return state == IMAGE_NEW || state == IMAGE_PENDING; }

inline Boot bootFromRecord(bool read, const uint8_t* first, const uint8_t* second, uint32_t slot, uint32_t slots) {
  if (!read || !slots || slot >= slots) return UNSURE;
  const uint8_t* entries[2] = {first, second};
  for (int i = 0; i < 2; i++) {
    uint32_t sequence = recordWord(entries[i]), state = recordWord(entries[i] + 24);
    if (sequence == RECORD_BLANK || (sequence - 1) % slots != slot) continue;
    if (imagePending(state)) return TRYING;
  }
  return SETTLED;
}

inline Boot bootState(Lookup lookup, uint32_t state, Boot record) {
  if (lookup == ANSWERED) return imagePending(state) || record == TRYING ? TRYING : SETTLED;
  if (lookup == NOT_OTA) return SETTLED;
  if (lookup == NO_ENTRY) return record;
  return UNSURE;
}

inline const char* capsFor(bool keyed, Boot boot) {
  return keyed || boot == SETTLED ? "rle,state,btn,hmac" : "rle,state";
}

inline bool mayEnrol(bool keyed, Boot boot, bool atSaved) { return !keyed && boot == SETTLED && atSaved; }

inline bool mayUpdate(Boot boot, int tries, bool atSaved) { return boot == SETTLED && tries < 3 && atSaved; }

inline bool mayLook(bool keyed) { return keyed; }

inline bool shouldAskAgain(bool keyed, bool askedForKey, Boot boot) { return !keyed && !askedForKey && boot == SETTLED; }

inline bool shouldSearch(bool hasAddress, bool sameAsSaved, bool answers) { return !answers && (!hasAddress || sameAsSaved); }

inline Step setupStep(bool answers, bool found, bool keyed) {
  if (answers) return USE_ADDRESS;
  if (!found) return NO_SERVER_FOUND;
  return keyed ? PROVE_LATER : ASK_OWNER;
}

inline Found foundNeeds(bool keyed) { return keyed ? NEEDS_PROOF : NEEDS_CONSENT; }

inline bool serverKnowsUs(bool signedIn, bool proven, bool styled, bool pending, bool pictured, bool atSaved) {
  if (signedIn) return proven;
  if (!atSaved) return false;
  return styled ? !pending : pictured;
}

constexpr uint32_t QUIET_MOST = 15000, PROOF_MOST = 6000;

inline Link linkStep(bool signedIn, bool proven, uint32_t quiet) {
  if (quiet > QUIET_MOST) return LINK_SILENT;
  if (signedIn && !proven && quiet > PROOF_MOST) return LINK_UNPROVEN;
  return LINK_STAYS;
}

inline bool mayReport(Link link, bool signedIn, bool proven, bool idle, bool due) {
  return link == LINK_STAYS && idle && due && (!signedIn || proven);
}
