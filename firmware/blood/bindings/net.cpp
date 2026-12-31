#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>
#include <new>
#include "roots.h"

namespace {
struct Secure : WiFiClientSecure {
  void hurry(uint32_t ms) { sslclient->socket_timeout = ms; }
};

WiFiClient plain[3];
Secure* secure = nullptr;
uint32_t owner = 0;
WiFiUDP udp;

WiFiClient& wire(uint32_t socket) {
  if (secure && owner == socket) return *secure;
  return plain[socket];
}

const char* nameOf(const uint8_t* host, size_t size) {
  return size && !host[size - 1] ? reinterpret_cast<const char*>(host) : nullptr;
}
}

extern "C" void fd_hw_close(uint32_t socket) {
  wire(socket).stop();
  if (secure && owner == socket) {
    delete secure;
    secure = nullptr;
  }
}

extern "C" bool fd_hw_connected(uint32_t socket) { return wire(socket).connected(); }

extern "C" uint32_t fd_hw_available(uint32_t socket) {
  int n = wire(socket).available();
  return n > 0 ? n : 0;
}

extern "C" int32_t fd_hw_read(uint32_t socket, uint8_t* out, size_t size) {
  return wire(socket).read(out, size);
}

extern "C" int32_t fd_hw_read_byte(uint32_t socket) { return wire(socket).read(); }

extern "C" bool fd_hw_send(uint32_t socket, const uint8_t* data, size_t size, uint32_t ms) {
  if (secure && owner == socket) secure->hurry(ms);
  return wire(socket).write(data, size) == size;
}

extern "C" bool fd_hw_tcp_connect(uint32_t socket, const uint8_t* host, size_t size, uint32_t port, uint32_t ms) {
  const char* name = nameOf(host, size);
  if (!name || !plain[socket].connect(name, port, ms)) return false;
  plain[socket].setNoDelay(true);
  return true;
}

extern "C" bool fd_hw_host_by_name(const uint8_t* host, size_t size, uint32_t* ip) {
  IPAddress address;
  const char* name = nameOf(host, size);
  if (!name || !WiFi.hostByName(name, address)) return false;
  *ip = address;
  return true;
}

extern "C" bool fd_hw_tls_begin(uint32_t socket, uint32_t knock, uint32_t shake) {
  if (secure) return false;
  secure = new (std::nothrow) Secure();
  if (!secure) return false;
  owner = socket;
  secure->setTimeout(knock);
  secure->setHandshakeTimeout(shake);
  return true;
}

extern "C" bool fd_hw_tls_connect(uint32_t socket, uint32_t ip, const uint8_t* host, size_t size, uint32_t port) {
  const char* name = nameOf(host, size);
  return name && secure && owner == socket && secure->connect(IPAddress(ip), port, name, ROOTS, nullptr, nullptr);
}

extern "C" uint32_t fd_hw_local_ip() { return WiFi.localIP(); }

extern "C" uint32_t fd_hw_subnet_mask() { return WiFi.subnetMask(); }

extern "C" bool fd_hw_udp_begin(uint32_t port) { return udp.begin(port); }

extern "C" void fd_hw_udp_stop() { udp.stop(); }

extern "C" void fd_hw_udp_send(uint32_t ip, uint32_t port, const uint8_t* data, size_t size) {
  if (!udp.beginPacket(IPAddress(ip), port)) return;
  udp.write(data, size);
  udp.endPacket();
}

extern "C" bool fd_hw_udp_pending() { return udp.parsePacket() > 0; }

extern "C" int32_t fd_hw_udp_read(uint8_t* out, size_t size, uint32_t* ip) {
  int n = udp.read(out, size);
  *ip = udp.remoteIP();
  udp.flush();
  return n;
}
