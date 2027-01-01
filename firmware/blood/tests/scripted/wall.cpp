#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <WiFi.h>
#include <flight_app.h>
#include "bench.h"
#include "cellar.h"
#include "flashfile.h"
#include "panel.h"
#include "portal.h"
#include "net.h"

extern wall_Wall device;
void setup();
void loop();

static bool near = true, joined = false;
static uint16_t lamps[H][W];
static int veiled = 256, lit = -1;
static uint32_t showTakes = 0;
static std::string seen;

namespace bench {
uint64_t now() { return clockNow; }
void pass(uint32_t) {}
void serial(const uint8_t*, size_t) {}
void every(uint64_t, void (*)(void*), void*) {}
void feed() {}
void arm(uint32_t) {}
void watch() {}
bool buttonDown() { return false; }
uint32_t random() { return 0x11223344; }
uint64_t chipId() { return 0xA1B2C3ull << 24; }
void leave(const char*, int code) { std::exit(code); }
void broken(const std::string& why) {
  std::fprintf(stderr, "%s\n", why.c_str());
  std::exit(3);
}
}

const esp_partition_t* esp_partition_find_first(esp_partition_type_t, esp_partition_subtype_t, const char*) {
  return cellar::partition();
}

namespace flash {
bool refuses(const std::string&) { return false; }
std::string get(const std::string&, const std::string& otherwise) { return otherwise; }
void set(const std::string&, const std::string&) {}
}

WiFiClass WiFi;
wl_status_t WiFiClass::status() { return joined && near ? WL_CONNECTED : WL_DISCONNECTED; }
wl_status_t WiFiClass::begin(const char*, const char*) {
  joined = near;
  return status();
}
bool WiFiClass::disconnect(bool, bool) {
  joined = false;
  return true;
}
bool WiFiClass::mode(wifi_mode_t) { return true; }
void WiFiClass::persistent(bool) {}
bool WiFiClass::setHostname(const char*) { return true; }
bool WiFiClass::setSleep(bool) { return true; }
int WiFiClass::onEvent(WiFiEventFuncCb, arduino_event_id_t) { return 1; }
IPAddress WiFiClass::localIP() { return IPAddress(192, 168, 7, 20); }
String WiFiClass::SSID() { return "Home"; }
int8_t WiFiClass::RSSI() { return -60; }
int32_t WiFiClass::channel() { return 6; }

static void note(char kind, uint32_t value) {
  char text[40];
  std::snprintf(text, sizeof text, "%s%c%u@%u", seen.empty() ? "" : " ", kind, value, clockNow);
  seen += text;
}

bool panelStart() { return true; }
void panelLight(int percent) { lit = percent; }
void panelVeil(int level) {
  if (level == veiled) return;
  veiled = level;
  note('v', level);
}
void panelShow(Canvas& c, Dress* dress) {
  if (dress || c.changed != ~0ull) bench::broken("expected a complete DMA buffer");
  std::memcpy(lamps, c.px, sizeof lamps);
  clockNow += showTakes;
  uint32_t sum = 2166136261u;
  const uint8_t* bytes = reinterpret_cast<const uint8_t*>(lamps);
  for (size_t at = 0; at < sizeof lamps; at++) sum = (sum ^ bytes[at]) * 16777619u;
  note('s', sum);
}

void portalStart(bool) {}
void portalStop() {}
void portalRun() {}
const char* portalCode() { return "12345678"; }
Phone portalPhone() { return NOBODY; }
bool portalFinds(const String&) { return near; }
bool portalWish(Wish&) { return false; }
void portalSay(const char*, const String&) {}

static uint32_t number(const unsigned char* at) {
  return at[0] | at[1] << 8 | at[2] << 16 | static_cast<uint32_t>(at[3]) << 24;
}

static bool showsCard() {
  static wall_Canvas alone;
  return fd_blood_script_card(&device, &alone, clockNow) && !std::memcmp(lamps, alone.px, sizeof lamps);
}

