#include <flight_panel.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "rules.h"
#include "shelf.h"
#include "sign.h"

static wall_Display display;
static Canvas page;
static Dress dress;
static Film film;
static uint8_t storage[2][6 * SECTOR];
constexpr size_t table = 4 + sizeof page.px, first = table + 12;
static uint8_t body[first + H * 16];
static uint32_t ticks = 0xfffffff8u, flipped = 0, light = 0xffffffffu;
static uint64_t rows, sent;
static bool wearing;

static void check(bool ok, int line) {
  if (ok) return;
  printf("Panel check failed at line %d\n", line);
  abort();
}

#define require(ok) check((ok), __LINE__)

static uint8_t* flash(uint32_t at, size_t size) {
  const uint32_t slot = at / SHELF_BYTES, offset = at % SHELF_BYTES;
  require(slot < 2 && offset <= sizeof storage[0] && size <= sizeof storage[0] - offset);
  return storage[slot] + offset;
}

extern "C" uint32_t fd_hw_flash_partition() { return 2 * SHELF_BYTES; }
extern "C" uint32_t fd_hw_flash_address() { return 0x670000; }
extern "C" bool fd_hw_flash_encrypted() { return false; }
extern "C" bool fd_hw_flash_map(uint32_t size) { return size == 2 * SHELF_BYTES; }
extern "C" bool fd_hw_flash_hash(uint32_t at, uint32_t size, uint8_t* out, size_t n) {
  return n == 32 && sha256(flash(at, size), size, out);
}
extern "C" bool fd_hw_flash_read(uint32_t at, uint8_t* out, size_t n) {
  memcpy(out, flash(at, n), n);
  return true;
}
extern "C" bool fd_hw_flash_erase(uint32_t at, uint32_t size) {
  require(size == SECTOR && at % SECTOR == 0);
  memset(flash(at, size), 0xff, size);
  return true;
}
extern "C" bool fd_hw_flash_write(uint32_t at, const uint8_t* data, size_t n) {
  uint8_t* to = flash(at, n);
  for (size_t i = 0; i < n; i++) require(to[i] == 0xff);
  memcpy(to, data, n);
  return true;
}

extern "C" uint32_t fd_hw_now() { return ticks; }
extern "C" void fd_hw_delay(uint32_t ms) { require(ms == 1); ticks += ms; }
extern "C" bool fd_hw_dma_timed() { return true; }
extern "C" bool fd_hw_dma_start() { return true; }
extern "C" void fd_hw_dma_glow(uint32_t value, bool changed, uint32_t percent, uint32_t veil) {
  require(value == (unsigned)panelGlow(percent, veil, 128) && changed == (value != light));
  light = value;
}
extern "C" void fd_hw_dma_row(uint32_t y, const uint8_t* pixels, size_t size) {
  require(y < H && size == W * 3 && !(sent >> y & 1));
  sent |= 1ull << y;
  const uint16_t* next = wearing ? dress.row(y) : page.px[y];
  for (int x = 0; x < W; x++, pixels += 3) {
    require(rgb(pixels[0], pixels[1], pixels[2]) == next[x]);
  }
}
extern "C" void fd_hw_dma_flip() {
  require(sent == rows && ticks - flipped >= 12);
  flipped = ticks;
  sent = 0;
}

static void draw(uint64_t dirty, uint64_t expected, uint32_t slot, uint32_t style) {
  display.canvas.changed = dirty;
  memcpy(display.canvas.px, page.px, sizeof page.px);
  rows = expected;
  wearing = slot != 0;
  if (wearing) {
    dress.film = &film;
    dress.frame = style >> 2;
    dress.bare = style & 1;
    dress.drawn = style & 2;
    dress.open(page);
  }
  uint32_t previous = flipped;
  require(fd_test_show(&display, slot, style) == 1);
  require((previous != flipped) == (dirty != 0));
}

static void verify() {
  body[0] = 1;
  body[1] = 30;
  body[2] = 2;
  body[table + 9] = 4;
  for (size_t i = 4; i < table; i++) body[i] = static_cast<uint8_t>(i * 31);
  for (int y = 0; y < H; y++) {
    const uint8_t line[] = {static_cast<uint8_t>(y), 1, 2, 1, 0, 3, 4, 63, 5, 6, 64, 7, 8, 127, 9, 10};
    memcpy(body + first + 16 * y, line, sizeof line);
    for (int x = 0; x < W; x++) page.px[y][x] = (x + y) % 11 ? 0 : y % 3 ? 0xffff : 1;
  }
  uint8_t hash[32] = {};
  require(fd_test_load(&display, body, sizeof body, hash, 32) == 1 + DAMAGED && storage[1][0] == 0xff);
  body[first] = H;
  require(sha256(body, sizeof body, hash));
  require(fd_test_load(&display, body, sizeof body, hash, 32) == 1 + UNREADABLE && storage[1][0] == 0xff);
  body[first] = 0;
  require(sha256(body, sizeof body, hash) && film.read(body, sizeof body));
  require(fd_test_load(&display, body, sizeof body, hash, 32) == 1 + SHELVED);
  memset(&display, 0, sizeof display);
  uint32_t slot = fd_test_open(&display, filmId(hash));
  require(slot == 2);
  for (unsigned percent = 0; percent <= 100; percent++) {
    for (unsigned veil = 0; veil <= 256; veil += 16) {
      require(fd_test_glow(&display, percent, veil) == (unsigned)panelGlow(percent, veil, 128));
    }
  }
  draw(~0ull, ~0ull, 0, 0);
  draw(1, ~0ull, 0, 0);
  draw(0, 0, 0, 0);
  draw(1ull << 63, (1ull << 63) | 1, 0, 0);
  for (unsigned style = 0; style < 12; style++) draw(~0ull, ~0ull, slot, style);
  puts("Blood panel OK 15 flips, 1717 brightness settings");
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { verify(); }
#else
int main() { verify(); }
#endif
