#include <cstring>
#include "device/hash.h"
#include "sign.h"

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