int main(int count, char** words) {
  if (count < 3) return 2;
  bool live = count > 3;
  FILE* out = std::fopen(words[1], "wb");
  if (!out) return 2;
  setup();
  device.saved.keyed = std::string(words[2]) == "paired";
  if (device.saved.keyed) std::memset(device.saved.key, 0x5a, sizeof device.saved.key);
  while (device.mode != 1) loop();
  unsigned char head[9];
  while (std::fread(head, 1, sizeof head, stdin) == sizeof head) {
    std::string bytes(number(head + 5), '\0');
    if (bytes.size() && std::fread(&bytes[0], 1, bytes.size(), stdin) != bytes.size()) return 2;
    while (head[4] == 'W' && static_cast<int32_t>(number(head) - clockNow) > 10) {
      clockNow += 10;
      loop();
    }
    if (head[4] == 'W') continue;
    bool busy = stuck = stuck && static_cast<int32_t>(number(head) - clockNow) < 0;
    if (!busy) clockNow = number(head);
    switch (head[4]) {
      case 'O':
        line = {true, false, "", ""};
        if (device.mode == 1) device.last_try = 0;
        break;
      case 'X': line.open = false; break;
      case 'N': near = bytes[0]; break;
      case 'H':
        if (!fd_blood_script_hold(&device, reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size()))
          bench::broken("the film could not be stored");
        break;
      case 'G': device.pressed = 1; break;
      case 'T': readTakes = bytes[0]; break;
      case 'D': showTakes = bytes[0]; break;
      case 'L':
        if (!fd_blood_script_setup(&device)) bench::broken("failed to enter setup");
        break;
      case 'R': host = static_cast<Host>(bytes[0]); break;
      case 'B':
        if (line.open) line.coming += bytes;
        break;
    }
    if (!busy) {
      do loop();
      while (line.coming.size());
    }
    if (head[4] != 'S') continue;
    if (live) std::rewind(out);
    std::fwrite(lamps, 1, sizeof lamps, out);
    const wall_Card& card = device.feed.card;
    std::printf(
        "{\"source\":\"%s\",\"drawn\":%s,\"busy\":%s,\"unread\":%zu,\"opens\":%d,\"epoch\":%u,\"linked\":%s,\"proven\":%s,\"credits\":%u,\"asked\":\"%s\","
        "\"films\":\"%s\",\"fetched\":%d,\"told\":%d,\"frame\":%d,\"veil\":%d,\"light\":%d,\"seen\":\"%s\",\"card\":{\"kind\":%d,\"until\":%u,\"colors\":[%u,%u,%u,%u],\"hour12\":%s,\"seconds\":%s,\"look\":%d,"
        "\"degrees\":[%d,%d,%d,%d],\"feels\":%s,\"range\":%s,\"left\":\"%s\",\"right\":\"%s\"}}\n",
        device.from_server ? "server" : "wall", showsCard() ? "true" : "false", stuck ? "true" : "false", line.coming.size(), opens,
        fd_blood_script_epoch(&device, clockNow), line.open ? "true" : "false",
        device.feed.proven ? "true" : "false", device.update.credits, line.asked.c_str(),
        reinterpret_cast<const char*>(device.shelves.list), fetched, told,
        device.dress.slot ? int(device.dress.frame) : -1, veiled, lit, seen.c_str(), card.kind, card.until, card.text, card.accent,
        card.second, card.soft, card.hour12 ? "true" : "false", card.seconds ? "true" : "false", card.look,
        card.degrees, card.feels_like, card.high, card.low, card.feels ? "true" : "false",
        card.range ? "true" : "false", reinterpret_cast<const char*>(card.left), reinterpret_cast<const char*>(card.right));
    seen.clear();
    std::fflush(out);
    std::fflush(stdout);
  }
  std::fclose(out);
}
