#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#include <deque>
#include <vector>
#include "bench.h"
#include "portal.h"

constexpr uint64_t LAG = 2;
constexpr size_t RATE = 1024;
constexpr int PATIENCE = 10;
constexpr uint32_t SHAKING = 500, NAMELESS = 14000;

struct Batch { uint64_t from; size_t size; };

struct Wire {
  int fd;
  unsigned port;
  size_t sent, told, got, ready, taken;
  bool ended, shut;
  uint64_t busy;
  std::string data;
  std::deque<Batch> coming;
};

static std::vector<Wire*> wires;

static void forget(Wire* wire) {
  for (size_t i = 0; i < wires.size(); i++) if (wires[i] == wire) { wires.erase(wires.begin() + i); break; }
  close(wire->fd);
  delete wire;
}

static void take(Wire& wire, size_t promised, bool ended) {
  char part[4096];
  size_t before = wire.got;
  while (!wire.shut && wire.got < promised) {
    size_t room = promised - wire.got;
    ssize_t n = recv(wire.fd, part, room < sizeof part ? room : sizeof part, 0);
    if (n > 0) { wire.data.append(part, n); wire.got += n; continue; }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) bench::broken("bytes that the server sent never came");
    wire.shut = true;
  }
  if (wire.got > before) {
    Batch batch = {bench::now() + LAG > wire.busy ? bench::now() + LAG : wire.busy, wire.got - before};
    wire.busy = batch.from + (batch.size + RATE - 1) / RATE;
    wire.coming.push_back(batch);
  }
  if (ended || wire.shut) wire.ended = true;
}

void radioTold(const std::string& table) {
  for (size_t at = 0; at < table.size();) {
    size_t end = table.find(' ', at);
    if (end == std::string::npos) end = table.size();
    unsigned port = 0, ended = 0;
    unsigned long long bytes = 0;
    if (sscanf(table.substr(at, end - at).c_str(), "%u:%llu:%u", &port, &bytes, &ended) == 3) {
      for (Wire* wire : wires) if (wire->port == port) take(*wire, (size_t)bytes, ended != 0);
    }
    at = end + 1;
  }
}

static void settle(Wire& wire) {
  uint64_t now = bench::now();
  while (!wire.coming.empty()) {
    Batch& next = wire.coming.front();
    if (now < next.from) break;
    uint64_t room = (now - next.from + 1) * RATE;
    if (room >= next.size) { wire.ready += next.size; wire.coming.pop_front(); continue; }
    wire.ready += (size_t)room;
    next.size -= (size_t)room;
    next.from = now + 1;
    break;
  }
}

static void refresh(Wire& wire) {
  if (wire.sent != wire.told) {
    wire.told = wire.sent;
    radioTold(bench::ask("sync " + std::to_string(wire.port) + " " + std::to_string(wire.sent)));
  }
  settle(wire);
}

WiFiClient::~WiFiClient() {
  if (wire) forget(wire);
}

int WiFiClient::connect(const char* host, uint16_t port, int32_t timeoutMs) { return dial(host, host, port, timeoutMs, "plain"); }

int WiFiClient::dial(const char* address, const char* name, uint16_t port, int32_t timeoutMs, const char* kind) {
  stop();
  in_addr to;
  if (inet_pton(AF_INET, address, &to) != 1) return 0;
  std::string end = std::string(name) + ":" + std::to_string(port);
  bench::say(std::string("dial ") + kind + " " + end);
  bench::Cut cut = bench::cut(end);
  if (cut == bench::SILENT || ntohl(to.s_addr) >> 24 != 127) { bench::pass(timeoutMs > 0 ? timeoutMs : 0); return 0; }
  if (cut == bench::REFUSED) { bench::pass(1); return 0; }
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) bench::broken("no socket");
  sockaddr_in peer, mine;
  socklen_t size = sizeof mine;
  timeval patience = {PATIENCE, 0};
  int on = 1;
  memset(&peer, 0, sizeof peer);
  peer.sin_family = AF_INET;
  peer.sin_port = htons(port);
  peer.sin_addr = to;
  if (::connect(fd, (sockaddr*)&peer, sizeof peer) != 0) { close(fd); bench::pass(1); return 0; }
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &patience, sizeof patience);
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
  if (getsockname(fd, (sockaddr*)&mine, &size) != 0) bench::broken("no port");
  wire = new Wire();
  wire->fd = fd;
  wire->port = ntohs(mine.sin_port);
  wires.push_back(wire);
  bench::say("open " + std::to_string(wire->port));
  bench::pass(1);
  return 1;
}

