#include <Arduino.h>
#include <Preferences.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <cstring>

static Preferences preferences;

static void copyString(uint8_t* out, size_t room, const char* text) {
  if (!room) return;
  size_t n = strlen(text);
  if (n >= room) n = 0;
  memcpy(out, text, n);
  out[n] = 0;
}

struct Name {
  char name[16];
  Name(const uint8_t* data, size_t size) {
    if (size >= sizeof name) size = 0;
    if (size) memcpy(name, data, size);
    name[size] = 0;
  }
};

extern "C" {
void fd_hw_nv_open(const uint8_t* data, size_t size) {
  preferences.begin(Name(data, size).name, false);
}

bool fd_hw_nv_has(const uint8_t* data, size_t size) {
  return preferences.isKey(Name(data, size).name);
}

bool fd_hw_nv_remove(const uint8_t* data, size_t size) {
  return preferences.remove(Name(data, size).name);
}

void fd_hw_nv_read(const uint8_t* data, size_t size, uint8_t* out, size_t room) {
  if (!room) return;
  out[room - 1] = 0;
  String value = preferences.getString(Name(data, size).name, reinterpret_cast<char*>(out));
  copyString(out, room, value.c_str());
}

uint32_t fd_hw_nv_write(const uint8_t* data, size_t size, const uint8_t* text, size_t length) {
  char value[81];
  if (length >= sizeof value) return 0;
  if (length) memcpy(value, text, length);
  value[length] = 0;
  return preferences.putString(Name(data, size).name, value);
}

uint32_t fd_hw_nv_number(const uint8_t* data, size_t size) {
  return preferences.getUChar(Name(data, size).name, 0);
}

void fd_hw_nv_put_number(const uint8_t* data, size_t size, uint32_t value) {
  preferences.putUChar(Name(data, size).name, value);
}

uint32_t fd_hw_nv_size(const uint8_t* data, size_t size) {
  return preferences.getBytesLength(Name(data, size).name);
}

uint32_t fd_hw_nv_get_bytes(const uint8_t* data, size_t size, uint8_t* out, size_t room) {
  return preferences.getBytes(Name(data, size).name, out, room);
}

uint32_t fd_hw_nv_put_bytes(const uint8_t* data, size_t size, const uint8_t* bytes, size_t length) {
  return preferences.putBytes(Name(data, size).name, bytes, length);
}

void fd_hw_default_server(uint8_t* out, size_t room) {
  copyString(out, room, SERVER_ADDRESS);
}

bool verifyRollbackLater() { return true; }

static_assert(ESP_RST_POWERON == 1, "Power-on reset reason");

uint32_t fd_hw_ota_lookup(uint32_t* state, uint32_t* slot) {
  const esp_partition_t* part = esp_ota_get_running_partition();
  if (!part) return 3;
  *slot = (uint32_t)part->subtype - ESP_PARTITION_SUBTYPE_APP_OTA_MIN;
  esp_ota_img_states_t image = ESP_OTA_IMG_UNDEFINED;
  esp_err_t result = esp_ota_get_state_partition(part, &image);
  *state = (uint32_t)image;
  if (result == ESP_OK) return 0;
  if (result == ESP_ERR_NOT_FOUND) return 1;
  if (result == ESP_ERR_NOT_SUPPORTED) return 2;
  return 3;
}

uint32_t fd_hw_ota_slots() { return esp_ota_get_app_partition_count(); }

bool fd_hw_ota_read(uint32_t offset, uint8_t* out, size_t room) {
  const esp_partition_t* part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_OTA, nullptr);
  return part && esp_partition_read(part, offset, out, room) == ESP_OK;
}

bool fd_hw_ota_accept() { return esp_ota_mark_app_valid_cancel_rollback() == ESP_OK; }
void fd_hw_ota_rollback() { esp_ota_mark_app_invalid_rollback_and_reboot(); }
bool fd_hw_ota_begin(uint32_t size) { return Update.begin(size); }
uint32_t fd_hw_ota_write(uint8_t* data, size_t size) { return Update.write(data, size); }
void fd_hw_ota_abort() { Update.abort(); }
bool fd_hw_ota_end() { return Update.end(); }
void fd_hw_ota_error(uint8_t* out, size_t room) { copyString(out, room, Update.errorString()); }
void fd_hw_ota_restart() { ESP.restart(); }
}
