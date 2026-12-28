#include "words.h"
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

std::string jsonText(const std::string& s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    char u[8];
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if (c < 32 || c == 127 || c == '<') { snprintf(u, sizeof u, "\\u%04x", c); out += u; }
    else out += c;
  }
  return out + "\"";
}

bool splitHost(const std::string& s, std::string& host, uint16_t& port) {
  size_t colon = s.find(':');
  host = s.substr(0, colon);
  port = 8770;
  if (host.empty() || host.size() > 64) return false;
  for (char c : host) if (!isalnum((unsigned char)c) && c != '.' && c != '-') return false;
  if (colon == std::string::npos) return true;
  std::string p = s.substr(colon + 1);
  if (p.empty() || p.size() > 5 || p.find_first_not_of("0123456789") != std::string::npos) return false;
  int n = atoi(p.c_str());
  port = n;
  return n > 0 && n < 65536;
}

static const char SAFE[] = "https://", OPEN[] = "http://";

static bool startsWith(const std::string& s, const char* start) { return !strncasecmp(s.c_str(), start, strlen(start)); }

bool isSafe(const char* address) { return startsWith(address, SAFE); }

const char* bareAddress(const char* address) { return isSafe(address) ? address + strlen(SAFE) : address; }

bool splitAddress(const std::string& s, std::string& host, uint16_t& port) {
  std::string bare = bareAddress(s.c_str());
  if (!splitHost(bare, host, port)) return false;
  if (!isSafe(s.c_str())) return true;
  if (bare.find(':') == std::string::npos) port = 443;
  size_t dot = host.rfind('.');
  return dot != std::string::npos && host.find_first_not_of("0123456789", dot + 1) != std::string::npos;
}

bool readOffer(const char* s, std::string& version, std::string& sha, uint32_t& size) {
  char v[24], h[65];
  unsigned n;
  if (sscanf(s, "%23s %64s %u", v, h, &n) != 3 || strlen(h) != 64 || strspn(h, "0123456789abcdef") != 64) return false;
  version = v; sha = h; size = n;
  return n > 100000 && n < 0x330000;   // the space for one firmware in default_8MB.csv
}

std::string formValue(const std::string& body, const std::string& name) {
  std::string out;
  size_t at = body.compare(0, name.size() + 1, name + "=") ? body.find("&" + name + "=") : 0;
  if (at == std::string::npos) return out;
  auto hex = [](char c) { return c >= '0' && c <= '9' ? c - '0' : (c | 32) >= 'a' && (c | 32) <= 'f' ? (c | 32) - 'a' + 10 : -1; };
  for (size_t i = body.find('=', at) + 1; i < body.size() && body[i] != '&'; i++) {
    int high, low;
    if (body[i] == '%' && i + 2 < body.size() && (high = hex(body[i + 1])) >= 0 && (low = hex(body[i + 2])) >= 0) { out += char(high << 4 | low); i += 2; }
    else out += body[i] == '+' ? ' ' : body[i];
  }
  return out;
}

std::string tidyHost(std::string s) {
  auto space = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
  while (s.size() && space(s.back())) s.pop_back();
  while (s.size() && space(s.front())) s.erase(0, 1);
  if (startsWith(s, OPEN)) s.erase(0, strlen(OPEN));
  if (isSafe(s.c_str())) s.replace(0, strlen(SAFE), SAFE);
  while (s.size() && s.back() == '/') s.pop_back();
  return s;
}

size_t nameReply(const uint8_t* q, size_t n, uint8_t* out, const uint8_t ip[4]) {
  if (n < 17 || n > 512 || q[2] & 0xF8 || q[4] || q[5] != 1) return 0;       // a plain question, and only one
  size_t end = 12;
  while (end < n && q[end]) { if (q[end] > 63) return 0; end += q[end] + 1; }
  end += 5;                                                                    // the zero, the type and the class
  if (end > n) return 0;
  // Phones also ask for newer kinds of addresses, at the same time. "There is none" lets them go on at once.
  bool ours = !q[end - 4] && q[end - 3] == 1;
  memcpy(out, q, end);
  out[2] = 0x84 | (q[2] & 1); out[3] = 0x80;
  out[6] = 0; out[7] = ours;
  memset(out + 8, 0, 4);
  if (!ours) return end;
  const uint8_t a[] = {0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, ip[0], ip[1], ip[2], ip[3]};   // good for 5 seconds: the phone soon wants the real one again
  memcpy(out + end, a, sizeof a);
  return end + sizeof a;
}

