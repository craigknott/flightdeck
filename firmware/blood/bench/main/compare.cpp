#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <flight_blood.h>
#include "feed.h"

extern Canvas reference;
void restartStock();
int takeStock(const uint8_t*, size_t);
uint32_t stockPictures();

static Canvas actual;
static Feed reader(actual);
static unsigned cases, fragments;
static uint8_t raw[11 + 16384], packed[11 + 64 * 6];

static void require(bool value, int line) {
  if (!value) {
    printf("Blood mismatch at line %d, case %u, fragment %u\n", line, cases, fragments);
    abort();
  }
}

#define CHECK(test) require((test), __LINE__)

static void header(uint8_t* p, char kind, size_t size, uint64_t mask) {
  p[0] = kind;
  p[1] = size - 3;
  p[2] = (size - 3) >> 8;
  memcpy(p + 3, &mask, 8);
}

static void reset() {
  restartStock();
  reader.restart();
  reference.changed = actual.changed = 0;
  memset(reference.px, 0x55, sizeof reference.px);
  memset(actual.px, 0x55, sizeof actual.px);
}

static int send(const uint8_t* data, size_t n, size_t step) {
  cases++;
  int result = 0;
  while (n) {
    size_t part = step < n ? step : n;
    int expected = takeStock(data, part);
    result = reader.take(data, part);
    fragments++;
    CHECK(result == expected && result != 0);
    CHECK(reader.pictures == stockPictures() && actual.changed == reference.changed);
    if (result < 0) break;
    data += result;
    n -= result;
  }
  CHECK(!memcmp(actual.px, reference.px, sizeof actual.px));
  return result;
}

static void compare() {
  header(raw, 'F', sizeof raw, ~0ull);
  for (size_t i = 11; i < sizeof raw; i++) raw[i] = i * 73 + (i >> 8);
  header(packed, 'R', sizeof packed, ~0ull);
  for (size_t i = 11; i < sizeof packed; i += 3) {
    packed[i] = 0xbf;
    packed[i + 1] = i;
    packed[i + 2] = i >> 1;
  }
  const size_t steps[] = {1, 2, 3, 7, 11, 127, 255, 256, 257, 2048, sizeof raw};
  for (size_t step : steps) {
    reset();
    CHECK(send(raw, sizeof raw, step) > 0);
    CHECK(actual.changed == ~0ull);
    reset();
    CHECK(send(packed, sizeof packed, step) > 0);
    reference.changed = actual.changed = 0;
    uint8_t sparse[] = {'R', 19, 0, 1,0,0,0,0,0,0,128, 0xbf,1,2,0x3f, 0x40,3,4,0x3e,0xbf,5,6};
    CHECK(send(sparse, sizeof sparse, step) > 0);
    CHECK(actual.changed == (1ull << 63 | 1));
    uint8_t partial[11 + 512] = {};
    header(partial, 'F', sizeof partial, 1ull << 32 | 1ull << 7);
    CHECK(send(partial, sizeof partial, step) > 0);
    CHECK(actual.changed == reference.changed);
  }
  for (unsigned op = 0; op < 256; op++) {
    reset();
    CHECK(send(packed, sizeof packed, 97) > 0);
    reference.changed = actual.changed = 0;
    uint8_t run[11 + 1 + 128 + 2] = {};
    size_t dots = (op & 63) + 1;
    size_t n = 11;
    run[n++] = op;
    size_t bytes = op < 64 ? 0 : op < 128 ? 2 * dots : 2;
    for (size_t i = 0; i < bytes; i++) run[n++] = 0x31 + i;
    run[n++] = 63;
    if (dots < 64) run[n++] = 63 - dots;
    header(run, 'R', n, 1ull << (op & 63));
    CHECK((send(run, n, 1 + op % 9) > 0) == (op < 192));
  }
  for (unsigned cut = 0; cut <= sizeof packed; cut++) {
    reset();
    uint32_t before = reader.pictures;
    send(packed, cut, 13);
    CHECK(reader.pictures == before + (cut == sizeof packed));
  }
  for (unsigned i = 0; i < sizeof packed; i++) {
    reset();
    packed[i] ^= 0x81;
    send(packed, sizeof packed, 1 + i % 23);
    packed[i] ^= 0x81;
  }
  for (uint32_t p = 0; p <= 65535; p++) {
    uint32_t r = p >> 11, g = p >> 5 & 63, b = p & 31;
    r = r * 8 + r / 4;
    g = g * 4 + g / 16;
    b = b * 8 + b / 4;
    CHECK(fd_blood_rgb888(p) == (r << 16 | g << 8 | b));
    CHECK(fd_blood_compose(0, p, 1) == ((r * 31 / 2048) << 11 | (g * 31 / 1024) << 5 | b * 31 / 2048));
    CHECK(fd_blood_compose(p, 123, 0) == (p == 0 ? 123 : p == 1 ? 0 : p));
  }
  uint8_t frame[] = {63, 1, 0, 0, 127, 0x34, 0x12};
  CHECK(fd_blood_frame(frame, sizeof frame) && !fd_blood_frame(frame, sizeof frame - 1));
  uint8_t line[256] = {32, 0, 1, 0}, bits[16] = {};
  CHECK(fd_blood_solid(line, sizeof line, 0, bits, sizeof bits) && bits[0] == 2);
  CHECK(fd_blood_solid(line, sizeof line, 1, bits, sizeof bits) && bits[0] == 3);
  CHECK(!fd_blood_solid(line, sizeof line, 1, line, sizeof bits));
  CHECK(!fd_blood_begin(nullptr, 8, 8, 2));
  CHECK(!fd_blood_frame((const uint8_t*)UINTPTR_MAX, 2));
  printf("Blood OK %u streams, %u fragments, 65536 colors\n", cases, fragments);
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { compare(); }
#else
int main() { compare(); }
#endif