size_t WiFiClient::write(const uint8_t* data, size_t size) {
  if (!wire) return 0;
  for (size_t done = 0; done < size;) {
    ssize_t n = send(wire->fd, data + done, size - done, 0);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    done += n;
  }
  wire->sent += size;
  return size;
}

void WiFiClient::stop() {
  if (!wire) return;
  std::string port = std::to_string(wire->port);
  forget(wire);
  wire = nullptr;
  radioTold(bench::ask("shut " + port));
}

uint8_t WiFiClient::connected() {
  if (!wire) return 0;
  refresh(*wire);
  return wire->ended && wire->coming.empty() ? 0 : 1;
}

int WiFiClient::available() {
  if (!wire) return 0;
  refresh(*wire);
  return (int)(wire->ready - wire->taken);
}

int WiFiClient::read(uint8_t* buffer, size_t size) {
  if (!wire) return -1;
  size_t there = available(), n = size < there ? size : there;
  if (n) memcpy(buffer, wire->data.data() + wire->taken, n);
  wire->taken += n;
  if (wire->taken == wire->data.size()) {
    wire->data.clear();
    wire->ready = wire->taken = 0;
  }
  return (int)n;
}

int WiFiClient::read() {
  uint8_t byte = 0;
  return read(&byte, 1) == 1 ? byte : -1;
}

int WiFiClient::setNoDelay(bool) { return 0; }

static int shaken = 0;

int safeWires() { return shaken; }

WiFiClientSecure::WiFiClientSecure() : sslclient(&context) {}

WiFiClientSecure::~WiFiClientSecure() { stop(); }

int WiFiClientSecure::setTimeout(uint32_t seconds) {
  knock = seconds * 1000;
  return 0;
}

void WiFiClientSecure::setHandshakeTimeout(unsigned long seconds) { shake = (uint32_t)seconds * 1000; }

int WiFiClientSecure::connect(IPAddress address, uint16_t port, const char* host, const char* roots, const char* cert, const char* key) {
  if (portalOpen()) bench::broken("no memory for TLS while the setup page is open");
  if (shaken) bench::broken("no memory for a second TLS connection");
  if (!knock || knock > 10000 || !shake || shake > 10000) bench::broken("a TLS connection without a limit for its time");
  if (!host || !roots || !strstr(roots, "-----BEGIN CERTIFICATE-----") || cert || key) bench::broken("a TLS connection that checks nothing");
  if (!dial(address.toString().c_str(), host, port, knock, "safe")) return 0;
  shaken++;
  up = true;
  context.socket_timeout = knock;
  std::string hello = std::string("TLS ") + host + "\n";
  write((const uint8_t*)hello.data(), hello.size());
  bench::pass(SHAKING);
  uint64_t end = bench::now() + shake - SHAKING;
  while (!available() && connected() && bench::now() < end) bench::pass(10);
  if (read() == 'Y') {
    place = std::string(host) + ":" + std::to_string(port);
    return 1;
  }
  stop();
  return 0;
}

size_t WiFiClientSecure::write(const uint8_t* data, size_t size) {
  if (place.empty() || bench::cut(place) != bench::STUCK) return WiFiClient::write(data, size);
  bench::pass(context.socket_timeout);
  stop();
  return 0;
}

void WiFiClientSecure::stop() {
  WiFiClient::stop();
  if (up) shaken--;
  up = false;
  place.clear();
}

struct Listener { WiFiEventSysCb call; arduino_event_id_t event; };

static std::vector<Listener> listeners;
static std::string network;
static bool joined = false;

