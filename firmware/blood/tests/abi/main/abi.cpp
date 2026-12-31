#include <flight_abi.h>
#include <stdio.h>
#include <stdlib.h>

extern "C" uint32_t fd_hw_write(const uint8_t* data, size_t n, uint32_t shift, uint8_t* out, size_t room, uint32_t token) {
  if (n != 4 || room != 4 || shift + 65536 != token) abort();
  for (size_t i = 0; i < n; ++i) out[i] = data[i] + shift;
  return token;
}

static void verify() {
  wall_State state = {};
  uint8_t src[] = {7, 0, 255, 129}, dst[4];
  for (unsigned i = 0; i < 512; ++i) {
    if (fd_blood_sample(&state, src, 4, dst, 4) != i + 1 || !state.ring.active ||
        state.ring.sequence != i + 1 || state.ring.samples[i % 32] != uint8_t(7 + i)) abort();
    for (unsigned j = 0; j < 4; ++j) if (dst[j] != uint8_t(src[j] + i)) abort();
  }
  if (state.rows != UINT64_MAX || fd_blood_sample(&state, src, 4, src, 4) ||
      fd_blood_sample(&state, src, 4, state.ring.samples, 4) ||
      fd_blood_sample(nullptr, src, 4, dst, 4) || state.ring.sequence != 512) abort();
  puts("Blood ABI OK 512 calls");
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { verify(); }
#else
int main() { verify(); }
#endif
