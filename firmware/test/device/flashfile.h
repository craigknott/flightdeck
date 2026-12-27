#pragma once
#include <stdint.h>
#include <string>
#include <vector>

namespace flash {

constexpr int SLOTS = 2;
constexpr uint32_t BLANK = 0xFFFFFFFFu, SLOT_BYTES = 0x330000;
constexpr uint32_t IMG_NEW = 0, IMG_PENDING = 1, IMG_VALID = 2, IMG_INVALID = 3, IMG_ABORTED = 4;

struct Record { uint32_t sequence, state, crc; };

void open(const std::string& path);
bool has(const std::string& name);
std::string get(const std::string& name, const std::string& fallback = "");
void set(const std::string& name, const std::string& value);
void drop(const std::string& name);
void refuse(const std::string& key);
bool refuses(const std::string& key);
std::vector<std::string> names(const std::string& start);

Record record(int sector);
void write(int sector, const Record& record);
bool good(const Record& record);
bool live(const Record& record);
int active();
int slotOf(const Record& record);
int running();
void bytes(int sector, uint8_t out[32]);
void point(int slot);
int startUp(bool power);

}
