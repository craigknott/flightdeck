#pragma once
#include <stddef.h>
#include <stdint.h>

constexpr size_t MDNS_QUESTION_BYTES = 40;

size_t mdnsQuestion(uint8_t* out, size_t room);
bool mdnsAnswer(const uint8_t* packet, size_t n, uint16_t& port);
