#include "flashfile.h"
#include <Preferences.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <stdio.h>
#include <map>
#include "hash.h"
#include "bench.h"
#include "cellar.h"

namespace flash {

static std::string file;
static std::map<std::string, std::string> all;
static std::string refused;

static uint32_t crcOf(uint32_t sequence) {
  uint32_t crc = 0;
  for (int i = 0; i < 4; i++) {
    crc ^= sequence >> (8 * i) & 0xFF;
    for (int bit = 0; bit < 8; bit++) crc = crc & 1 ? crc >> 1 ^ 0xEDB88320u : crc >> 1;
  }
  return ~crc;
}

static void save() {
  std::string draft = file + ".new";
  FILE* out = fopen(draft.c_str(), "wb");
  if (!out) bench::broken("the flash file cannot be written");
  for (const auto& each : all) fprintf(out, "%s %s\n", each.first.c_str(), each.second.c_str());
  if (fclose(out) != 0 || rename(draft.c_str(), file.c_str()) != 0) bench::broken("the flash file cannot be replaced");
}

static std::string number(unsigned long value) { return std::to_string(value); }

static uint32_t word(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

static void put(uint8_t* p, uint32_t value) {
  for (int i = 0; i < 4; i++) p[i] = (uint8_t)(value >> (8 * i));
}

static void blank() {
  Record first = {1, BLANK, crcOf(1)}, second = {BLANK, BLANK, BLANK};
  all.clear();
  all["image0"] = "usb";
  all["image1"] = "";
  all["slot"] = "0";
  all["boots"] = "0";
  all["reset"] = "1";
  write(0, first);
  write(1, second);
}

void open(const std::string& path) {
  file = path;
  all.clear();
  FILE* in = fopen(path.c_str(), "rb");
  if (!in) { blank(); return; }
  char line[4096];
  while (fgets(line, sizeof line, in)) {
    std::string text = line;
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) text.pop_back();
    size_t space = text.find(' ');
    if (space == std::string::npos) continue;
    all[text.substr(0, space)] = text.substr(space + 1);
  }
  fclose(in);
}

bool has(const std::string& name) { return all.count(name) != 0; }

std::string get(const std::string& name, const std::string& fallback) {
  auto found = all.find(name);
  return found == all.end() ? fallback : found->second;
}

void set(const std::string& name, const std::string& value) {
  all[name] = value;
  save();
}

void drop(const std::string& name) {
  all.erase(name);
  save();
}

void refuse(const std::string& key) { refused = key; }

bool refuses(const std::string& key) { return !refused.empty() && key == refused; }

std::vector<std::string> names(const std::string& start) {
  std::vector<std::string> found;
  for (const auto& each : all) if (each.first.compare(0, start.size(), start) == 0) found.push_back(each.first);
  return found;
}

void bytes(int sector, uint8_t out[32]) {
  std::string raw;
  memset(out, 0xFF, 32);
  if (bench::unhex(get("record" + number(sector)), raw) && raw.size() == 32) memcpy(out, raw.data(), 32);
}

Record record(int sector) {
  uint8_t raw[32];
  bytes(sector, raw);
  Record found = {word(raw), word(raw + 24), word(raw + 28)};
  return found;
}

void write(int sector, const Record& record) {
  uint8_t raw[32];
  memset(raw, 0xFF, sizeof raw);
  put(raw, record.sequence);
  put(raw + 24, record.state);
  put(raw + 28, record.crc);
  set("record" + number(sector), bench::hex(raw, sizeof raw));
}

bool good(const Record& record) { return record.sequence != BLANK && record.crc == crcOf(record.sequence); }

bool live(const Record& record) { return good(record) && record.state != IMG_INVALID && record.state != IMG_ABORTED; }

int slotOf(const Record& record) { return (record.sequence - 1) % SLOTS; }

int active() {
  Record first = record(0), second = record(1);
  if (live(first) && live(second)) return second.sequence > first.sequence ? 1 : 0;
  return live(first) ? 0 : live(second) ? 1 : -1;
}

int running() { return atoi(get("slot", "0").c_str()); }

void point(int slot) {
  int at = active();
  Record next = {(uint32_t)slot + 1, IMG_NEW, 0};
  if (at >= 0) {
    uint32_t sequence = record(at).sequence, base = (slot + 1) % SLOTS, turns = 0;
    while (sequence > base + turns * SLOTS) turns++;
    next.sequence = base + turns * SLOTS;
  }
  next.crc = crcOf(next.sequence);
  write(at >= 0 ? at ^ 1 : 0, next);
}

int startUp(bool power) {
  for (int sector = 0; sector < 2; sector++) {
    Record each = record(sector);
    if (each.sequence == BLANK || each.state != IMG_PENDING) continue;
    each.state = IMG_ABORTED;
    write(sector, each);
  }
  int at = active(), slot = 0;
  if (at >= 0) {
    Record chosen = record(at);
    slot = slotOf(chosen);
    if (chosen.state == IMG_NEW) { chosen.state = IMG_PENDING; write(at, chosen); }
  } else if (!good(record(0)) && !good(record(1))) {
    Record first = {1, IMG_VALID, crcOf(1)};
    write(0, first);
  }
  if (get("image" + number(slot)).empty()) return -1;
  set("slot", number(slot));
  set("boots", number(strtoul(get("boots", "0").c_str(), nullptr, 10) + 1));
  if (power) set("reset", number(ESP_RST_POWERON));
  return slot;
}

}

