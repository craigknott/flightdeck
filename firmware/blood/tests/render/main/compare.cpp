#include "render.h"
#include "card.h"
#include "screens.h"
#include <cassert>

#ifdef NDEBUG
#error Assertions must be enabled for the rendering comparison
#endif
#include <cstdio>
#include <initializer_list>
#include <cstring>
#include <cstdlib>

static Canvas stock;
static wall_Canvas blood;
static unsigned frames, cases;
static Card expected;
static wall_Card received;

static void compare(const char* source, uint32_t kind, uint32_t n) {
  assert(stock.changed == blood.changed);
  auto* want = reinterpret_cast<const uint8_t*>(stock.px);
  if (std::memcmp(want, blood.px, sizeof blood.px)) {
    size_t i = 0;
    while (i < sizeof blood.px && want[i] == blood.px[i]) i++;
    std::fprintf(stderr, "%s %u/%u at (%zu,%zu) expected %02x, saw %02x\n", source, unsigned(kind), unsigned(n), i % 256 / 2, i / 256, want[i], blood.px[i]);
    std::exit(1);
  }
  frames++;
  blood.changed = stock.changed = 0;
}

static void checkScreen(uint32_t kind, uint32_t t) {
  switch (kind) {
    case 0: screenSetup(stock, "Flightdeck-Setup", "48213907", "New here"); break;
    case 1: screenPhone(stock, "192.168.4.1", t); break;
    case 2: screenNote(stock, "Wrong password", "Café Wi-Fi", "Try again on your phone", RED); break;
    case 7: screenUpdate(stock, t); break;
    case 8: screenNote(stock, "Joining Wi-Fi", "A network with a very long name", "", AMBER); break;
    case 9: screenAway(stock, t, false, 0, "Wi-Fi down", "Home", "Signal lost"); break;
    case 10:
      stock.box(-1, -1, 4, 4, RED);
      stock.box(126, 62, 4, 4, AMBER);
      stock.dot(32, t, GREEN);
      stock.text(1, 31, "8?0", CLOCK, WHITE);
      break;
    default: screenAway(stock, t, true, kind - 3, "Server unreachable", "", "");
  }
  assert(fd_blood_screen(&blood, kind, t));
  compare("screen", kind, t);
}

static void checkCard(const uint8_t* bytes, size_t size, uint32_t t, bool paint) {
  cases++;
  bool ok = readCard(bytes, size, expected);
  assert(ok == (fd_blood_read_card(bytes, size, &received) != 0));
#ifndef ESP_PLATFORM
  assert(blood_last_trap_code() == 0);
#endif
  assert(expected.kind == received.kind && expected.look == received.look && expected.until == received.until);
  assert(expected.text == received.text && expected.accent == received.accent && expected.second == received.second && expected.soft == received.soft);
  assert(expected.hour12 == received.hour12 && expected.seconds == received.seconds && expected.feels == received.feels && expected.range == received.range);
  assert(expected.degrees == received.degrees && expected.feelsLike == received.feels_like && expected.high == received.high && expected.low == received.low);
  assert(!std::memcmp(expected.left, received.left, 25) && !std::memcmp(expected.right, received.right, 25));
  if (!paint || !ok) return;
  drawCard(stock, expected, t);
  assert(fd_blood_draw_card(&blood, &received, t));
  compare("card", expected.look, t);
}

static void verify() {
  checkScreen(0, 0);
  checkScreen(1, 0);
  checkScreen(1, 1);
  checkScreen(2, 0);
  checkScreen(8, 0);
  checkScreen(9, 0);
  for (uint32_t i = 0; i <= 64; i++) checkScreen(10, i);
  for (uint32_t i = 0; i <= 100; i++) checkScreen(7, i);
  for (uint32_t i = 3; i <= 6; i++) {
    for (uint32_t t = 0; t < 4100000000u; t += 67304107u) checkScreen(i, t);
    for (uint32_t t : {0u, 43200u, 951782400u, 1709164800u, 4107542400u}) checkScreen(i, t);
    checkScreen(i, 0xffffffff);
  }
  uint8_t data[80] = {1, 1, 4, 3, 2, 1, 255, 255, 0, 248, 224, 7, 31, 0};
  for (int kind = 1; kind <= 2; kind++) {
    data[1] = kind;
    size_t head = kind == 1 ? 15 : 24;
    for (uint32_t look = 0; look <= (kind == 1 ? 0 : 10); look++) {
      for (uint32_t flags = 0; flags < 4; flags++) {
        data[14] = kind == 1 ? flags : look;
        data[15] = flags;
        const int16_t temperatures[] = {-32768, 32767, -111, 0, 1, 10, 123, -3, -9, 120, 87, -45, -3, 12};
        std::memcpy(data + 16, temperatures + look, 8);
        for (size_t n = 0; n <= 25; n++) {
          std::memset(data + head, 'W', n);
          data[head + n] = 0;
          std::memset(data + head + n + 1, 'M', n);
          data[head + n * 2 + 1] = 0;
          size_t size = head + n * 2 + 2;
          uint32_t t = (flags * 86401 + 3600 * n + 59 * n) * 19;
          checkCard(data, size, t, true);
          for (size_t k = 0; k < size; k++) {
            checkCard(data, k, t, false);
            data[k] ^= 0xff;
            checkCard(data, size, t, false);
            data[k] ^= 0xff;
          }
          checkCard(data, size + 1, t, false);
        }
      }
    }
  }
  std::printf("Render OK %u cards and mutations, %u frames\n", cases, frames);
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { verify(); }
#else
int main() { verify(); }
#endif
