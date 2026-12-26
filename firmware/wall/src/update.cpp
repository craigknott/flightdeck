#include "update.h"
#include <HTTPClient.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <esp_task_wdt.h>
#include <mbedtls/sha256.h>
#include <esp_partition.h>
#include "panel.h"
#include "screens.h"
#include "store.h"
#include "rules.h"
#include "trial.h"
#include "words.h"

extern "C" bool verifyRollbackLater() { return true; }

static Trial trial;
static Boot boot = UNSURE;

static Boot fromRecord(const esp_partition_t* running) {
  const esp_partition_t* record = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, nullptr);
  uint8_t first[RECORD_BYTES], second[RECORD_BYTES];
  bool read = running && record && esp_partition_read(record, 0, first, sizeof first) == ESP_OK && esp_partition_read(record, 0x1000, second, sizeof second) == ESP_OK;
  if (!read) return UNSURE;
  return bootFromRecord(true, first, second, (uint32_t)running->subtype - ESP_PARTITION_SUBTYPE_APP_OTA_MIN, esp_ota_get_app_partition_count());
}

static void look() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_ota_img_states_t s = ESP_OTA_IMG_UNDEFINED;
  esp_err_t e = esp_ota_get_state_partition(running, &s);
  Lookup lookup = e == ESP_OK ? ANSWERED : e == ESP_ERR_NOT_SUPPORTED ? NOT_OTA : e == ESP_ERR_NOT_FOUND ? NO_ENTRY : FAILED;
  Boot record = lookup == ANSWERED || lookup == NO_ENTRY ? fromRecord(running) : UNSURE;
  boot = bootState(lookup, (uint32_t)s, record);
  trial.on = boot == TRYING;
}

void updateBoot() {
  look();
  String trying = storeNote("trying");
  // It didn't last: don't take it again. Unless somebody pulled the plug during its trial, that says nothing about it.
  if (trying.length() && trying != FW_VERSION && esp_reset_reason() != ESP_RST_POWERON) storeNote("bad", trying);
  if (trying.length() && boot == SETTLED) storeNote("trying", "");
}

bool updateWorks() {
  if (!trial.passed(millis())) return false;
  if (esp_ota_mark_app_valid_cancel_rollback() != ESP_OK) return false;
  trial.on = false;
  boot = SETTLED;
  storeNote("trying", "");
  storeNote("bad", "");
  return true;
}

Boot updateState() { return boot; }

void updateMind() {
  static uint32_t looked = 0;
  if (boot == UNSURE && millis() - looked > 10000) {
    looked = millis();
    look();
    if (boot == SETTLED) storeNote("trying", "");
  }
  if (trial.failed(millis())) esp_ota_mark_app_invalid_rollback_and_reboot();
}

static bool install(const std::string& sha, uint32_t size, Canvas& c, const String& address, const char* path) {
  std::string host;
  uint16_t port;
  if (!splitHost(address.c_str(), host, port)) return false;
  WiFiClient net;
  HTTPClient http;
  http.useHTTP10(true);
  http.setTimeout(10000);
  if (!http.begin(net, host.c_str(), port, path) || http.GET() != 200 || http.getSize() != (int)size) { http.end(); return false; }
  if (!Update.begin(size)) { http.end(); return false; }
  static uint8_t buf[4096];
  mbedtls_sha256_context h;
  mbedtls_sha256_init(&h);
  mbedtls_sha256_starts_ret(&h, 0);
  uint32_t got = 0, last = millis();
  int shown = -1;
  while (got < size && millis() - last < 15000) {
    esp_task_wdt_reset();
    size_t n = net.available();
    if (!n) { if (!net.connected()) break; delay(2); continue; }
    int r = net.read(buf, min({n, sizeof buf, (size_t)(size - got)}));
    if (r <= 0) continue;
    if (Update.write(buf, r) != (size_t)r) break;
    mbedtls_sha256_update_ret(&h, buf, r);
    got += r;
    last = millis();
    int percent = got * 100ull / size;
    if (percent != shown) { shown = percent; screenUpdate(c, percent); panelShow(c); }
  }
  http.end();
  uint8_t sum[32];
  char hex[65];
  mbedtls_sha256_finish_ret(&h, sum);
  mbedtls_sha256_free(&h);
  for (int i = 0; i < 32; i++) sprintf(hex + i * 2, "%02x", sum[i]);
  if (got != size || sha != hex) { Update.abort(); return false; }
  return Update.end();
}

static int tries = 0;

bool updateWanted(const char* offer, bool atSaved) {
  std::string version, sha;
  uint32_t size;
  return mayUpdate(boot, tries, atSaved) && readOffer(offer, version, sha, size) && version != FW_VERSION && storeNote("bad") != version.c_str();
}

void updateInstall(const char* offer, Canvas& c, const String& address, const char* path) {
  std::string version, sha;
  uint32_t size;
  if (!readOffer(offer, version, sha, size)) return;
  tries++;
  Serial.printf("update: %s to %s\n", FW_VERSION, version.c_str());
  if (!install(sha, size, c, address, path)) { Serial.printf("update failed: %s\n", Update.errorString()); return; }
  storeNote("trying", version.c_str());   // only now: a power cut during the download is not the new firmware's fault
  delay(300);
  ESP.restart();
}
