#include <Arduino.h>
#include <esp_http_server.h>
#include <ESP32-HUB75-MatrixPanel-I2S-DMA.h>
#include <WiFi.h>
#include <cstring>
#include <string>
#include <future>
#include <thread>
#include "bench.h"
#include "cellar.h"
#include "flashfile.h"
#include "portal.h"
#include "screens.h"

extern "C" const char* fd_version() { return "Version " FW_VERSION; }
extern "C" const char* fd_fallback() { return SERVER_ADDRESS; }
static httpd_uri_t routes[4];
static int request(std::string* body, size_t route, bool query, size_t bytes) {
  auto& target = routes[route];
  httpd_req_t req = {target.user_ctx, bytes, query, body, nullptr, nullptr, nullptr};
  if (!target.handler) bench::broken("unregistered route");
  return target.handler(&req);
}
extern "C" void fd_away(uint8_t*, uint32_t, bool, uint8_t, const char*, const char*, const char*);
int safeWires();
static bool portal;
static int light = -1, veil = 256;
static int shows;
static std::string shown = "nothing";
static size_t back;
static uint16_t lamps[2][64][128];
static bool scripted, testPhone, slowPhone;
static std::thread phone;
static thread_local bool inPhone;
static std::promise<void> sending, ready;
static std::string reply, status;
static std::string seen, incoming, asked;
static bool openLine, accepts, near = true, stuck;
static int host, opens, fetched, told;
static uint32_t ticks, readTakes, showTakes;
static void note(char kind, uint32_t value) {
  if (!seen.empty()) seen += " ";
  seen += kind + std::to_string(value) + "@" + std::to_string(ticks);
}
std::string panelState() {
  return "\"panel\":\"" + shown + "\",\"light\":" + std::to_string(light) + ",\"veil\":" + std::to_string(veil) + ",\"shows\":" + std::to_string(shows) + ",\"setup\":" + (portal ? "true" : "false");
}
void screenAway(Canvas& canvas, int64_t time, bool known, uint8_t style, const char* status, const char* first, const char* second) {
  fd_away(reinterpret_cast<uint8_t*>(canvas.px), time, known, style, status, first, second);
}
bool portalOpen() { return portal; }
void portalWants(const std::string& text) {
  size_t a = text.find(' '), b = text.find(' ', a + 1);
  std::string body = "ssid=" + text.substr(0, a) + "&pass=password&fresh=" + (text.substr(a + 1, b - a - 1) == "fresh" ? "1" : "0") + "&server=" + text.substr(b + 1);
  if (portal) request(&body, 2, false, body.size());
}