static void tell(arduino_event_id_t event, uint8_t reason) {
  arduino_event_info_t info;
  memset(&info, 0, sizeof info);
  info.wifi_sta_disconnected.reason = reason;
  for (const Listener& each : listeners) if (each.event == event || each.event == ARDUINO_EVENT_MAX) each.call(event, info);
}

WiFiClass WiFi;

wl_status_t WiFiClass::status() { return joined ? WL_CONNECTED : WL_DISCONNECTED; }

wl_status_t WiFiClass::begin(const char* ssid, const char*) {
  network = ssid ? ssid : "";
  selected = {6, -58};
  if (network == "mesh") {
    const AccessPoint matches[] = {{1, -77}, {11, -47}, {6, -65}};
    selected = matches[0];
    if (scan == WIFI_ALL_CHANNEL_SCAN && sort == WIFI_CONNECT_AP_BY_SIGNAL) {
      for (const AccessPoint& ap : matches) if (ap.signal > selected.signal) selected = ap;
    }
  }
  joined = true;
  tell(ARDUINO_EVENT_WIFI_STA_GOT_IP, 0);
  return WL_CONNECTED;
}

bool WiFiClass::disconnect(bool, bool) {
  if (!joined) return true;
  joined = false;
  tell(ARDUINO_EVENT_WIFI_STA_DISCONNECTED, WIFI_REASON_ASSOC_LEAVE);
  return true;
}

bool WiFiClass::mode(wifi_mode_t) { return true; }

void WiFiClass::persistent(bool) {}

bool WiFiClass::setHostname(const char*) { return true; }

bool WiFiClass::setSleep(bool) { return true; }

int WiFiClass::onEvent(WiFiEventSysCb callback, arduino_event_id_t event) {
  Listener listener = {callback, event};
  listeners.push_back(listener);
  return (int)listeners.size();
}

int WiFiClass::hostByName(const char* name, IPAddress& address) {
  static const std::string OURS = ".test";
  std::string host = name;
  bench::Cut cut = bench::cut(host);
  bool known = host.size() > OURS.size() && !host.compare(host.size() - OURS.size(), OURS.size(), OURS);
  bench::pass(cut == bench::SILENT ? NAMELESS : 5);
  if (cut != bench::REACHED || !known || !joined) return 0;
  address = IPAddress(127, 0, 0, 1);
  return 1;
}

IPAddress WiFiClass::localIP() { return joined ? IPAddress(127, 0, 0, 1) : IPAddress(); }

IPAddress WiFiClass::subnetMask() { return joined ? IPAddress(255, 0, 0, 0) : IPAddress(); }

String WiFiClass::SSID() { return String(joined ? network.c_str() : ""); }

int8_t WiFiClass::RSSI() { return selected.signal; }

int32_t WiFiClass::channel() { return selected.channel; }

uint8_t WiFiUDP::begin(uint16_t) {
  open = true;
  held = false;
  coming.clear();
  return 1;
}

void WiFiUDP::stop() {
  open = held = false;
  coming.clear();
}

int WiFiUDP::beginPacket(IPAddress, uint16_t) {
  question.clear();
  return open ? 1 : 0;
}

size_t WiFiUDP::write(const uint8_t* buffer, size_t size) {
  question.append((const char*)buffer, size);
  return size;
}

int WiFiUDP::endPacket() {
  bench::say("seek " + bench::hex((const uint8_t*)question.data(), question.size()));
  for (const bench::Answer& each : bench::answers()) coming.push_back(Packet(bench::now() + LAG, each.from, each.bytes));
  return 1;
}

int WiFiUDP::parsePacket() {
  held = false;
  if (coming.empty() || coming.front().due > bench::now()) return 0;
  here = coming.front();
  coming.erase(coming.begin());
  held = true;
  taken = 0;
  return (int)here.bytes.size();
}

int WiFiUDP::read(unsigned char* buffer, size_t size) {
  if (!held) return -1;
  size_t left = here.bytes.size() - taken, n = size < left ? size : left;
  if (n) memcpy(buffer, here.bytes.data() + taken, n);
  taken += n;
  return (int)n;
}

void WiFiUDP::flush() { held = false; }

IPAddress WiFiUDP::remoteIP() { return IPAddress(here.from); }