static std::string entry(const std::string& space, const char* key) { return "nvs." + space + "." + key; }

bool Preferences::begin(const char* name, bool readOnly) {
  space = name;
  started = true;
  locked = readOnly;
  return true;
}

bool Preferences::isKey(const char* key) { return started && key && flash::has(entry(space, key)); }

bool Preferences::remove(const char* key) {
  if (!started || !key || locked || flash::refuses(std::string("remove-") + key) || !flash::has(entry(space, key))) return false;
  flash::drop(entry(space, key));
  return true;
}

String Preferences::getString(const char* key, String fallback) {
  std::string kept = started && key ? flash::get(entry(space, key)) : "", text;
  if (kept.empty() || kept[0] != 's' || !bench::unhex(kept.substr(1), text)) return fallback;
  return String(text.c_str());
}

size_t Preferences::putString(const char* key, String value) {
  if (!started || !key || locked || flash::refuses(key)) return 0;
  flash::set(entry(space, key), "s" + bench::hex((const uint8_t*)value.c_str(), value.length()));
  return value.length();
}

uint8_t Preferences::getUChar(const char* key, uint8_t fallback) {
  std::string kept = started && key ? flash::get(entry(space, key)) : "";
  return kept.empty() || kept[0] != 'u' ? fallback : (uint8_t)atoi(kept.c_str() + 1);
}

size_t Preferences::putUChar(const char* key, uint8_t value) {
  if (!started || !key || locked || flash::refuses(key)) return 0;
  flash::set(entry(space, key), "u" + std::to_string(value));
  return 1;
}

bool Preferences::getBool(const char* key, bool fallback) { return getUChar(key, fallback ? 1 : 0) == 1; }

size_t Preferences::putBool(const char* key, bool value) { return putUChar(key, value ? 1 : 0); }

size_t Preferences::getBytesLength(const char* key) {
  std::string kept = started && key ? flash::get(entry(space, key)) : "";
  return kept.empty() || kept[0] != 'b' ? 0 : (kept.size() - 1) / 2;
}

size_t Preferences::getBytes(const char* key, void* buffer, size_t most) {
  size_t size = getBytesLength(key);
  std::string raw;
  if (!size || !buffer || !most) return size;
  if (size > most || !bench::unhex(flash::get(entry(space, key)).substr(1), raw)) return 0;
  memcpy(buffer, raw.data(), size);
  return size;
}

size_t Preferences::putBytes(const char* key, const void* value, size_t size) {
  if (!started || !key || !value || !size || locked || flash::refuses(key)) return 0;
  flash::set(entry(space, key), "b" + bench::hex((const uint8_t*)value, size));
  if (flash::refuses(std::string("commit-") + key)) return 0;
  return size;
}

enum Fault { NO_FAULT, BAD_SIZE, BAD_START, NO_ROOM, GIVEN_UP, ACTIVATE_FAILED };

static struct {
  bool open;
  size_t size, done;
  Fault fault;
  Hash hash;
} incoming;

UpdateClass Update;

bool UpdateClass::begin(size_t size) {
  incoming.open = false;
  incoming.fault = NO_FAULT;
  if (!size || size > flash::SLOT_BYTES) { incoming.fault = BAD_SIZE; return false; }
  incoming.open = true;
  incoming.size = size;
  incoming.done = 0;
  incoming.hash.start();
  return true;
}

size_t UpdateClass::write(uint8_t* data, size_t size) {
  if (!incoming.open || incoming.fault != NO_FAULT || !size) return 0;
  if (size > incoming.size - incoming.done) { incoming.fault = NO_ROOM; incoming.open = false; return 0; }
  if (!incoming.done && data[0] != 0xE9) { incoming.fault = BAD_START; incoming.open = false; return 0; }
  if (incoming.done >= 8192) {
    if (flash::refuses("ota-write")) return size - 1;
    if (flash::refuses("ota-power")) bench::leave("off", bench::LEFT_OFF);
  }
  incoming.hash.add(data, size);
  incoming.done += size;
  return size;
}

void UpdateClass::abort() {
  incoming.fault = GIVEN_UP;
  incoming.open = false;
}

