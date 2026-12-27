#pragma once
#include <Arduino.h>

struct HUB75_I2S_CFG {
  struct i2s_pins { int8_t r1, g1, b1, r2, g2, b2, a, b, c, d, e, lat, oe, clk; };
  enum clk_speed { HZ_8M = 8000000, HZ_10M = 10000000, HZ_15M = 15000000, HZ_16M = 16000000, HZ_20M = 20000000 };
  HUB75_I2S_CFG(uint16_t width, uint16_t height, uint16_t chain, i2s_pins pins);
  bool double_buff;
  clk_speed i2sspeed;
  uint8_t latch_blanking;
  bool clkphase;
  uint16_t min_refresh_rate;
};

class MatrixPanel_I2S_DMA {
 public:
  explicit MatrixPanel_I2S_DMA(const HUB75_I2S_CFG& config);
  bool begin();
  void drawPixelRGB888(int16_t x, int16_t y, uint8_t r, uint8_t g, uint8_t b);
  void flipDMABuffer();
  void setBrightness8(uint8_t value);
};
