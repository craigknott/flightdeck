#include <cassert>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <string>
#include <vector>
#include "discovery.h"
#include "words.h"
#include "probe.h"

using Bytes = std::vector<uint8_t>;

static uint32_t now, begun, asked, fed, mask = 0x00ffffff;
static size_t indexIn, answerAt;
static bool active, tls, refused, silent, noDNS, noTLS;
static std::string expectedName = "wall.example.test";
static uint32_t expectedPort = 443;
static std::string response, request;
static Bytes answer;
static std::vector<uint32_t> sources;
static size_t comparisons = 0;

static const uint8_t* bytes(const std::string& text) {
  return reinterpret_cast<const uint8_t*>(text.data());
}

static void healthy() {
#ifndef ESP_PLATFORM
  if (blood_last_trap_code()) {
    std::fprintf(stderr, "Blood trap after %zu cases, %s\n", comparisons, blood_last_trap_msg());
    std::abort();
  }
#endif
  comparisons++;
}

extern "C" uint32_t fd_hw_now() { return now; }
extern "C" void fd_hw_delay(uint32_t ms) { now += ms; }
extern "C" void fd_hw_watchdog() { fed++; }
extern "C" void fd_hw_close(uint32_t) { active = tls = false; }
extern "C" bool fd_hw_connected(uint32_t) { return active && (silent || indexIn < response.size()); }
extern "C" uint32_t fd_hw_available(uint32_t) { return 0; }
extern "C" int32_t fd_hw_read_byte(uint32_t) {
  if (!active || silent || indexIn >= response.size() || now - begun <= indexIn) return -1;
  return static_cast<uint8_t>(response[indexIn++]);
}
extern "C" bool fd_hw_send(uint32_t, const uint8_t* src, size_t n, uint32_t ms) {
  assert(ms == 1000);
  request.assign(reinterpret_cast<const char*>(src), n);
  indexIn = 0;
  begun = now;
  return true;
}
extern "C" bool fd_hw_tcp_connect(uint32_t, const uint8_t* host, size_t n, uint32_t port, uint32_t ms) {
  assert(n == 65 && !std::strcmp(reinterpret_cast<const char*>(host), "192.168.0.4"));
  assert(port == 8770 && ms == 1000 && !tls && !active);
  active = true;
  return true;
}
extern "C" bool fd_hw_host_by_name(const uint8_t* host, size_t n, uint32_t* out) {
  assert(n == 65 && expectedName == reinterpret_cast<const char*>(host));
  if (noDNS) return false;
  *out = 123;
  return true;
}
extern "C" bool fd_hw_tls_begin(uint32_t, uint32_t knock, uint32_t shake) {
  assert(!active && !tls && knock == 4 && shake == 6);
  if (noTLS) return false;
  tls = true;
  return true;
}
extern "C" bool fd_hw_tls_connect(uint32_t, uint32_t addr, const uint8_t* host, size_t n, uint32_t port) {
  assert(n == 65 && expectedName == reinterpret_cast<const char*>(host));
  assert(tls && addr == 123 && port == expectedPort);
  active = !refused;
  return active;
}
extern "C" uint32_t fd_hw_local_ip() { return 0x0101a8c0; }
extern "C" uint32_t fd_hw_subnet_mask() { return mask; }
extern "C" bool fd_hw_udp_begin(uint32_t port) {
  assert(port == 53535);
  asked = 0;
  answerAt = 0;
  return true;
}
extern "C" void fd_hw_udp_stop() {}
extern "C" void fd_hw_udp_send(uint32_t addr, uint32_t port, const uint8_t* data, size_t n) {
  uint8_t question[40];
  assert(addr == 0xfb0000e0 && port == 5353 && mdnsQuestion(question, sizeof question) == n);
  assert(!std::memcmp(question, data, n));
  asked++;
}
extern "C" bool fd_hw_udp_pending() { return answerAt < sources.size(); }
extern "C" int32_t fd_hw_udp_read(uint8_t* out, size_t n, uint32_t* remote) {
  assert(n == 600 && answer.size() <= n);
  *remote = sources.at(answerAt++);
  std::memcpy(out, answer.data(), answer.size());
  return answer.size();
}

static void checkReply(const std::string& input) {
  Reply stock;
  wall_Answer parsed = {};
  uint32_t consumed = 0;
  for (char c : input) {
    consumed++;
    if (!stock.take(c)) break;
  }
  uint32_t status = fd_net_reply(bytes(input), input.size(), &parsed);
  healthy();
  assert(status == unsigned(stock.code + (stock.done ? 1000 : stock.bad ? 2000 : 0)));
  assert(parsed.length == uint32_t(stock.length) && parsed.count == consumed);
}

static void checkHost(const std::string& input) {
  std::string expected;
  uint16_t port;
  bool valid = splitAddress(input, expected, port);
  uint8_t host[65];
  uint32_t got = fd_net_split(bytes(input), input.size(), host, sizeof host);
  healthy();
  assert(valid ? got == port && expected == reinterpret_cast<const char*>(host) : got == 0);
}

static void checkPacket(const std::string& input) {
  uint16_t port;
  bool valid = mdnsAnswer(bytes(input), input.size(), port);
  uint32_t got = fd_net_port(bytes(input), input.size());
  healthy();
  assert(got == unsigned(valid ? port : 0));
}

static void variants(std::string text, void (*check)(const std::string&)) {
  check(text);
  for (size_t i = 0; i < text.size(); i++) {
    check(text.substr(0, i));
    char old = text[i];
    for (unsigned byte = 0; byte < 256; byte++) {
      text[i] = char(byte);
      check(text);
    }
    text[i] = old;
  }
}

