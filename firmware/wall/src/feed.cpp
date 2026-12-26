#include "feed.h"
#include <string.h>

static uint32_t u32(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

void Feed::restart() {
  have = 0; kind = 0; length = done = 0;
  mask = 0; row = col = left = 0; run = op = half = low = 0;
  locked = proven = covered = false;
}

void Feed::expect(const uint8_t proof[32], const uint8_t key_[KEY_BYTES]) {
  memcpy(wanted, proof, 32);
  memcpy(session, key_, KEY_BYTES);
  locked = true; proven = false;
}

int Feed::take(const uint8_t* data, size_t n) {
  size_t i = 0;
  while (i < n) {
    if (!kind) {
      head[have++] = data[i++];
      if (have < 3) continue;
      kind = head[0]; length = head[1] | head[2] << 8; done = have = 0;
      if (locked && !proven && kind != 'A') return -1;
      if (kind == 'F' && (length < 8 || (length - 8) % 256)) return -1;
      if (kind == 'R' && length < 8) return -1;
      if (length) continue;
    }
    if (kind == 'F' && done >= 8) {
      size_t at = (done - 8) % 256, some = 256 - at;
      if (some > n - i) some = n - i;
      memcpy((uint8_t*)canvas.px[row] + at, data + i, some);
      i += some; done += some;
      if (at + some == 256) {
        canvas.changed |= 1ull << row;
        if (done < length) do row++; while (!(mask >> row & 1));
      }
    } else if (kind == 'R' && done >= 8) {
      done++;
      if (packed(data[i++]) < 0) return -1;
    } else if (done < length) {
      if (done < sizeof small) small[done] = data[i];
      i++; done++;
      if ((kind == 'F' || kind == 'R') && done == 8) {
        mask = u32(small) | (uint64_t)u32(small + 4) << 32;
        left = __builtin_popcountll(mask);
        if (kind == 'F' && left * 256 + 8 != length) return -1;
        if (kind == 'R' && (left ? length < 8 + left * 2 || (!covered && ~mask) : length != 8)) return -1;
        row = mask ? __builtin_ctzll(mask) : 0;
        col = 0; run = op = half = 0;
      }
    }
    if (done == length) {
      int ended = finish();
      if (ended < 0) return -1;
      if (ended) return i;
    }
  }
  return i;
}

int Feed::packed(uint8_t b) {
  if (!left || row < 0 || row >= H) return -1;
  if (!run) {
    op = b >> 6;
    run = (b & 63) + 1;
    if (op == 3 || col + run > W || (op == 0 && !covered)) return -1;
    half = 0;
    if (op == 0) { col += run; run = 0; }
  } else if (op == 1) {
    ((uint8_t*)canvas.px[row])[col * 2 + half] = b;
    if (half) { col++; run--; }
    half ^= 1;
  } else if (!half) {
    low = b; half = 1;
  } else {
    uint16_t dot = low | b << 8;
    while (run) { canvas.px[row][col++] = dot; run--; }
    half = 0;
  }
  if (run || col < W) return done == length ? -1 : 0;
  canvas.changed |= 1ull << row;
  col = 0;
  if (--left) {
    do row++; while (row < H && !(mask >> row & 1));
    return row < H && done < length ? 0 : -1;
  }
  return done == length ? 0 : -1;
}

int Feed::finish() {
  uint8_t k = kind;
  kind = 0;
  if (k == 'F' || k == 'R') {
    if (!~mask) covered = true;
    pictures++;
    return 1;
  }
  if (k == 'A' && locked) {
    if (length != 32 || !sameBytes(small, wanted, 32)) return -1;
    proven = true;
  }
  if (k == 'T' && length == 8) { epoch = u32(small); zone = (int32_t)u32(small + 4); gotTime = true; }
  if (k == 'L' && length == 1) { light = small[0] > 100 ? 100 : small[0]; gotLight = true; }
  if (k == 'C' && length == 1) { style = small[0]; gotStyle = true; }
  if (k == 'U' && length < sizeof offer && !locked) { memcpy(offer, small, length); offer[length] = 0; gotOffer = true; }
  if (k == 'K' && length == KEY_BYTES && !locked) { memcpy(key, small, KEY_BYTES); forget = false; gotKey = true; }
  if (k == 'S' && proven && length > 32 && length <= sizeof small) {
    uint8_t sum[32];
    size_t n = length - 33;
    if (!hmac(session, small + 32, length - 32, sum) || !sameBytes(sum, small, 32)) return -1;
    if (small[32] == 'U' && n < sizeof offer) { memcpy(offer, small + 33, n); offer[n] = 0; gotOffer = true; }
    if (small[32] == 'K' && n == 0) { forget = true; gotKey = true; }
  }
  return 0;
}
