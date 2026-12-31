#include "net.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>
#include <esp_task_wdt.h>
#include <string>
#include "discovery.h"
#include "roots.h"
#include "words.h"

constexpr uint32_t SAFE_KNOCK = 4, SAFE_SHAKE = 6;

struct Safe : WiFiClientSecure {
  void hurry(int ms) { sslclient->socket_timeout = ms; }
};

Cable::~Cable() { stop(); }

WiFiClient& Cable::wire() {
  if (safe) return *safe;
  return plain;
}

bool Cable::connect(const String& address, int ms) {
  std::string host;
  uint16_t port;
  stop();
  if (!splitAddress(address.c_str(), host, port)) return false;
  if (!isSafe(address.c_str())) {
    if (!plain.connect(host.c_str(), port, ms)) return false;
    plain.setNoDelay(true);
    return true;
  }
  IPAddress ip;
  if (!WiFi.hostByName(host.c_str(), ip)) return false;
  safe = new Safe();
  safe->setTimeout(SAFE_KNOCK);
  safe->setHandshakeTimeout(SAFE_SHAKE);
  bool open = safe->connect(ip, port, host.c_str(), ROOTS, nullptr, nullptr);
  esp_task_wdt_reset();
  if (!open) stop();
  return open;
}

bool Cable::say(const String& text, int ms) {
  if (safe) safe->hurry(ms);
  return wire().write((const uint8_t*)text.c_str(), text.length()) == text.length();
}

bool Cable::connected() { return wire().connected(); }

int Cable::available() { return max(0, wire().available()); }

int Cable::read() { return wire().read(); }

int Cable::read(uint8_t* into, size_t room) { return wire().read(into, room); }

void Cable::stop() {
  wire().stop();
  delete safe;
  safe = nullptr;
}

static bool ended(Cable& net) { return !net.connected() && !net.available(); }

int netOpen(Cable& net, const String& address, const char* path, int ms, long* length, bool stays) {
  if (!net.connect(address, ms)) return -1;
  net.say(String("GET ") + path + (stays ? " HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall" : " HTTP/1.0") + "\r\nHost: " + bareAddress(address.c_str()) + "\r\n\r\n", ms);
  Reply reply;
  uint32_t start = millis();
  while (!reply.done && !reply.bad && millis() - start < (uint32_t)ms) {
    int c = net.read();
    if (c >= 0) { reply.take((char)c); continue; }
    if (ended(net)) break;
    delay(1);
  }
  if (!reply.done) { net.stop(); return -1; }
  if (length) *length = reply.length;
  return reply.code;
}

int netGet(const String& address, const char* path, String* body, size_t most, int ms) {
  Cable net;
  long length = -1;
  int code = netOpen(net, address, path, ms, &length);
  if (body && code == 200) {
    *body = "";
    uint32_t start = millis();
    bool fits = length >= 0 && (size_t)length <= most;
    while (fits && body->length() < (size_t)length && millis() - start < (uint32_t)ms) {
      int c = net.read();
      if (c >= 0) { *body += (char)c; continue; }
      if (ended(net)) break;
      delay(1);
    }
    if (!fits || body->length() != (size_t)length) code = -1;
  }
  net.stop();
  return code;
}

int netFind(String found[FOUND_MOST], void (*meanwhile)()) {
  WiFiUDP udp;
  if (!udp.begin(53535)) return 0;
  uint8_t question[MDNS_QUESTION_BYTES];
  constexpr size_t maxAnswer = 600;
#ifdef FD_SHARED_TRANSFER
  static_assert(maxAnswer <= sizeof wallTransfer, "Room for mDNS");
  auto& answer = wallTransfer;
#else
  static uint8_t answer[maxAnswer];
#endif
  size_t size = mdnsQuestion(question, sizeof question);
  IPAddress ours = WiFi.localIP(), mask = WiFi.subnetMask();
  const uint8_t us[4] = {ours[0], ours[1], ours[2], ours[3]}, net[4] = {mask[0], mask[1], mask[2], mask[3]};
  int count = 0;
  uint32_t start = millis(), asked = 0;
  for (bool first = true; count < FOUND_MOST && millis() - start < 1300; first = false) {
    if (first || millis() - asked > 400) {
      asked = millis();
      if (udp.beginPacket(IPAddress(224, 0, 0, 251), 5353)) { udp.write(question, size); udp.endPacket(); }
    }
    if (udp.parsePacket() <= 0) { if (meanwhile) meanwhile(); delay(10); continue; }
    int got = udp.read(answer, maxAnswer);
    IPAddress from = udp.remoteIP();
    udp.flush();
    const uint8_t them[4] = {from[0], from[1], from[2], from[3]};
    uint16_t port = 0;
    if (got <= 0 || !sameNetwork(us, them, net) || !mdnsAnswer(answer, got, port)) continue;
    String address = from.toString() + ":" + String(port);
    bool known = false;
    for (int i = 0; i < count; i++) if (found[i] == address) known = true;
    if (!known) found[count++] = address;
  }
  udp.stop();
  return count;
}
