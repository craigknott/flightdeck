// The few screens the wall draws by itself. Everything else comes from the server.
#pragma once
#include "canvas.h"

constexpr uint8_t STYLE_24H = 1, STYLE_DAY_FIRST = 2, STYLE_PENDING = 4;

void screenSetup(Canvas& c, const char* network, const char* code, const char* title);
void screenPhone(Canvas& c, const char* address, bool reading);   // a phone is on our network
void screenNote(Canvas& c, const char* title, const char* line1, const char* line2, uint16_t color);
void screenAway(Canvas& c, int64_t localSeconds, bool known, uint8_t style, const char* status, const char* line1, const char* line2);
void screenUpdate(Canvas& c, int percent);
