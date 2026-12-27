#pragma once
#include "film.h"

constexpr int SHELVES = 2;
constexpr size_t SECTOR = 4096, SHELF_BYTES = 768 * 1024, FILM_MOST = SHELF_BYTES - SECTOR;

enum Shelving : uint8_t { SHELVED, DAMAGED, UNREADABLE };

bool shelfStart();
void shelfStop();
const Film* shelfFind(uint32_t id);
const char* shelfList();
bool shelfBegin(const uint8_t hash[FILM_HASH_BYTES], size_t size, uint32_t keep);
bool shelfAdd(const uint8_t* data, size_t n);
Shelving shelfEnd();
