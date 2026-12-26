#pragma once
#include <WiFi.h>

class HTTPClient {
 public:
  bool begin(WiFiClient& client, String url);
  bool begin(WiFiClient& client, String host, uint16_t port, String uri = "/", bool https = false);
  void end();
  void setConnectTimeout(int32_t ms);
  void setTimeout(uint16_t ms);
  void useHTTP10(bool on = true);
  int GET();
  int getSize();
  String getString();
};
