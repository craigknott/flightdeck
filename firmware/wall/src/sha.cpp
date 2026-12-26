#include <mbedtls/sha256.h>
#include <string.h>
#include "sign.h"

static mbedtls_sha256_context running;
static bool started = false;

void sha256(const uint8_t* data, size_t n, uint8_t out[32]) { mbedtls_sha256_ret(data, n, out, 0); }

void shaStart() {
  if (started) mbedtls_sha256_free(&running);
  mbedtls_sha256_init(&running);
  mbedtls_sha256_starts_ret(&running, 0);
  started = true;
}

void shaAdd(const uint8_t* data, size_t n) {
  if (started && n) mbedtls_sha256_update_ret(&running, data, n);
}

void shaEnd(uint8_t out[32]) {
  memset(out, 0, 32);
  if (!started) return;
  mbedtls_sha256_finish_ret(&running, out);
  mbedtls_sha256_free(&running);
  started = false;
}
