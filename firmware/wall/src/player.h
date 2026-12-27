#pragma once
#include "feed.h"

struct Player {
  enum View { SAME, SERVED, AWAY };
  bool knows = false;

  Player(Canvas& c, Feed& f) : canvas(c), feed(f) {}
  void keep(uint32_t now);
  void hear(uint32_t said, uint32_t now);
  void connected() { lag = 0; }
  bool overdue(uint32_t now) const { return feed.replacing() && panel == PAGE && spent(now, true); }
  void covered() { put(NOTE); }
  uint32_t cardLeft(uint32_t now) const;
  uint32_t epoch(uint32_t now) const { return base + (now - at) / 1000; }
  uint32_t local(uint32_t now) const { return epoch(now) + feed.zone; }
  View look(uint32_t now, bool linked, bool quiet);

 private:
  enum Panel { NOTE, PAGE, CLOCK };
  Canvas& canvas;
  Feed& feed;
  Panel panel = NOTE;
  uint32_t base = 0, at = 0, drawn = 0, lag = 0, lagsSince = 0, pictures = 0, ends = 0, lateAt = 0;
  bool expires = false, late = false;
  void put(Panel what) { panel = what; expires = late = false; }
  bool spent(uint32_t now, bool linked) const;
};
