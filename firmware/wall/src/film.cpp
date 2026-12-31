#include "film.h"
#include <string.h>
#ifdef FD_BLOOD_PICTURE
#include <flight_blood.h>
static_assert(BLACK_DOT == 1 && LOOSE_DOT == 32 && W == 128 && H == 64, "Blood theme layout");
#endif

constexpr size_t STILL_AT = 4, TABLE_AT = STILL_AT + W * H * 2;
constexpr int FRAMES_MOST = 1000, RATE_MOST = 30;

static uint16_t u16(const uint8_t* p) { return p[0] | p[1] << 8; }
static uint32_t u32(const uint8_t* p) { return u16(p) | (uint32_t)u16(p + 2) << 16; }

uint32_t filmId(const uint8_t* hash) { return (uint32_t)hash[0] << 24 | hash[1] << 16 | hash[2] << 8 | hash[3]; }

#ifdef FD_BLOOD_PICTURE
static bool readsWell(const uint8_t* at, const uint8_t* end) {
  return fd_blood_frame(at, end - at);
}
#else
static bool rising(const uint8_t* dots, int count) {
  for (int i = 0, last = -1; i < count; last = dots[i * 3], i++)
    if (dots[i * 3] >= W || dots[i * 3] <= last) return false;
  return true;
}

static bool readsWell(const uint8_t* at, const uint8_t* end) {
  for (int last = -1; at < end;) {
    if (end - at < 4) return false;
    int y = at[0], back = at[1], front = at[2], dim = at[3], all = back + front + dim;
    size_t size = 4 + 3 * all;
    if (y >= H || y <= last || back > W || front > W || dim > W || !all || (size_t)(end - at) < size) return false;
    if (!rising(at + 4, back) || !rising(at + 4 + back * 3, front) || !rising(at + 4 + (back + front) * 3, dim)) return false;
    last = y;
    at += size;
  }
  return true;
}
#endif

bool Film::read(const uint8_t* data, size_t size) {
  body = nullptr;
  if (size < TABLE_AT || data[0] != 1) return false;
  rate = data[1];
  frames = u16(data + 2);
  if (!rate || rate > RATE_MOST || !frames || frames > FRAMES_MOST) return false;
  size_t from = TABLE_AT + 4 * ((size_t)frames + 1);
  if (size < from || u32(data + TABLE_AT) || u32(data + from - 4) != size - from) return false;
  for (int i = 0; i < frames; i++) {
    uint32_t start = u32(data + TABLE_AT + 4 * i), stop = u32(data + TABLE_AT + 4 * i + 4);
    if (start > stop || stop > size - from || !readsWell(data + from + start, data + from + stop)) return false;
  }
  body = data;
  return true;
}

void Dress::solid(int y) {
  const uint16_t* dots = under->px[y];
  rows[2][0] = rows[2][1] = 0;
#ifdef FD_BLOOD_PICTURE
  fd_blood_solid((const uint8_t*)dots, sizeof under->px[y], drawn, (uint8_t*)&rows[2], sizeof rows[2]);
#else
  for (int x = 0; x < W; x++) if (dots[x] && (drawn || !(dots[x] & LOOSE_DOT))) rows[2][x >> 6] |= 1ull << (x & 63);
#endif
}

#ifndef FD_BLOOD_PICTURE
static uint16_t shaded(uint16_t color) {
  int r = color >> 11, g = color >> 5 & 63, b = color & 31;
  r = r << 3 | r >> 2; g = g << 2 | g >> 4; b = b << 3 | b >> 2;
  return (r * 31 >> 11) << 11 | (g * 31 >> 10) << 5 | b * 31 >> 11;
}
#endif

void Dress::open(const Canvas& page) {
  const uint8_t* table = film->body + TABLE_AT;
  const uint8_t* from = table + 4 * ((size_t)film->frames + 1);
  int at = frame < film->frames ? frame : 0;
  under = &page;
  next = from + u32(table + 4 * at);
  end = from + u32(table + 4 * at + 4);
  rows[1][0] = rows[1][1] = 0;
  solid(0);
}

const uint16_t* Dress::row(int y) {
  memcpy(rows[0], rows[1], sizeof rows[0]);
  memcpy(rows[1], rows[2], sizeof rows[1]);
  if (y + 1 < H) solid(y + 1);
  else rows[2][0] = rows[2][1] = 0;
  const uint8_t* still = film->body + STILL_AT + (size_t)y * W * 2;
  for (int x = 0; x < W; x++) line[x] = bare ? 0 : u16(still + x * 2);
  const uint8_t *front = nullptr, *dim = nullptr;
  int fronts = 0, dims = 0;
  if (next < end && next[0] == y) {
    int backs = next[1];
    fronts = next[2];
    dims = bare ? next[3] : 0;
    const uint8_t* back = next + 4;
    front = back + backs * 3;
    dim = front + fronts * 3;
    next = dim + next[3] * 3;
    if (!bare) for (int i = 0; i < backs; i++) line[back[i * 3]] = u16(back + i * 3 + 1);
  }
  uint64_t low = rows[0][0] | rows[1][0] | rows[2][0], high = rows[0][1] | rows[1][1] | rows[2][1];
  uint64_t near[2] = {low | low << 1 | low >> 1 | high << 63, high | high << 1 | high >> 1 | low >> 63};
  const uint16_t* page = under->px[y];
  for (int x = 0; x < W; x++) {
#ifdef FD_BLOOD_PICTURE
    line[x] = fd_blood_compose(page[x], line[x], near[x >> 6] >> (x & 63) & 1);
#else
    if (page[x]) line[x] = page[x] == BLACK_DOT ? 0 : page[x];
    else if (near[x >> 6] >> (x & 63) & 1) line[x] = shaded(line[x]);
#endif
  }
  for (int i = 0; i < fronts + dims; i++) {
    const uint8_t* dot = i < fronts ? front + i * 3 : dim + (i - fronts) * 3;
    int x = dot[0];
    if (!page[x] && !(near[x >> 6] >> (x & 63) & 1)) line[x] = u16(dot + 1);
  }
  return line;
}

bool Pace::due(uint32_t now, uint8_t rate) {
  uint32_t gap = 1000 / rate;
  if (running && now - last < gap) return false;
  last = running && now - last < 4 * gap ? last + gap : now;
  running = true;
  return true;
}
