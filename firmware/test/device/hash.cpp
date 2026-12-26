#include "hash.h"
#include <mbedtls/sha256.h>

void mbedtls_sha256_init(mbedtls_sha256_context* context) { context->hash = new Hash(); }

void mbedtls_sha256_free(mbedtls_sha256_context* context) {
  delete context->hash;
  context->hash = nullptr;
}

int mbedtls_sha256_starts_ret(mbedtls_sha256_context* context, int is224) {
  if (is224) return -1;
  context->hash->start();
  return 0;
}

int mbedtls_sha256_update_ret(mbedtls_sha256_context* context, const unsigned char* input, size_t size) {
  context->hash->add(input, size);
  return 0;
}

int mbedtls_sha256_finish_ret(mbedtls_sha256_context* context, unsigned char output[32]) {
  context->hash->end(output);
  return 0;
}

int mbedtls_sha256_ret(const unsigned char* input, size_t size, unsigned char output[32], int is224) {
  if (is224) return -1;
  Hash once;
  once.start();
  once.add(input, size);
  once.end(output);
  return 0;
}
