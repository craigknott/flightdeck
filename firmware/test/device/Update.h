#pragma once
#include <Arduino.h>

class UpdateClass {
 public:
  bool begin(size_t size);
  size_t write(uint8_t* data, size_t size);
  void abort();
  bool end(bool evenIfRemaining = false);
  const char* errorString();
};
extern UpdateClass Update;
