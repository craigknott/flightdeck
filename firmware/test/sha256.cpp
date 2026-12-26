#include <cstring>
#include "sign.h"

static const uint32_t ROUND[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
    0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
    0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
    0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
    0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

static uint32_t turn(uint32_t x, int n) { return x >> n | x << (32 - n); }

static void block(uint32_t state[8], const uint8_t* p) {
  uint32_t w[64], v[8];
  for (int i = 0; i < 16; i++) w[i] = static_cast<uint32_t>(p[i * 4]) << 24 | p[i * 4 + 1] << 16 | p[i * 4 + 2] << 8 | p[i * 4 + 3];
  for (int i = 16; i < 64; i++) {
    uint32_t a = turn(w[i - 15], 7) ^ turn(w[i - 15], 18) ^ w[i - 15] >> 3, b = turn(w[i - 2], 17) ^ turn(w[i - 2], 19) ^ w[i - 2] >> 10;
    w[i] = w[i - 16] + a + w[i - 7] + b;
  }
  std::memcpy(v, state, sizeof v);
  for (int i = 0; i < 64; i++) {
    uint32_t one = v[7] + (turn(v[4], 6) ^ turn(v[4], 11) ^ turn(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + ROUND[i] + w[i];
    uint32_t two = (turn(v[0], 2) ^ turn(v[0], 13) ^ turn(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]));
    for (int j = 7; j > 0; j--) v[j] = v[j - 1];
    v[4] += one;
    v[0] = one + two;
  }
  for (int i = 0; i < 8; i++) state[i] += v[i];
}

struct Hash {
  uint32_t state[8];
  uint8_t part[64];
  size_t held;
  uint64_t total;

  void start() {
    static const uint32_t first[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    std::memcpy(state, first, sizeof state);
    held = 0;
    total = 0;
  }

  void add(const uint8_t* data, size_t n) {
    total += n;
    while (n) {
      size_t some = 64 - held < n ? 64 - held : n;
      std::memcpy(part + held, data, some);
      held += some; data += some; n -= some;
      if (held == 64) { block(state, part); held = 0; }
    }
  }

  void end(uint8_t out[32]) {
    uint64_t bits = total * 8;
    uint8_t last[72] = {0x80};
    size_t pad = (held < 56 ? 56 : 120) - held;
    for (int i = 0; i < 8; i++) last[pad + i] = static_cast<uint8_t>(bits >> (8 * (7 - i)));
    add(last, pad + 8);
    for (int i = 0; i < 8; i++) for (int j = 0; j < 4; j++) out[i * 4 + j] = static_cast<uint8_t>(state[i] >> (24 - 8 * j));
  }
};

static Hash running;
static bool started = false;
long shaFailAt = -1;
long shaOps = 0;

static bool works() { return shaOps++ != shaFailAt; }

bool sha256(const uint8_t* data, size_t n, uint8_t out[32]) {
  if (!works()) { std::memset(out, 0, 32); return false; }
  Hash once;
  once.start();
  once.add(data, n);
  once.end(out);
  return true;
}

bool shaStart() {
  started = works();
  if (started) running.start();
  return started;
}

bool shaAdd(const uint8_t* data, size_t n) {
  if (!started) return false;
  if (!works()) { started = false; return false; }
  if (n) running.add(data, n);
  return true;
}

bool shaEnd(uint8_t out[32]) {
  bool ok = started && works();
  started = false;
  if (ok) running.end(out); else std::memset(out, 0, 32);
  return ok;
}
