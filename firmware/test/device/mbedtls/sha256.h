#pragma once
#include <stddef.h>
struct Hash;
struct mbedtls_sha256_context { Hash* hash; };
void mbedtls_sha256_init(mbedtls_sha256_context* context);
void mbedtls_sha256_free(mbedtls_sha256_context* context);
int mbedtls_sha256_starts_ret(mbedtls_sha256_context* context, int is224);
int mbedtls_sha256_update_ret(mbedtls_sha256_context* context, const unsigned char* input, size_t size);
int mbedtls_sha256_finish_ret(mbedtls_sha256_context* context, unsigned char output[32]);
int mbedtls_sha256_ret(const unsigned char* input, size_t size, unsigned char output[32], int is224);
