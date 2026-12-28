#pragma once
#include <WiFi.h>

struct sslclient_context { unsigned long socket_timeout; };

class WiFiClientSecure : public WiFiClient {
 public:
  WiFiClientSecure();
  ~WiFiClientSecure() override;
  int setTimeout(uint32_t seconds);
  void setHandshakeTimeout(unsigned long seconds);
  int connect(IPAddress address, uint16_t port, const char* host, const char* roots, const char* cert, const char* key);
  size_t write(const uint8_t* data, size_t size) override;
  void stop() override;

 protected:
  sslclient_context* sslclient;

 private:
  uint32_t knock = 0, shake = 0;
  bool up = false;
  std::string place;
  sslclient_context context = {0};
};
