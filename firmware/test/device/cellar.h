#pragma once
#include <esp_partition.h>
#include <stdint.h>
#include <string>

namespace cellar {

constexpr uint32_t BYTES = 0x180000, SECTOR = 0x1000;

struct PowerCut {};

extern long operations, erases, cutAt, failAt;
extern bool missing;
extern esp_partition_t place;

void open(const std::string& path);
const esp_partition_t* partition();
uint8_t* bytes();

}
