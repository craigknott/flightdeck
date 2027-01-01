#pragma once
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <string>

using std::max;
using std::min;

#define PROGMEM
#define HEX 16
#define INPUT_PULLUP 5
#define SET_LOOP_TASK_STACK_SIZE(size) size_t getArduinoLoopTaskStackSize() { return size; }

class String {
 public:
  String(const char* from = "") : text(from ? from : "") {}
  String(int value, unsigned char base = 10) : text(digits(value < 0 ? -(long long)value : value, base, value < 0)) {}
  String(unsigned int value, unsigned char base = 10) : text(digits(value, base, false)) {}
  String(long value, unsigned char base = 10) : text(digits(value < 0 ? -(long long)value : value, base, value < 0)) {}
  String(unsigned long value, unsigned char base = 10) : text(digits(value, base, false)) {}
  String& operator=(const char* other) { text = other ? other : ""; return *this; }
  String& operator+=(const String& other) { text += other.text; return *this; }
  String& operator+=(const char* other) { text += other ? other : ""; return *this; }
  String& operator+=(char other) { text += other; return *this; }
  bool operator==(const String& other) const { return text == other.text; }
  bool operator==(const char* other) const { return text == (other ? other : ""); }
  bool operator!=(const String& other) const { return text != other.text; }
  bool operator!=(const char* other) const { return text != (other ? other : ""); }
  unsigned int length() const { return (unsigned int)text.size(); }
  const char* c_str() const { return text.c_str(); }
  String substring(unsigned int from) const { return String(from < text.size() ? text.c_str() + from : ""); }

 private:
  std::string text;
  static std::string digits(unsigned long long value, unsigned char base, bool negative);
};
inline String operator+(const String& one, const String& two) { String sum(one); sum += two; return sum; }

class IPAddress {
 public:
  IPAddress() : part{0, 0, 0, 0} {}
  IPAddress(uint8_t a, uint8_t b, uint8_t c, uint8_t d) : part{a, b, c, d} {}
  IPAddress(uint32_t address) { memcpy(part, &address, 4); }
  uint8_t operator[](int index) const { return part[index]; }
  operator uint32_t() const { uint32_t address; memcpy(&address, part, 4); return address; }
  String toString() const;

 private:
  uint8_t part[4];
};

class Print {
 public:
  virtual ~Print() {}
  virtual size_t write(const uint8_t* data, size_t size) = 0;
  size_t printf(const char* format, ...) __attribute__((format(printf, 2, 3)));
  size_t println(const char* text);
};

class HWCDC : public Print {
 public:
  void begin(unsigned long speed);
  void setTxTimeoutMs(uint32_t ms);
  size_t write(const uint8_t* data, size_t size) override;
};
extern HWCDC Serial;

class EspClass {
 public:
  uint32_t getFreeHeap();
  uint32_t getMinFreeHeap();
  uint32_t getMaxAllocHeap();
  uint64_t getEfuseMac();
  void restart() __attribute__((noreturn));
};
extern EspClass ESP;

typedef enum {
  ESP_RST_UNKNOWN,
  ESP_RST_POWERON,
  ESP_RST_EXT,
  ESP_RST_SW,
  ESP_RST_PANIC,
  ESP_RST_INT_WDT,
  ESP_RST_TASK_WDT,
  ESP_RST_WDT,
  ESP_RST_DEEPSLEEP,
  ESP_RST_BROWNOUT,
  ESP_RST_SDIO
} esp_reset_reason_t;
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_INVALID_ARG 0x102
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106

extern "C" esp_reset_reason_t esp_reset_reason();
extern "C" uint32_t esp_random();
unsigned long millis();
void delay(uint32_t ms);
void pinMode(uint8_t pin, uint8_t mode);
int digitalRead(uint8_t pin);
