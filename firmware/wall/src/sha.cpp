#include <mbedtls/sha256.h>
#include <string.h>
#include "sign.h"

static mbedtls_sha256_context running;
static bool started = false;

static void stop() {
  if (started) mbedtls_sha256_free(&running);
  started = false;
}

bool sha256(const uint8_t* data, size_t n, uint8_t out[32]) {
  if (mbedtls_sha256_ret(data, n, out, 0) == 0) return true;
  memset(out, 0, 32);
  return false;
}

bool shaStart() {
  stop();
  mbedtls_sha256_init(&running);
  started = true;
  if (mbedtls_sha256_starts_ret(&running, 0) != 0) stop();
  return started;
}

bool shaAdd(const uint8_t* data, size_t n) {
  if (!started) return false;
  if (n && mbedtls_sha256_update_ret(&running, data, n) != 0) stop();
  return started;
}

bool shaEnd(uint8_t out[32]) {
  bool ok = started && mbedtls_sha256_finish_ret(&running, out) == 0;
  stop();
  if (!ok) memset(out, 0, 32);
  return ok;
}
