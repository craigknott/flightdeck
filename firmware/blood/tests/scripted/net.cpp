#include "net.h"
#include <algorithm>
#include <cstring>

Host host = REFUSES;
Line line = {false, false, "", ""};
uint32_t clockNow = 0, readTakes = 0;
int opens = 0, told = 0, fetched = 0;
bool stuck = false;

namespace {
constexpr uint32_t DIAL_LONGEST = 12500, SEEK_LONGEST = 51500;
std::string reply[3];
size_t at[3];

bool reaches(uint32_t patience) {
  if (host == SILENT) {
    clockNow += patience;
    stuck = true;
  }
  return line.accepts || host == ANSWERS;
}
}

extern "C" void fd_hw_close(uint32_t socket) {
  reply[socket].clear();
  at[socket] = 0;
  if (socket == 0) {
    line.open = false;
    line.coming.clear();
  }
}

extern "C" bool fd_hw_connected(uint32_t socket) {
  return (socket == 0 && line.open) || at[socket] < reply[socket].size();
}

extern "C" uint32_t fd_hw_available(uint32_t socket) {
  return socket == 0 ? line.coming.size() : 0;
}

extern "C" int32_t fd_hw_read(uint32_t socket, uint8_t* out, size_t room) {
  if (socket != 0) return 0;
  clockNow += readTakes;
  size_t size = std::min(room, line.coming.size());
  std::memcpy(out, line.coming.data(), size);
  line.coming.erase(0, size);
  return static_cast<int32_t>(size);
}

extern "C" int32_t fd_hw_read_byte(uint32_t socket) {
  return at[socket] < reply[socket].size() ? reply[socket][at[socket]++] : -1;
}

extern "C" bool fd_hw_send(uint32_t socket, const uint8_t* data, size_t size, uint32_t ms) {
  const std::string text(reinterpret_cast<const char*>(data), size);
  if (text.compare(0, 4, "GET ")) {
    if (!text.compare(0, 7, "/button")) told++;
    return false;
  }
  const std::string path = text.substr(4, text.find(' ', 4) - 4);
  if (!path.compare(0, 5, "/film")) { fetched++; return false; }
  if (!path.compare(0, 7, "/button")) told++;
  const bool challenge = !path.compare(0, 10, "/challenge");
  if (!reaches(socket == 0 || challenge ? DIAL_LONGEST : 2 * ms)) return false;
  if (socket == 0) {
    line = {false, true, "", path};
    opens++;
  }
  reply[socket] = challenge ? "HTTP/1.0 200 OK\r\nContent-Length: 32\r\n\r\n0123456789abcdef0123456789abcdef"
                            : "HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n";
  return true;
}

extern "C" bool fd_hw_tcp_connect(uint32_t, const uint8_t*, size_t, uint32_t, uint32_t) { return true; }
extern "C" bool fd_hw_host_by_name(const uint8_t*, size_t, uint32_t*) { return false; }
extern "C" bool fd_hw_tls_begin(uint32_t, uint32_t, uint32_t) { return false; }
extern "C" bool fd_hw_tls_connect(uint32_t, uint32_t, const uint8_t*, size_t, uint32_t) { return false; }

extern "C" bool fd_hw_udp_begin(uint32_t) {
  reaches(SEEK_LONGEST - DIAL_LONGEST);
  return false;
}
extern "C" uint32_t fd_hw_local_ip() { return 0x1407a8c0u; }
extern "C" uint32_t fd_hw_subnet_mask() { return 0x00ffffffu; }
extern "C" void fd_hw_udp_stop() {}
extern "C" void fd_hw_udp_send(uint32_t, uint32_t, const uint8_t*, size_t) {}
extern "C" bool fd_hw_udp_pending() { return false; }
extern "C" int32_t fd_hw_udp_read(uint8_t*, size_t, uint32_t*) { return 0; }
