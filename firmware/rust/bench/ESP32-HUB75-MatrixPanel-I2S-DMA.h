#pragma once
#include <Arduino.h>

struct HUB75_I2S_CFG {
  struct i2s_pins { int8_t r1, g1, b1, r2, g2, b2, a, b, c, d, e, lat, oe, clk; } gpio;
  enum clk_speed { HZ_16M = 16000000 };
  uint16_t width, height, chain;
  bool double_buff = false;
  clk_speed i2sspeed = clk_speed(0);
  uint8_t min_refresh_rate = 0;
  uint8_t latch_blanking = 0;
  bool clkphase = true;
  HUB75_I2S_CFG(uint16_t w, uint16_t h, uint16_t c) : gpio{}, width(w), height(h), chain(c) {}
};

class MatrixPanel_I2S_DMA {
 public:
  explicit MatrixPanel_I2S_DMA(const HUB75_I2S_CFG& cfg);
  bool begin() { return true; }
  void drawPixelRGB888(int16_t x, int16_t y, uint8_t r, uint8_t g, uint8_t b);
  void flipDMABuffer();
  void setBrightness8(uint8_t value);
};
