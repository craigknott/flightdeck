#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <functional>

using std::max;
using std::min;

typedef enum { OK = 0, FAIL, PENDING, BUSY, CANCEL } STATUS;

#define PROGMEM
#define HEX 16
#define INPUT_PULLUP 5
#define SET_LOOP_TASK_STACK_SIZE(size) size_t getArduinoLoopTaskStackSize() { return size; }

class String {
 public:
  String(const char* text = "");
  String(const String& other);
  String(int value, unsigned char base = 10);
  String(unsigned int value, unsigned char base = 10);
  String(long value, unsigned char base = 10);
  String(unsigned long value, unsigned char base = 10);
  String& operator=(const String& other);
  String& operator=(const char* text);
  String& operator+=(const String& other);
  String& operator+=(const char* text);
  bool operator==(const String& other) const;
  bool operator==(const char* text) const;
  bool operator!=(const String& other) const;
  bool operator!=(const char* text) const;
  unsigned int length() const;
  const char* c_str() const;
  bool startsWith(const String& start) const;
  int indexOf(const String& part) const;
  String substring(unsigned int from) const;
};
String operator+(const String& one, const String& two);

class IPAddress {
 public:
  IPAddress();
  IPAddress(uint8_t a, uint8_t b, uint8_t c, uint8_t d);
  IPAddress(uint32_t address);
  uint8_t operator[](int index) const;
  operator uint32_t() const;
  String toString() const;
};

class Stream {
 public:
  size_t printf(const char* format, ...) __attribute__((format(printf, 2, 3)));
  size_t println(const char* text);
  void setTimeout(unsigned long seconds);
  String readStringUntil(char end);
};

class HWCDC : public Stream {
 public:
  void begin(unsigned long speed);
  void setTxTimeoutMs(uint32_t ms);
};
extern HWCDC Serial;

class EspClass {
 public:
  uint32_t getFreeHeap();
  uint32_t getMinFreeHeap();
  uint32_t getMaxAllocHeap();
  uint64_t getEfuseMac();
  void restart();
};
extern EspClass ESP;

typedef enum { ESP_RST_UNKNOWN, ESP_RST_POWERON } esp_reset_reason_t;
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106
#define ESP_FAIL -1

esp_reset_reason_t esp_reset_reason();
uint32_t esp_random();
unsigned long millis();
void delay(uint32_t ms);
void pinMode(uint8_t pin, uint8_t mode);
int digitalRead(uint8_t pin);
