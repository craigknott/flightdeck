#pragma once
#include <stddef.h>
#include "canvas.h"

constexpr int CARD_VERSION = 1;

struct Card {
  enum Kind : uint8_t { NONE, TIME, WEATHER };
  uint8_t kind = NONE, look = 0;
  uint32_t until = 0;
  uint16_t text = 0, accent = 0, second = 0, soft = 0;
  bool hour12 = false, seconds = false, feels = false, range = false;
  int16_t degrees = 0, feelsLike = 0, high = 0, low = 0;
  char left[25] = "", right[25] = "";
};

bool readCard(const uint8_t* data, size_t n, Card& card);
void drawCard(Canvas& c, const Card& card, uint32_t localSeconds);
