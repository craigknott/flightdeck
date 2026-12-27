#pragma once
#include <Arduino.h>

class Preferences {
 public:
  bool begin(const char* name, bool readOnly = false);
  bool isKey(const char* key);
  bool remove(const char* key);
  String getString(const char* key, String fallback = String());
  size_t putString(const char* key, String value);
  bool getBool(const char* key, bool fallback = false);
  size_t putBool(const char* key, bool value);
  uint8_t getUChar(const char* key, uint8_t fallback = 0);
  size_t putUChar(const char* key, uint8_t value);
  size_t getBytesLength(const char* key);
  size_t getBytes(const char* key, void* buffer, size_t most);
  size_t putBytes(const char* key, const void* value, size_t size);

 private:
  std::string space;
  bool started = false, locked = false;
};
