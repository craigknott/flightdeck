#include <Arduino.h>
#include <esp_partition.h>
#include <string.h>
#include "sign.h"

static const esp_partition_t* place;
static const uint8_t* mapped;
static size_t capacity;

extern "C" uint32_t fd_hw_flash_partition() {
  place = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr);
  mapped = nullptr;
  capacity = 0;
  return place ? place->size : 0;
}

extern "C" uint32_t fd_hw_flash_address() { return place ? place->address : 0; }
extern "C" bool fd_hw_flash_encrypted() { return !place || place->encrypted; }

extern "C" bool fd_hw_flash_map(uint32_t size) {
  static spi_flash_mmap_handle_t handle;
  const void* data = nullptr;
  if (!place || size > place->size ||
      esp_partition_mmap(place, 0, size, SPI_FLASH_MMAP_DATA, &data, &handle) != ESP_OK || !data) return false;
  mapped = static_cast<const uint8_t*>(data);
  capacity = size;
  return true;
}

static bool contains(uint32_t at, size_t size) {
  return mapped && at <= capacity && size <= capacity - at;
}

extern "C" bool fd_hw_flash_hash(uint32_t at, uint32_t size, uint8_t* out, size_t n) {
  return n == 32 && contains(at, size) && sha256(mapped + at, size, out);
}

extern "C" bool fd_hw_flash_read(uint32_t at, uint8_t* out, size_t n) {
  if (!contains(at, n)) return false;
  if (n) memcpy(out, mapped + at, n);
  return true;
}

#ifdef FD_FILM_BENCH
#include "cellar.h"
bool fd_test_cut;
template <class Operation>
static bool attempt(Operation op) {
  try { return op() == ESP_OK; }
  catch (const cellar::PowerCut&) { fd_test_cut = true; return false; }
}
#else
template <class Operation>
static bool attempt(Operation op) { return op() == ESP_OK; }
#endif

extern "C" bool fd_hw_flash_erase(uint32_t at, uint32_t size) {
  return contains(at, size) && attempt([&] { return esp_partition_erase_range(place, at, size); });
}

extern "C" bool fd_hw_flash_write(uint32_t at, const uint8_t* data, size_t size) {
  return contains(at, size) && attempt([&] { return esp_partition_write(place, at, data, size); });
}

#if defined(FD_SCRIPTED) || defined(FD_FILM_BENCH)
extern "C" bool fd_hw_dma_timed() { return false; }
#else
extern "C" bool fd_hw_dma_timed() { return true; }
#endif

#ifdef FD_BLOOD_BENCH
#include "panel.h"

static Canvas buffers[2];
static unsigned back;

extern "C" bool fd_hw_dma_start() { return panelStart(); }

extern "C" void fd_hw_dma_row(uint32_t y, const uint8_t* pixels, size_t size) {
  if (size != W * 3 || y >= H) abort();
  for (int x = 0; x < W; x++, pixels += 3)
    buffers[back].px[y][x] = rgb(pixels[0], pixels[1], pixels[2]);
}

extern "C" void fd_hw_dma_flip() {
  buffers[back].changed = ~0ull;
  panelShow(buffers[back]);
  back ^= 1;
}

extern "C" void fd_hw_dma_glow(uint32_t, bool, uint32_t percent, uint32_t veil) {
  panelLight(percent);
  panelVeil(veil);
}
#else
#include <ESP32-HUB75-MatrixPanel-I2S-DMA.h>

static const HUB75_I2S_CFG::i2s_pins pins = {2, 6, 10, 3, 7, 11, 39, 38, 37, 36, 21, 33, 35, 34};
static MatrixPanel_I2S_DMA* panel;

extern "C" bool fd_hw_dma_start() {
  HUB75_I2S_CFG cfg(128, 64, 1, pins);
  cfg.double_buff = true;
  cfg.i2sspeed = HUB75_I2S_CFG::HZ_16M;
  cfg.min_refresh_rate = 90;
  cfg.latch_blanking = 4;
  cfg.clkphase = false;
  panel = new MatrixPanel_I2S_DMA(cfg);
  return panel->begin();
}

extern "C" void fd_hw_dma_row(uint32_t y, const uint8_t* pixels, size_t size) {
  if (size != 384 || y >= 64) return;
  for (int x = 0; x < 128; x++, pixels += 3)
    panel->drawPixelRGB888(x, y, pixels[0], pixels[1], pixels[2]);
}

extern "C" void fd_hw_dma_flip() { panel->flipDMABuffer(); }

extern "C" void fd_hw_dma_glow(uint32_t value, bool changed, uint32_t, uint32_t) {
  if (changed) panel->setBrightness8(value);
}
#endif
