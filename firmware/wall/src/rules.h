#pragma once

enum Boot { SETTLED, TRYING, UNSURE };

inline Boot bootState(bool answered, bool pending, bool absent) {
  if (answered) return pending ? TRYING : SETTLED;
  return absent ? SETTLED : UNSURE;
}

inline const char* capsFor(bool keyed, Boot boot) {
  return keyed || boot == SETTLED ? "rle,state,btn,hmac" : "rle,state";
}

inline bool mayEnrol(bool keyed, Boot boot) { return !keyed && boot == SETTLED; }

inline bool mayUpdate(Boot boot, int tries, bool atSaved) { return boot == SETTLED && tries < 3 && atSaved; }

inline bool mayLook(bool keyed, bool proven) { return keyed || !proven; }

inline bool mayAdopt(bool keyed, bool typed) { return !keyed && !typed; }

inline bool serverKnowsUs(bool signedIn, bool proven, bool styled, bool pending, bool pictured, bool atSaved) {
  if (signedIn) return proven;
  if (styled) return !pending;
  return pictured && atSaved;
}
