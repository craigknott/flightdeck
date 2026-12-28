#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "feed.h"
#include "words.h"

static Canvas canvas;
extern long shaFailAt;
extern long shaOps;

#ifndef LEGACY
static bool fromHex(const char* text, unsigned char* out, size_t n) {
  if (std::strlen(text) != n * 2) return false;
  for (size_t i = 0; i < n; i++) {
    unsigned value = 0;
    if (std::sscanf(text + i * 2, "%2x", &value) != 1) return false;
    out[i] = static_cast<unsigned char>(value);
  }
  return true;
}
#endif

#ifndef LEGACY
struct Ask { size_t at; bool open; uint32_t film, from; };
static std::vector<Ask> asks;

static bool readAsks(const char* text) {
  while (*text) {
    unsigned long at = 0, from = 0;
    unsigned film = 0;
    int used = 0;
    if (std::sscanf(text, "%lu:-;%n", &at, &used) == 1 && used) asks.push_back({at, false, 0, 0});
    else if (std::sscanf(text, "%lu:%8x:%lu;%n", &at, &film, &from, &used) == 3 && used) asks.push_back({at, true, film, static_cast<uint32_t>(from)});
    else return false;
    text += used;
  }
  return true;
}
#endif

static void runOnce(const std::vector<std::vector<unsigned char>>& streams, FILE* out, int seed, bool keyed,
                    const unsigned char proof[32], const unsigned char session[32], long failAt) {
  std::srand(seed);
  Feed feed(canvas);
  canvas.clear();
#ifndef LEGACY
  int keys = 0, forgets = 0, offers = 0, proven = 0;
  std::string pieces, fades;
  size_t nextAsk = 0;
  auto takePiece = [&] {
    if (!feed.gotPiece) return;
    feed.gotPiece = false;
    char hex[2 * (PIECE_HEAD + PIECE_MOST) + 1] = "";
    toHex(feed.piece, PIECE_HEAD + feed.pieceSize, hex);
    pieces += (pieces.empty() ? "\"" : ",\"") + std::string(hex) + "\"";
  };
  shaOps = 0;
  shaFailAt = failAt;
#else
  (void)keyed;
  (void)proof;
  (void)session;
  (void)failAt;
#endif
  int sessions = 0, broken = 0;
  std::string each;
  for (const auto& stream : streams) {
    size_t length = stream.size();
    feed.restart();
#ifndef LEGACY
    if (keyed) feed.expect(proof, session);
#endif
    sessions++;
    uint32_t start = feed.pictures;
    for (size_t begin = 0; begin < length;) {
      size_t piece = 1 + std::rand() % (std::rand() % 2 ? 2048 : 7);
      if (piece > length - begin) piece = length - begin;
#ifndef LEGACY
      for (; nextAsk < asks.size() && asks[nextAsk].at <= begin; nextAsk++) {
        takePiece();
        if (asks[nextAsk].open) feed.ask(asks[nextAsk].film, asks[nextAsk].from);
        else feed.unask();
      }
      if (nextAsk < asks.size() && piece > asks[nextAsk].at - begin) piece = asks[nextAsk].at - begin;
#endif
      std::vector<unsigned char> exact(stream.begin() + begin, stream.begin() + begin + piece);
      begin += piece;
      for (size_t at = 0; at < piece;) {
        uint32_t before = feed.pictures;
        int used = feed.take(exact.data() + at, piece - at);
        if (used <= 0) {
          broken++;
          begin = length;
          break;
        }
        at += used;
        if (feed.pictures != before) std::fwrite(canvas.px, 1, sizeof canvas.px, out);
#ifndef LEGACY
        if (feed.pictures != before) {
          fades += (fades.empty() ? "" : ",") + std::to_string(feed.fading);
          feed.fading = 0;
        }
        if (feed.gotKey) {
          feed.gotKey = false;
          if (feed.forget) forgets++; else keys++;
        }
        if (feed.gotOffer) { feed.gotOffer = false; offers++; }
#endif
      }
    }
#ifndef LEGACY
    takePiece();
    if (feed.proven) proven++;
#endif
    each += (each.empty() ? "" : ",") + std::to_string(feed.pictures - start);
  }
  std::string version, sha;
  uint32_t bytes = 0;
  bool offer = readOffer(feed.offer, version, sha, bytes);
  std::printf(
      "{\"sessions\":%d,\"broken\":%d,\"pictures\":%u,\"epoch\":%u,\"zone\":%d,\"light\":%d,"
      "\"offer\":%s,\"version\":\"%s\",\"sha\":\"%s\",\"size\":%u",
      sessions, broken, feed.pictures, feed.epoch, static_cast<int>(feed.zone), feed.light,
      offer ? "true" : "false", version.c_str(), sha.c_str(), bytes);
#ifndef LEGACY
  char key[65] = "";
  if (keys) toHex(feed.key, 32, key);
  std::printf(",\"style\":%d,\"keys\":%d,\"forgets\":%d,\"offers\":%d,\"proven\":%d,\"key\":\"%s\"", feed.style, keys, forgets, offers, proven,
              key);
  std::printf(",\"shaOps\":%ld,\"wants\":%u,\"pieces\":[%s],\"fades\":[%s]", shaOps, feed.filmSize, pieces.c_str(), fades.c_str());
#endif
  std::printf(",\"each\":[%s]}\n", each.c_str());
}

int main(int count, char** words) {
  if (count != 3 && count != 5) return 2;
  FILE* out = std::fopen(words[1], "wb");
  if (!out) return 2;
  int seed = std::atoi(words[2]);
  unsigned char proof[32] = {0}, session[32] = {0};
  bool keyed = count == 5;
#ifndef LEGACY
  if (keyed && (!fromHex(words[3], proof, 32) || !fromHex(words[4], session, 32))) return 2;
  if (std::getenv("ASKS") && !readAsks(std::getenv("ASKS"))) return 2;
#endif
  std::vector<std::vector<unsigned char>> streams;
  unsigned char size[4];
  while (std::fread(size, 1, sizeof size, stdin) == sizeof size) {
    size_t length = size[0] | size[1] << 8 | size[2] << 16 | static_cast<size_t>(size[3]) << 24;
    std::vector<unsigned char> stream(length);
    if (length && std::fread(stream.data(), 1, length, stdin) != length) return 2;
    streams.push_back(stream);
  }
#ifndef LEGACY
  const char* range = std::getenv("SHA_FAIL_RANGE");
  if (range) {
    long start = 0, end = -1;
    char extra = 0;
    if (std::sscanf(range, "%ld:%ld%c", &start, &end, &extra) != 2 || start < 0 || end < start) return 2;
    for (long fail = start;; fail++) {
      runOnce(streams, out, seed, keyed, proof, session, fail);
      if (fail == end) break;
    }
    std::fclose(out);
    return 0;
  }
  long failAt = std::getenv("SHA_FAIL_AT") ? std::atol(std::getenv("SHA_FAIL_AT")) : -1;
#else
  long failAt = -1;
#endif
  runOnce(streams, out, seed, keyed, proof, session, failAt);
  std::fclose(out);
}
