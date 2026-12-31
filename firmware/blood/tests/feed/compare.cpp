#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "feed.h"
#include "flight_feed.h"

extern long referenceFailAt, referenceOps, shaFailAt, shaOps;

static Canvas original;
static Feed stock(original);
static wall_Canvas canvas;
static wall_Feed reader;
static wall_Login login;
static uint8_t raw[11 + 16384], packed[11 + 64 * 6], wire[4096];
static unsigned cases, fragments;

static void require(bool ok, int line) {
  if (ok) return;
  printf("Feed mismatch at line %d, case %u, fragment %u\n", line, cases, fragments);
  abort();
}

#define CHECK(test) require((test), __LINE__)

static void reset(bool signedIn = false, long failAt = -1) {
  stock.restart();
  CHECK(fd_test_restart(&reader));
  original.changed = canvas.changed = 0;
  memset(original.px, 0x55, sizeof original.px);
  memset(canvas.px, 0x55, sizeof canvas.px);
  if (signedIn) {
    stock.expect(login.proof, login.secret);
    stock.ask(0x01020304u, 12);
    CHECK(fd_test_expect(&reader, login.proof, 32, login.secret, 32));
    CHECK(fd_test_ask(&reader, 0x01020304u, 12));
  }
  referenceOps = shaOps = 0;
  referenceFailAt = shaFailAt = failAt;
}

static void compareState() {
  CHECK(referenceOps == shaOps);
  CHECK(reader.words == stock.words && reader.pictures == stock.pictures && reader.cards == stock.cards);
  CHECK(reader.torn == stock.torn && reader.fading == stock.fading && canvas.changed == original.changed);
  CHECK(reader.proven == stock.proven && fd_test_painting(&reader) == stock.painting());
  CHECK(reader.light == stock.light && reader.got_light == stock.gotLight);
  CHECK(reader.epoch == stock.epoch && reader.zone == uint32_t(stock.zone) && reader.got_time == stock.gotTime);
  CHECK(reader.style == stock.style && reader.styled == stock.styled && reader.got_style == stock.gotStyle);
  CHECK(reader.got_key == stock.gotKey && reader.forget == stock.forget);
  CHECK(reader.got_offer == stock.gotOffer && !strcmp((const char*)reader.offer, stock.offer));
  CHECK(reader.local == stock.local && reader.got_card == stock.gotCard && reader.card.until == stock.card.until);
  CHECK(reader.worn.id == stock.worn.id && reader.worn.bare == stock.worn.bare && reader.worn.drawn == stock.worn.drawn);
  CHECK(reader.next.id == stock.next.id && reader.next.bare == stock.next.bare);
  CHECK(reader.got_film == stock.gotFilm && reader.film_size == stock.filmSize);
  CHECK(reader.got_piece == stock.gotPiece && reader.piece_size == stock.pieceSize);
  if (reader.got_piece) CHECK(!memcmp(reader.piece, stock.piece, reader.piece_size + 8));
  if (reader.got_key && !reader.forget) CHECK(!memcmp(reader.key, stock.key, 32));
  if (reader.got_film) CHECK(!memcmp(reader.film_hash, stock.filmHash, 32));
}

static bool run(const uint8_t* data, size_t n, size_t step) {
  cases++;
  bool valid = true;
  while (n) {
    size_t part = step < n ? step : n;
    int expected = stock.take(data, part);
    int used = (int32_t)fd_test_take(&reader, &canvas, data, part);
    fragments++;
    CHECK(used == expected && used != 0 && used <= (int)part);
    compareState();
    if (used < 0) { valid = false; break; }
    data += used;
    n -= used;
  }
  CHECK(!memcmp(canvas.px, original.px, sizeof canvas.px));
  return valid;
}

static void header(uint8_t* p, char kind, size_t n, uint64_t mask) {
  p[0] = kind;
  p[1] = n - 3;
  p[2] = (n - 3) >> 8;
  memcpy(p + 3, &mask, 8);
}

static void pictures() {
  header(raw, 'F', sizeof raw, ~0ull);
  for (size_t i = 11; i < sizeof raw; i++) raw[i] = i * 73 + (i >> 8);
  header(packed, 'R', sizeof packed, ~0ull);
  for (size_t i = 11; i < sizeof packed; i += 3) {
    packed[i] = 0xbf;
    packed[i + 1] = i;
    packed[i + 2] = i >> 1;
  }
  const size_t steps[] = {1, 2, 3, 7, 11, 127, 255, 256, 257, 2048, sizeof raw};
  for (size_t step : steps) {
    reset();
    CHECK(run(raw, sizeof raw, step));
    reset();
    CHECK(run(packed, sizeof packed, step));
    original.changed = canvas.changed = 0;
    uint8_t sparse[] = {'R', 19, 0, 1,0,0,0,0,0,0,128, 0xbf,1,2,0x3f, 0x40,3,4,0x3e,0xbf,5,6};
    CHECK(run(sparse, sizeof sparse, step));
    CHECK(canvas.changed == (1ull << 63 | 1));
    uint8_t partial[11 + 512] = {};
    header(partial, 'F', sizeof partial, 1ull << 32 | 1ull << 7);
    CHECK(run(partial, sizeof partial, step));
  }
  for (unsigned op = 0; op < 256; op++) {
    reset();
    CHECK(run(packed, sizeof packed, 97));
    original.changed = canvas.changed = 0;
    uint8_t row[11 + 1 + 128 + 2] = {};
    size_t dots = (op & 63) + 1;
    size_t n = 11;
    row[n++] = op;
    size_t bytes = op < 64 ? 0 : op < 128 ? 2 * dots : 2;
    for (size_t i = 0; i < bytes; i++) row[n++] = 0x31 + i;
    row[n++] = 63;
    if (dots < 64) row[n++] = 63 - dots;
    header(row, 'R', n, 1ull << (op & 63));
    CHECK(run(row, n, 1 + op % 9) == (op < 192));
  }
  for (unsigned cut = 0; cut <= sizeof packed; cut++) {
    reset();
    uint32_t before = reader.pictures;
    CHECK(run(packed, cut, 13));
    CHECK(reader.pictures == before + (cut == sizeof packed));
  }
  for (unsigned i = 0; i < sizeof packed; i++) {
    reset();
    packed[i] ^= 0x81;
    run(packed, sizeof packed, 1 + i % 23);
    packed[i] ^= 0x81;
  }
}

