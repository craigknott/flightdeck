#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "flight_update.h"
#include "rules.h"
#include "words.h"

static const uint32_t states[] = {0, 1, 2, 3, 4, 5, UINT32_MAX};

static uint32_t compareRecords() {
  uint32_t count = 0;
  for (auto image : states) for (unsigned record = 0; record <= 2; ++record) for (unsigned lookup = 0; lookup <= 3; ++lookup) {
    if (fd_test_lookup(lookup, image, record) != bootState((Lookup)lookup, image, (Boot)record)) abort();
    ++count;
  }
  const uint32_t sequences[] = {0, 1, 2, 3, UINT32_MAX};
  for (auto first : states) for (auto second : states) for (auto seq : sequences) for (auto next : sequences) {
    for (int corrupt = 0; corrupt < 4; ++corrupt) {
      uint8_t a[32] = {}, b[32] = {};
      auto put = [](uint8_t* p, uint32_t n) { memcpy(p, &n, 4); };
      put(a, seq);
      put(a + 24, first);
      put(a + 28, recordSum(a) ^ (corrupt & 1));
      put(b, next);
      put(b + 24, second);
      put(b + 28, recordSum(b) ^ (corrupt & 2));
      for (unsigned slot = 0; slot < 3; ++slot) for (unsigned slots = 0; slots <= 3; ++slots) {
        uint32_t got = fd_test_record(a, 32, b, 32, slot << 16 | slots);
        if (got != bootFromRecord(true, a, b, slot, slots)) {
          printf("Record mismatch at case %u\n", (unsigned)count);
          abort();
        }
        ++count;
      }
    }
  }
  return count;
}

static uint32_t compareOffers() {
  unsigned count = 0;
  for (const char* size : {"4295067297", "-4294867295", "99999999999999999999999999"}) {
    std::string text = "1.2.3 " + std::string(64, 'a') + " " + size;
    if (fd_test_offer((const uint8_t*)text.data(), text.size())) abort();
  }
  for (auto size : {0, 99999, 100000, 100001, 999999, 3342335, 3342336, 99999999}) for (auto len : {0, 1, 8, 23, 24}) {
    for (auto digits : {63, 64, 65}) for (char digit : {'a', 'A', 'z', '0'}) {
      std::string text = std::string(len, 'v') + " " + std::string(digits, digit) + " " + std::to_string(size);
      std::string version, hash;
      uint32_t bytes = 0;
      bool valid = readOffer(text.c_str(), version, hash, bytes);
      uint32_t got = fd_test_offer((const uint8_t*)text.data(), text.size());
      if (got != (valid ? bytes : 0)) {
        printf("Offer mismatch at case %u\n", count);
        abort();
      }
      ++count;
    }
  }
  return count;
}

#ifdef ESP_PLATFORM
extern "C" void app_main() {
#else
void compareUpdate() {
#endif
  printf("Blood OTA OK %u boot decisions, %u offers\n", (unsigned)compareRecords(), (unsigned)compareOffers());
}
