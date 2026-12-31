#include <Arduino.h>
#include <flight_app.h>
#include <mutex>
#include <string>
#include "portal.h"

#ifndef FD_BLOOD_BENCH
#include <WiFi.h>
#include <WiFiUdp.h>
#include <esp_http_server.h>
#include "page.h"
#endif

namespace {
std::mutex guard;
wall_Portal portal;
std::string networks, reply;

void copyString(uint8_t* to, size_t size, const String& from) {
  if (size) {
    size_t n = std::min(size - 1, static_cast<size_t>(from.length()));
    memcpy(to, from.c_str(), n);
    to[n] = 0;
  }
}

#ifndef FD_BLOOD_BENCH
httpd_handle_t web;
WiFiUDP dns;
bool listening;

esp_err_t respond(httpd_req_t* request, uint32_t route, const uint8_t* body = nullptr, size_t size = 0) {
  std::string result;
  uint32_t status;
  {
    std::lock_guard<std::mutex> hold(guard);
    status = fd_blood_portal_request(&portal, route, body, size);
    result.swap(reply);
  }
  if (!status) return ESP_FAIL;
  httpd_resp_set_status(request, status == 200 ? "200 OK" : "400 Bad Request");
  httpd_resp_set_type(request, "application/json");
  httpd_resp_set_hdr(request, "Cache-Control", "no-store");
  return httpd_resp_send(request, result.data(), result.size());
}

esp_err_t scan(httpd_req_t* r) { return respond(r, httpd_req_get_url_query_len(r) ? 2 : 1); }
esp_err_t state(httpd_req_t* r) { return respond(r, 3); }

esp_err_t join(httpd_req_t* r) {
  std::string body(std::min<size_t>(r->content_len, 1200), 0);
  for (size_t at = 0; at < body.size();) {
    int got = httpd_req_recv(r, &body[at], body.size() - at);
    if (got <= 0) return ESP_FAIL;
    at += got;
  }
  return respond(r, 4, reinterpret_cast<const uint8_t*>(body.data()), body.size());
}

esp_err_t page(httpd_req_t* r) {
  httpd_resp_set_type(r, "text/html; charset=utf-8");
  httpd_resp_set_hdr(r, "Cache-Control", "no-store");
  return httpd_resp_send(r, PAGE, HTTPD_RESP_USE_STRLEN);
}
#endif
}

extern "C" void fd_hw_portal_acquire(wall_Portal* p, bool poll) {
  guard.lock();
  *p = portal;
#ifdef FD_BLOOD_BENCH
  Wish w;
  if (poll && portalWish(w)) {
    copyString(p->wish.ssid, sizeof p->wish.ssid, w.ssid);
    copyString(p->wish.pass, sizeof p->wish.pass, w.pass);
    copyString(p->wish.server, sizeof p->wish.server, w.server);
    p->wish.fresh = w.fresh;
    p->wished = true;
  }
#endif
}

extern "C" void fd_hw_portal_release(const wall_Portal* p, bool notify) {
  portal = *p;
  guard.unlock();
#ifdef FD_BLOOD_BENCH
  if (notify) portalSay(reinterpret_cast<const char*>(p->state), reinterpret_cast<const char*>(p->said));
#endif
}

extern "C" void fd_hw_portal_emit(bool cache, const uint8_t* data, size_t size) {
  if (size) (cache ? networks : reply).append(reinterpret_cast<const char*>(data), size);
}

extern "C" void fd_hw_portal_clear() { networks.clear(); }
extern "C" void fd_hw_portal_cached() { reply += networks; }

