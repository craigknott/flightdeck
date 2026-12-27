#include "shelf.h"
#include <esp_partition.h>
#include <stdio.h>
#include <string.h>
#include "sign.h"

struct Label {
  uint8_t mark[4], size[4], hash[FILM_HASH_BYTES];
};

struct Shelf {
  Film film;
  uint32_t id;
};

static const uint8_t MARK[4] = {'F', 'D', 'F', '1'};
static const esp_partition_t* partition = nullptr;
static const uint8_t* flash = nullptr;
static Shelf shelves[SHELVES];
static char list[SHELVES * 9];
static int loading = -1, newest = 0;
static size_t wanted = 0, got = 0;
static uint8_t expected[FILM_HASH_BYTES];

static size_t start(int shelf) { return shelf * SHELF_BYTES; }

static void relist() {
  list[0] = 0;
  for (int i = 0; i < SHELVES; i++) {
    if (!shelves[i].film.body) continue;
    size_t n = strlen(list);
    snprintf(list + n, sizeof list - n, "%s%08x", n ? "," : "", (unsigned)shelves[i].id);
  }
}

static Shelving check(int shelf, const uint8_t* hash, size_t size, Film& film) {
  const uint8_t* body = flash + start(shelf) + SECTOR;
  uint8_t sum[FILM_HASH_BYTES];
  if (size > FILM_MOST || !sha256(body, size, sum) || memcmp(sum, hash, sizeof sum)) return DAMAGED;
  return film.read(body, size) ? SHELVED : UNREADABLE;
}

static void look(int shelf) {
  Label label;
  Shelf& each = shelves[shelf];
  each.film = Film();
  memcpy(&label, flash + start(shelf), sizeof label);
  size_t size = label.size[0] | label.size[1] << 8 | label.size[2] << 16 | (size_t)label.size[3] << 24;
  if (memcmp(label.mark, MARK, sizeof MARK) || check(shelf, label.hash, size, each.film) != SHELVED) each.film = Film();
  each.id = filmId(label.hash);
}

bool shelfStart() {
  static spi_flash_mmap_handle_t handle;
  const void* mapped = nullptr;
  partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr);
  flash = nullptr;
  loading = -1;
  if (!partition || partition->encrypted || partition->size < SHELVES * SHELF_BYTES || partition->address % SECTOR) return false;
  if (esp_partition_mmap(partition, 0, SHELVES * SHELF_BYTES, SPI_FLASH_MMAP_DATA, &mapped, &handle) != ESP_OK || !mapped) return false;
  flash = (const uint8_t*)mapped;
  for (int i = 0; i < SHELVES; i++) look(i);
  relist();
  return true;
}

void shelfStop() {
  flash = nullptr;
  loading = -1;
  for (Shelf& each : shelves) each.film = Film();
  relist();
}

const Film* shelfFind(uint32_t id) {
  for (Shelf& each : shelves) if (id && each.film.body && each.id == id) return &each.film;
  return nullptr;
}

const char* shelfList() { return list; }

bool shelfBegin(const uint8_t hash[FILM_HASH_BYTES], size_t size, uint32_t keep) {
  loading = -1;
  if (!flash || !size || size > FILM_MOST) return false;
  int shelf = newest ^ 1;
  if (shelves[shelf].film.body && !shelves[newest].film.body) shelf = newest;
  if (shelves[shelf].film.body && keep && shelves[shelf].id == keep) shelf ^= 1;
  shelves[shelf].film = Film();
  relist();
  if (esp_partition_erase_range(partition, start(shelf), SECTOR) != ESP_OK) return false;
  memcpy(expected, hash, sizeof expected);
  loading = shelf;
  wanted = size;
  got = 0;
  return true;
}

bool shelfAdd(const uint8_t* data, size_t n) {
  if (loading < 0 || n > wanted - got) { loading = -1; return false; }
  while (n) {
    size_t at = start(loading) + SECTOR + got, some = SECTOR - got % SECTOR;
    if (some > n) some = n;
    bool ok = got % SECTOR || esp_partition_erase_range(partition, at, SECTOR) == ESP_OK;
    if (!ok || esp_partition_write(partition, at, data, some) != ESP_OK) { loading = -1; return false; }
    got += some; data += some; n -= some;
  }
  return true;
}

Shelving shelfEnd() {
  int shelf = loading;
  Film film;
  Label label;
  loading = -1;
  Shelving found = shelf < 0 || got != wanted ? DAMAGED : check(shelf, expected, wanted, film);
  if (found != SHELVED) return found;
  memcpy(label.mark, MARK, sizeof MARK);
  for (int i = 0; i < 4; i++) label.size[i] = wanted >> (8 * i);
  memcpy(label.hash, expected, sizeof expected);
  if (esp_partition_write(partition, start(shelf), &label, sizeof label) != ESP_OK) return DAMAGED;
  look(shelf);
  newest = shelf;
  relist();
  return shelves[shelf].film.body ? SHELVED : DAMAGED;
}