MatrixPanel_I2S_DMA::MatrixPanel_I2S_DMA(const HUB75_I2S_CFG& cfg) {
  const int8_t expected[] = {2,6,10,3,7,11,39,38,37,36,21,33,35,34};
  if (memcmp(&cfg.gpio, expected, 14) || cfg.width != 128 || cfg.height != 64 || cfg.chain != 1 ||
      cfg.i2sspeed != HUB75_I2S_CFG::HZ_16M || cfg.min_refresh_rate != 90 ||
      cfg.latch_blanking != 4 || cfg.clkphase || !cfg.double_buff) bench::broken("wrong panel configuration");
}
void MatrixPanel_I2S_DMA::drawPixelRGB888(int16_t x, int16_t y, uint8_t r, uint8_t g, uint8_t b) {
  lamps[back][y][x] = uint16_t((r >> 3) << 11 | (g >> 2) << 5 | b >> 3);
}
void MatrixPanel_I2S_DMA::flipDMABuffer() {
  const auto* bytes = reinterpret_cast<const uint8_t*>(lamps[back]);
  back ^= 1;
  shows++;
  if (scripted) {
    ticks += showTakes;
    uint32_t hash = 2166136261u;
    for (size_t at = 0; at < sizeof lamps[0]; at++) hash = (hash ^ bytes[at]) * 16777619u;
    note('s', hash);
    return;
  }
  std::string next = bench::sum(bytes, sizeof lamps[0]);
  if (next == shown && veil == 256) return;
  shown = next;
  bench::say("show " + std::to_string(bench::now()) + " " + shown);
}
static uint8_t percent;
static uint16_t level;
extern "C" void fd_expected_light(uint8_t p, uint16_t v) { percent = p; level = v; }
void MatrixPanel_I2S_DMA::setBrightness8(uint8_t value) {
  if (value != (percent ? std::max(2, percent * 128 / 100) : 0) * level / 256) bench::broken("wrong brightness");
  light = percent;
  if (level == veil) return;
  veil = level;
  if (scripted) note('v', veil);
  else bench::say("veil " + std::to_string(bench::now()) + " " + std::to_string(veil));
}
static bool autoJoin = true, accessPoint, scanning;
static int lists;
void WiFiClass::setAutoReconnect(bool value) {
  if (testPhone && (autoJoin == value || accessPoint)) bench::broken("wrong reconnect policy");
  autoJoin = value;
}
void WiFiClass::softAP(const char* name, const char* code, uint8_t channel, uint8_t hidden, uint8_t clients) {
  if (autoJoin || strcmp(name, "Flightdeck-Setup") || strlen(code) != 8 || strspn(code, "0123456789") != 8 ||
      channel != 6 || hidden || clients != 4) bench::broken("unexpected setup access point");
  accessPoint = true;
}
void WiFiClass::softAPdisconnect(bool off) {
  if (!off || (testPhone && (portal || !accessPoint || scanning))) bench::broken("bad access point shutdown");
  accessPoint = false;
}
uint8_t WiFiClass::softAPgetStationNum() { return testPhone && accessPoint ? 1 : 0; }
void WiFiClass::scanDelete() { scanning = false; }
String WiFiClass::SSID(int i) {
  if (!scanning) bench::broken("no scan results");
  return String(i ? "0123456789abcdefghijklmnopqrstuv" : (lists == 1 ? "Old" : "Cafe"));
}
int WiFiClass::scanNetworks(bool background, bool hidden, bool passive, uint32_t ms, uint8_t ch, const char* ssid) {
  if (background == hidden || passive || ms != 120 || ch || hidden != bool(ssid)) bench::broken("unexpected scan");
  if (scanning) bench::broken("overlapping scan");
  scanning = true;
  if (background) ++lists;
  if (testPhone && ssid) {
    auto statusRequest = std::async(std::launch::async, [] { return request(nullptr, 1, false, 0); });
    if (statusRequest.wait_for(std::chrono::seconds(4)) != std::future_status::ready || statusRequest.get() ||
        reply.find("\"state\":\"idle\"") == std::string::npos)
      bench::broken("portal stalled during foreground scan");
    request(nullptr, 0, true, 0);
    if (reply.find("\"ready\":false") == std::string::npos) bench::broken("overlapping scans");
  }
  return ssid ? near : 0;
}
int httpd_start(httpd_handle_t* out, const httpd_config_t* cfg) {
  if (safeWires()) bench::broken("TLS still open at portal start");
  if (cfg->stack_size != 8192 || !cfg->lru_purge_enable || cfg->uri_match_fn != httpd_uri_match_wildcard)
    bench::broken("bad web server configuration");
  portal = true;
  *out = &portal;
  return ESP_OK;
}
int httpd_stop(httpd_handle_t server) {
  if (server != &portal || !portal) bench::broken("inactive web server");
  if (testPhone) {
    ready.set_value();
    phone.join();
  }
  portal = false;
  for (auto& route : routes) route = {};
  return ESP_OK;
}
int httpd_register_uri_handler(httpd_handle_t server, const httpd_uri_t* route) {
  const char* paths[] = {"/networks", "/state", "/join", "/*"};
  size_t i = uintptr_t(route->user_ctx);
  if (server != &portal || i >= 4 || strcmp(paths[i], route->uri) || route->method != (i == 2 ? HTTP_POST : HTTP_GET))
    bench::broken("bad setup route");
  routes[i] = *route;
  return ESP_OK;
}
int httpd_req_recv(httpd_req_t* r, char* out, size_t n) {
  auto& body = *r->body;
  if (inPhone && slowPhone) {
    if (ticks == UINT32_MAX - 3999) {
      sending.set_value();
      ready.get_future().wait();
    }
    ticks += 4000;
    if (safeWires()) bench::broken("TLS opened before the phone left");
    n = 1;
  }
  n = std::min(n, std::min(body.size(), size_t(7)));
  memcpy(out, body.data(), n);
  body.erase(0, n);
  return n;
}
int httpd_resp_send(httpd_req_t* req, const char* data, size_t n) {
  if (testPhone) {
    const char* expected = uintptr_t(req->user_ctx) == 3 ? "text/html; charset=utf-8" : "application/json";
    if (!req->mime || strcmp(req->mime, expected)) bench::broken("wrong portal content type");
    if (!req->cache || strcmp(req->cache, "no-store")) bench::broken("portal page can be cached");
    status = req->code;
    reply.assign(reinterpret_cast<const char*>(data), n);
    if (inPhone && !slowPhone) {
      sending.set_value();
      ready.get_future().wait();
    }
  }
  return 0;
}
extern "C" {
void fd_test_flash(const char* file, const char* failure) {
  flash::open(file);
  flash::refuse(failure);
}
void fd_test_phone(bool slow) {
  scripted = testPhone = true;
  slowPhone = slow;
  if (slow) ticks = UINT32_MAX - 3999;
}
void fd_test_drain() {
  if (!portal) bench::broken("no setup page");
  request(nullptr, 3, false, 0);
  if (reply.find("Flightdeck") == std::string::npos) bench::broken("no page content");
  request(nullptr, 0, false, 0);
  if (reply.find("\"again\":true") == std::string::npos) bench::broken("no re-pair option");
  if (reply.find(R"([{"name":"Cafe","signal":-47,"open":true},{"name":"0123456789abcdefghijklmnopqrstuv","signal":-61,"open":false}])") == std::string::npos)
    bench::broken("incorrect scan results");
  std::string longForm(1500, 'x');
  if (request(&longForm, 2, false, longForm.size()) != -1 || status != "400 Bad Request" || longForm.size() != 1500)
    bench::broken("did not immediately close oversized upload");
  std::string wrong = "ssid=abc&pass=no";
  request(&wrong, 2, false, wrong.size());
  if (status != "400 Bad Request") bench::broken("accepted a short password");
  phone = std::thread([] {
    inPhone = true;
    std::string form = "ssid=A+%26+B&pass=password&server=https%3A%2F%2Fwall.test&fresh=1";
    uint32_t started = ticks;
    int result = request(&form, 2, false, form.size());
    if (slowPhone) {
      if (result != -1 || ticks - started >= 40000) bench::broken("slow form exceeded watchdog budget");
      return;
    }
    if (status != "200 OK" || reply.find("busy") == std::string::npos || reply.find("password") != std::string::npos)
      bench::broken("bad join answer");
  });
  sending.get_future().wait();
}
void fd_tell(const char* state, const char* msg) { bench::say(std::string("tell ") + state + " " + msg); }
bool fd_scripted() { return scripted; }
bool fd_test_captive() { return testPhone; }
uint32_t fd_ticks() { return ticks; }
bool fd_near() { return near; }
bool fd_open_line() { return openLine; }
int fd_pending() { return int(incoming.size()); }
void fd_cut_line(uint8_t i) { if (!i) { openLine = false; incoming.clear(); } }
int fd_pull(uint8_t* buf, size_t n) {
  ticks += readTakes;
  n = std::min(n, incoming.size());
  memcpy(buf, incoming.data(), n);
  incoming.erase(0, n);
  return n;
}
int fd_dial(const char* command, uint32_t ms) {
  std::string path = command;
  if (path.find("/film") == 0) { fetched++; return 0; }
  if (path.find("/button") == 0) told++;
  bool opening = path.find("/wall") == 0;
  if (host == 2) {
    ticks += opening || path.find("/challenge") == 0 ? 12500 : 2 * ms;
    stuck = true;
  }
  if (!accepts && host != 1) return 0;
  if (opening) {
    accepts = false;
    openLine = true;
    asked = path;
    opens++;
  }
  return 200;
}
void fd_seek_delay() { if (host == 2) { ticks += 39000; stuck = true; } }
void fd_script_start(bool paired);
void fd_script_step(uint8_t event, const uint8_t* body, size_t n, bool run);
void fd_snapshot(const uint8_t* pixels, const char* extra);
void fd_snapshot_out(const char* state) {
  std::printf("{\"busy\":%s,\"unread\":%zu,\"opens\":%d,\"linked\":%s,\"asked\":\"%s\",\"fetched\":%d,\"told\":%d,\"veil\":%d,\"light\":%d,\"seen\":\"%s\",%s}\n",
    stuck ? "true" : "false", incoming.size(), opens, openLine ? "true" : "false", asked.c_str(), fetched, told, veil, light, seen.c_str(), state);
  seen.clear(); std::fflush(stdout);
}
void fd_fault(long step, bool power) {
  cellar::operations = 0;
  cellar::cutAt = power ? step : 0;
  cellar::failAt = power ? 0 : step;
}
uint8_t* fd_cellar() { return cellar::bytes(); }
void fd_place(int kind) {
  cellar::missing = kind == 1;
  cellar::place.address = 0x670000 + (kind == 4 ? 16 : 0);
  cellar::place.size = cellar::BYTES - (kind == 2 ? 4096 : 0);
  cellar::place.encrypted = kind == 3;
}
}

