#include <Arduino.h>
#include <WiFi.h>
#include <atomic>
#include <esp_log.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include <flight_app.h>

SET_LOOP_TASK_STACK_SIZE(12 * 1024);

wall_Wall device;
#ifdef FD_SHARED_TRANSFER
uint8_t wallTransfer[2048];
#else
static uint8_t separate[2048 + 600 + 4096];
#endif
static wall_Button button;
static std::atomic<uint32_t> presses(0), reason(0), joins(0);
static int input;
static bool timerRunning;

static uint32_t sample() {
  return fd_blood_button(&button, digitalRead(input) ? 0 : 1, millis());
}

static void tick(void*) { presses.fetch_or(sample()); }

static void writeBytes(uint8_t* out, size_t room, const char* value) {
  size_t n = strlen(value);
  if (n >= room) abort();
  memcpy(out, value, n + 1);
}

extern "C" {
uint32_t fd_hw_now() { return millis(); }
void fd_hw_delay(uint32_t ms) { delay(ms); }
void fd_hw_serial(uint32_t rate) { Serial.setTxTimeoutMs(0); Serial.begin(rate); }
void fd_hw_version(uint8_t* out, size_t room) {
  static const char label[] = "Version " FW_VERSION;
  writeBytes(out, room, label + sizeof("Version ") - 1);
}
void fd_hw_log(const uint8_t* data, size_t n) {
  size_t end = 0;
  while (end < n && data[end]) ++end;
  if (end) Serial.write(data, end);
  Serial.println("");
}
uint32_t fd_hw_random() { return esp_random(); }
uint32_t fd_hw_reset_reason() { return esp_reset_reason(); }
void fd_hw_arm(uint32_t seconds) { esp_task_wdt_init(seconds, true); esp_task_wdt_add(nullptr); }
void fd_hw_watchdog() { esp_task_wdt_reset(); }
uint32_t fd_hw_heap() { return ESP.getFreeHeap(); }
uint32_t fd_hw_low() { return ESP.getMinFreeHeap(); }
uint32_t fd_hw_block() { return ESP.getMaxAllocHeap(); }
uint32_t fd_hw_chip() { return ESP.getEfuseMac() >> 24; }

bool fd_hw_sample(uint32_t pin, uint32_t interval) {
  input = pin;
  pinMode(input, INPUT_PULLUP);
  esp_timer_create_args_t args = {};
  args.callback = tick;
  args.name = "button";
  esp_timer_handle_t timer = nullptr;
  timerRunning = esp_timer_create(&args, &timer) == ESP_OK && esp_timer_start_periodic(timer, interval) == ESP_OK;
  return timerRunning;
}
uint32_t fd_hw_buttons() { return timerRunning ? presses.exchange(0) : sample(); }
void fd_hw_wifi_begin(const uint8_t* ssid, size_t n, const uint8_t* pass, size_t m) {
  if (!n || !m || ssid[n - 1] || pass[m - 1]) abort();
  WiFi.begin(reinterpret_cast<const char*>(ssid), pass[0] ? reinterpret_cast<const char*>(pass) : nullptr);
}
void fd_hw_wifi_stop() { WiFi.disconnect(); }
void fd_hw_station() { WiFi.mode(WIFI_STA); }
void fd_hw_radio(bool all, bool signal) {
  WiFi.persistent(false);
  WiFi.setHostname("flightdeck-wall");
  WiFi.setSleep(false);
  WiFi.setScanMethod(all ? WIFI_ALL_CHANNEL_SCAN : WIFI_FAST_SCAN);
  WiFi.setSortMethod(signal ? WIFI_CONNECT_AP_BY_SIGNAL : WIFI_CONNECT_AP_BY_SECURITY);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    uint32_t r = info.wifi_sta_disconnected.reason;
    if (r != WIFI_REASON_ASSOC_LEAVE) reason.store(r);
    Serial.printf("wifi: not joined, reason %u\n", unsigned(r));
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t) { joins.fetch_add(1); }, ARDUINO_EVENT_WIFI_STA_GOT_IP);
  esp_log_level_set("wifi", ESP_LOG_INFO);
}
void fd_hw_ssid(uint8_t* out, size_t room) { writeBytes(out, room, WiFi.SSID().c_str()); }
bool fd_hw_joined() { return WiFi.status() == WL_CONNECTED; }
int32_t fd_hw_signal() { return WiFi.RSSI(); }
uint32_t fd_hw_channel() { return WiFi.channel(); }
uint32_t fd_hw_reason() { return reason.load(); }
uint32_t fd_hw_rejoins() { return joins.load(); }
void fd_hw_clear_reason() { reason.store(0); }
}

void setup() {
  if (!fd_blood_setup(&device)) abort();
}

void loop() {
#ifdef FD_SHARED_TRANSFER
  if (!fd_blood_loop(&device, wallTransfer, sizeof wallTransfer)) abort();
#else
  if (!fd_blood_loop(&device, separate, sizeof separate)) abort();
#endif
}
