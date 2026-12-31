#pragma once
#include <cstdint>
#include <string>

struct Line {
  bool accepts, open;
  std::string coming, asked;
};

enum Host { REFUSES, ANSWERS, SILENT };

extern Host host;
extern Line line;
extern uint32_t clockNow, readTakes;
extern int opens, told, fetched;
extern bool stuck;
