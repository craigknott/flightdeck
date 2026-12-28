#pragma once
#include <WiFi.h>

struct sslclient_context { unsigned long socket_timeout; };

class WiFiClientSecure : public WiFiClient {
 public:
  int setTimeout(uint32_t seconds);
  void setHandshakeTimeout(unsigned long seconds);
  int connect(IPAddress address, uint16_t port, const char* host, const char* roots, const char* cert, const char* key);

 protected:
  sslclient_context* sslclient;
};
