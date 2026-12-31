#include "feed.h"
#include <string.h>
#ifdef FD_BLOOD_PICTURE
#include <flight_blood.h>
#endif

static uint32_t u32(const uint8_t* p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

void Feed::cut() {
  have = 0; kind = 0; length = done = 0; fade = 0;
  if (interrupted) local = gotCard = true;
  interrupted = awaiting = false;
}

void Feed::restart() {
  cut();
  mask = 0;
#if defined(FD_RUST_PICTURE) || defined(FD_BLOOD_PICTURE)
  cursor = {};
#else
  row = col = left = 0; run = op = half = low = 0;
#endif
  locked = proven = covered = styled = false;
  gotTime = gotLight = gotOffer = gotStyle = gotKey = forget = gotFilm = false;
  unask();
  next = Worn();
  filmSize = 0;
  number = 0; words = 0;
}

void Feed::ask(uint32_t film, uint32_t from) {
  unask();
  askedFilm = film; askedFrom = from;
  asking = true;
}

void Feed::expect(const uint8_t proof[32], const uint8_t key_[KEY_BYTES]) {
  memcpy(wanted, proof, 32);
  memcpy(session, key_, KEY_BYTES);
  locked = true; proven = awaiting = false;
  number = 0;
}

int Feed::take(const uint8_t* data, size_t n) {
  size_t i = 0;
  while (i < n) {
    if (!kind) {
      head[have++] = data[i++];
      if (have < 3) continue;
      kind = head[0]; length = head[1] | head[2] << 8; done = have = 0;
      if (!kind || (locked && !proven && kind != 'A')) return -1;
      if (proven) {
        if (awaiting != (kind == 'M') || (awaiting && length != sizeof tag)) return -1;
        if (!awaiting && !(macStart(session, number) && macAdd(head, sizeof head))) return -1;
      }
      if (kind == 'F' && (length < 8 || (length - 8) % 256)) return -1;
      if (kind == 'R' && length < 8) return -1;
      if (kind == 'F' || kind == 'R') torn = true;
      if (kind == 'G') taking = asking;
      if ((kind == 'F' || kind == 'R') && local) { interrupted = true; local = false; }
      if (length) continue;
    }
    size_t from = i;
#if defined(FD_RUST_PICTURE) || defined(FD_BLOOD_PICTURE)
    if ((kind == 'F' || kind == 'R') && done >= 8) {
      size_t some = kind == 'F' ? 256 - (done - 8) % 256 : length - done;
      if (some > n - i) some = n - i;
#ifdef FD_BLOOD_PICTURE
      BloodPicture picture = {mask, canvas.changed, cursor};
      picture.cursor.last = done + some == length;
      uint32_t valid = fd_blood_picture(data + i, some, (uint8_t*)&canvas.px, sizeof canvas.px,
                                        (uint8_t*)&picture, sizeof picture);
      canvas.changed = picture.changed;
      if (!valid) return -1;
      cursor = picture.cursor;
#else
      if (!fd_picture(&cursor, &canvas.px, &canvas.changed, &mask, data + i, some, done + some == length)) return -1;
#endif
      i += some; done += some;
#else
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
      while (i < n && done < length) {
        done++;
        if (packed(data[i++]) < 0) return -1;
      }
#endif
    } else if (kind == 'G' && done < length) {
      size_t some = length - done, room = done < sizeof piece ? sizeof piece - done : 0;
      if (some > n - i) some = n - i;
      if (taking) memcpy(piece + (room ? done : 0), data + i, some < room ? some : room);
      i += some; done += some;
    } else if (done < length) {
      if (kind == 'M' && proven) { if (done < sizeof tag) tag[done] = data[i]; }
      else if (done < sizeof small) small[done] = data[i];
      i++; done++;
      if ((kind == 'F' || kind == 'R') && done == 8) {
        mask = u32(small) | (uint64_t)u32(small + 4) << 32;
#ifdef FD_BLOOD_PICTURE
        uint32_t first = fd_blood_begin(small, 8, length, (kind == 'R' ? 1 : 0) | (covered ? 2 : 0));
        if (!first) return -1;
        cursor = {};
        cursor.row = first - 1;
        cursor.packed = kind == 'R';
        cursor.covered = covered;
#else
#ifdef FD_RUST_PICTURE
        int left;
#endif
        left = __builtin_popcountll(mask);
        if (!covered && ~mask) return -1;
        if (kind == 'F' && left * 256 + 8 != length) return -1;
        if (kind == 'R' && (left ? length < 8 + left * 2 : length != 8)) return -1;
#ifdef FD_RUST_PICTURE
        cursor = {};
        cursor.row = mask ? __builtin_ctzll(mask) : 0;
        cursor.packed = kind == 'R';
        cursor.covered = covered;
#else
        row = mask ? __builtin_ctzll(mask) : 0;
        col = 0; run = op = half = 0;
#endif
#endif
      }
    }
    if (proven && kind != 'M' && i > from && !macAdd(data + from, i - from)) return -1;
    if (done == length) {
      int ended = finish();
      if (ended < 0) return -1;
      if (ended) return i;
    }
  }
  return i;
}

#if !defined(FD_RUST_PICTURE) && !defined(FD_BLOOD_PICTURE)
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
#endif

int Feed::finish() {
  uint8_t k = kind;
  kind = 0;
  if (!proven) return apply(k, length);
  if (k != 'M') {
    uint8_t sum[32];
    if (!macEnd(session, sum)) return -1;
    memcpy(due, sum, sizeof due);
    heldKind = k; heldLength = length;
    awaiting = true;
    number++;
    return 0;
  }
  awaiting = false;
  if (!sameBytes(tag, due, sizeof tag)) return -1;
  return apply(heldKind, heldLength);
}

int Feed::apply(uint8_t k, uint16_t size) {
  words++;
  if (k == 'F' || k == 'R') {
    if (!~mask) covered = true;
    pictures++;
    interrupted = torn = false;
    worn = next;
    fading = fade; fade = 0;
    return 1;
  }
  if (k == 'A' && locked) {
    if (proven || size != 32 || !sameBytes(small, wanted, 32)) return -1;
    proven = true;
  }
  if (k == 'T' && size == 8) { epoch = u32(small); zone = (int32_t)u32(small + 4); gotTime = true; return 1; }
  if (k == 'L' && size == 1) { light = small[0] > 100 ? 100 : small[0]; gotLight = true; }
  if (k == 'C' && size == 1) { style = small[0]; gotStyle = styled = true; }
  if (k == 'V') fade = size == 1 && !local ? small[0] : 0;
  if (k == 'P' && size <= sizeof small && readCard(small, size, card)) {
    cards++;
    local = gotCard = true;
    covered = false;
    fade = 0;
    was = worn;
    worn = next; worn.drawn = true;
    return 1;
  }
  if (k == 'D' && proven && size == 5) { next.id = filmId(small); next.bare = small[4] & 1; }
  if (k == 'N' && proven && size == FILM_HASH_BYTES + 4) {
    uint32_t bytes = u32(small + FILM_HASH_BYTES);
    if (bytes != filmSize || memcmp(filmHash, small, sizeof filmHash)) gotFilm = true;
    memcpy(filmHash, small, sizeof filmHash);
    filmSize = bytes;
  }
  if (k == 'G' && proven && taking && size >= PIECE_HEAD && size <= sizeof piece && filmId(piece) == askedFilm && u32(piece + FILM_ID_BYTES) == askedFrom) {
    unask();
    pieceSize = size - PIECE_HEAD;
    gotPiece = pieceSize > 0;
    if (!gotPiece && askedFilm == filmId(filmHash)) filmSize = 0;
  }
  if (k == 'U' && size < sizeof offer && !locked) { memcpy(offer, small, size); offer[size] = 0; gotOffer = true; }
  if (k == 'K' && size == KEY_BYTES && !locked) { memcpy(key, small, KEY_BYTES); forget = false; gotKey = true; }
  if (k == 'S' && proven && size > 32 && size <= sizeof small) {
    uint8_t sum[32];
    size_t n = size - 33;
    if (!hmac(session, small + 32, size - 32, sum) || !sameBytes(sum, small, 32)) return -1;
    if (small[32] == 'U' && n < sizeof offer) { memcpy(offer, small + 33, n); offer[n] = 0; gotOffer = true; }
    if (small[32] == 'K' && n == 0) { forget = true; gotKey = true; }
  }
  return 0;
}
