#include "card.h"
#include <stdio.h>
#include <string.h>

enum Look : uint8_t { SUN, MOON, PARTLY_DAY, PARTLY_NIGHT, CLOUD, FOG, DRIZZLE, RAIN, SNOW, STORM, WIND, LOOKS };

constexpr uint16_t SUNLIGHT = rgb(255, 210, 60), SUN_EDGE = rgb(255, 157, 30), MOONLIGHT = rgb(255, 236, 176);
constexpr uint16_t PUFF = rgb(212, 218, 228), SHADE = rgb(140, 150, 168), DARK = rgb(82, 91, 107);
constexpr uint16_t DROP = rgb(108, 192, 255), FLAKE = rgb(244, 248, 255), BOLT = rgb(255, 224, 80);
constexpr uint16_t WARM = rgb(255, 140, 40), COOL = rgb(90, 180, 255);

static uint16_t u16(const uint8_t* p) { return p[0] | p[1] << 8; }
static uint32_t u32(const uint8_t* p) { return u16(p) | (uint32_t)u16(p + 2) << 16; }

static bool readLabel(const uint8_t* data, size_t n, size_t& at, char (&out)[25]) {
  for (size_t i = 0; i < sizeof out && at < n; i++) {
    out[i] = data[at++];
    if (!out[i]) return true;
    if (out[i] < 32 || out[i] > 126) return false;
  }
  return false;
}

bool readCard(const uint8_t* data, size_t n, Card& card) {
  Card next;
  if (n < 15 || data[0] != CARD_VERSION) return false;
  next.kind = data[1];
  next.until = u32(data + 2);
  next.text = u16(data + 6);
  next.accent = u16(data + 8);
  next.second = u16(data + 10);
  next.soft = u16(data + 12);
  size_t at = 15;
  if (next.kind == Card::TIME) {
    next.hour12 = data[14] & 1;
    next.seconds = data[14] & 2;
  } else if (next.kind == Card::WEATHER) {
    if (n < 24 || data[14] >= LOOKS) return false;
    next.look = data[14];
    next.feels = data[15] & 1;
    next.range = data[15] & 2;
    next.degrees = u16(data + 16);
    next.feelsLike = u16(data + 18);
    next.high = u16(data + 20);
    next.low = u16(data + 22);
    at = 24;
  } else {
    return false;
  }
  if (!readLabel(data, n, at, next.left) || !readLabel(data, n, at, next.right) || at != n) return false;
  card = next;
  return true;
}

static uint16_t faded(uint16_t color, int percent) {
  int r = color >> 11, g = color >> 5 & 63, b = color & 31;
  return r * percent / 100 << 11 | g * percent / 100 << 5 | b * percent / 100;
}

static void disc(Canvas& c, int x, int y, int r, uint16_t color) {
  for (int j = -r; j <= r; j++)
    for (int i = -r; i <= r; i++)
      if (i * i + j * j <= r * r + r / 2) c.dot(x + i, y + j, color);
}

static void slant(Canvas& c, int x, int y, int length, uint16_t color) {
  for (int i = 0; i < length; i++) c.box(x - i / 2, y + i, 2, 1, color);
}

static void triangle(Canvas& c, int x, int y, bool up, uint16_t color) {
  for (int i = 0; i < 3; i++) c.box(x + 2 - i, up ? y + i : y + 2 - i, 1 + 2 * i, 1, color);
}

static void drawSun(Canvas& c, int x, int y, int r) {
  static const int8_t RAYS[][2] = {{0, -10}, {7, -7}, {10, 0}, {7, 7}, {0, 10}, {-7, 7}, {-10, 0}, {-7, -7}};
  for (auto& ray : RAYS) c.box(x + ray[0] * (r + 5) / 10 - 1, y + ray[1] * (r + 5) / 10 - 1, 3, 3, SUN_EDGE);
  disc(c, x, y, r + 1, 0);
  disc(c, x, y, r, SUN_EDGE);
  disc(c, x, y, r - 2, SUNLIGHT);
}

static void drawMoon(Canvas& c, int x, int y, int r) {
  disc(c, x, y, r, MOONLIGHT);
  disc(c, x + r / 2, y - r / 3, r * 4 / 5, 0);
}

static void drawCloud(Canvas& c, int x, int y, uint16_t color, uint16_t shade) {
  for (int layer = 0; layer < 2; layer++) {
    uint16_t paint = layer ? color : shade;
    int down = layer ? 0 : 2;
    disc(c, x + 8, y + 14 + down, 6, paint);
    disc(c, x + 18, y + 9 + down, 9, paint);
    disc(c, x + 30, y + 13 + down, 7, paint);
    c.box(x + 8, y + 12 + down, 23, 9, paint);
  }
}

static void drawFlake(Canvas& c, int x, int y) {
  c.box(x, y + 2, 5, 1, FLAKE);
  c.box(x + 2, y, 1, 5, FLAKE);
}

