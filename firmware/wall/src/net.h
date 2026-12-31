#pragma once
#include <Arduino.h>
#include <WiFi.h>

struct Safe;

constexpr int FOUND_MOST = 3;

#ifdef FD_SHARED_TRANSFER
extern uint8_t wallTransfer[2048];
#endif

class Cable {
 public:
  Cable() {}
  Cable(const Cable&) = delete;
  Cable& operator=(const Cable&) = delete;
  ~Cable();
  bool connect(const String& address, int ms);
  bool say(const String& text, int ms);
  bool connected();
  int available();
  int read();
  int read(uint8_t* into, size_t room);
  void stop();

 private:
  WiFiClient plain;
  Safe* safe = nullptr;
  WiFiClient& wire();
};

int netOpen(Cable& net, const String& address, const char* path, int ms, long* length = nullptr, bool stays = false);
int netGet(const String& address, const char* path, String* body = nullptr, size_t most = 0, int ms = 1500);
int netFind(String found[FOUND_MOST], void (*meanwhile)());
