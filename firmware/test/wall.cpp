#include <cstring>
#include <vector>
#include "../wall/src/main.cpp"
#include "bench.h"
#include "cellar.h"
#include "flashfile.h"

struct Line {
  bool accepts, open;
  std::string coming, asked;
};

static uint32_t clockNow = 0;
static bool near = true, joined = false, paired = false;
static Line line = {false, false, "", ""};
static uint16_t lamps[H][W];
static int credits = 0, opens = 0, veiled = VEIL_OPEN, lit = -1, told = 0;
static uint32_t readTakes = 0, showTakes = 0;
static std::string seen;
constexpr uint32_t DIAL_LONGEST = 12500, SEEK_LONGEST = 51500;
enum Host { REFUSES, ANSWERS, SILENT };
static Host host = REFUSES;
static bool stuck = false;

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
}

namespace bench {
void broken(const std::string& why) {
  std::fprintf(stderr, "%s\n", why.c_str());
  std::exit(3);
}
}

const esp_partition_t* esp_partition_find_first(esp_partition_type_t, esp_partition_subtype_t, const char*) {
  return cellar::partition();
}

static void hold(const std::string& film) {
  const uint8_t* body = reinterpret_cast<const uint8_t*>(film.data());
  uint8_t sum[FILM_HASH_BYTES];
  if (!sha256(body, film.size(), sum) || !shelfBegin(sum, film.size(), 0) || !shelfAdd(body, film.size()) || shelfEnd() != SHELVED)
    bench::broken("the film could not be stored");
}

namespace flash {
bool refuses(const std::string&) { return false; }
std::string get(const std::string&, const std::string& otherwise) { return otherwise; }
void set(const std::string&, const std::string&) {}
}

WiFiClient::~WiFiClient() {}
size_t WiFiClient::write(const uint8_t*, size_t) { return 0; }
void WiFiClient::stop() {}
uint8_t WiFiClient::connected() { return 0; }
int WiFiClient::available() { return 0; }
int WiFiClient::read() { return -1; }
int WiFiClient::read(uint8_t*, size_t) { return -1; }

Cable::~Cable() {}
bool Cable::say(const String& text, int) {
  if (std::strncmp(text.c_str(), "/button", 7) == 0) told++;
  return false;
}
bool Cable::connected() { return line.open; }
int Cable::available() { return static_cast<int>(line.coming.size()); }
int Cable::read(uint8_t* to, size_t most) {
  clockNow += readTakes;
  size_t size = std::min(most, line.coming.size());
  std::memcpy(to, line.coming.data(), size);
  line.coming.erase(0, size);
  return static_cast<int>(size);
}
void Cable::stop() {
  if (this == &carrier) return;
  line.open = false;
  line.coming.clear();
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

static int fetched = 0;

static bool reaches(uint32_t patience) {
  if (host == SILENT) {
    clockNow += patience;
    stuck = true;
  }
  return line.accepts || host == ANSWERS;
}

int netOpen(Cable&, const String&, const char* path, int, long*, bool) {
  if (std::strncmp(path, "/film", 5) == 0) {
    fetched++;
    return 0;
  }
  if (!reaches(DIAL_LONGEST)) return 0;
  line = {false, true, "", path};
  opens++;
  return 200;
}
int netGet(const String&, const char* path, String* body, size_t, int ms) {
  bool dials = std::strncmp(path, "/challenge", 10) == 0;
  if (std::strncmp(path, "/button", 7) == 0) told++;
  if (!reaches(dials ? DIAL_LONGEST : 2 * ms)) return 0;
  if (dials && body) *body = "0123456789abcdef0123456789abcdef";
  return 200;
}
int netFind(String*, void (*)()) {
  reaches(SEEK_LONGEST - DIAL_LONGEST);
  return 0;
}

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
  if (!c.changed) return;
  if (dress) dress->open(c);
  for (int row = 0; row < H; row++)
    if (c.changed >> row & 1) std::memcpy(lamps[row], dress ? dress->row(row) : c.px[row], sizeof lamps[row]);
  c.changed = 0;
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

Saved saved;
void storeLoad() {
  saved.ssid = "Home";
  saved.server = "192.168.7.2:8770";
  saved.proven = true;
}
void storeSave() {}
String storeNote(const char*) { return ""; }
bool storeNote(const char*, const String&) { return true; }
bool storeThirdQuickStart() { return false; }
void storeCalm() {}
bool storeKey(uint8_t out[32]) {
  if (paired) std::memset(out, 0x5a, 32);
  return paired;
}
bool storeKeySet(const uint8_t*) { return false; }
void storeKeyClear() {}

void updateBoot() {}
bool updateWorks() {
  credits++;
  return true;
}
Boot updateState() { return SETTLED; }
void updateMind() {}
bool updateWanted(const char*, bool) { return true; }
void updateInstall(const char*, Canvas& c, const String&, const char*) {
  screenUpdate(c, 50);
  panelShow(c);
}

static uint32_t number(const unsigned char* at) {
  return at[0] | at[1] << 8 | at[2] << 16 | static_cast<uint32_t>(at[3]) << 24;
}

static bool showsCard() {
  static Canvas alone;
  if (!fromServer || !feed.cards) return false;
  drawCard(alone, feed.card, player.local(clockNow));
  return std::memcmp(lamps, alone.px, sizeof lamps) == 0;
}

int main(int count, char** words) {
  if (count < 3) return 2;
  bool live = count > 3;
  FILE* out = std::fopen(words[1], "wb");
  if (!out) return 2;
  paired = std::string(words[2]) == "paired";
  setup();
  while (mode != LIVE) loop();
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
        if (mode == LIVE) lastTry = 0;
        break;
      case 'X': line.open = false; break;
      case 'N': near = bytes[0]; break;
      case 'H': hold(bytes); break;
      case 'G': pressed = SHORT_PRESS; break;
      case 'T': readTakes = bytes[0]; break;
      case 'D': showTakes = bytes[0]; break;
      case 'L':
        if (mode != SETUP) enterSetup(ASKED);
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
    const Card& card = feed.card;
    std::printf(
        "{\"source\":\"%s\",\"drawn\":%s,\"busy\":%s,\"unread\":%zu,\"opens\":%d,\"epoch\":%u,\"linked\":%s,\"proven\":%s,\"credits\":%d,\"asked\":\"%s\","
        "\"films\":\"%s\",\"fetched\":%d,\"told\":%d,\"frame\":%d,\"veil\":%d,\"light\":%d,\"seen\":\"%s\",\"card\":{\"kind\":%d,\"until\":%u,\"colors\":[%d,%d,%d,%d],\"hour12\":%s,\"seconds\":%s,\"look\":%d,"
        "\"degrees\":[%d,%d,%d,%d],\"feels\":%s,\"range\":%s,\"left\":\"%s\",\"right\":\"%s\"}}\n",
        fromServer ? "server" : "wall", showsCard() ? "true" : "false", stuck ? "true" : "false", line.coming.size(), opens,
        player.epoch(clockNow), line.open ? "true" : "false",
        feed.proven ? "true" : "false", credits, line.asked.c_str(), shelfList(), fetched, told, dress.film ? dress.frame : -1, veiled, lit, seen.c_str(), card.kind, card.until, card.text, card.accent,
        card.second, card.soft, card.hour12 ? "true" : "false", card.seconds ? "true" : "false", card.look,
        card.degrees, card.feelsLike, card.high, card.low, card.feels ? "true" : "false",
        card.range ? "true" : "false", card.left, card.right);
    seen.clear();
    std::fflush(out);
    std::fflush(stdout);
  }
  std::fclose(out);
}
