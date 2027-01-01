#pragma once
#include <stddef.h>
struct Hash;
struct mbedtls_sha256_context { Hash* hash; };
extern "C" void mbedtls_sha256_init(mbedtls_sha256_context* context);
extern "C" void mbedtls_sha256_free(mbedtls_sha256_context* context);
extern "C" int mbedtls_sha256_starts_ret(mbedtls_sha256_context* context, int is224);
extern "C" int mbedtls_sha256_update_ret(mbedtls_sha256_context* context, const unsigned char* input, size_t size);
extern "C" int mbedtls_sha256_finish_ret(mbedtls_sha256_context* context, unsigned char output[32]);
extern "C" int mbedtls_sha256_ret(const unsigned char* input, size_t size, unsigned char output[32], int is224);