static uint32_t number(const uint8_t* p) {
  return p[0] | p[1] << 8 | p[2] << 16 | uint32_t(p[3]) << 24;
}
int runScript(int count, char** words) {
  scripted = true;
  flash::open(std::string(words[1]) + ".flash");
  FILE* out = std::fopen(words[1], "wb");
  if (!out) return 2;
  fd_script_start(std::string(words[2]) == "paired");
  uint8_t head[9];
  while (std::fread(head, 1, 9, stdin) == 9) {
    std::string bytes(number(head + 5), '\0');
    if (!bytes.empty() && std::fread(&bytes[0], 1, bytes.size(), stdin) != bytes.size()) return 2;
    while (head[4] == 'W' && int32_t(number(head) - ticks) > 10) {
      ticks += 10; fd_script_step(0, nullptr, 0, true);
    }
    if (head[4] == 'W') continue;
    stuck = stuck && int32_t(number(head) - ticks) < 0;
    if (!stuck) ticks = number(head);
    switch (head[4]) {
      case 'O': accepts = true; openLine = false; incoming.clear(); asked.clear(); break;
      case 'X': openLine = false; break;
      case 'N': near = bytes[0]; break;
      case 'T': readTakes = bytes[0]; break;
      case 'D': showTakes = bytes[0]; break;
      case 'R': host = bytes[0]; break;
      case 'B': if (openLine) incoming += bytes; break;
    }
    fd_script_step(head[4], reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size(), !stuck);
    if (!stuck) while (!incoming.empty()) fd_script_step(0, nullptr, 0, true);
    if (head[4] != 'S') continue;
    if (count > 3) std::rewind(out);
    std::fwrite(lamps[back ^ 1], 1, sizeof lamps[0], out);
    std::fflush(out);
    fd_snapshot(reinterpret_cast<const uint8_t*>(lamps[back ^ 1]), nullptr);
  }
  std::fclose(out);
  return 0;
}
