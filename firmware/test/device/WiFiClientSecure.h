#pragma once
#include <WiFi.h>

class WiFiClientSecure : public WiFiClient {
 public:
  WiFiClientSecure();
  ~WiFiClientSecure() override;
  int setTimeout(uint32_t seconds);
  void setHandshakeTimeout(unsigned long seconds);
  int connect(IPAddress address, uint16_t port, const char* host, const char* roots, const char* cert, const char* key);
  void stop() override;

 private:
  uint32_t knock = 0, shake = 0;
  bool up = false;
};
