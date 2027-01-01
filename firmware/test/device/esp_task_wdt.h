#pragma once
#include <Arduino.h>
using TaskHandle_t = void*;
extern "C" esp_err_t esp_task_wdt_init(uint32_t seconds, bool panic);
extern "C" esp_err_t esp_task_wdt_add(void* task);
extern "C" esp_err_t esp_task_wdt_reset();
