#pragma once

enum Boot { SETTLED, TRYING, UNSURE };
enum Found { NEEDS_PROOF, NEEDS_CONSENT };

inline Boot bootState(bool answered, bool pending, bool absent) {
  if (answered) return pending ? TRYING : SETTLED;
  return absent ? SETTLED : UNSURE;
}

inline const char* capsFor(bool keyed, Boot boot) {
  return keyed || boot == SETTLED ? "rle,state,btn,hmac" : "rle,state";
}

inline bool mayEnrol(bool keyed, Boot boot, bool atSaved) { return !keyed && boot == SETTLED && atSaved; }

inline bool mayUpdate(Boot boot, int tries, bool atSaved) { return boot == SETTLED && tries < 3 && atSaved; }

inline bool mayLook(bool keyed) { return keyed; }

inline Found foundNeeds(bool keyed) { return keyed ? NEEDS_PROOF : NEEDS_CONSENT; }

inline bool serverKnowsUs(bool signedIn, bool proven, bool styled, bool pending, bool pictured, bool atSaved) {
  if (signedIn) return proven;
  if (!atSaved) return false;
  return styled ? !pending : pictured;
}