static void http() {
  variants("HTTP/1.1 200 OK\r\nContent-Length: 12\r\nContent-length:\t12 \r\n\r\ntrailing", checkReply);
  checkReply("HTTP/1.0 200 OK\nContent-Length: 1234567890\n\n");
  checkReply("HTTP/1.0 200 OK\nContent-Length: " + std::string(46, ' ') + "1\n\n");
  checkReply("HTTP/1.0 200 OK\n" + std::string(2048, 'a') + "\r\n\r\n");
  std::string headers = "HTTP/1.0 200 OK\n";
  for (int i = 0; i < 49; i++) { checkReply(headers + "\n"); headers += "k: 1\n"; }
  for (const std::string address : {"https://wall.example.test", "HTTPS://1.2.3.4", "https://wall.test:65535",
                                    "192.168.1.1:8770", "xx.local:0", "foo:65536", "https://no-dot"}) {
    variants(address, checkHost);
  }
  checkHost(std::string(64, 'x'));
  checkHost(std::string(65, 'x'));
  const std::string secure = "https://wall.example.test", plain = "192.168.0.4:8770", path = "/wall";
  now = UINT32_MAX - 10;
  response = "HTTP/1.1 101 Switching Protocols\r\n\r\nT";
  wall_Answer parsed = {};
  assert(fd_net_open(bytes(secure), secure.size(), bytes(path), path.size(), &parsed) == 101);
  healthy();
  assert(parsed.length == UINT32_MAX && tls && active && indexIn == response.size() - 1 && fed == 1);
  assert(request == "GET /wall HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\nHost: wall.example.test\r\n\r\n");
  refused = true;
  assert(fd_net_open(bytes(secure), secure.size(), bytes(path), path.size(), &parsed) == UINT32_MAX);
  healthy();
  assert(!active && !tls && fed == 2);
  refused = false;
  noDNS = true;
  assert(fd_net_open(bytes(secure), secure.size(), bytes(path), path.size(), &parsed) == UINT32_MAX);
  healthy();
  assert(!active && !tls && fed == 2);
  noDNS = false;
  noTLS = true;
  assert(fd_net_open(bytes(secure), secure.size(), bytes(path), path.size(), &parsed) == UINT32_MAX);
  healthy();
  assert(!active && !tls && fed == 2);
  noTLS = false;
  expectedName = std::string(59, 'w') + ".test";
  expectedPort = 65535;
  const std::string server = "https://" + expectedName + ":65535", longest(320, 'x');
  assert(fd_net_open(bytes(server), server.size(), bytes(longest), longest.size(), &parsed) == 101);
  healthy();
  assert(request == "GET " + longest + " HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: flightdeck-wall\r\nHost: " + expectedName + ":65535\r\n\r\n");
  uint8_t body[33];
  for (int n : {32, 31, 33}) {
    response = "HTTP/1.0 200 OK\r\nContent-Length: " + std::to_string(n) + "\r\n\r\n" + std::string(32, 'A');
    uint32_t code = fd_net_get(bytes(plain), plain.size(), bytes(path), path.size(), body, sizeof body);
    healthy();
    assert(code == (n == 33 ? UINT32_MAX : 200) && !active && !tls);
    if (code == 200) assert(std::string(n, 'A') == reinterpret_cast<const char*>(body));
    assert(request == "GET /wall HTTP/1.0\r\nHost: 192.168.0.4:8770\r\n\r\n");
  }
  response = "HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nno";
  assert(fd_net_get(bytes(plain), plain.size(), bytes(path), path.size(), body, sizeof body) == UINT32_MAX);
  healthy();
  response = "HTTP/1.0 200 OK\r\n\r\nunframed";
  assert(fd_net_get(bytes(plain), plain.size(), bytes(path), path.size(), body, sizeof body) == UINT32_MAX);
  healthy();
  response = "HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\n" + std::string("a\0b", 3);
  assert(fd_net_get(bytes(plain), plain.size(), bytes(path), path.size(), body, sizeof body) == UINT32_MAX);
  healthy();
  silent = true;
  assert(fd_net_get(bytes(plain), plain.size(), bytes(path), path.size(), body, sizeof body) == UINT32_MAX);
  healthy();
  assert(now - begun == 1000 && !active);
}

static void discovery() {
  uint8_t question[40];
  mdnsQuestion(question, sizeof question);
  answer.assign(question, question + sizeof question);
  answer[2] = 0x84;
  answer[7] = 1;
  answer.insert(answer.end(), {3, 'O', 'n', 'e', 0xc0, 12, 0, 33, 0x80, 1, 0, 0, 0, 5, 0, 7, 0, 0, 0, 0, 0x22, 0x42, 0});
  variants(std::string(answer.begin(), answer.end()), checkPacket);
  uint8_t data[2048];
  wall_Found found = {};
  sources = {0x0102a8c0, 0x0201a8c0, 0x0201a8c0, 0x0301a8c0, 0x0401a8c0, 0x0501a8c0};
  assert(fd_net_find(&found, data, sizeof data) == 3);
  healthy();
  assert(answerAt == 5 && asked == 1);
  for (unsigned i = 0; i < 3; i++) {
    assert("192.168.1." + std::to_string(i + 2) + ":8770" == reinterpret_cast<const char*>(found.addresses[i]));
  }
  mask = 0;
  now = UINT32_MAX - 4;
  assert(!fd_net_find(&found, data, sizeof data));
  healthy();
  assert(asked == 4 && now == 1295 && fed > 130);
}

static void compare() {
  http();
  discovery();
  std::printf("Blood transport passed %zu cases\n", comparisons);
}

#ifdef ESP_PLATFORM
extern "C" void app_main() { compare(); }
#else
int main() { compare(); }
#endif
