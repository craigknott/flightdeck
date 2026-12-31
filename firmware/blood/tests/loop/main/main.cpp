#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <flight_app.h>
#include "vectors.h"
#ifdef ESP_PLATFORM
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#endif

#define CHECK(condition) do { if (!(condition)) { printf("Loop failed at %d: %s\n", __LINE__, #condition); abort(); } } while (0)

static wall_Wall wall;
static wall_Button button;
static wall_Portal portal;
static uint8_t transfer[6744];
static uint32_t now, event, joins, opens, probes, stops, flips, brightness, watched;
static bool online, station, scanning, listening;
static char why[25];
static const char* reply[3];
static const uint8_t* pending;
static size_t available;
static uint16_t pixels[64][128];
static uint64_t rows;
static uint32_t shown[8];

static bool is(const uint8_t* data, const char* text) {
  return !strcmp(reinterpret_cast<const char*>(data), text);
}

static bool named(const uint8_t* data, size_t size, const char* key) {
  return size == strlen(key) && !memcmp(data, key, size);
}

static void put(uint8_t* out, size_t size, const char* value) {
  CHECK(strlen(value) < size);
  memcpy(out, value, strlen(value) + 1);
}

extern "C" {
uint32_t fd_hw_now() { return now; }
void fd_hw_delay(uint32_t ms) { now += ms; }
void fd_hw_serial(uint32_t rate) { CHECK(rate == 115200); }
void fd_hw_version(uint8_t* out, size_t n) { put(out, n, "0.0.0-test"); }
void fd_hw_log(const uint8_t*, size_t) {}
uint32_t fd_hw_random() { return 0x11223344; }
uint32_t fd_hw_reset_reason() { return 1; }
void fd_hw_arm(uint32_t seconds) { CHECK(seconds == 40); }
void fd_hw_watchdog() { ++watched; }
uint32_t fd_hw_heap() { return 180000; }
uint32_t fd_hw_low() { return 150000; }
uint32_t fd_hw_block() { return 110000; }
uint32_t fd_hw_chip() { return 0xa1b2c3; }
bool fd_hw_sample(uint32_t pin, uint32_t period) { CHECK(pin == 17 && period == 5000); return true; }
uint32_t fd_hw_buttons() { uint32_t bits = event; event = 0; return bits; }
void fd_hw_radio(bool all, bool bySignal) { scanning = all && bySignal; }
void fd_hw_station() { station = true; }
void fd_hw_wifi_begin(const uint8_t* ssid, size_t n, const uint8_t* pass, size_t m) {
  CHECK(station && scanning && n == 33 && m == 64 && is(ssid, "Home") && is(pass, "test-only"));
  online = true;
  ++joins;
}
void fd_hw_wifi_stop() { online = false; }
void fd_hw_ssid(uint8_t* out, size_t n) { put(out, n, "Home"); }
bool fd_hw_joined() { return online; }
int32_t fd_hw_signal() { return -60; }
uint32_t fd_hw_channel() { return 6; }
uint32_t fd_hw_reason() { return 0; }
uint32_t fd_hw_rejoins() { return joins; }
void fd_hw_clear_reason() {}

void fd_hw_nv_open(const uint8_t* space, size_t size) { CHECK(named(space, size, "wall")); }
bool fd_hw_nv_has(const uint8_t* key, size_t size) { return named(key, size, "key") || (named(key, size, "why") && why[0]); }
bool fd_hw_nv_remove(const uint8_t* key, size_t size) { CHECK(named(key, size, "why")); why[0] = 0; return true; }
void fd_hw_nv_read(const uint8_t* key, size_t size, uint8_t* out, size_t n) {
  if (named(key, size, "ssid")) put(out, n, "Home");
  if (named(key, size, "pass")) put(out, n, "test-only");
  if (named(key, size, "tower")) put(out, n, "192.168.7.2:8770");
  if (named(key, size, "why")) put(out, n, why);
}
uint32_t fd_hw_nv_write(const uint8_t* key, size_t size, const uint8_t* value, size_t n) {
  CHECK(named(key, size, "why") && n < sizeof why);
  memcpy(why, value, n);
  why[n] = 0;
  return n;
}
uint32_t fd_hw_nv_number(const uint8_t* key, size_t size) { return named(key, size, "proven"); }
void fd_hw_nv_put_number(const uint8_t* key, size_t size, uint32_t) { CHECK(named(key, size, "starts")); }
uint32_t fd_hw_nv_size(const uint8_t* key, size_t size) { CHECK(named(key, size, "key")); return 32; }
uint32_t fd_hw_nv_get_bytes(const uint8_t* key, size_t size, uint8_t* out, size_t n) {
  CHECK(named(key, size, "key") && n == 32);
  memset(out, 0x5a, n);
  return n;
}
uint32_t fd_hw_nv_put_bytes(const uint8_t*, size_t, const uint8_t*, size_t) { abort(); }
void fd_hw_default_server(uint8_t* out, size_t n) { put(out, n, ""); }
uint32_t fd_hw_ota_lookup(uint32_t*, uint32_t*) { return 2; }
uint32_t fd_hw_ota_slots() { abort(); }
bool fd_hw_ota_read(uint32_t, uint8_t*, size_t) { abort(); }
bool fd_hw_ota_accept() { abort(); }
void fd_hw_ota_rollback() { abort(); }
bool fd_hw_ota_begin(uint32_t) { abort(); }
bool fd_hw_ota_write(uint8_t*, size_t) { abort(); }
void fd_hw_ota_abort() { abort(); }
bool fd_hw_ota_end() { abort(); }
void fd_hw_ota_error(uint8_t*, size_t) { abort(); }
void fd_hw_ota_restart() { abort(); }
uint32_t fd_hw_flash_partition() { return 0; }
uint32_t fd_hw_flash_address() { abort(); }
bool fd_hw_flash_encrypted() { abort(); }
bool fd_hw_flash_map(uint32_t) { abort(); }
bool fd_hw_flash_hash(uint32_t, uint32_t, uint8_t*, size_t) { abort(); }
bool fd_hw_flash_read(uint32_t, uint8_t*, size_t) { abort(); }
bool fd_hw_flash_erase(uint32_t, uint32_t) { abort(); }
bool fd_hw_flash_write(uint32_t, const uint8_t*, size_t) { abort(); }

bool fd_hw_dma_start() { return true; }
bool fd_hw_dma_timed() { return true; }
void fd_hw_dma_row(uint32_t y, const uint8_t* rgb, size_t n) {
  CHECK(y < 64 && n == 384 && !(rows & (1ull << y)));
  rows |= 1ull << y;
  for (unsigned x = 0; x < 128; ++x, rgb += 3)
    pixels[y][x] = (rgb[0] >> 3) << 11 | (rgb[1] >> 2) << 5 | (rgb[2] >> 3);
}
void fd_hw_dma_flip() {
  CHECK(rows == ~0ull && flips < sizeof shown / sizeof *shown);
  rows = 0;
  const uint8_t* p = reinterpret_cast<const uint8_t*>(pixels);
  uint32_t sum = 2166136261u;
  for (size_t i = 0; i < sizeof pixels; ++i) sum = (sum ^ p[i]) * 16777619u;
  shown[flips++] = sum;
}
void fd_hw_dma_glow(uint32_t value, bool, uint32_t percent, uint32_t veil) {
  CHECK(veil == 256 && value == percent * 128 / 100);
  brightness = percent;
}

bool fd_hw_tcp_connect(uint32_t socket, const uint8_t* host, size_t, uint32_t port, uint32_t) {
  CHECK(online && (socket == 0 || socket == 2) && is(host, "192.168.7.2") && port == 8770);
  return true;
}
bool fd_hw_send(uint32_t socket, const uint8_t* data, size_t n, uint32_t) {
  if (socket == 2) {
    CHECK(n == sizeof challenge && !memcmp(data, challenge, n));
    ++probes;
    reply[socket] = "HTTP/1.0 200 OK\r\nContent-Length: 32\r\n\r\n0123456789abcdef0123456789abcdef";
  } else {
    CHECK(socket == 0 && opens < 2 && probes == opens + 1);
    CHECK(n == (opens ? sizeof retry : sizeof first) && !memcmp(data, opens ? retry : first, n));
    ++opens;
    reply[socket] = "HTTP/1.0 200 OK\r\nConnection: close\r\n\r\n";
  }
  return true;
}
void fd_hw_close(uint32_t socket) {
  CHECK(socket < 3);
  if (!socket && reply[0]) ++stops;
  reply[socket] = nullptr;
}
bool fd_hw_connected(uint32_t socket) { CHECK(socket < 3); return reply[socket] != nullptr; }
uint32_t fd_hw_available(uint32_t socket) { return socket ? 0 : available; }
int32_t fd_hw_read_byte(uint32_t socket) {
  CHECK(socket < 3 && reply[socket]);
  return *reply[socket] ? *reply[socket]++ : -1;
}
int32_t fd_hw_read(uint32_t socket, uint8_t* out, size_t n) {
  CHECK(!socket && reply[0] && n == 2048 && available);
  size_t count = available < 13 ? available : 13;
  memcpy(out, pending, count);
  pending += count;
  available -= count;
  return count;
}
bool fd_hw_host_by_name(const uint8_t*, size_t, uint32_t*) { abort(); }
bool fd_hw_tls_begin(uint32_t, uint32_t, uint32_t) { abort(); }
bool fd_hw_tls_connect(uint32_t, uint32_t, const uint8_t*, size_t, uint32_t) { abort(); }
uint32_t fd_hw_local_ip() { return online ? 0x1407a8c0u : 0; }
uint32_t fd_hw_subnet_mask() { abort(); }
bool fd_hw_udp_begin(uint32_t) { abort(); }
void fd_hw_udp_stop() { abort(); }
void fd_hw_udp_send(uint32_t, uint32_t, const uint8_t*, size_t) { abort(); }
bool fd_hw_udp_pending() { abort(); }
int32_t fd_hw_udp_read(uint8_t*, size_t, uint32_t*) { abort(); }

void fd_hw_portal_acquire(wall_Portal* p, bool) { *p = portal; }
void fd_hw_portal_release(const wall_Portal* p, bool) { portal = *p; }
void fd_hw_portal_emit(bool, const uint8_t*, size_t) {}
void fd_hw_portal_clear() {}
void fd_hw_portal_cached() { abort(); }
void fd_hw_portal_radio(bool) {}
void fd_hw_portal_reconnect(bool) {}
void fd_hw_portal_ap(const uint8_t* code, size_t n, bool again) {
  CHECK(!online && !reply[0] && n == 9 && is(code, "87454020") && !again);
}
void fd_hw_portal_serve(uint32_t port) { CHECK(port == 53); listening = true; }
void fd_hw_portal_shutdown() { listening = false; }
bool fd_hw_portal_clients() { return false; }
bool fd_hw_portal_probe(const uint8_t*, size_t, uint32_t) { abort(); }
void fd_hw_portal_scan(uint32_t) {}
int32_t fd_hw_portal_count() { return 0; }
void fd_hw_portal_discard() {}
void fd_hw_portal_name(uint32_t, uint8_t*, size_t) { abort(); }
int32_t fd_hw_portal_signal(uint32_t) { abort(); }
bool fd_hw_portal_unlocked(uint32_t) { abort(); }
bool fd_hw_portal_listening() { return listening; }
int32_t fd_hw_portal_query(uint8_t*, size_t, uint8_t*, size_t) { return 0; }
void fd_hw_portal_answer(const uint8_t*, size_t) { abort(); }
}