bool UpdateClass::end(bool evenIfRemaining) {
  if (!incoming.open || incoming.fault != NO_FAULT) return false;
  if (incoming.done != incoming.size && !evenIfRemaining) { abort(); return false; }
  incoming.open = false;
  uint8_t sum[32];
  incoming.hash.end(sum);
  if (flash::refuses("ota-activate")) { incoming.fault = ACTIVATE_FAILED; return false; }
  int slot = (flash::running() + 1) % flash::SLOTS;
  flash::set("image" + std::to_string(slot), bench::hex(sum, sizeof sum));
  flash::point(slot);
  return true;
}

const char* UpdateClass::errorString() {
  static const char* const WORDS[] = {"No Error", "Bad Size Given", "Wrong Magic Byte", "Not Enough Space", "Aborted", "Could Not Activate The Firmware"};
  return WORDS[incoming.fault];
}

static esp_partition_t apps[flash::SLOTS] = {
    {nullptr, ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_0, 0x10000, flash::SLOT_BYTES, "app0", false},
    {nullptr, ESP_PARTITION_TYPE_APP, ESP_PARTITION_SUBTYPE_APP_OTA_1, 0x340000, flash::SLOT_BYTES, "app1", false}};
static esp_partition_t records = {nullptr, ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, 0xe000, 0x2000, "otadata", false};

const esp_partition_t* esp_ota_get_running_partition() { return &apps[flash::running()]; }

uint8_t esp_ota_get_app_partition_count() { return flash::SLOTS; }

esp_err_t esp_ota_get_state_partition(const esp_partition_t* partition, esp_ota_img_states_t* state) {
  if (flash::refuses("ota-lookup")) return ESP_FAIL;
  if (!partition || !state) return ESP_ERR_INVALID_ARG;
  if (partition != &apps[0] && partition != &apps[1]) return ESP_ERR_NOT_SUPPORTED;
  int wanted = (int)partition->subtype - ESP_PARTITION_SUBTYPE_APP_OTA_MIN;
  for (int sector = 0; sector < 2; sector++) {
    flash::Record each = flash::record(sector);
    if (flash::slotOf(each) != wanted || !flash::good(each)) continue;
    *state = (esp_ota_img_states_t)(int32_t)each.state;
    return ESP_OK;
  }
  return ESP_ERR_NOT_FOUND;
}

esp_err_t esp_ota_mark_app_valid_cancel_rollback() {
  int at = flash::active();
  if (at < 0 || flash::refuses("ota-state")) return ESP_FAIL;
  flash::Record ours = flash::record(at);
  if (ours.state != flash::IMG_VALID) { ours.state = flash::IMG_VALID; flash::write(at, ours); }
  return ESP_OK;
}

esp_err_t esp_ota_mark_app_invalid_rollback_and_reboot() {
  int at = flash::active();
  if (at < 0 || flash::refuses("ota-state")) return ESP_FAIL;
  if (flash::get("image" + std::to_string(flash::running() ^ 1)).empty()) return ESP_ERR_OTA_ROLLBACK_FAILED;
  flash::Record ours = flash::record(at);
  ours.state = flash::IMG_INVALID;
  flash::write(at, ours);
  flash::set("reset", std::to_string(ESP_RST_SW));
  bench::leave("rollback", bench::LEFT_ROLLBACK);
}

const esp_partition_t* esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char*) {
  if (type == ESP_PARTITION_TYPE_DATA && subtype == ESP_PARTITION_SUBTYPE_DATA_OTA) return &records;
  if (type == ESP_PARTITION_TYPE_DATA && subtype == ESP_PARTITION_SUBTYPE_DATA_SPIFFS) return cellar::partition();
  if (type != ESP_PARTITION_TYPE_APP) return nullptr;
  if (subtype == ESP_PARTITION_SUBTYPE_APP_OTA_0) return &apps[0];
  return subtype == ESP_PARTITION_SUBTYPE_APP_OTA_1 ? &apps[1] : nullptr;
}

esp_err_t esp_partition_read(const esp_partition_t* partition, size_t offset, void* dst, size_t size) {
  if (!partition || !dst || offset > partition->size || size > partition->size - offset) return ESP_ERR_INVALID_ARG;
  uint8_t* out = (uint8_t*)dst;
  memset(out, 0xFF, size);
  if (partition != &records) return ESP_OK;
  if (flash::refuses("ota-record")) return ESP_FAIL;
  for (int sector = 0; sector < 2; sector++) {
    uint8_t raw[32];
    flash::bytes(sector, raw);
    for (size_t i = 0; i < sizeof raw; i++) {
      size_t at = sector * 0x1000 + i;
      if (at >= offset && at - offset < size) out[at - offset] = raw[i];
    }
  }
  return ESP_OK;
}
