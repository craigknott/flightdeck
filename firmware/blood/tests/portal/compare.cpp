#include <WiFi.h>
#include <WiFiUdp.h>
#include <esp_http_server.h>
#include <cassert>
#include <map>
#include <vector>
#include "flight_app.h"
#include "words.h"

using Bytes = std::vector<uint8_t>;
using std::string;
static std::map<string, const httpd_uri_t*> routes;
static string received, response, status, password;
static bool query, online, waiting, failed;
static unsigned stations, scans, packets, replies, cases;
static uint32_t now;
static const uint8_t ip[] = {192, 168, 4, 1};
static const Bytes question = {93, 4, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 4, 't', 'e', 's', 't', 0, 0, 1, 0, 1};

WiFiClass WiFi;
HWCDC Serial;
size_t HWCDC::write(const uint8_t*, size_t n) { return n; }
size_t Print::println(const char*) { std::abort(); }
extern "C" uint32_t fd_hw_now() { return now; }
extern "C" void fd_hw_delay(uint32_t ms) { now += ms; }
extern "C" uint32_t fd_hw_random() { return 100012345; }

bool WiFiClass::mode(wifi_mode_t) { return true; }
bool WiFiClass::setAutoReconnect(bool) { return true; }
bool WiFiClass::softAP(const char* name, const char* code, int channel, int hidden, int max) {
  assert(!online && !strcmp(name, "Flightdeck-Setup") && channel == 6 && !hidden && max == 4);
  password = code;
  online = true;
  return true;
}
bool WiFiClass::softAPdisconnect(bool) { online = false; return true; }
uint8_t WiFiClass::softAPgetStationNum() { return stations; }
IPAddress WiFiClass::softAPIP() { return IPAddress(ip[0], ip[1], ip[2], ip[3]); }
void WiFiClass::scanDelete() {}
int16_t WiFiClass::scanNetworks(bool async, bool hidden, bool passive, uint32_t ms, uint8_t channel, const char* ssid) {
  assert(!passive && ms == 120 && channel == 0);
  if (!async) { assert(hidden && !strcmp(ssid, "mesh")); return 3; }
  assert(!hidden && !ssid);
  scans++;
  return WIFI_SCAN_RUNNING;
}
int16_t WiFiClass::scanComplete() {
  if (failed) { failed = false; return -2; }
  return waiting ? WIFI_SCAN_RUNNING : 5;
}
String WiFiClass::SSID(uint8_t i) {
  static const char* names[] = {"mesh", "", "mesh", "<\"\\\n", "mesh"};
  return names[i];
}
int32_t WiFiClass::RSSI(uint8_t i) {
  static const int values[] = {-77, -30, -47, -65, -47};
  return values[i];
}
wifi_auth_mode_t WiFiClass::encryptionType(uint8_t i) { return i == 3 || i == 4 ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK; }

uint8_t WiFiUDP::begin(uint16_t port) { assert(port == 53); return 1; }
void WiFiUDP::stop() {}
int WiFiUDP::parsePacket() { return packets ? question.size() : 0; }
int WiFiUDP::read(unsigned char* into, size_t size) {
  assert(size >= question.size());
  memcpy(into, question.data(), question.size());
  packets--;
  return question.size();
}
void WiFiUDP::flush() {}
IPAddress WiFiUDP::remoteIP() { return IPAddress(192, 168, 4, 22); }
uint16_t WiFiUDP::remotePort() { return 50111; }
int WiFiUDP::beginPacket(IPAddress, uint16_t port) { assert(port == 50111); return 1; }
size_t WiFiUDP::write(const uint8_t* p, size_t n) {
  uint8_t expected[540];
  assert(n == nameReply(question.data(), question.size(), expected, ip) && !memcmp(p, expected, n));
  replies++;
  return n;
}
int WiFiUDP::endPacket() { return 1; }

bool httpd_uri_match_wildcard(const char*, const char*, size_t) { return true; }
esp_err_t httpd_start(httpd_handle_t* h, const httpd_config_t* c) {
  assert(c->stack_size >= 8192 && c->lru_purge_enable && c->uri_match_fn == httpd_uri_match_wildcard);
  *h = &routes;
  return ESP_OK;
}
esp_err_t httpd_stop(httpd_handle_t) { routes.clear(); return ESP_OK; }
esp_err_t httpd_register_uri_handler(httpd_handle_t, const httpd_uri_t* route) { routes[route->uri] = route; return ESP_OK; }
esp_err_t httpd_resp_set_type(httpd_req_t*, const char*) { return ESP_OK; }
esp_err_t httpd_resp_set_hdr(httpd_req_t*, const char* name, const char* value) {
  assert(!strcmp(name, "Cache-Control") && !strcmp(value, "no-store"));
  return ESP_OK;
}
esp_err_t httpd_resp_set_status(httpd_req_t*, const char* value) { status = value; return ESP_OK; }
esp_err_t httpd_resp_send(httpd_req_t*, const char* data, ssize_t size) { response.assign(data, size); return ESP_OK; }
size_t httpd_req_get_url_query_len(httpd_req_t*) { return query; }
int httpd_req_recv(httpd_req_t*, char* buffer, size_t size) {
  if (!size || received.empty()) return -1;
  *buffer = received[0];
  received.erase(0, 1);
  return 1;
}

static void healthy() {
#ifndef ESP_PLATFORM
  assert(!blood_last_trap_code());
#endif
}

static string request(const string& path, const string& body = "", int expected = 200) {
  received = body;
  httpd_req_t req = {};
  req.content_len = body.size();
  status.clear();
  response.clear();
  assert(routes.at(path)->handler(&req) == ESP_OK);
  healthy();
  assert(status == (expected == 200 ? "200 OK" : "400 Bad Request"));
  cases++;
  return response;
}

