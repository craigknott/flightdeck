#pragma once
#include <stddef.h>
#include "canvas.h"

constexpr size_t FILM_ID_BYTES = 4, FILM_HASH_BYTES = 32;
constexpr uint16_t BLACK_DOT = 1, LOOSE_DOT = 1 << 5;

uint32_t filmId(const uint8_t* hash);

struct Film {
  const uint8_t* body = nullptr;
  uint16_t frames = 0;
  uint8_t rate = 0;

  bool read(const uint8_t* data, size_t size);
};

struct Dress {
  const Film* film = nullptr;
  uint16_t frame = 0;
  bool bare = false, drawn = false;

  void open(const Canvas& page);
  const uint16_t* row(int y);

 private:
  void solid(int y);
  const Canvas* under = nullptr;
  const uint8_t *next = nullptr, *end = nullptr;
  uint64_t rows[3][2];
  uint16_t line[W];
};

struct Pace {
  uint32_t last = 0;
  bool running = false;

  bool due(uint32_t now, uint8_t rate);
};
