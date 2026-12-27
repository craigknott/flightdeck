#include "screens.h"
#include <stdio.h>
#include <string.h>
#include "words.h"

void screenSetup(Canvas& c, const char* network, const char* code, const char* title) {
  char s[64], first[33] = "";
  snprintf(s, sizeof s, "WIFI:T:WPA;S:%s;P:%s;;", network, code);
  c.clear();
  c.qr(s);
  const char* second = network;
  const char* dash = strrchr(network, '-');
  if (dash && c.width(network, SMALL) > 60 && (size_t)(dash - network) + 1 < sizeof first) {
    memcpy(first, network, dash - network + 1);
    second = dash + 1;
  }
  c.text(68, 10, title, SMALL, AMBER, 60);
  c.text(68, 21, "Scan, or join", LIGHT, SOFT, 60);
  if (*first) c.text(68, 34, first, SMALL, WHITE, 60);
  c.text(68, *first ? 45 : 40, second, SMALL, WHITE, 60);
  c.text(68, 59, code, SMALL, WHITE, 60);
}

void screenPhone(Canvas& c, const char* address, bool reading) {
  char s[64];
  snprintf(s, sizeof s, "http://%s", address);
  c.clear();
  c.qr(s);
  c.text(68, 12, reading ? "Page open" : "Phone is in", SMALL, GREEN, 60);
  c.text(68, 23, reading ? "Pick your" : "Page opens", LIGHT, SOFT, 60);
  c.text(68, 33, reading ? "Wi-Fi there" : "by itself.", LIGHT, SOFT, 60);
  c.text(68, 47, reading ? "Lost it?" : "If not, scan", LIGHT, SOFT, 60);
  c.text(68, 59, address, SMALL, WHITE, 60);
}

void screenNote(Canvas& c, const char* title, const char* line1, const char* line2, uint16_t color) {
  c.clear();
  c.middle(22, title, SEMI, color);
  c.middle(39, line1, SMALL, WHITE);
  c.middle(53, line2, LIGHT, SOFT);
}

void screenAway(Canvas& c, int64_t t, bool known, uint8_t style, const char* status, const char* line1, const char* line2) {
  if (!known) { screenNote(c, status, line1, line2, AMBER); return; }
  char s[24];
  c.clear();
  clockText(t, style & STYLE_24H, s, sizeof s);
  c.middle(29, s, CLOCK, WHITE);
  dateText(t, style & STYLE_DAY_FIRST, s, sizeof s);
  c.middle(44, s, SMALL, SOFT);
  c.middle(58, status, LIGHT, DIM);
}

void screenUpdate(Canvas& c, int percent) {
  c.clear();
  c.middle(26, "Updating", SEMI, WHITE);
  c.middle(56, "Leave it plugged in", LIGHT, SOFT);
  c.box(14, 34, 100, 4, FAINT);
  c.box(14, 34, percent, 4, AMBER);
}