static void step() {
  CHECK(fd_blood_loop(&wall, transfer, opens ? 2048 : sizeof transfer));
}

static void deliver(const uint8_t* bytes, size_t n) {
  pending = bytes;
  available = n;
  while (available) {
    size_t before = available;
    step();
    CHECK(available < before);
  }
}

static void run() {
  CHECK(fd_blood_setup(&wall));
  CHECK(joins == 1 && wall.mode == 0 && wall.saved.keyed && brightness == 30);
  CHECK(flips == 2 && shown[0] == 0x087fdf62 && shown[1] == 0x4db01be4);
  step();
  CHECK(wall.mode == 1 && !opens);
  step();
  CHECK(opens == 1 && wall.signed_in && !wall.feed.proven);
  deliver(welcome, sizeof welcome);
  CHECK(wall.feed.proven && wall.player.knows && wall.player.base == 1700000000 && !why[0]);
  deliver(good, sizeof good - 1);
  CHECK(!wall.feed.pictures && !wall.from_server && flips == 2 && !rows);
  deliver(good + sizeof good - 1, 1);
  CHECK(wall.feed.pictures == 1 && wall.from_server && flips == 3 && brightness == 70);
  CHECK(shown[2] == 0x5ce95dc5 && pixels[0][0] == 0xf800 && pixels[63][127] == 0x001f);
  deliver(bad, sizeof bad);
  CHECK(stops == 1 && !reply[0] && !wall.signed_in && wall.feed.pictures == 1 && flips == 3 && !rows);
  step();
  CHECK(opens == 1);
  now += 3001;
  step();
  CHECK(opens == 2 && wall.signed_in && !wall.feed.proven);
  deliver(welcome, sizeof welcome);
  deliver(good, sizeof good);
  CHECK(wall.feed.proven && wall.feed.pictures == 2 && flips == 4 && shown[3] == shown[2]);
  CHECK(!fd_blood_button(&button, 0, now));
  CHECK(!fd_blood_button(&button, 1, now));
  now += 30;
  CHECK(!fd_blood_button(&button, 1, now));
  now += 3000;
  event = fd_blood_button(&button, 1, now);
  CHECK(event == 8);
  step();
  CHECK(stops == 2 && wall.mode == 2 && wall.why == 1 && listening && portal.active && portal.paired);
  CHECK(flips == 6 && shown[4] == 0x48a72a6b && shown[5] == 0xc89e0195 && brightness == 30 && watched);
#ifdef ESP_PLATFORM
  printf("Loop task high-water mark %u bytes\n", unsigned(uxTaskGetStackHighWaterMark(nullptr)));
#endif
  puts("Blood loop OK");
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { run(); }
#else
int main() { run(); }
#endif
