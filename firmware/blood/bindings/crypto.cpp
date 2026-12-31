#include "sign.h"

extern "C" bool fd_hw_sha(const uint8_t* data, size_t n, uint8_t* out, size_t room) {
  return room == 32 && sha256(data, n, out);
}

extern "C" bool fd_hw_sha_start() {
  return shaStart();
}

extern "C" bool fd_hw_sha_add(const uint8_t* data, size_t n) {
  return shaAdd(data, n);
}

extern "C" bool fd_hw_sha_end(uint8_t* out, size_t room) {
  return room == 32 && shaEnd(out);
}
