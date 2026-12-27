#pragma once
#include "feed.h"

struct Player {
  enum View { SAME, SERVED, AWAY };
  bool knows = false;

  Player(Canvas& c, Feed& f) : canvas(c), feed(f) {}
  void keep(uint32_t now);
  void hear(uint32_t said, uint32_t now);
  void connected() { lag = 0; }
  bool overdue(uint32_t now) const { return feed.replacing() && expires && ranOut(ends, now, true); }
  void covered() { expires = false; }
  uint32_t cardLeft(uint32_t now) const;
  uint32_t epoch(uint32_t now) const { return base + (now - at) / 1000; }
  uint32_t local(uint32_t now) const { return epoch(now) + feed.zone; }
  View look(uint32_t now, bool linked, bool quiet);

 private:
  Canvas& canvas;
  Feed& feed;
  uint32_t base = 0, at = 0, drawn = 0, lag = 0, lagsSince = 0, pictures = 0, ends = 0;
  bool own = false, expires = false;
  bool ranOut(uint32_t until, uint32_t now, bool linked) const;
};
