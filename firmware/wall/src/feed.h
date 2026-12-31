// Reads what the server sends. The stream is a row of messages: one letter, a length (2 bytes, low byte first), then that many bytes.
//   F  picture: 8 bytes saying which rows changed (bit 0 = top row), then 256 bytes (RGB565) for each of those rows
//   T  time: seconds since 1970 (4 bytes) and seconds to add for local time (4 bytes, signed)
//   L  brightness: 1 byte, 0 to 100
//   U  newest firmware: "version sha256 size"
// Letters the wall doesn't know are skipped, so the server can learn new ones first.
#pragma once
#include <stddef.h>
#include "canvas.h"
#include "card.h"
#include "film.h"
#include "sign.h"

constexpr size_t PIECE_HEAD = 8, PIECE_MOST = 2048;

#ifdef FD_BLOOD_PICTURE
struct PictureCursor {
  uint8_t row, at, run, op, low, packed, covered, last;
};
struct BloodPicture {
  uint64_t mask, changed;
  PictureCursor cursor;
};
static_assert(sizeof(BloodPicture) == 24 && sizeof(PictureCursor) == 8 && W == 128 && H == 64, "Blood picture layout");
#elif defined(FD_RUST_PICTURE)
struct PictureCursor {
  uint16_t at;
  uint8_t row, op, run, low;
  bool packed, covered;
};
static_assert(sizeof(PictureCursor) == 8 && W == 128 && H == 64, "Rust picture layout");
extern "C" bool fd_picture(PictureCursor*, uint16_t (*)[H][W], uint64_t*, const uint64_t*, const uint8_t*, size_t, bool);
#endif

struct Worn {
  uint32_t id = 0;
  bool bare = false, drawn = false;
};

struct Feed {
  Canvas& canvas;
  uint32_t pictures = 0;     // how many whole pictures came in
  uint32_t words = 0;
  uint32_t epoch = 0;
  int32_t zone = 0;
  uint8_t light = 70;
  uint8_t style = 0;
  char offer[112] = "";
  uint8_t key[KEY_BYTES];
  bool forget = false;
  bool gotTime = false, gotLight = false, gotOffer = false, gotStyle = false, gotKey = false;  // the reader sets these back
  bool proven = false, styled = false;
  Card card;
  uint32_t cards = 0;
  bool local = false, gotCard = false;
  Worn worn, next, was;
  bool torn = false;
  uint8_t fading = 0;
  uint8_t filmHash[FILM_HASH_BYTES] = {0};
  uint32_t filmSize = 0;
  bool gotFilm = false;
  uint8_t piece[PIECE_HEAD + PIECE_MOST];
  size_t pieceSize = 0;
  bool gotPiece = false;

  explicit Feed(Canvas& c) : canvas(c) {}
  void restart();
  void expect(const uint8_t proof[32], const uint8_t session[KEY_BYTES]);
  // Takes bytes as they come. Stops after a time and after a whole picture or card so that it counts for what follows; gives back how many bytes it used, or -1 when the stream makes no sense.
  int take(const uint8_t* data, size_t n);
  void cut();
  void drop() { local = interrupted = gotCard = false; }
  void refuse() { drop(); worn = was; }
  void ask(uint32_t film, uint32_t from);
  void unask() { asking = taking = gotPiece = false; }
  bool waiting() const { return local && gotCard; }
  bool painting() const { uint8_t k = awaiting ? heldKind : kind ? kind : have ? head[0] : 0; return k == 'F' || k == 'R'; }

 private:
  uint8_t head[3], small[136], kind = 0;
  uint16_t length = 0, done = 0, have = 0;
  uint64_t mask = 0;
#if defined(FD_RUST_PICTURE) || defined(FD_BLOOD_PICTURE)
  PictureCursor cursor = {};
  uint8_t fade = 0;
#else
  int row = 0, col = 0, left = 0;
  uint8_t run = 0, op = 0, half = 0, low = 0, fade = 0;
  int packed(uint8_t b);
#endif
  bool locked = false, covered = false, awaiting = false, interrupted = false;
  uint8_t wanted[32], session[KEY_BYTES];
  uint8_t due[16], tag[16], heldKind = 0;
  uint16_t heldLength = 0;
  uint32_t number = 0, askedFilm = 0, askedFrom = 0;
  bool asking = false, taking = false;
  int finish();
  int apply(uint8_t k, uint16_t size);
};
