#include <mbedtls/sha256.h>
#include "sign.h"

void sha256(const uint8_t* data, size_t n, uint8_t out[32]) { mbedtls_sha256_ret(data, n, out, 0); }
