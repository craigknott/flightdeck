#include "discovery.h"
#include <string.h>

static const uint8_t QUESTION[MDNS_QUESTION_BYTES] = {
    'F', 'D', 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
    11,  '_', 'f', 'l', 'i', 'g', 'h', 't', 'd', 'e', 'c', 'k',
    4,   '_', 't', 'c', 'p',
    5,   'l', 'o', 'c', 'a', 'l',
    0,   0,   12,  0,   1};
static const char SERVICE[] = "._flightdeck._tcp.local";
constexpr size_t NAME_MOST = 255;
constexpr int RECORDS_MOST = 24, JUMPS_MOST = 16;

size_t mdnsQuestion(uint8_t* out, size_t room) {
  if (room < sizeof QUESTION) return 0;
  memcpy(out, QUESTION, sizeof QUESTION);
  return sizeof QUESTION;
}

static size_t readName(const uint8_t* p, size_t n, size_t at, char* out, size_t& length) {
  size_t next = 0, low = at;
  int jumps = 0;
  length = 0;
  for (;;) {
    if (at >= n) return 0;
    uint8_t size = p[at];
    if ((size & 0xC0) == 0xC0) {
      if (at + 1 >= n || ++jumps > JUMPS_MOST) return 0;
      size_t to = (size & 0x3F) << 8 | p[at + 1];
      if (to >= low) return 0;
      if (!next) next = at + 2;
      at = low = to;
      continue;
    }
    if (size & 0xC0) return 0;
    at++;
    if (!size) break;
    if (at + size > n || length + size + 1 > NAME_MOST) return 0;
    if (length) out[length++] = '.';
    for (size_t i = 0; i < size; i++) {
      char c = p[at + i];
      out[length++] = c >= 'A' && c <= 'Z' ? c + 32 : c;
    }
    at += size;
  }
  out[length] = 0;
  return next ? next : at;
}

bool mdnsAnswer(const uint8_t* p, size_t n, uint16_t& port) {
  if (n < 12 || n > 1500 || !(p[2] & 0x80) || p[2] & 0x78 || p[3] & 0x0F) return false;
  int questions = p[4] << 8 | p[5];
  int records = (p[6] << 8 | p[7]) + (p[8] << 8 | p[9]) + (p[10] << 8 | p[11]);
  if (questions > 4 || records > RECORDS_MOST) return false;
  char name[NAME_MOST + 1];
  size_t at = 12, length;
  for (int i = 0; i < questions; i++) {
    at = readName(p, n, at, name, length);
    if (!at || at + 4 > n) return false;
    at += 4;
  }
  for (int i = 0; i < records; i++) {
    at = readName(p, n, at, name, length);
    if (!at || at + 10 > n) return false;
    uint16_t type = p[at] << 8 | p[at + 1], klass = (p[at + 2] << 8 | p[at + 3]) & 0x7FFF;
    size_t size = p[at + 8] << 8 | p[at + 9];
    at += 10;
    if (at + size > n) return false;
    size_t tail = sizeof SERVICE - 1;
    if (type == 33 && klass == 1 && size >= 7 && length > tail && !memcmp(name + length - tail, SERVICE, tail)) {
      port = p[at + 4] << 8 | p[at + 5];
      return port != 0;
    }
    at += size;
  }
  return false;
}
