#include "cellar.h"
#include <stdio.h>
#include <string.h>
#include <vector>
#include "bench.h"

namespace cellar {

long operations = 0, erases = 0, cutAt = 0, failAt = 0;
bool missing = false;

static std::string file;
esp_partition_t place = {nullptr, ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, 0x670000, BYTES, "spiffs", false};

static std::vector<uint8_t>& all() {
  static std::vector<uint8_t> kept(BYTES, 0xFF);
  return kept;
}

uint8_t* bytes() { return all().data(); }

const esp_partition_t* partition() { return missing ? nullptr : &place; }

void open(const std::string& path) {
  file = path;
  all().assign(BYTES, 0xFF);
  FILE* in = fopen(path.c_str(), "rb");
  if (!in) return;
  if (fread(bytes(), 1, BYTES, in) != BYTES) bench::broken("the film file is too short");
  fclose(in);
}

static void save(size_t offset, size_t size) {
  if (file.empty()) return;
  FILE* out = fopen(file.c_str(), "r+b");
  if (!out) {
    out = fopen(file.c_str(), "wb");
    offset = 0;
    size = BYTES;
  }
  if (!out || fseek(out, (long)offset, SEEK_SET) || fwrite(bytes() + offset, 1, size, out) != size || fclose(out)) bench::broken("the film file cannot be written");
}

static bool owns(const esp_partition_t* partition, size_t offset, size_t size) {
  return partition == &place && offset <= BYTES && size <= BYTES - offset;
}

}

esp_err_t esp_partition_erase_range(const esp_partition_t* partition, size_t offset, size_t size) {
  using namespace cellar;
  if (!owns(partition, offset, size) || offset % SECTOR || size % SECTOR) return ESP_ERR_INVALID_ARG;
  operations++;
  if (operations == failAt) return ESP_FAIL;
  erases += size / SECTOR;
  bool cut = operations == cutAt;
  memset(bytes() + offset, 0xFF, cut ? size / 2 : size);
  save(offset, size);
#ifdef FD_BENCH
  if (cut) return ESP_FAIL;
#else
  if (cut) throw PowerCut();
#endif
  return ESP_OK;
}

esp_err_t esp_partition_write(const esp_partition_t* partition, size_t offset, const void* src, size_t size) {
  using namespace cellar;
  if (!owns(partition, offset, size)) return ESP_ERR_INVALID_ARG;
  operations++;
  if (operations == failAt) return ESP_FAIL;
  bool cut = operations == cutAt;
  const uint8_t* from = (const uint8_t*)src;
  for (size_t i = 0; i < (cut ? size / 2 : size); i++) {
    uint8_t& cell = bytes()[offset + i];
    if (from[i] & ~cell) bench::broken("a flash write tried to set bits");
    cell &= from[i];
  }
  save(offset, size);
#ifdef FD_BENCH
  if (cut) return ESP_FAIL;
#else
  if (cut) throw PowerCut();
#endif
  return ESP_OK;
}

esp_err_t esp_partition_mmap(const esp_partition_t* partition, size_t offset, size_t size, spi_flash_mmap_memory_t, const void** out, spi_flash_mmap_handle_t* handle) {
  if (!cellar::owns(partition, offset, size) || !out || !handle) return ESP_ERR_INVALID_ARG;
  *out = cellar::bytes() + offset;
  *handle = 1;
  return ESP_OK;
}
