#include "store.h"
#include <Preferences.h>

Saved saved;
static Preferences p;
static uint8_t key[32];
static bool keyed = false;

void storeLoad() {
  p.begin("wall", false);
  saved.ssid = p.getString("ssid", "");
  saved.pass = p.getString("pass", "");
  saved.server = p.getString("tower", SERVER_ADDRESS);     // the key keeps its first name, so that walls in use keep their address
  saved.proven = p.getBool("proven", false);
  keyed = p.isKey("key") && p.getBytesLength("key") == sizeof key && p.getBytes("key", key, sizeof key) == sizeof key;
}

void storeSave() {
  p.putString("ssid", saved.ssid);
  p.putString("pass", saved.pass);
  p.putString("tower", saved.server);
  p.putBool("proven", saved.proven);
}

String storeNote(const char* key) { return p.getString(key, ""); }

bool storeNote(const char* key, const String& value) {
  if (value.length()) return p.putString(key, value) > 0;
  return !p.isKey(key) || p.remove(key);
}

bool storeThirdQuickStart() {
  int n = p.getUChar("starts", 0) + 1;
  p.putUChar("starts", n >= 3 ? 0 : n);
  return n >= 3;
}

void storeCalm() { if (p.getUChar("starts", 0)) p.putUChar("starts", 0); }

bool storeKey(uint8_t out[32]) {
  if (keyed) memcpy(out, key, sizeof key);
  return keyed;
}

bool storeKeySet(const uint8_t fresh[32]) {
  uint8_t back[32];
  keyed = p.putBytes("key", fresh, 32) == 32 && p.getBytes("key", back, 32) == 32 && !memcmp(back, fresh, 32);
  if (keyed) memcpy(key, fresh, 32); else if (p.isKey("key")) p.remove("key");
  return keyed;
}

void storeKeyClear() {
  keyed = false;
  memset(key, 0, sizeof key);
  if (p.isKey("key")) p.remove("key");
}
