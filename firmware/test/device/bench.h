#pragma once
#include <stdint.h>
#include <string>
#include <vector>

namespace bench {

constexpr int LEFT_OFF = 0, LEFT_RESTART = 10, LEFT_ROLLBACK = 11, LEFT_WATCHDOG = 12, LEFT_BROKEN = 13;

struct Answer { uint32_t from; std::string bytes; };
enum Cut { REACHED, REFUSED, SILENT, STUCK };

uint64_t now();
void pass(uint32_t ms);
void say(const std::string& line);
std::string ask(const std::string& line);
void leave(const char* why, int code) __attribute__((noreturn));
void broken(const std::string& why) __attribute__((noreturn));
void serial(const uint8_t* data, size_t size);
void every(uint64_t ms, void (*call)(void*), void* with);
void feed();
void arm(uint32_t seconds);
void watch();
bool buttonDown();
uint32_t random();
uint64_t chipId();
const std::vector<Answer>& answers();
Cut cut(const std::string& address);

std::string hex(const uint8_t* data, size_t size);
bool unhex(const std::string& text, std::string& out);
std::string sum(const uint8_t* data, size_t size);

}

void radioTold(const std::string& table);
std::string panelState();
void portalWants(const std::string& text);