static void dns(const Bytes& bytes) {
  uint8_t stock[540], blood[540];
  size_t n = nameReply(bytes.data(), bytes.size(), stock, ip);
  assert(fd_test_portal_dns(bytes.data(), bytes.size(), blood, sizeof blood, ip, sizeof ip) == n);
  healthy();
  assert(!memcmp(blood, stock, n));
  cases++;
}

#ifdef ESP_PLATFORM
extern "C" void app_main() {
#else
int main() {
#endif
  uint8_t code[9] = {};
  assert(fd_test_portal_start(code, sizeof code) == 0);
  healthy();
  assert(online && password == "00012345" && password == reinterpret_cast<char*>(code));
  assert(scans == 1 && routes.size() == 4 && now == 120);
  stations = 1;
  assert(fd_test_portal_step(0) == 1);
  string networks = "{\"ready\":true,\"server\":\"https://wall.test\",\"paired\":true,\"again\":true,\"networks\":["
      "{\"name\":\"mesh\",\"signal\":-47,\"open\":false},{\"name\":" + jsonText("<\"\\\n") + ",\"signal\":-65,\"open\":true}]}";
  assert(request("/networks") == networks && fd_test_portal_step(0) == 2);
  waiting = query = true;
  assert(request("/networks").find("\"ready\":false") != string::npos && scans == 2);
  assert(fd_test_portal_step(4) == 0);
  waiting = query = false;
  failed = true;
  assert(request("/networks").find("\"ready\":false") != string::npos && scans == 3);
  assert(request("/networks") == networks && fd_test_portal_step(4) == 1);
  stations = 0;
  assert(fd_test_portal_step(0) == 0);
  httpd_req_t partial = {};
  received = "ssid=notcomplete";
  partial.content_len = received.size() + 1;
  assert(routes.at("/join")->handler(&partial) == ESP_FAIL);
  cases++;
  for (const auto& invalid : {"", "ssid=", "ssid=ab%00cd", "ssid=x&pass=1234567", "ssid=a&server=https://127.0.0.1",
                              "ssid=z&server=bad%26bad", "ssid=x&pass=abcdefgh%00", "ssid=x&server=host%00"})
    assert(request("/join", invalid, 400).find("\"state\":\"error\"") != string::npos);
  assert(request("/state") == "{\"state\":\"idle\",\"text\":\"\"}");
  wall_Wish w = {};
  assert(fd_test_portal_wish(&w) == 0);
  for (const auto& body : {
         "ssid=Home+hub&pass=a%26b%2Bc123&server=%20HTTPS%3A%2F%2Fwall.test%2F%20&fresh=1",
         "ssid=x%3C%22%5C%0A%7f&pass=&server=HTTP://192.168.4.2:8770/&fresh=0",
         "ssid=escaped%zz&ssid=ignored&server=&fresh=10"}) {
    string name = formValue(body, "ssid");
    string result = request("/join", body);
    assert(result == "{\"state\":\"busy\",\"text\":" + jsonText("Joining " + name + "...") + "}");
    assert(request("/state") == result);
    request("/join", "ssid=second", 400);
    assert(fd_test_portal_wish(&w) == 1);
    assert(name == reinterpret_cast<char*>(w.ssid));
    assert(formValue(body, "pass") == reinterpret_cast<char*>(w.pass));
    assert(tidyHost(formValue(body, "server")) == reinterpret_cast<char*>(w.server));
    assert((formValue(body, "fresh") == "1") == w.fresh);
    assert(fd_test_portal_wish(&w) == 0);
    fd_test_portal_step(1);
    assert(request("/state") == "{\"state\":\"done\",\"text\":\"ready\"}");
  }
  string longest = "https://" + string(62, 'a') + ".b:65535";
  request("/join", "ssid=x&server=" + longest + "0", 400);
  assert(fd_test_portal_wish(&w) == 0);
  request("/join", "ssid=x&server=" + longest);
  assert(fd_test_portal_wish(&w) == 1 && longest == reinterpret_cast<char*>(w.server));
  fd_test_portal_step(1);
  for (size_t ssid : {32, 33}) {
    for (size_t pass : {0, 7, 8, 63, 64}) {
      string body = "ssid=" + string(ssid, 'a') + "&pass=" + string(pass, 'b');
      bool ok = ssid == 32 && (!pass || (pass >= 8 && pass <= 63));
      request("/join", body, ok ? 200 : 400);
      assert(fd_test_portal_wish(&w) == (ok ? 1 : 0));
      if (ok) {
        assert(string(ssid, 'a') == reinterpret_cast<char*>(w.ssid));
        assert(string(pass, 'b') == reinterpret_cast<char*>(w.pass));
        fd_test_portal_step(1);
      }
    }
  }
  for (size_t i = 0; i <= question.size(); i++) dns(Bytes(question.begin(), question.begin() + i));
  for (size_t i = 0; i < question.size(); i++) {
    Bytes mutation = question;
    for (unsigned v = 0; v < 256; v++) {
      mutation[i] = v;
      dns(mutation);
    }
  }
  packets = 12;
  fd_test_portal_step(2);
  assert(replies == 10);
  fd_test_portal_step(2);
  assert(replies == 12);
  fd_test_portal_step(3);
  assert(!online && routes.empty());
  packets = 1;
  fd_test_portal_step(2);
  assert(packets == 1 && replies == 12);
  healthy();
  printf("Blood portal OK %u HTTP and DNS cases\n", cases);
}