static void drawLook(Canvas& c, uint8_t look) {
  switch (look) {
    case SUN: drawSun(c, 25, 20, 11); return;
    case MOON: drawMoon(c, 24, 20, 14); return;
    case PARTLY_DAY:
    case PARTLY_NIGHT:
      if (look == PARTLY_DAY) drawSun(c, 32, 13, 7);
      else drawMoon(c, 34, 12, 9);
      drawCloud(c, 5, 14, PUFF, SHADE);
      return;
    case WIND:
      c.box(4, 13, 34, 2, PUFF);
      c.box(36, 8, 2, 6, PUFF);
      c.box(31, 7, 6, 2, PUFF);
      c.box(4, 20, 42, 2, SHADE);
      c.box(10, 27, 28, 2, PUFF);
      c.box(36, 28, 2, 6, PUFF);
      c.box(31, 33, 6, 2, PUFF);
      return;
    case CLOUD: drawCloud(c, 6, 8, PUFF, SHADE); return;
  }
  bool heavy = look == STORM;
  drawCloud(c, 6, 3, heavy ? SHADE : PUFF, heavy ? DARK : SHADE);
  if (look == FOG) for (int i = 0; i < 3; i++) c.box(6 + i % 2 * 4, 28 + i * 4, 34, 2, i % 2 ? SHADE : PUFF);
  if (look == DRIZZLE) for (int i = 0; i < 4; i++) slant(c, 13 + i * 8, 29 + i % 2 * 4, 3, DROP);
  if (look == RAIN) for (int i = 0; i < 5; i++) slant(c, 12 + i * 7, 28 + i % 2 * 3, 7, DROP);
  if (look == SNOW) for (int i = 0; i < 4; i++) drawFlake(c, 9 + i * 9, 28 + i % 2 * 5);
  if (look == STORM) {
    static const uint8_t BOLT_ROWS[][2] = {{25, 5}, {24, 5}, {23, 5}, {22, 5}, {21, 5}, {20, 9}, {20, 8}, {24, 3}, {23, 3}, {22, 3}, {21, 3}, {21, 2}, {20, 2}};
    for (int i = 0; i < 13; i++) c.box(BOLT_ROWS[i][0], 24 + i, BOLT_ROWS[i][1], 1, BOLT);
  }
}

static int degreesWidth(Canvas& c, int value, const Font& f) {
  char s[8];
  snprintf(s, sizeof s, "%d", value < 0 ? -value : value);
  bool big = &f == &CLOCK;
  return c.width(s, f) + (big ? 7 : 4) + (value < 0 ? big ? 10 : 5 : 0);
}

static int drawDegrees(Canvas& c, int x, int y, int value, const Font& f, uint16_t color) {
  char s[8];
  snprintf(s, sizeof s, "%d", value < 0 ? -value : value);
  bool big = &f == &CLOCK;
  int from = x;
  if (value < 0) {
    if (big) c.box(x, y - 13, 8, 3, color);
    else c.box(x, y - 4, 4, 1, color);
    x += big ? 10 : 5;
  }
  c.text(x, y, s, f, color);
  x += c.width(s, f);
  int size = big ? 6 : 3, top = y - (big ? 24 : 8), edge = big ? 2 : 1;
  c.box(x, top, size, size, color);
  c.box(x + edge, top + edge, size - 2 * edge, size - 2 * edge, 0);
  for (int corner = 0; corner < 4; corner++) c.dot(x + corner % 2 * (size - 1), top + corner / 2 * (size - 1), 0);
  return x + size - from;
}

static void drawTime(Canvas& c, const Card& card, uint32_t t) {
  int hour = t / 3600 % 24, minute = t / 60 % 60, second = t % 60;
  int date = c.width(card.right, SMALL);
  c.text(125 - date, 11, card.right, SMALL, card.soft);
  if (date < 118) c.text(3, 11, card.left, SMALL, card.accent, 118 - date);
  char s[8];
  snprintf(s, sizeof s, "%d:%02d", card.hour12 ? (hour + 11) % 12 + 1 : hour, minute);
  const char* half = hour < 12 ? "AM" : "PM";
  int width = c.width(s, CLOCK), mark = card.hour12 ? c.width(half, SMALL) + 4 : 0;
  int left = (W - width - mark) / 2;
  c.text(left, 44, s, CLOCK, card.text);
  if (card.hour12) c.text(left + width + 4, 28, half, SMALL, card.second);
  if (!card.seconds) return;
  c.box(4, 57, 120, 2, faded(card.accent, 22));
  c.box(4, 57, second ? second * 2 : 1, 2, card.accent);
}

static void drawWeather(Canvas& c, const Card& card) {
  drawLook(c, card.look);
  drawDegrees(c, 127 - degreesWidth(c, card.degrees, CLOCK), 27, card.degrees, CLOCK, card.text);
  if (card.feels) {
    int width = degreesWidth(c, card.feelsLike, SMALL), label = c.width("FEELS ", SMALL);
    c.text(127 - width - label, 39, "FEELS", SMALL, card.soft);
    drawDegrees(c, 127 - width, 39, card.feelsLike, SMALL, card.soft);
  }
  c.text(3, 50, card.left, SMALL, card.accent, 122);
  int x = 3;
  if (card.range) {
    triangle(c, x, 57, true, WARM);
    x += 7 + drawDegrees(c, x + 7, 62, card.high, LIGHT, card.text) + 2;
    triangle(c, x, 57, false, COOL);
    x += 7 + drawDegrees(c, x + 7, 62, card.low, LIGHT, card.soft) + 1;
  }
  int width = c.width(card.right, LIGHT), room = 126 - x;
  if (room > 12) c.text(width < room ? 126 - width : x, 62, card.right, LIGHT, card.soft, room);
}

void drawCard(Canvas& c, const Card& card, uint32_t localSeconds) {
  c.clear();
  if (card.kind == Card::TIME) drawTime(c, card, localSeconds);
  if (card.kind == Card::WEATHER) drawWeather(c, card);
}
