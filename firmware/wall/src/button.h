#pragma once
#include <stdint.h>

enum Press { NO_PRESS, SHORT_PRESS, DOUBLE_PRESS, LONG_PRESS };

struct Button {
  static constexpr uint32_t BOUNCE = 30, CLICK = 800, AGAIN = 350, HOLD = 3000;

  Press step(bool down, uint32_t now) {
    if (!down) works = true;
    if (!works) return NO_PRESS;
    if (down != raw) { raw = down; changed = now; }
    if (raw != held && now - changed >= BOUNCE) {
      held = raw;
      if (held) { downAt = now; fired = false; }
      else if (!fired) {
        if (now - downAt > CLICK) clicks = 0;
        else if (clicks) { clicks = 0; return DOUBLE_PRESS; }
        else { clicks = 1; upAt = now; }
      }
    }
    if (held && !fired && now - downAt >= HOLD) { fired = true; clicks = 0; return LONG_PRESS; }
    if (!held && clicks && now - upAt >= AGAIN) { clicks = 0; return SHORT_PRESS; }
    return NO_PRESS;
  }

 private:
  bool works = false, raw = false, held = false, fired = false;
  uint8_t clicks = 0;
  uint32_t changed = 0, downAt = 0, upAt = 0;
};
