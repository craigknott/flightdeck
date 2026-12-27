#pragma once
#include <WiFi.h>
#include <vector>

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

 private:
  struct Packet {
    uint64_t due;
    uint32_t from;
    std::string bytes;
    Packet(uint64_t due = 0, uint32_t from = 0, const std::string& bytes = std::string()) : due(due), from(from), bytes(bytes) {}
  };
  std::vector<Packet> coming;
  Packet here;
  std::string question;
  size_t taken = 0;
  bool open = false, held = false;
};
