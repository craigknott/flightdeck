#include <Arduino.h>
#include <esp_log.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>
#include <deque>
#include "bench.h"
#include "flashfile.h"

HWCDC Serial;
EspClass ESP;

std::string String::digits(unsigned long long value, unsigned char base, bool negative) {
  static const char DIGITS[] = "0123456789abcdef";
  std::string out;
  if (base < 2 || base > 16) base = 10;
  do { out.insert(out.begin(), DIGITS[value % base]); value /= base; } while (value);
  return negative ? "-" + out : out;
}

String IPAddress::toString() const {
  char text[16];
  snprintf(text, sizeof text, "%u.%u.%u.%u", part[0], part[1], part[2], part[3]);
  return String(text);
}

size_t Print::printf(const char* format, ...) {
  va_list first, second;
  va_start(first, format);
  va_copy(second, first);
  int size = vsnprintf(nullptr, 0, format, first);
  va_end(first);
  std::string text(size > 0 ? size + 1 : 1, '\0');
  if (size > 0) vsnprintf(&text[0], text.size(), format, second);
  va_end(second);
  return size > 0 ? write((const uint8_t*)text.data(), size) : 0;
}

size_t Print::println(const char* text) {
  std::string line = std::string(text) + "\r\n";
  return write((const uint8_t*)line.data(), line.size());
}

void HWCDC::begin(unsigned long) {}

void HWCDC::setTxTimeoutMs(uint32_t) {}

size_t HWCDC::write(const uint8_t* data, size_t size) {
  bench::serial(data, size);
  return size;
}

uint32_t EspClass::getFreeHeap() { return 180000; }

uint32_t EspClass::getMinFreeHeap() { return 150000; }

uint32_t EspClass::getMaxAllocHeap() { return 110000; }

uint64_t EspClass::getEfuseMac() { return bench::chipId(); }

void EspClass::restart() {
  flash::set("reset", std::to_string(ESP_RST_SW));
  bench::leave("restart", bench::LEFT_RESTART);
}

esp_reset_reason_t esp_reset_reason() { return (esp_reset_reason_t)atoi(flash::get("reset", "1").c_str()); }

uint32_t esp_random() { return bench::random(); }

unsigned long millis() { return (uint32_t)bench::now(); }

void delay(uint32_t ms) { bench::pass(ms); }

void pinMode(uint8_t, uint8_t) {}

int digitalRead(uint8_t) { return bench::buttonDown() ? 0 : 1; }

void esp_log_level_set(const char*, esp_log_level_t) {}

esp_err_t esp_task_wdt_init(uint32_t seconds, bool) {
  bench::arm(seconds);
  return ESP_OK;
}

esp_err_t esp_task_wdt_add(void*) {
  bench::watch();
  return ESP_OK;
}

esp_err_t esp_task_wdt_reset() {
  bench::feed();
  return ESP_OK;
}

struct esp_timer { esp_timer_cb_t call; void* with; };
static std::deque<esp_timer> timers;

esp_err_t esp_timer_create(const esp_timer_create_args_t* args, esp_timer_handle_t* handle) {
  if (flash::refuses("button-timer")) return ESP_FAIL;
  timers.push_back({args->callback, args->arg});
  *handle = &timers.back();
  return ESP_OK;
}

esp_err_t esp_timer_start_periodic(esp_timer_handle_t timer, uint64_t period) {
  bench::every(period / 1000, timer->call, timer->with);
  return ESP_OK;
}
