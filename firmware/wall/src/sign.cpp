#include "sign.h"
#include <stdio.h>
#include <string.h>

bool hmac(const uint8_t key[KEY_BYTES], const uint8_t* text, size_t n, uint8_t out[32]) {
  if (n > SIGNED_MOST) return false;
  uint8_t inner[64 + SIGNED_MOST], outer[64 + 32];
  memset(inner, 0x36, 64);
  memset(outer, 0x5c, 64);
  for (size_t i = 0; i < KEY_BYTES; i++) { inner[i] ^= key[i]; outer[i] ^= key[i]; }
  if (n) memcpy(inner + 64, text, n);
  return sha256(inner, 64 + n, outer + 64) && sha256(outer, sizeof outer, out);
}

bool macStart(const uint8_t key[KEY_BYTES], uint32_t number) {
  uint8_t inner[64];
  const uint8_t count[4] = {(uint8_t)number, (uint8_t)(number >> 8), (uint8_t)(number >> 16), (uint8_t)(number >> 24)};
  memset(inner, 0x36, sizeof inner);
  for (size_t i = 0; i < KEY_BYTES; i++) inner[i] ^= key[i];
  return shaStart() && shaAdd(inner, sizeof inner) && shaAdd(count, sizeof count);
}

bool macAdd(const uint8_t* data, size_t n) { return shaAdd(data, n); }

bool macEnd(const uint8_t key[KEY_BYTES], uint8_t out[32]) {
  uint8_t outer[64 + 32];
  memset(outer, 0x5c, 64);
  for (size_t i = 0; i < KEY_BYTES; i++) outer[i] ^= key[i];
  return shaEnd(outer + 64) && sha256(outer, sizeof outer, out);
}

bool sameBytes(const uint8_t* a, const uint8_t* b, size_t n) {
  uint8_t differ = 0;
  for (size_t i = 0; i < n; i++) differ |= a[i] ^ b[i];
  return differ == 0;
}

void toHex(const uint8_t* in, size_t n, char* out) {
  static const char digits[] = "0123456789abcdef";
  for (size_t i = 0; i < n; i++) { out[i * 2] = digits[in[i] >> 4]; out[i * 2 + 1] = digits[in[i] & 15]; }
  out[n * 2] = 0;
}

bool isHex(const char* s, size_t n) {
  for (size_t i = 0; i < n; i++) if (!((s[i] >= '0' && s[i] <= '9') || (s[i] >= 'a' && s[i] <= 'f'))) return false;
  return s[n] == 0;
}

bool signTarget(const uint8_t key[KEY_BYTES], char* target, size_t room) {
  size_t n = strlen(target);
  uint8_t sum[32];
  if (n + 5 + 64 + 1 > room || !hmac(key, (const uint8_t*)target, n, sum)) return false;
  memcpy(target + n, "&sig=", 5);
  toHex(sum, 32, target + n + 5);
  return true;
}

bool sessionKeys(const uint8_t key[KEY_BYTES], const char* id, const char* nonce, const char* wallNonce, uint8_t proof[32], uint8_t session[KEY_BYTES]) {
  char text[96];
  if (!isHex(id, 6) || !isHex(nonce, 32) || !isHex(wallNonce, 16)) return false;
  int n = snprintf(text, sizeof text, "server\n%s\n%s\n%s", id, nonce, wallNonce);
  if (!hmac(key, (const uint8_t*)text, n, proof)) return false;
  n = snprintf(text, sizeof text, "session\n%s\n%s\n%s", id, nonce, wallNonce);
  return hmac(key, (const uint8_t*)text, n, session);
}

bool Digest::matches(const char* hex) {
  uint8_t sum[32];
  char text[65];
  bool ended = shaEnd(sum);
  toHex(sum, 32, text);
  bool right = good && ended && strlen(hex) == 64 && memcmp(text, hex, 64) == 0;
  good = false;
  return right;
}
