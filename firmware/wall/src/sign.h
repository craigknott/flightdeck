#pragma once
#include <stddef.h>
#include <stdint.h>

constexpr size_t KEY_BYTES = 32;
constexpr size_t SIGNED_MOST = 320;

bool sha256(const uint8_t* data, size_t n, uint8_t out[32]);
bool shaStart();
bool shaAdd(const uint8_t* data, size_t n);
bool shaEnd(uint8_t out[32]);
bool macStart(const uint8_t key[KEY_BYTES], uint32_t number);
bool macAdd(const uint8_t* data, size_t n);
bool macEnd(const uint8_t key[KEY_BYTES], uint8_t out[32]);
bool hmac(const uint8_t key[KEY_BYTES], const uint8_t* text, size_t n, uint8_t out[32]);
bool sameBytes(const uint8_t* a, const uint8_t* b, size_t n);
void toHex(const uint8_t* in, size_t n, char* out);
bool isHex(const char* s, size_t n);
bool signTarget(const uint8_t key[KEY_BYTES], char* target, size_t room);

struct Digest {
  bool good;
  Digest() : good(false) {}
  bool start() { good = shaStart(); return good; }
  bool add(const uint8_t* data, size_t n) { good = good && shaAdd(data, n); return good; }
  bool matches(const char* hex);
};

bool sessionKeys(const uint8_t key[KEY_BYTES], const char* id, const char* nonce, const char* wallNonce, uint8_t proof[32], uint8_t session[KEY_BYTES]);
