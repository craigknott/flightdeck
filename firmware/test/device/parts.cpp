#include <Arduino.h>
#include "bench.h"
#include "panel.h"
#include "portal.h"

static std::string shown = "nothing";
static int light = -1;
static unsigned long shows = 0;
static uint32_t flipped = 0;
static bool portal = false;

bool panelStart() { return true; }

void panelShow(Canvas& c, Dress* dress) {
  static uint16_t lamps[H][W];
  if (!c.changed) return;
  if (dress) dress->open(c);
  for (int y = 0; y < H; y++) if (c.changed >> y & 1) memcpy(lamps[y], dress ? dress->row(y) : c.px[y], sizeof lamps[y]);
  c.changed = 0;
  while (millis() - flipped < 12) delay(1);
  flipped = millis();
  shows++;
  std::string now = bench::sum((const uint8_t*)lamps, sizeof lamps);
  if (now == shown) return;
  shown = now;
  bench::say("show " + std::to_string(bench::now()) + " " + shown);
}

void panelLight(int percent) { light = percent < 0 ? 0 : percent; }

std::string panelState() {
  return "\"panel\":\"" + shown + "\",\"light\":" + std::to_string(light) + ",\"shows\":" + std::to_string(shows) + ",\"setup\":" + (portal ? "true" : "false");
}

void portalStart(bool) { portal = true; }

void portalStop() { portal = false; }

bool portalOpen() { return portal; }

void portalRun() {}

const char* portalCode() { return "00000000"; }

Phone portalPhone() { return NOBODY; }

bool portalFinds(const String&) { return portal; }

bool portalWish(Wish&) { return false; }

void portalSay(const char*, const String&) {}
