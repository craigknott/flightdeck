#include "net.h"
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <string>
#include "discovery.h"
#include "words.h"

int netGet(const String& address, const char* path, String* body, size_t most, int ms) {
  std::string host;
  uint16_t port;
  if (!splitHost(address.c_str(), host, port)) return -1;
  WiFiClient net;
  HTTPClient http;
  http.setConnectTimeout(ms);
  http.setTimeout(ms);
  int code = -1;
  if (http.begin(net, host.c_str(), port, path)) {
    code = http.GET();
    int size = http.getSize();
    if (body && code == 200) {
      if (size < 0 || (size_t)size > most) code = -1;
      else *body = http.getString();
    }
  }
  http.end();
  return code;
}

int netFind(String found[FOUND_MOST], void (*meanwhile)()) {
  WiFiUDP udp;
  if (!udp.begin(53535)) return 0;
  uint8_t question[MDNS_QUESTION_BYTES];
  static uint8_t answer[600];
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
    int got = udp.read(answer, sizeof answer);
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
