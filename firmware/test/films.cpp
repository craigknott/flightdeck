#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "cellar.h"
#include "shelf.h"
#include "sign.h"

typedef std::vector<uint8_t> Bytes;

namespace bench {
[[noreturn]] void broken(const std::string& why) {
  std::fprintf(stderr, "%s\n", why.c_str());
  std::exit(3);
}
}

const esp_partition_t* esp_partition_find_first(esp_partition_type_t type, esp_partition_subtype_t subtype, const char*) {
  return type == ESP_PARTITION_TYPE_DATA && subtype == ESP_PARTITION_SUBTYPE_DATA_SPIFFS ? cellar::partition() : nullptr;
}

static bool take(void* to, size_t size) { return std::fread(to, 1, size, stdin) == size; }

static Bytes load(const char* path) {
  Bytes bytes;
  FILE* in = std::fopen(path, "rb");
  if (!in) bench::broken("no film file");
  for (int c = std::fgetc(in); c != EOF; c = std::fgetc(in)) bytes.push_back(static_cast<uint8_t>(c));
  std::fclose(in);
  return bytes;
}

static void draw(const Film& film, const Canvas& page, int frame, bool bare, uint16_t out[H][W]) {
  Dress dress;
  dress.film = &film;
  dress.frame = static_cast<uint16_t>(frame);
  dress.bare = bare;
  dress.open(page);
  for (int y = 0; y < H; y++) std::memcpy(out[y], dress.row(y), sizeof out[y]);
}

static int drawAll(const char* path) {
  Bytes body = load(path);
  Film film;
  if (!film.read(body.data(), body.size())) return 4;
  uint8_t head[3];
  static Canvas page;
  static uint16_t out[H][W];
  while (take(head, sizeof head)) {
    if (!take(page.px, sizeof page.px)) return 2;
    draw(film, page, head[0] | head[1] << 8, head[2], out);
    std::fwrite(out, 1, sizeof out, stdout);
  }
  return 0;
}

static int readAll() {
  static Canvas page;
  static uint16_t out[H][W];
  for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) page.px[y][x] = (x * 7 + y * 3) % 11 ? 0 : 0xFFFF;
  uint8_t head[4];
  while (take(head, sizeof head)) {
    Bytes body(head[0] | head[1] << 8 | head[2] << 16);
    if (body.size() && !take(body.data(), body.size())) return 2;
    Film film;
    bool good = film.read(body.data(), body.size());
    for (int i = 0; good && i <= film.frames; i++) draw(film, page, i, i & 1, out);
    std::printf("%d\n", good);
  }
  return 0;
}

static uint32_t idOf(const Bytes& film) {
  uint8_t sum[32];
  sha256(film.data(), film.size(), sum);
  return filmId(sum);
}

static bool store(const Bytes& film, uint32_t keep, size_t step = 1000) {
  uint8_t sum[32];
  sha256(film.data(), film.size(), sum);
  if (!shelfBegin(sum, film.size(), keep)) return false;
  for (size_t at = 0; at < film.size(); at += step)
    if (!shelfAdd(film.data() + at, std::min(step, film.size() - at))) return false;
  return shelfEnd();
}

static bool shows(const Bytes& film) {
  const Film* found = shelfFind(idOf(film));
  return found && !std::memcmp(found->body, film.data(), film.size());
}

static void expect(bool right, const char* what, long at) {
  if (right) return;
  std::printf("wrong at operation %ld: %s\n", at, what);
  std::exit(5);
}

static int breakAll(char** paths, bool power) {
  Bytes first = load(paths[0]), second = load(paths[1]), third = load(paths[2]);
  if (!shelfStart() || !store(first, 0) || !store(second, idOf(first))) return 4;
  Bytes before(cellar::bytes(), cellar::bytes() + cellar::BYTES);
  for (int worn = 0; worn < 2; worn++) {
    const Bytes &kept = worn ? second : first, &other = worn ? first : second;
    long at = 1;
    for (;; at++) {
      std::memcpy(cellar::bytes(), before.data(), before.size());
      if (!shelfStart()) return 4;
      expect(shows(first) && shows(second), "both films are there before", at);
      cellar::operations = 0;
      (power ? cellar::cutAt : cellar::failAt) = at;
      bool cut = false, done = false;
      try { done = store(third, idOf(kept)); } catch (cellar::PowerCut&) { cut = true; }
      cellar::cutAt = cellar::failAt = 0;
      if (!power) expect(done == shows(third) && shows(kept), "what the wall says it holds", at);
      if (!shelfStart()) return 4;
      expect(shows(kept), "the film in use is still there", at);
      expect(!shows(third) || !shows(other), "one of the others made room", at);
      if (done && !cut) break;
      expect(store(third, idOf(kept)) && shows(third) && shows(kept), "the next load works", at);
    }
    std::printf("%ld\n", at - 1);
  }
  return 0;
}

int main(int count, char** words) {
  std::string job = count > 1 ? words[1] : "";
  if (job == "draw" && count == 3) return drawAll(words[2]);
  if (job == "read") return readAll();
  if (job == "cuts" && count == 5) return breakAll(words + 2, true);
  if (job == "faults" && count == 5) return breakAll(words + 2, false);
  return 2;
}
