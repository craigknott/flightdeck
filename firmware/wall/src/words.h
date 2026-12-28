// Small text helpers, kept apart from the chip so they can be tested.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string>

std::string jsonText(const std::string& s);                              // "..." with everything risky escaped
bool splitHost(const std::string& s, std::string& host, uint16_t& port); // "192.168.1.5:8770" or "server.local"
std::string formValue(const std::string& body, const std::string& name); // from "ssid=My+Wi-Fi&pass=..."
std::string tidyHost(std::string s);                                      // " http://server:8770/" -> "server:8770"
bool isSafe(const char* address);
const char* bareAddress(const char* address);
bool splitAddress(const std::string& s, std::string& host, uint16_t& port);
// Answers a phone that asks for the address behind any name: ours. `out` needs 540 bytes. 0: nothing to say.
size_t nameReply(const uint8_t* question, size_t n, uint8_t* out, const uint8_t ip[4]);
bool readOffer(const char* s, std::string& version, std::string& sha, uint32_t& size);
void clockText(int64_t localSeconds, bool hours24, char* out, size_t room);
void dateText(int64_t localSeconds, bool dayFirst, char* out, size_t room);
const char* wifiTrouble(int reason);
bool sameNetwork(const uint8_t a[4], const uint8_t b[4], const uint8_t mask[4]);

struct Reply {
  int code;
  long length;
  bool done, bad;
  Reply() : code(0), length(-1), done(false), bad(false), at(0), lines(0), total(0), cut(false) {}
  bool take(char c);

 private:
  char line[48];
  size_t at, lines, total;
  bool cut;
  void end();
};