void clockText(int64_t t, bool hours24, char* out, size_t room) {
  if (t < 0) t = 0;
  int hour = t / 3600 % 24, minute = t / 60 % 60;
  if (hours24) snprintf(out, room, "%02d:%02d", hour, minute);
  else snprintf(out, room, "%d:%02d", hour % 12 ? hour % 12 : 12, minute);
}

void dateText(int64_t t, bool dayFirst, char* out, size_t room) {
  static const char* const DAYS[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
  static const char* const MONTHS[] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
  if (t < 0) t = 0;
  int64_t days = t / 86400, z = days + 719468, era = z / 146097;
  int doe = z - era * 146097, yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  int doy = doe - (365 * yoe + yoe / 4 - yoe / 100), mp = (5 * doy + 2) / 153;
  int day = doy - (153 * mp + 2) / 5 + 1, month = mp < 10 ? mp + 3 : mp - 9;
  const char* name = DAYS[(days + 4) % 7];
  if (dayFirst) snprintf(out, room, "%s %d %s", name, day, MONTHS[month - 1]);
  else snprintf(out, room, "%s %s %d", name, MONTHS[month - 1], day);
}

const char* wifiTrouble(int reason) {
  switch (reason) {
    case 2: case 14: case 15: case 202: case 204: return "Check the password";
    case 201: return "Network not found";
    case 200: return "Signal lost";
    default: return "Joining again";
  }
}

bool sameNetwork(const uint8_t a[4], const uint8_t b[4], const uint8_t mask[4]) {
  if (!(mask[0] | mask[1] | mask[2] | mask[3])) return false;
  for (int i = 0; i < 4; i++) if ((a[i] ^ b[i]) & mask[i]) return false;
  return true;
}

constexpr size_t REPLY_LINES = 48, REPLY_BYTES = 2048;

void Reply::end() {
  static const char NAME[] = "content-length:";
  if (at && line[at - 1] == '\r' && !cut) at--;
  line[at] = 0;
  if (!lines) {
    bool right = at >= 12 && !strncmp(line, "HTTP/1.", 7) && isdigit((unsigned char)line[7]) && line[8] == ' ' && isdigit((unsigned char)line[9]) && isdigit((unsigned char)line[10]) && isdigit((unsigned char)line[11]) && (at == 12 || line[12] == ' ');
    if (right) code = (line[9] - '0') * 100 + (line[10] - '0') * 10 + (line[11] - '0'); else bad = true;
  } else if (!at && !cut) {
    done = true;
  } else if (lines >= REPLY_LINES) {
    bad = true;
  } else if (at >= sizeof NAME - 1 && !strncasecmp(line, NAME, sizeof NAME - 1)) {
    const char* p = line + sizeof NAME - 1;
    while (*p == ' ' || *p == '\t') p++;
    long n = 0;
    size_t digits = 0;
    while (isdigit((unsigned char)*p) && digits < 9) { n = n * 10 + (*p++ - '0'); digits++; }
    while (*p == ' ' || *p == '\t') p++;
    if (cut || !digits || *p || (length >= 0 && length != n)) bad = true; else length = n;
  }
  lines++;
  at = 0;
  cut = false;
}

bool Reply::take(char c) {
  if (done || bad) return false;
  if (++total > REPLY_BYTES) { bad = true; return false; }
  if (c == '\n') end();
  else if (at < sizeof line - 1) line[at++] = c;
  else cut = true;
  return !done && !bad;
}
