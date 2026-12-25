#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "../wall/src/feed.h"
#include "../wall/src/words.h"

static Canvas canvas;

int main(int count, char** words) {
  if (count != 3) return 2;
  FILE* out = std::fopen(words[1], "wb");
  if (!out) return 2;
  std::srand(std::atoi(words[2]));
  Feed feed(canvas);
  canvas.clear();
  unsigned char size[4];
  int sessions = 0, broken = 0;
  while (std::fread(size, 1, sizeof size, stdin) == sizeof size) {
    size_t length = size[0] | size[1] << 8 | size[2] << 16 | static_cast<size_t>(size[3]) << 24;
    std::vector<unsigned char> stream(length);
    if (std::fread(stream.data(), 1, length, stdin) != length) return 2;
    feed.restart();
    sessions++;
    for (size_t begin = 0; begin < length;) {
      size_t piece = 1 + std::rand() % (std::rand() % 2 ? 2048 : 7);
      if (piece > length - begin) piece = length - begin;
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
      }
    }
  }
  std::fclose(out);
  std::string version, sha;
  uint32_t bytes = 0;
  bool offer = readOffer(feed.offer, version, sha, bytes);
  std::printf(
      "{\"sessions\":%d,\"broken\":%d,\"pictures\":%u,\"epoch\":%u,\"zone\":%d,\"light\":%d,"
      "\"offer\":%s,\"version\":\"%s\",\"sha\":\"%s\",\"size\":%u}\n",
      sessions, broken, feed.pictures, feed.epoch, static_cast<int>(feed.zone), feed.light,
      offer ? "true" : "false", version.c_str(), sha.c_str(), bytes);
}
