#pragma once
#include <WiFi.h>

class WiFiUDP {
 public:
  uint8_t begin(uint16_t port);
  void stop();
  int beginPacket(IPAddress address, uint16_t port);
  int endPacket();
  size_t write(const uint8_t* buffer, size_t size);
  int parsePacket();
  int read(unsigned char* buffer, size_t size);
  void flush();
  IPAddress remoteIP();
  uint16_t remotePort();
};