static void credentials() {
  for (unsigned i = 0; i < 32; i++) login.key[i] = i * 53;
  const char id[] = "abcdef", nonce[] = "0123456789abcdef0123456789abcdef", mine[] = "fedcba9876543210";
  memcpy(login.id, id, sizeof id);
  memcpy(login.nonce, nonce, sizeof nonce);
  memcpy(login.mine, mine, sizeof mine);
  uint8_t proof[32], secret[32];
  CHECK(sessionKeys(login.key, id, nonce, mine, proof, secret));
  CHECK(fd_test_login(&login) && !memcmp(login.proof, proof, 32) && !memcmp(login.secret, secret, 32));
  login.id[0] = 'A';
  CHECK(!fd_test_login(&login));
  login.id[0] = 'a';
  char path[SIGNED_MOST];
  uint8_t actual[sizeof path];
  for (size_t n = 0; n < sizeof path; n++) {
    memset(path, 'a', n);
    path[n] = 0;
    memcpy(actual, path, n + 1);
    CHECK(signTarget(login.key, path, sizeof path) == bool(fd_test_sign(login.key, 32, actual, sizeof actual)));
    CHECK(!strcmp((const char*)actual, path));
  }
}

static size_t size;
static uint32_t sequence;

static void word(char kind, const uint8_t* body, size_t n) {
  CHECK(size + 3 + n + 19 <= sizeof wire);
  uint8_t* p = wire + size;
  p[0] = kind;
  p[1] = n;
  p[2] = n >> 8;
  if (n) memcpy(p + 3, body, n);
  size += 3 + n;
  if (kind == 'A') return;
  uint8_t sum[32];
  CHECK(macStart(login.secret, sequence++) && macAdd(p, 3 + n) && macEnd(login.secret, sum));
  wire[size++] = 'M';
  wire[size++] = 16;
  wire[size++] = 0;
  memcpy(wire + size, sum, 16);
  size += 16;
}

static void signedStream() {
  const uint8_t time[] = {1,2,3,4,0xf0,0xfe,0xff,0xff}, fade[] = {7}, light[] = {145};
  const uint8_t dress[] = {1,2,3,4,1}, piece[] = {1,2,3,4,12,0,0,0,5,6,7,8};
  const uint8_t film[36] = {1,2,3,4};
  const uint8_t card[17] = {1,1,19,20};
  word('A', login.proof, 32);
  word('R', packed + 3, sizeof packed - 3);
  size_t boundary = size;
  word('T', time, sizeof time);
  word('L', light, 1);
  word('C', fade, 1);
  word('K', login.key, 32);
  word('V', fade, 1);
  word('D', dress, sizeof dress);
  word('N', film, sizeof film);
  word('G', piece, sizeof piece);
  word('Z', nullptr, 0);
  word('R', packed + 3, sizeof packed - 3);
  word('P', card, sizeof card);
  uint8_t command[36] = {};
  memcpy(command + 32, "Uabc", 4);
  CHECK(hmac(login.secret, command + 32, 4, command));
  word('S', command, 36);
  command[32] = 'K';
  CHECK(hmac(login.secret, command + 32, 1, command));
  word('S', command, 33);
  const size_t steps[] = {1, 2, 7, 16, 127, 2048};
  for (size_t step : steps) {
    reset(true);
    CHECK(run(wire, size, step));
    CHECK(reader.proven && reader.got_piece && reader.got_offer && reader.got_key && reader.forget);
  }
  for (size_t i = 0; i <= 19; i++) {
    reset(true);
    uint32_t before = reader.pictures;
    CHECK(run(wire, boundary - i, 5));
    CHECK(reader.pictures == before + (i == 0));
  }
  for (size_t i = 0; i < boundary; i++) {
    if (i >= 35 && i < boundary - 19) continue;
    reset(true);
    uint32_t before = reader.pictures;
    wire[i] ^= 1;
    CHECK(!run(wire, size, 1 + i % 11));
    CHECK(reader.pictures == before);
    wire[i] ^= 1;
  }
  reset(true);
  CHECK(run(wire, boundary, 97));
  long ops = shaOps;
  for (long i = 0; i < ops; i++) {
    reset(true, i);
    uint32_t before = reader.pictures;
    CHECK(!run(wire, boundary, 97));
    CHECK(reader.pictures == before);
  }
  referenceFailAt = -1;
  command[0] ^= 1;
  word('S', command, 33);
  reset(true);
  CHECK(!run(wire, size, 4));
}

extern "C" void fd_compare_feed() {
  reader.light = 70;
  credentials();
  pictures();
  signedStream();
  printf("Feed OK %u streams, %u fragments\n", cases, fragments);
}

#ifndef ESP_PLATFORM
int main() { fd_compare_feed(); }
#endif