#ifdef FD_BLOOD_BENCH
extern "C" void fd_hw_portal_radio(bool) {}
extern "C" void fd_hw_portal_reconnect(bool) {}
extern "C" void fd_hw_portal_ap(const uint8_t*, size_t, bool again) { portalStart(again); }
extern "C" void fd_hw_portal_serve(uint32_t) {}
extern "C" void fd_hw_portal_shutdown() { portalStop(); }
extern "C" bool fd_hw_portal_clients() { return portalPhone() != NOBODY; }
extern "C" bool fd_hw_portal_probe(const uint8_t* ssid, size_t, uint32_t) {
  return portalFinds(reinterpret_cast<const char*>(ssid));
}
extern "C" void fd_hw_portal_scan(uint32_t) {}
extern "C" int32_t fd_hw_portal_count() { return 0; }
extern "C" void fd_hw_portal_discard() {}
extern "C" void fd_hw_portal_name(uint32_t, uint8_t*, size_t) {}
extern "C" int32_t fd_hw_portal_signal(uint32_t) { return 0; }
extern "C" bool fd_hw_portal_unlocked(uint32_t) { return false; }
extern "C" bool fd_hw_portal_listening() { return false; }
extern "C" int32_t fd_hw_portal_query(uint8_t*, size_t, uint8_t*, size_t) { return 0; }
extern "C" void fd_hw_portal_answer(const uint8_t*, size_t) {}
#else
extern "C" void fd_hw_portal_radio(bool ap) { WiFi.mode(ap ? WIFI_AP_STA : WIFI_STA); }
extern "C" void fd_hw_portal_reconnect(bool on) { WiFi.setAutoReconnect(on); }
extern "C" void fd_hw_portal_ap(const uint8_t* code, size_t, bool) {
  WiFi.softAP(PORTAL_NAME, reinterpret_cast<const char*>(code), 6, 0, 4);
}

extern "C" void fd_hw_portal_serve(uint32_t port) {
  listening = dns.begin(port);
  httpd_config_t c = HTTPD_DEFAULT_CONFIG();
  c.stack_size = 8192;
  c.lru_purge_enable = true;
  c.uri_match_fn = httpd_uri_match_wildcard;
  if (httpd_start(&web, &c) != ESP_OK) {
    web = nullptr;
    Serial.println("the setup page didn't start");
    return;
  }
  static const httpd_uri_t routes[] = {
    {"/networks", HTTP_GET, scan, nullptr}, {"/state", HTTP_GET, state, nullptr},
    {"/join", HTTP_POST, join, nullptr}, {"/*", HTTP_GET, page, nullptr}
  };
  for (const auto& route : routes) httpd_register_uri_handler(web, &route);
}

extern "C" void fd_hw_portal_shutdown() {
  if (web) httpd_stop(web);
  web = nullptr;
  listening = false;
  dns.stop();
  std::string().swap(networks);
  WiFi.softAPdisconnect(true);
}

extern "C" bool fd_hw_portal_clients() { return WiFi.softAPgetStationNum() != 0; }
extern "C" bool fd_hw_portal_probe(const uint8_t* ssid, size_t, uint32_t ms) {
  int n = WiFi.scanNetworks(false, true, false, ms, 0, reinterpret_cast<const char*>(ssid));
  WiFi.scanDelete();
  return n > 0;
}
extern "C" void fd_hw_portal_scan(uint32_t ms) { WiFi.scanNetworks(true, false, false, ms); }
extern "C" int32_t fd_hw_portal_count() { return WiFi.scanComplete(); }
extern "C" void fd_hw_portal_discard() { WiFi.scanDelete(); }
extern "C" void fd_hw_portal_name(uint32_t index, uint8_t* name, size_t size) {
  copyString(name, size, WiFi.SSID(index));
}
extern "C" int32_t fd_hw_portal_signal(uint32_t index) { return WiFi.RSSI(index); }
extern "C" bool fd_hw_portal_unlocked(uint32_t index) { return WiFi.encryptionType(index) == WIFI_AUTH_OPEN; }

extern "C" bool fd_hw_portal_listening() { return listening; }
extern "C" int32_t fd_hw_portal_query(uint8_t* question, size_t size, uint8_t* ip, size_t room) {
  if (!listening || room < 4 || !dns.parsePacket()) return 0;
  IPAddress address = WiFi.softAPIP();
  for (int i = 0; i < 4; i++) ip[i] = address[i];
  int got = dns.read(question, size);
  dns.flush();
  return got;
}

extern "C" void fd_hw_portal_answer(const uint8_t* data, size_t size) {
  dns.beginPacket(dns.remoteIP(), dns.remotePort());
  dns.write(data, size);
  dns.endPacket();
}
#endif
