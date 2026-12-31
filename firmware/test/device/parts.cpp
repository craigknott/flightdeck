#include <Arduino.h>
#include "bench.h"
#include "panel.h"
#include "portal.h"

static std::string shown = "nothing";
static int light = -1, veil = 256;
static unsigned long shows = 0;
static uint32_t flipped = 0;
static bool portal = false, wished = false;
static Wish wish;

int safeWires();

bool panelStart() { return true; }

void panelShow(Canvas& c, Dress* dress) {
  static uint16_t lamps[H][W];
#ifdef FD_BLOOD_APP
  if (dress || c.changed != ~0ull) bench::broken("expected a complete DMA buffer");
  memcpy(lamps, c.px, sizeof lamps);
#else
  if (!c.changed) return;
  if (dress) dress->open(c);
  for (int y = 0; y < H; y++) if (c.changed >> y & 1) memcpy(lamps[y], dress ? dress->row(y) : c.px[y], sizeof lamps[y]);
#endif
  c.changed = 0;
  while (millis() - flipped < 12) delay(1);
  flipped = millis();
  shows++;
  std::string now = bench::sum((const uint8_t*)lamps, sizeof lamps);
  if (now == shown && veil == 256) return;
  shown = now;
  bench::say("show " + std::to_string(bench::now()) + " " + shown);
}

void panelLight(int percent) { light = percent < 0 ? 0 : percent; }

void panelVeil(int level) {
  if (level == veil) return;
  veil = level;
  bench::say("veil " + std::to_string(bench::now()) + " " + std::to_string(level));
}

std::string panelState() {
  return "\"panel\":\"" + shown + "\",\"light\":" + std::to_string(light) + ",\"veil\":" + std::to_string(veil) + ",\"shows\":" + std::to_string(shows) + ",\"setup\":" + (portal ? "true" : "false");
}

void portalStart(bool) {
  if (safeWires()) bench::broken("no memory for the setup page while a TLS connection is open");
  portal = true;
}

void portalStop() { portal = false; }

bool portalOpen() { return portal; }

void portalRun() {}

const char* portalCode() { return "00000000"; }

Phone portalPhone() { return NOBODY; }

bool portalFinds(const String&) { return portal; }

void portalWants(const std::string& text) {
  std::string parts[3];
  size_t at = 0;
  for (std::string& part : parts) {
    size_t space = text.find(' ', at);
    part = text.substr(at, space - at);
    at = space == std::string::npos ? text.size() : space + 1;
  }
  wish.ssid = parts[0].c_str(); wish.pass = "password"; wish.fresh = parts[1] == "fresh"; wish.server = parts[2].c_str();
  wished = true;
}

bool portalWish(Wish& to) {
  if (!portal || !wished) return false;
  wished = false;
  to = wish;
  return true;
}

void portalSay(const char* state, const String& text) { bench::say(std::string("tell ") + state + " " + text.c_str()); }
